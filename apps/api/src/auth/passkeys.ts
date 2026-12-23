// Passkey registration (T-0110, REQ-AUTH-001) and authentication with device binding (T-0111,
// REQ-AUTH-002). Two-step ceremonies: a call without `response` returns options; the second call
// verifies. Passkeys are the only sign-in; the response carries the recovery entry point as a link.
import { randomUUID } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { passkeyCredentialId, type AuthPort, type Clock, type PasskeyCredential, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse, type PasskeyRegistrationOptions, type PasskeyRegistrationResponse } from '@zuz/ports';
import type { AddPasskeyOptions } from '../admin/staff-passkeys.ts';
import { sha256Url } from '../crypto/hash.ts';
import { isPgError, PG, type SqlClient } from '../db.ts';
import { MemoryAuthEvents, type AuthEventSink } from './auth-events.ts';
import type { Principal } from '../http.ts';
import type { OtpService } from './otp.ts';
import type { IdentityRepository, StoredPasskey } from './repository.ts';
import type { TokenPair, TokenService } from './tokens.ts';

const CEREMONY_TTL_MS = 60_000;
/** The user name in every member's registration options (T-2016): the phone shows it beside the passkey, so it carries nothing about the member. */
const PASSKEY_USER_NAME = 'Zuz member';

export interface RegisterInput {
  deviceId: string;
  deviceName: string;
  /** New account: the otp-session from verifyOtp(purpose=register or recovery). */
  otpSessionToken?: string;
  /** Existing account adding a device. */
  principal?: Principal;
  response?: PasskeyRegistrationResponse;
  /** A referral code the new member carried (T-1110): untrusted, optional, only read for a brand-new account. */
  referralCode?: unknown;
}

/**
 * What sign-up needs of the referral feature: record the code once, never throw, never tell the caller anything. Two halves (T-1238):
 * `attributable` before the sign-up transaction (it may read the pool), `attributeOn` inside it, on its client, in a savepoint.
 */
export interface ReferralAttributor {
  attributable(partyId: string, code: unknown): Promise<string | undefined>;
  attributeOn(tx: SqlClient | undefined, partyId: string, code: string, now: Date): Promise<void>;
}

/** The unique index on the member's phone (identity.user_account.phone_index): its violation is a lost sign-up race. */
const PHONE_UNIQUE = 'user_account_phone_index_key';
/** The one answer to "this phone already has an account", from the check and from the race alike (T-1238). */
const phoneTaken = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'An account with this phone already exists; sign in or recover');

/** The staff route's answer (T-1501), whoever has the credential: it says nothing about whose it is. */
async function refuseStoredPasskey(repo: Pick<IdentityRepository, 'findPasskey'>, credentialId: string): Promise<void> {
  if (await repo.findPasskey(credentialId)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'That passkey is already on your account');
}

/** What authenticated a registration ceremony. It is part of the ceremony's key, so one kind never answers for another (T-1884). */
type CeremonyVia = 'otp' | 'access' | 'recovery';

export interface RecoveryCeremony {
  /** The recovery otp-session token: it names the ceremony. */
  otpSessionToken: string;
  deviceId: string;
}

export interface RegisterResult {
  /** For a signed-in member they carry `excludeCredentials`, the account's live passkeys (T-2016). */
  options?: PasskeyRegistrationOptions | AddPasskeyOptions;
  credentialId?: string;
  tokens?: TokenPair;
}

export interface AuthenticateInput {
  deviceId: string;
  response?: PasskeyAuthenticationResponse;
}

export interface AuthenticateResult {
  options?: PasskeyAuthenticationOptions;
  tokens?: TokenPair;
  /** The only non-passkey path offered (REQ-AUTH-002). */
  recovery: { label: string; path: string };
}

export type { AuthEvent } from './auth-events.ts';

export class PasskeyService {
  /** Where `new_device_sign_in` and `passkey_added` go (T-1127): the durable ops.auth_event outbox in the app, a memory sink in unit tests. */
  readonly events: AuthEventSink;

  private readonly port: AuthPort;
  private readonly repo: IdentityRepository;
  private readonly tokens: TokenService;
  private readonly clock: Clock;
  private readonly otp: OtpService | undefined;
  private readonly referral: ReferralAttributor | undefined;
  constructor(
    port: AuthPort,
    repo: IdentityRepository,
    tokens: TokenService,
    clock: Clock,
    otp?: OtpService,
    referral?: ReferralAttributor,
    events: AuthEventSink = new MemoryAuthEvents(),
  ) {
    this.events = events;
    this.port = port;
    this.repo = repo;
    this.tokens = tokens;
    this.clock = clock;
    this.otp = otp;
    this.referral = referral;
  }

  private staleBefore(now: Date): string {
    return new Date(now.getTime() - CEREMONY_TTL_MS).toISOString();
  }

