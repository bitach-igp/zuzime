// Recovery (T-0114, REQ-AUTH-003): OTP recovery re-keys the account with a new passkey, signs out
// every bound device, notifies them, and holds the account for 24 h: no money out, no new payees,
// no agent grants. THR-01 (SIM swap) is the threat this answers.
// T-1917 (REQ-AUTH-013): it also ends the Apple and Google links, so the new passkey is the only way in; the hold also stops linking one (T-1918).
// T-1991 (REQ-AGT-008): it ends the member's assistants too; the member lets each in again after the hold.
// T-2126 (REQ-CRD-008): it ends their card purchases too, pending or approved and unused; a purchase then needs a new proposal and approval.
// T-2008: it clears the push token of every device of the account; a device registers its own again after its sign-in.
// T-2122 (REQ-CRD-004/005): in the hold no card is unfrozen and no card limit is raised.
// T-2141 (REQ-CRD-001): nor is a closed virtual card replaced.
// T-2256 (REQ-CRD-009): nor is a physical card ordered or activated.
// T-2302 (REQ-INS-031): the first sign-in of an account an institution's approval made comes here too; with the date of birth on file it has no hold (`first-sign-in.ts`).
import { DomainError } from '@zuz/domain';
import type { Clock, NotifyPort, PasskeyCredential, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@zuz/ports';
import type { SqlClient } from '../db.ts';
import type { Principal } from '../http.ts';
import { endAgentPurchasesFor } from '../intents/purchase-end.ts';
import { memberLanguageWithin } from '../notify/language.ts';
import { endGrantsFor } from '../oauth/grants.ts';
import type { FirstSignIn, FirstSignInAnswer } from './first-sign-in.ts';
import type { OtpService } from './otp.ts';
import { requirePasskey, type PasskeyService } from './passkeys.ts';
import type { IdentityRepository, PendingRevocation, UserAccount } from './repository.ts';
import type { SocialTokenRevoker } from './social.ts';
import type { TokenPair, TokenService } from './tokens.ts';

export const RECOVERY_HOLD_MS = 24 * 3_600_000;

/** Actions blocked during the hold. Everything else (loads in, freezing or closing a card, lowering its limit, viewing (but not a per-diem card's number, T-2280), removing a sign-in method) stays open. */
export type RestrictedAction = 'p2p_send' | 'payout' | 'fx_convert' | 'new_payee' | 'agent_grant' | 'card_push_provisioning' | 'addon_purchase_over_limit' | 'sign_in_method' | 'card_unfreeze' | 'card_limit_raise' | 'card_replace' | 'card_physical_order' | 'card_activate' | 'card_details';
export type OpenAction = 'load' | 'card_freeze' | 'view' | 'addon_purchase';

const RESTRICTED = new Set<string>(['p2p_send', 'payout', 'fx_convert', 'new_payee', 'agent_grant', 'card_push_provisioning', 'addon_purchase_over_limit', 'sign_in_method', 'card_unfreeze', 'card_limit_raise', 'card_replace', 'card_physical_order', 'card_activate', 'card_details']);

export function assertNotRestricted(principal: Pick<Principal, 'restrictedUntil'>, action: RestrictedAction | OpenAction, now: Date): void {
  if (!RESTRICTED.has(action)) return;
  if (principal.restrictedUntil && Date.parse(principal.restrictedUntil) > now.getTime()) {
    throw new DomainError('RECOVERY_HOLD', 'Your account was recently recovered; this action is available after the 24-hour hold', { restrictedUntil: principal.restrictedUntil });
  }
}

/**
 * Whether an account is in good standing at `now`: `active`, or `restricted` by a recovery whose hold is over (the stored status stays
 * `restricted`). A `restricted` account with no hold on record is not, and neither is a `pending` or `closed` one.
 */
export async function inGoodStanding(identity: Pick<IdentityRepository, 'getRestriction'>, user: Pick<UserAccount, 'partyId' | 'status'>, now: Date): Promise<boolean> {
  if (user.status === 'active') return true;
  if (user.status !== 'restricted') return false;
  const hold = await identity.getRestriction(user.partyId);
  return hold !== undefined && Date.parse(hold.until) <= now.getTime();
}

export type RecoveryRevoker = Pick<SocialTokenRevoker, 'keepForRetry' | 'revokeEnded' | 'revokeFlow'>;

export interface RecoverInput {
  otpSessionToken: string;
  deviceId: string;
  deviceName: string;
  response?: PasskeyRegistrationResponse;
  /** `YYYY-MM-DD`, read for a first sign-in only (T-2302); any other recovery ignores it. */
  dateOfBirth?: string;
}

export interface RecoverResult {
  options?: PasskeyRegistrationOptions;
  tokens?: TokenPair;
  /** Set while the account is one that waits for its first sign-in (T-2302). */
  firstSignIn?: FirstSignInAnswer;
}

/** One answer for an unknown phone, a closed account and a failed recovery: it does not reveal whether the phone has an account. */
const refused = (): DomainError => new DomainError('UNAUTHENTICATED', 'Recovery could not be completed');

export class RecoveryService {
  private readonly repo: IdentityRepository;
  private readonly otp: OtpService;
  private readonly passkeys: PasskeyService;
  private readonly tokens: TokenService;
  private readonly notify: NotifyPort;
  private readonly clock: Clock;
  private readonly revoker: (() => RecoveryRevoker) | undefined;
  private readonly db: SqlClient | undefined;
  private readonly firstSignIn: (() => FirstSignIn) | undefined;
  constructor(
    repo: IdentityRepository,
    otp: OtpService,
    passkeys: PasskeyService,
    tokens: TokenService,
    notify: NotifyPort,
    clock: Clock,
    /** Read at the time of use: the app builds the revoker after this service. The links end with or without it. */
    revoker?: () => RecoveryRevoker,
    /** Where the alert's language is read; without it the alert is in English. */
    db?: SqlClient,
    /** Read at the time of use, as the revoker is. Without it every account is recovered with the hold. */
    firstSignIn?: () => FirstSignIn,
  ) {
    this.firstSignIn = firstSignIn;
    this.db = db;
    this.revoker = revoker;
    this.repo = repo;
    this.otp = otp;
    this.passkeys = passkeys;
    this.tokens = tokens;
    this.notify = notify;
    this.clock = clock;
  }

  /**
   * Two-step like registration, and the two steps may reach two instances (T-1884): the first reads the otp-session without taking it, the
   * second takes it. The new credential is verified first; then everything that changes the account is ONE transaction, so any failure before
   * its commit leaves the account as it was and the otp-session unspent. Notices, the Apple revoke, then tokens, come after the commit; a
   * member whose tokens could not be issued signs in with the new passkey.
   *
   * Lock order (docs/ops/lock-order.md holds the shared list): the `identity.otp_session` row, the `identity.user_account` row `for update`,
   * then that member's passkey and session rows, the Apple and Google link rows of `ops.external_ref` with their `identity.federated_token` rows,
   * their `identity.social_flow` rows, the new `identity.social_revocation` row of each revoke (a key of its own token only),
   * the member's `agent.grant` rows (T-1991) and their pending proposals (T-2172), the member's card-purchase rows of `agent.pending_intent` in
   * id order (T-2126: the user row first, then the intents in id order), the new passkey row, and the member's device rows (T-2008).
   */
  async recover(input: RecoverInput): Promise<RecoverResult> {
    const now = this.clock.now();
    const { otpSessionToken, deviceId, deviceName, response, dateOfBirth } = input;
    const session = await this.otp.readSession(otpSessionToken, 'recovery');
    const user = await this.repo.findUserByPhone(session.phone);
    if (!user || user.status === 'closed') throw refused();
    // T-2302: before the ceremony is taken, so a date that does not match costs a try and neither the code nor the new passkey.
    const first = await this.firstSignIn?.().check(session.phone, dateOfBirth);
    if (first?.dateOfBirth === 'no_match') return { firstSignIn: first };
    if (!response) return { options: await this.passkeys.recoveryOptions({ otpSessionToken, deviceId, partyId: user.partyId }), ...(first ? { firstSignIn: first } : {}) };

    const { cred, partyId } = await this.passkeys.verifyRecovery({ otpSessionToken, deviceId, response });
    if (first?.dateOfBirth === 'matched' && dateOfBirth !== undefined) return this.completeFirst({ otpSessionToken, deviceId, deviceName, dateOfBirth }, cred, partyId, now);

    const at = now.toISOString();
    const { cleared, appleToken, flowTokens } = await this.repo.withTransaction(async (tx, sql) => {
      // Taking the session first settles concurrent completions: exactly one gets it.
      const { phone } = await this.otp.consumeSession(otpSessionToken, 'recovery', tx);
      const account = await tx.lockUserByPhone(phone);
      if (!account || account.status === 'closed' || account.partyId !== partyId) throw refused();

      // Under the user row lock from here: a closure or another recovery of this account waits for the commit.
      await tx.setRestriction(partyId, new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString(), 'otp_recovery');
      await tx.setUserStatus(partyId, 'restricted');

      const devices = await tx.listDevices(partyId);
      await tx.removePasskeys(partyId);
      await this.tokens.revokeSessionsOnly(partyId, 'otp_recovery', tx);

      // T-1917: ending a link deletes its token, so the token is read first and kept for its revoke with the end (T-2169).
      const sealed = await tx.findFederatedToken(partyId, 'apple');
      const appleToken = (await tx.endSocialLink(partyId, 'apple')) ? sealed : undefined;
      await tx.endSocialLink(partyId, 'google');
      // T-1918: a link flow past its callback holds a token of its own.
      const flowTokens = await tx.dropSocialFlows(partyId);
      const removed: PendingRevocation[] = [...(appleToken ? [{ partyId, refreshTokenSealed: appleToken, origin: 'link' as const }] : []), ...flowTokens.map((f) => ({ ...f, origin: 'flow' as const }))];
      for (const item of removed) await this.revoker?.().keepForRetry(tx, item, now);
      // T-1991: from the commit on every token and waiting proposal of these grants reads them as revoked. In memory there is no SQL to join and they stay.
      if (sql) await endGrantsFor(sql, partyId, now);
      // T-2126: from the commit on no card purchase asked for before it is approved or used, other than one an authorisation holds. In memory they stay, as the grants do.
      if (sql) await endAgentPurchasesFor(sql, partyId, now);

      await tx.addPasskey({ credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId, deviceName, createdAt: at });
      // T-2008: the recovering device's own row too. A token is set only under a share of the account row, so none is written after this read.
      // One that another member of the same install took over since has left this row: theirs stays, and no notice goes to it.
      // A value that cannot be read is cleared all the same, and that device gets no notice (T-2242).
      const cleared: { deviceId: string; pushToken: string }[] = [];
      for (const { deviceId: id } of devices) {
        const pushToken = await tx.takePushToken(partyId, id);
        if (pushToken) cleared.push({ deviceId: id, pushToken });
      }
      await tx.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
      return { cleared, appleToken, flowTokens };
    });
    const others = cleared.filter((d) => d.deviceId !== deviceId);
    // After the commit, so no lock is held, and within a bound, so it never holds up the alert for long.
    const locale = others.length && this.db ? await memberLanguageWithin(this.db, partyId) : 'en';
    for (const d of others) {
      await this.notify.send(
        { channel: 'push', to: d.pushToken, template: 'security.account_recovered', locale, data: { device: deviceName }, category: 'security' },
        `recovery:${partyId}:${d.deviceId}:${now.getTime()}`,
      ).catch(() => undefined); // best effort: a dead push token never blocks recovery
    }
    // A vendor call: after the commit, holding no lock. A failure leaves the token kept, or a case, and never undoes the recovery.
    const revoker = this.revoker?.();
    if (revoker) await Promise.all([...(appleToken ? [revoker.revokeEnded(partyId, appleToken, now)] : []), ...flowTokens.map((token) => revoker.revokeFlow(token, now))]);
    // After the commit, so they carry the hold; after the notices, so a failure here does not lose them.
    const tokens = await this.tokens.issue({ partyId, deviceId }, (tx) => requirePasskey(tx, cred.credentialId, partyId));
    return { tokens };
  }

  /**
   * The first passkey of an account that has none (T-2302): one transaction, no hold and no notice; the tokens come after its commit. The
   * account is judged again under its row lock, so of two at once the later one finds the other's passkey: it is refused, its code unspent,
   * and changes nothing.
   *
   * Lock order: the `identity.otp_session` row, the user row `for update`, the new passkey and device rows, the audit chain last.
   */
  private async completeFirst(input: { otpSessionToken: string; deviceId: string; deviceName: string; dateOfBirth: string }, cred: PasskeyCredential, partyId: string, now: Date): Promise<RecoverResult> {
    const { otpSessionToken, deviceId, deviceName, dateOfBirth } = input;
    const at = now.toISOString();
    await this.repo.withTransaction(async (tx, sql) => {
      const { phone } = await this.otp.consumeSession(otpSessionToken, 'recovery', tx);
      const account = await tx.lockUserByPhone(phone);
      const firstSignIn = this.firstSignIn?.();
      if (!sql || !firstSignIn || !account || account.partyId !== partyId || !(await firstSignIn.stands(sql, account, dateOfBirth))) throw refused();
      await tx.addPasskey({ credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId, deviceName, createdAt: at });
      await tx.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
      await firstSignIn.record(sql, partyId, now);
    });
    return { tokens: await this.tokens.issue({ partyId, deviceId }, (tx) => requirePasskey(tx, cred.credentialId, partyId)) };
  }
}
