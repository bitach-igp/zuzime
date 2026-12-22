// Recovery (T-0114, REQ-AUTH-003): OTP recovery re-keys the account with a new passkey, signs out
// every bound device, notifies them, and holds the account for 24 h: no money out, no new payees,
// no agent grants. THR-01 (SIM swap) is the threat this answers.
import { DomainError } from '@zuz/domain';
import type { Clock, NotifyPort, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@zuz/ports';
import type { Principal } from '../http.ts';
import type { OtpService } from './otp.ts';
import { requirePasskey, type PasskeyService } from './passkeys.ts';
import type { IdentityRepository } from './repository.ts';
import type { TokenPair, TokenService } from './tokens.ts';

export const RECOVERY_HOLD_MS = 24 * 3_600_000;

/** Actions blocked during the hold. Everything else (loads in, freezing a card, viewing) stays open. */
export type RestrictedAction = 'p2p_send' | 'payout' | 'fx_convert' | 'new_payee' | 'agent_grant' | 'card_push_provisioning' | 'addon_purchase_over_limit';
export type OpenAction = 'load' | 'card_freeze' | 'view' | 'addon_purchase';

const RESTRICTED = new Set<string>(['p2p_send', 'payout', 'fx_convert', 'new_payee', 'agent_grant', 'card_push_provisioning', 'addon_purchase_over_limit']);

export function assertNotRestricted(principal: Principal, action: RestrictedAction | OpenAction, now: Date): void {
  if (!RESTRICTED.has(action)) return;
  if (principal.restrictedUntil && Date.parse(principal.restrictedUntil) > now.getTime()) {
    throw new DomainError('RECOVERY_HOLD', 'Your account was recently recovered; this action is available after the 24-hour hold', { restrictedUntil: principal.restrictedUntil });
  }
}

export interface RecoverInput {
  otpSessionToken: string;
  deviceId: string;
  deviceName: string;
  response?: PasskeyRegistrationResponse;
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
  constructor(
    repo: IdentityRepository,
    otp: OtpService,
    passkeys: PasskeyService,
    tokens: TokenService,
    notify: NotifyPort,
    clock: Clock,
  ) {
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
   * its commit leaves the account as it was and the otp-session unspent. Notices, then tokens, come after the commit; a member whose tokens
   * could not be issued signs in with the new passkey.
   */
  async recover(input: RecoverInput): Promise<{ options?: PasskeyRegistrationOptions; tokens?: TokenPair }> {
    const now = this.clock.now();
    const { otpSessionToken, deviceId, deviceName, response } = input;
    const session = await this.otp.readSession(otpSessionToken, 'recovery');
    const user = await this.repo.findUserByPhone(session.phone);
    if (!user || user.status === 'closed') throw refused();
    if (!response) return { options: await this.passkeys.recoveryOptions({ otpSessionToken, deviceId, partyId: user.partyId }) };

    const { cred, partyId } = await this.passkeys.verifyRecovery({ otpSessionToken, deviceId, response });

    const at = now.toISOString();
    const { roles, devices } = await this.repo.withTransaction(async (tx) => {
      // Taking the session first settles concurrent completions: exactly one gets it.
      const { phone } = await this.otp.consumeSession(otpSessionToken, 'recovery', tx);
      const account = await tx.lockUserByPhone(phone);
      if (!account || account.status === 'closed' || account.partyId !== partyId) throw refused();

      // Under the user row lock from here: a closure or another recovery of this account waits for the commit.
      await tx.setRestriction(partyId, new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString(), 'otp_recovery');
      await tx.setUserStatus(partyId, 'restricted');

      const devices = await tx.listDevices(partyId);
      await tx.removePasskeys(partyId);
      await this.tokens.revokeAll(partyId, 'otp_recovery', tx);

      await tx.addPasskey({ credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId, deviceName, createdAt: at });
      await tx.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
      return { roles: account.roles, devices };
    });
    for (const d of devices) {
      if (d.deviceId === deviceId || !d.pushToken) continue;
      await this.notify.send(
        { channel: 'push', to: d.pushToken, template: 'security.account_recovered', locale: 'en', data: { device: deviceName }, category: 'security' },
        `recovery:${partyId}:${d.deviceId}:${now.getTime()}`,
      ).catch(() => undefined); // best effort: a dead push token never blocks recovery
    }
    // After the commit, so they carry the hold; after the notices, so a failure here does not lose them.
    const tokens = await this.tokens.issue({ partyId, deviceId, roles }, (tx) => requirePasskey(tx, cred.credentialId));
    return { tokens };
  }
}