  async register(input: RegisterInput): Promise<RegisterResult> {
    const now = this.clock.now();
    const via: CeremonyVia = input.principal ? 'access' : 'otp';
    const secret = input.principal?.partyId ?? input.otpSessionToken ?? '';
    if (!input.response) {
      const partyId = input.principal?.partyId ?? `pending:${randomUUID()}`;
      return { options: await this.startCeremony(via, secret, input.deviceId, partyId, now, input.principal && (await this.repo.listPasskeys(partyId))) };
    }
    const { cred, partyId } = await this.finishCeremony(via, secret, input.deviceId, input.response, now);

    if (!input.principal) return this.signUp(input, cred, now);

    // Add-device (a signed-in member): no OTP here.
    const stored: StoredPasskey = { credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId: input.deviceId, deviceName: input.deviceName, createdAt: now.toISOString() };
    // Before the event, so that a refused credential raises no alert; again beside the write, for one stored in between (T-2016).
    await refuseStoredPasskey(this.repo, cred.credentialId);
    // The event before the writes (T-1127), keyed on the credential id: a failure after it can only repeat the insert, which the key makes a
    // no-op. Emitting after the passkey row would lose the alert when the emit fails (the ceremony is spent, nothing retries it), and the
    // sink is outside the identity transaction; the residual cost is an alert for a verified passkey whose rows were then not written.
    await this.events.emit({ type: 'passkey_added', partyId, deviceId: input.deviceId, at: now.toISOString(), credentialId: cred.credentialId });
    const sessionId = input.principal.sessionId;
    // One transaction, the account row shared first (T-1889): a recovery or a closure commits either before these reads or after both rows.
    await this.repo.withTransaction(async (tx) => {
      const user = await tx.shareUser(partyId);
      const session = await tx.findSession(sessionId);
      if (!user || user.status === 'closed' || !session || session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session ended');
      await refuseStoredPasskey(tx, cred.credentialId);
      await tx.addPasskey(stored);
      await tx.upsertDevice({ partyId, deviceId: input.deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() });
    });
    return { credentialId: cred.credentialId };
  }

  /** Recovery, first step (T-0114): the options for the account `partyId`. Writes only the ceremony. */
  async recoveryOptions(input: RecoveryCeremony & { partyId: string }): Promise<PasskeyRegistrationOptions> {
    return this.startCeremony('recovery', input.otpSessionToken, input.deviceId, input.partyId, this.clock.now());
  }

  /** Recovery, second step: takes the ceremony and verifies the new credential. Writes nothing to the account; RecoveryService does. */
  async verifyRecovery(input: RecoveryCeremony & { response: PasskeyRegistrationResponse }): Promise<{ cred: PasskeyCredential; partyId: string }> {
    return this.finishCeremony('recovery', input.otpSessionToken, input.deviceId, input.response, this.clock.now());
  }

  /** The key may embed the otp-session token, so only its hash reaches the table. The device id is untrusted and comes last. */
  private ceremonyKey(via: CeremonyVia, secret: string, deviceId: string): string {
    return sha256Url(`${via}|${secret}|${deviceId}`);
  }

  /** `own`: the account's live passkeys, listed so that a phone that holds one makes no second in its place. A sign-up and a recovery give none. */
  private async startCeremony(via: CeremonyVia, secret: string, deviceId: string, partyId: string, now: Date, own?: readonly StoredPasskey[]): Promise<PasskeyRegistrationOptions | AddPasskeyOptions> {
    const base = await this.port.registrationOptions({ id: partyId, name: PASSKEY_USER_NAME });
    const options = own ? { ...base, excludeCredentials: own.map((k) => ({ type: 'public-key' as const, id: k.credentialId })) } : base;
    await this.repo.saveCeremony({ ceremonyId: uuidv7(), kind: 'registration', key: this.ceremonyKey(via, secret, deviceId), partyId, options, issuedAt: now.toISOString() }, this.staleBefore(now));
    return options;
  }

  private async finishCeremony(via: CeremonyVia, secret: string, deviceId: string, response: PasskeyRegistrationResponse, now: Date): Promise<{ cred: PasskeyCredential; partyId: string }> {
    const pending = await this.repo.takeCeremony('registration', this.ceremonyKey(via, secret, deviceId), now.toISOString());
    if (!pending || now.getTime() - Date.parse(pending.issuedAt) > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Registration ceremony missing or expired');
    try {
      return { cred: await this.port.verifyRegistration(pending.options as PasskeyRegistrationOptions, response), partyId: pending.partyId };
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey registration could not be verified');
    }
  }

  /**
   * A brand-new account (T-1238, REQ-AUTH-001): all or nothing. The OTP session is taken, the phone checked, and the account, its referral
   * attribution, its passkey and its device written in ONE transaction; tokens are issued only after it commits. Any failure before the
   * commit (or of the commit) leaves no account and an unspent OTP session, so the member retries the ceremony with the same session.
   * The registration ceremony was taken before verification and stays spent: it is replay protection only, and the retry asks for a
   * new one. The attribution keeps its never-throw contract (flag read before the transaction, write in a savepoint of it). Two sign-ups
   * for one phone that both pass the check are settled by the unique phone index; the loser gets the check's own error, so the race
   * says nothing the check would not.
   */
  private async signUp(input: RegisterInput, cred: PasskeyCredential, now: Date): Promise<RegisterResult> {
    const otp = this.otp;
    const otpSessionToken = input.otpSessionToken;
    if (!otpSessionToken || !otp) throw new DomainError('UNAUTHENTICATED', 'Phone verification required');
    const partyId = randomUUID();
    const roles: readonly string[] = ['member'];
    const at = now.toISOString();
    const referral = this.referral;
    const code = referral && input.referralCode !== undefined ? await referral.attributable(partyId, input.referralCode) : undefined;
    try {
      await this.repo.withTransaction(async (tx, sql) => {
        const { phone } = await otp.consumeSession(otpSessionToken, 'register', tx);
        if (await tx.findUserByPhone(phone)) throw phoneTaken();
        await tx.createUser({ partyId, phone, status: 'active', roles, createdAt: at });
        if (referral && code) await referral.attributeOn(sql, partyId, code, now);
        await tx.addPasskey({ credentialId: cred.credentialId, partyId, publicKey: cred.publicKey, counter: cred.counter, deviceId: input.deviceId, deviceName: input.deviceName, createdAt: at });
        await tx.upsertDevice({ partyId, deviceId: input.deviceId, firstSeenAt: at, lastSeenAt: at });
      });
    } catch (e) {
      if (isPgError(e, PG.UNIQUE_VIOLATION) && (e.constraint === PHONE_UNIQUE || e.detail?.includes('(phone_index)') === true)) throw phoneTaken();
      throw e;
    }
    const tokens = await this.tokens.issue({ partyId, deviceId: input.deviceId }, (tx) => requirePasskey(tx, cred.credentialId));
    return { credentialId: cred.credentialId, tokens };
  }

  async authenticate(input: AuthenticateInput): Promise<AuthenticateResult> {
    const now = this.clock.now();
    const recovery = { label: "Can't use passkey?", path: '/auth/otp' };
    if (!input.response) {
      // Discoverable credentials: no allow-list, the authenticator picks the resident key.
      const options = await this.port.authenticationOptions([]);
      await this.repo.saveCeremony({ ceremonyId: uuidv7(), kind: 'authentication', key: input.deviceId, partyId: '', options, issuedAt: now.toISOString() }, this.staleBefore(now));
      return { options, recovery };
    }
    const pending = await this.repo.takeCeremony('authentication', input.deviceId, now.toISOString());
    if (!pending || now.getTime() - Date.parse(pending.issuedAt) > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Sign-in ceremony missing or expired');

    // The body is untrusted: the id comes from either wire form, and anything else is an unknown passkey.
    const credentialId = passkeyCredentialId(input.response);
    const stored = credentialId === undefined ? undefined : await this.repo.findPasskey(credentialId);
    if (!stored) throw new DomainError('UNAUTHENTICATED', 'Unknown passkey');
    const user = await this.repo.findUser(stored.partyId);
    if (!user || user.status === 'closed') throw new DomainError('UNAUTHENTICATED', 'Account unavailable');
    let result;
    try {
      result = await this.port.verifyAuthentication(pending.options as PasskeyAuthenticationOptions, input.response, { credentialId: stored.credentialId, publicKey: stored.publicKey, counter: stored.counter, userId: stored.partyId, createdAt: stored.createdAt });
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');
    }
    if (!result.verified) throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');
    if (!(await this.repo.updatePasskeyCounter(stored.credentialId, result.newCounter, now.toISOString()))) throw new DomainError('UNAUTHENTICATED', 'Passkey assertion rejected');

    await recordSignIn(this.repo, this.events, user.partyId, input.deviceId, now.toISOString());
    const tokens = await this.tokens.issue({ partyId: user.partyId, deviceId: input.deviceId }, (tx) => requirePasskey(tx, stored.credentialId));
    return { tokens, recovery };
  }
}

/** `TokenService.issue`'s confirm for a passkey (T-1889): the credential the session rests on is still stored, else no session. */
export async function requirePasskey(tx: Pick<IdentityRepository, 'findPasskey'>, credentialId: string): Promise<void> {
  if (!(await tx.findPasskey(credentialId))) throw new DomainError('UNAUTHENTICATED', 'Unknown passkey');
}

/**
 * The device step of every sign-in method (T-1127): an unknown device emits `new_device_sign_in` to the durable sink FIRST, then the
 * device row is written. A failure between the two leaves the device unknown, so the retry emits again (one row, by key) and the alert
 * survives; a session is issued only after both, so no session exists without its event. A device known before the outbox existed
 * emits nothing.
 */
export async function recordSignIn(identity: Pick<IdentityRepository, 'listDevices' | 'upsertDevice'>, events: AuthEventSink, partyId: string, deviceId: string, at: string): Promise<void> {
  const known = (await identity.listDevices(partyId)).some((d) => d.deviceId === deviceId);
  if (!known) await events.emit({ type: 'new_device_sign_in', partyId, deviceId, at });
  await identity.upsertDevice({ partyId, deviceId, firstSeenAt: at, lastSeenAt: at });
}
