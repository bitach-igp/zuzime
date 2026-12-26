// Identity repository (identity.user_account, auth.passkey, auth.session, auth.restriction,
// identity.device). The interface is what the Postgres implementation must satisfy; the in-memory
// implementation backs unit tests and the preview simulators. PII fields are kept to what REQ-AUTH
// needs (constitution art. 9); the phone is stored once, as E.164.
import { createHash } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { credentialIdHint } from '../admin/staff-passkeys.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { SqlClient } from '../db.ts';

export type UserStatus = 'pending' | 'active' | 'restricted' | 'closed';

export interface UserAccount {
  partyId: string;
  phone: string;
  status: UserStatus;
  roles: readonly string[];
  createdAt: string;
}

export interface StoredPasskey {
  credentialId: string;
  partyId: string;
  publicKey: string;
  counter: number;
  deviceId: string;
  deviceName: string;
  createdAt: string;
  lastUsedAt?: string;
}

/**
 * The one refusal of a credential id that is stored already (T-2017), from both repositories, and the answer of a sign-up, a recovery and a
 * further passkey alike. The words are the staff route's (T-1501), whoever has the credential: they say nothing about whose it is.
 */
export const passkeyStored = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'That passkey is already on your account');

/** What `removePasskey` did (T-1744). Only `removed` wrote anything. */
export type PasskeyRemoval = { outcome: 'removed'; passkey: StoredPasskey } | { outcome: 'not_found' | 'ambiguous' | 'last' };

/** Judges a removal over ALL of the member's passkeys, one decision for both repositories: the hint names exactly one, and it is not the only one. */
export function judgePasskeyRemoval(own: readonly StoredPasskey[], hint: string): PasskeyRemoval {
  const named = own.filter((p) => credentialIdHint(p.credentialId) === hint);
  const passkey = named[0];
  if (!passkey) return { outcome: 'not_found' };
  if (named.length > 1) return { outcome: 'ambiguous' };
  return own.length === 1 ? { outcome: 'last' } : { outcome: 'removed', passkey };
}

export interface Device {
  partyId: string;
  deviceId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Push token for "new sign-in" notices; may be absent. */
  pushToken?: string;
}

/** One refresh-token family = one device session (REQ-AUTH-007). */
export interface SessionFamily {
  sessionId: string;
  partyId: string;
  deviceId: string;
  roles: readonly string[];
  /** Hash of the refresh token currently valid for this family. */
  currentRefreshHash: string;
  /** Hashes already rotated out; presenting one of these revokes the family. */
  rotatedHashes: readonly string[];
  createdAt: string;
  refreshExpiresAt: string;
  revokedAt?: string;
  revokedReason?: string;
}

export interface Restriction {
  partyId: string;
  until: string;
  reason: 'otp_recovery';
  createdAt: string;
}

export interface OtpRecord {
  otpId: string;
  phone: string;
  startedAt: string;
}

export interface OtpSession {
  token: string;
  phone: string;
  purpose: 'register' | 'recovery';
  expiresAt: string;
  consumedAt?: string;
}

export type CeremonyKind = 'registration' | 'authentication' | 'step_up';

/** One pending passkey challenge (T-0682). `key` is what the service looks it up by; one live ceremony per (kind, key). */
export interface Ceremony {
  ceremonyId: string;
  kind: CeremonyKind;
  key: string;
  partyId: string;
  options: unknown;
  issuedAt: string;
}

/** The hash of a session's step-up token and when it stops counting (T-0682). */
export interface StepUpRecord {
  sessionId: string;
  tokenHash: string;
  expiresAt: string;
}

export type FederatedLinkProvider = 'apple' | 'google';

/** What `linkFederated` writes: the link, and for Apple the sealed refresh token, as one unit (T-0694). */
export interface FederatedLinkInput {
  partyId: string;
  provider: FederatedLinkProvider;
  /** The IdP's subject for the member. */
  subject: string;
  /** Already sealed by the caller; the repository never sees plaintext. */
  refreshTokenSealed?: Uint8Array;
  createdAt: string;
}

export type FederatedLinkResult = 'linked' | 'member_already_linked' | 'subject_taken';

export type SocialFlowMode = 'sign_in' | 'link';

/** How long a started flow waits for the provider's callback, and how long the code it then hands the app is good for (T-1914). */
export const SOCIAL_STATE_TTL_MS = 10 * 60_000;
export const SOCIAL_CODE_TTL_MS = 60_000;
export const SOCIAL_MAX_WRONG_VERIFIERS = 5;
/** A new flow removes those this long past their expiry. */
export const SOCIAL_FLOW_KEEP_MS = 60 * 60_000;

/** One started Apple or Google flow (T-1914). `partyId` and `sessionId` are set for mode `link` only. */
export interface SocialFlowInput {
  flowId: string;
  /** Kept only as its SHA-256. */
  state: string;
  mode: SocialFlowMode;
  provider: FederatedLinkProvider;
  deviceId: string;
  /** The S256 challenge of the app's verifier. */
  challenge: string;
  nonce: string;
  partyId?: string;
  sessionId?: string;
}

/** What the callback reads when it takes a state. */
export type SocialFlow = Omit<SocialFlowInput, 'state'> & { expiresAt: string };

/** What the callback stores for the exchange. */
export interface SocialCodeInput {
  /** Kept only as its SHA-256. */
  code: string;
  subject: string;
  /** Already sealed by the caller; kept for an Apple link only. */
  refreshTokenSealed?: Uint8Array;
}

/** What a caller of the exchange presents. */
export interface SocialCodeClaim {
  code: string;
  /** Never stored: its S256 is compared with the flow's challenge. */
  verifier: string;
  deviceId: string;
  mode: SocialFlowMode;
  partyId?: string;
  sessionId?: string;
}

export interface SocialCodeTaken {
  flowId: string;
  provider: FederatedLinkProvider;
  subject: string;
  refreshTokenSealed?: Uint8Array;
}

/** The sealed Apple token of a link flow that was removed before it became a link (T-1918). */
export interface FlowToken {
  partyId: string;
  refreshTokenSealed: Uint8Array;
}

/** An Apple token whose revocation has no answer yet (T-2169). `origin` says which column it was sealed for and which keys it goes out under. */
export interface PendingRevocation {
  partyId: string;
  refreshTokenSealed: Uint8Array;
  origin: 'closure' | 'link' | 'flow';
}
/** One a worker took; `tries` counts the worker's tries, this one included. */
export type DueRevocation = PendingRevocation & { tries: number };

/** The wait before each try of the worker, the first counted from the call that got no answer and each next from the try before (T-2169). */
export const REVOCATION_WAITS_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const;
/** When the try after `tries` of them is due. */
export const nextRevocationTry = (now: string, tries: number): string => new Date(Date.parse(now) + (REVOCATION_WAITS_MS[tries] ?? REVOCATION_WAITS_MS[2])).toISOString();
/** The key of a kept token: one per link, since a sealed token is new at every link. */
export const revocationKey = (sealed: Uint8Array): string => createHash('sha256').update(sealed).digest('hex');

export interface IdentityRepository {
  findUserByPhone(phone: string): Promise<UserAccount | undefined>;
  findUser(partyId: string): Promise<UserAccount | undefined>;
  /**
   * `findUserByPhone` that holds the account's row until the surrounding transaction ends (T-1884), so a closure either committed before
   * this read or waits for the caller. Call it inside `withTransaction`. In memory it is the plain read.
   */
  lockUserByPhone(phone: string): Promise<UserAccount | undefined>;
  /**
   * `findUser` with a shared lock on the account's row until the surrounding transaction ends (T-1889): a recovery and a closure take the
   * row exclusively, so each commits either before this read or after the caller. Call it inside `withTransaction`, before any other row
   * the caller locks. In memory it is the plain read.
   */
  shareUser(partyId: string): Promise<UserAccount | undefined>;
  /**
   * `findUser` for many ids in one read (T-0775): the accounts that exist keyed by party id, in the order
   * the ids were first asked. An unknown id is absent, a repeated id answers once, an empty list reads nothing.
   */
  findUsers(partyIds: readonly string[]): Promise<Map<string, UserAccount>>;
  createUser(user: UserAccount): Promise<UserAccount>;
  setUserStatus(partyId: string, status: UserStatus): Promise<void>;
  /** Replaces the account's roles; sessions keep the roles they were issued with until the next sign-in (T-0924). */
  setUserRoles(partyId: string, roles: readonly string[]): Promise<void>;

  /** Records a start and returns its id (opaque), so a refused start can take its own row back (`removeOtpStart`, T-1700). */
  recordOtpStart(record: OtpRecord): Promise<string>;
  /** Removes the one start `recordOtpStart` returned the id of; an unknown or already removed id is a no-op. Never touches another start. */
  removeOtpStart(startId: string): Promise<void>;
  countOtpStarts(phone: string, since: string): Promise<number>;
  saveOtpSession(session: OtpSession): Promise<void>;
  /** Reads an unspent OTP session without taking it (T-1884); a taken or unknown token answers undefined. Purpose and expiry are the caller's check. */
  findOtpSession(token: string): Promise<OtpSession | undefined>;
  takeOtpSession(token: string): Promise<OtpSession | undefined>;

  /**
   * Inserts; a credential id that is stored, for whichever account, is refused with `passkeyStored` and its row stays as it is (T-2017). The
   * refusal leaves the surrounding transaction usable. Behind an uncommitted insert of the same id it waits for the outcome.
   */
  addPasskey(p: StoredPasskey): Promise<void>;
  listPasskeys(partyId: string): Promise<readonly StoredPasskey[]>;
  findPasskey(credentialId: string): Promise<StoredPasskey | undefined>;
  /** Compare-and-set: writes only when the counter rises (or stays 0 for synced passkeys). `true` when the row changed. */
  updatePasskeyCounter(credentialId: string, counter: number, usedAt: string): Promise<boolean>;
  removePasskeys(partyId: string): Promise<void>;
  /**
   * Removes the member's own passkey whose credential id ends with `hint` (`credentialIdHint`), never the last (T-1744), and answers what
   * happened. The account row is locked `for update` and then the member's passkey rows, until the surrounding transaction ends, so of two
   * removals racing on two passkeys the second counts one.
   */
  removePasskey(partyId: string, hint: string): Promise<PasskeyRemoval>;

  upsertDevice(d: Device): Promise<{ isNew: boolean }>;
  /** A device whose stored push token cannot be read is answered without one, with a warning that names nothing (T-2242). */
  listDevices(partyId: string): Promise<readonly Device[]>;
  /**
   * Sets (or, with null, clears) the push token of one existing device row (T-1257); false when the party has no such row, and
   * nothing is written. In the same transaction it clears the push token of every OTHER party's row on the same device id: the install
   * id survives a sign-out, so a token left behind by the previous user of a shared phone must not reach the next one.
   */
  setPushToken(partyId: string, deviceId: string, token: string | null): Promise<boolean>;
  /**
   * Compare-and-clear (T-1646): sets the push token of the party's own device row to null only when the row still holds exactly `token`;
   * `true` when it cleared. A newer registration on the device (another token), a row already cleared and an unknown device all answer false
   * and write nothing. It never touches another party's row on the same device id (unlike `setPushToken`, which moves a token between parties).
   * A stored value that cannot be read is left as it is and answers false (T-2242).
   */
  clearPushTokenIf(partyId: string, deviceId: string, token: string): Promise<boolean>;
  /**
   * Clears the push token of the party's own device row without opening it (T-2151), so ending a session never depends on a stored value
   * being readable. For a caller that holds the account row `for update`, which a registration shares: nothing newer can be overwritten.
   */
  dropPushToken(partyId: string, deviceId: string): Promise<void>;
  /**
   * `dropPushToken` that answers what the row held, in one step (T-2242), for a caller that tells the device. Undefined when there was no
   * token, no row, or a value that cannot be read, which is cleared all the same. The same caller's lock as `dropPushToken`.
   */
  takePushToken(partyId: string, deviceId: string): Promise<string | undefined>;

  createSession(s: SessionFamily): Promise<void>;
  findSession(sessionId: string): Promise<SessionFamily | undefined>;
  findSessionByRefreshHash(hash: string): Promise<{ session: SessionFamily; isCurrent: boolean } | undefined>;
  /**
   * Makes `newHash` current and `previousHash` rotated out, only while the session is not revoked and `previousHash` is its current hash
   * (T-1889). `true` when it did; otherwise nothing is written.
   */
  rotateSession(sessionId: string, newHash: string, previousHash: string): Promise<boolean>;
  revokeSession(sessionId: string, reason: string, at: string): Promise<void>;
  /**
   * The end of a session (T-2151): revokes it, unless it has ended already, and then, when the person has no other session live at `at`
   * on its device, clears the push token of their row for that device. One transaction (a savepoint when nested) behind the account row,
   * locked `for update` as sign-out locks it, so a caller that shares that row ends its transaction first. A session that ended before
   * counts as ended: its device is looked at all the same. An unknown session changes nothing.
   */
  endSession(sessionId: string, reason: string, at: string): Promise<void>;
  listSessions(partyId: string): Promise<readonly SessionFamily[]>;

  setRestriction(partyId: string, until: string, reason: Restriction['reason']): Promise<void>;
  getRestriction(partyId: string): Promise<Restriction | undefined>;

  /** Stores a ceremony, replacing any live one for the same (kind, key), and drops ceremonies issued before `staleBefore`. */
  saveCeremony(c: Ceremony, staleBefore: string): Promise<void>;
  /** Hands the ceremony to exactly one caller: a second take, here or on another instance, finds nothing. Expiry is the caller's check. */
  takeCeremony(kind: CeremonyKind, key: string, at: string): Promise<Ceremony | undefined>;

  /**
   * Counts one call of the passkey ceremony routes for a source address in a fixed minute window (T-1229) and returns the count
   * including this call (1 for the first). One atomic upsert-increment, so concurrent hits, here or on another instance, each get
   * a distinct number. The address arrives only as its 32-byte blind index. A hit that opens the window (returns 1) also deletes
   * every row, any key, whose window started before `staleBefore`.
   *
   * With `via` (T-1412), Postgres runs the upsert on that client, so the hit commits or rolls back with the caller's transaction, and it
   * does not sweep (a sweep inside a caller's transaction would hold row locks on other keys' stale buckets until that caller commits;
   * the next hit that opens a window outside a transaction sweeps as before). In memory `via` is accepted and not used, and a hit with
   * `via` does not sweep either, so the two implementations agree.
   */
  hitAuthRate(addressIndex: Uint8Array, windowStart: string, staleBefore: string, via?: SqlClient): Promise<number>;

  /**
   * One step-up token per session; a new one replaces the old. Rows expired before `now` are dropped. With `via` (T-2189), Postgres writes on
   * that client, so the row commits or rolls back with the caller's transaction. In memory `via` is accepted and not used.
   */
  putStepUp(r: StepUpRecord, now: string, via?: SqlClient): Promise<void>;
  findStepUp(sessionId: string): Promise<StepUpRecord | undefined>;
  deleteStepUp(sessionId: string): Promise<void>;
  /**
   * Ends the step-ups of every session of the member but `sessionId` (T-1744). One that expired before `now` counts for nothing and is left
   * to the sweep of `putStepUp`, so the two do not normally meet on a row.
   */
  deleteOtherStepUps(partyId: string, sessionId: string, now: string): Promise<void>;

  /**
   * Links a member to an IdP subject (the ops.external_ref row, entity_type 'member') and stores the sealed token, if any,
   * in one transaction: both or neither (T-0694). Refuses a second link for the member and provider, and a subject that
   * already belongs to a member, without writing anything.
   */
  linkFederated(l: FederatedLinkInput): Promise<FederatedLinkResult>;
  /** The IdP subject the member is linked to, if any. */
  findFederatedSubject(partyId: string, provider: FederatedLinkProvider): Promise<string | undefined>;
  /** The sealed token, if one is stored. */
  findFederatedToken(partyId: string, provider: FederatedLinkProvider): Promise<Uint8Array | undefined>;
  /** Deletes only the token row; the link stays. True when a row was deleted. */
  deleteFederatedToken(partyId: string, provider: FederatedLinkProvider): Promise<boolean>;

  /**
   * Stores a started flow and answers when its state expires (`SOCIAL_STATE_TTL_MS` after `now`). Also removes the flows more than
   * `SOCIAL_FLOW_KEEP_MS` past their expiry (T-1914), but none that holds a token: `takeStaleFlowTokens` removes those.
   */
  saveSocialFlow(flow: SocialFlowInput, now: string): Promise<string>;
  /** Hands the unexpired flow of this state to exactly one caller; anything else answers undefined and changes nothing. */
  takeSocialState(state: string, now: string): Promise<SocialFlow | undefined>;
  /** Stores the code of a flow whose state was taken, good for `SOCIAL_CODE_TTL_MS`; false when the flow is gone, not taken or has a code. */
  saveSocialCode(flowId: string, code: SocialCodeInput, now: string): Promise<boolean>;
  /**
   * Takes an unexpired code once, for the matching device, mode, party and session and the right verifier, and removes the flow. A wrong
   * verifier from a matching caller is counted, and after `SOCIAL_MAX_WRONG_VERIFIERS` the code is dead; every other refusal changes
   * nothing. Inside `withTransaction` both the take and the count are undone with it, so call it outside one for them to stay.
   */
  takeSocialCode(claim: SocialCodeClaim, now: string): Promise<SocialCodeTaken | undefined>;
  /** Removes a flow that is finished with without an exchange (a refused or cancelled callback). */
  dropSocialFlow(flowId: string): Promise<void>;
  /**
   * Removes every flow of the member (their link flows; a sign-in flow names no member), so none can finish afterwards (T-1917), and
   * answers the tokens they held, which the caller revokes (T-1918).
   */
  dropSocialFlows(partyId: string): Promise<readonly FlowToken[]>;
  /** Removes up to `limit` flows that hold a token and whose code has expired, whoever's, each for exactly one caller, who revokes it (T-1918). */
  takeStaleFlowTokens(now: string, limit: number): Promise<readonly FlowToken[]>;

  /** Keeps a token for a new try, due `REVOCATION_WAITS_MS[0]` after `now`; one that is kept already stays as it is (T-2169). */
  keepRevocation(r: PendingRevocation, now: string): Promise<void>;
  /** Takes up to `limit` that are due, each for exactly one caller: counts the try and sets when the next one is due (T-2169). */
  takeDueRevocations(now: string, limit: number): Promise<readonly DueRevocation[]>;
  /** Removes a kept token, its revocation being finished with; true when there was one (T-2169). */
  dropRevocation(refreshTokenSealed: Uint8Array): Promise<boolean>;

  /** The member linked to this IdP subject, if any. */
  findSocialLink(provider: FederatedLinkProvider, subject: string): Promise<string | undefined>;
  /** The providers the member is linked to, `apple` before `google`. */
  listSocialLinks(partyId: string): Promise<readonly FederatedLinkProvider[]>;
  /**
   * Ends a link and deletes its stored token; true when it did. With `expectedToken` it ends only the link that still holds exactly that
   * sealed token (null: that holds none), so a caller ends the link it read.
   */
  endSocialLink(partyId: string, provider: FederatedLinkProvider, expectedToken?: Uint8Array | null): Promise<boolean>;

  /**
   * Runs `fn` with a repository whose every call is one transaction (T-1238): all of its writes commit together when `fn` returns,
   * and none of them when `fn` throws (the error is re-thrown). `sql` is the transaction's own client, for a write another feature
   * makes on it (the referral attribution); undefined where there is no SQL (in memory). The bound repository keeps the caller's
   * overrides (it derives from `this`), so a test that replaces one method still sees it inside.
   */
  withTransaction<T>(fn: (repo: IdentityRepository, sql: SqlClient | undefined) => Promise<T>): Promise<T>;
}

/** `endSession` inside its transaction, the account row locked: one decision for both repositories. */
export async function endSessionLocked(tx: IdentityRepository, sessionId: string, reason: string, at: string): Promise<void> {
  const ended = await tx.findSession(sessionId);
  if (!ended) return;
  const { partyId, deviceId } = ended;
  await tx.revokeSession(sessionId, reason, at);
  const live = (s: SessionFamily) => !s.revokedAt && Date.parse(s.refreshExpiresAt) > Date.parse(at);
  if ((await tx.listSessions(partyId)).some((s) => s.deviceId === deviceId && live(s))) return;
  await tx.dropPushToken(partyId, deviceId);
}

export class InMemoryIdentityRepository implements IdentityRepository {
  private readonly users = new Map<string, UserAccount>();
  private readonly otpStarts: (OtpRecord & { startId: string })[] = [];
  /** A shared box, not a field: a transaction's repository inherits from this one and must not fork the counter. */
  private readonly otpStartSeq = { n: 0 };
  private readonly otpSessions = new Map<string, OtpSession>();
  private readonly passkeys = new Map<string, StoredPasskey>();
  private readonly devices = new Map<string, Device>();
  private readonly sessions = new Map<string, SessionFamily>();
  private readonly restrictions = new Map<string, Restriction>();
  private readonly ceremonies = new Map<string, Ceremony & { consumed?: true }>();
  private readonly authRate = new Map<string, { windowStart: string; hits: number }>();
  private readonly stepUps = new Map<string, StepUpRecord>();
  private readonly federatedLinks = new Map<string, string>(); // `${partyId}|${provider}` -> subject
  private readonly federatedTokens = new Map<string, Uint8Array>();
  private readonly socialFlows = new Map<string, SocialFlowRow>();
  private readonly revocations = new Map<string, DueRevocation & { nextTryAt: string }>();
  /**
   * The undo log of the transaction this object is bound to (T-1238). Set only on the object `withTransaction` derives, so only writes
   * made through it are undone on failure; a write another caller makes meanwhile is not touched (unless it is to the same key).
   */
  private journal: (() => void)[] | undefined;

  private put<K, V>(m: Map<K, V>, k: K, v: V): void {
    if (this.journal) {
      const had = m.has(k);
      const prior = m.get(k);
      this.journal.push(() => void (had ? m.set(k, prior as V) : m.delete(k)));
    }
    m.set(k, v);
  }
  private del<K, V>(m: Map<K, V>, k: K): boolean {
    if (this.journal && m.has(k)) {
      const prior = m.get(k) as V;
      this.journal.push(() => void m.set(k, prior));
    }
    return m.delete(k);
  }

  async withTransaction<T>(fn: (repo: IdentityRepository, sql: SqlClient | undefined) => Promise<T>): Promise<T> {
    const bound = Object.create(this) as this;
    const journal: (() => void)[] = [];
    bound.journal = journal;
    try {
      const out = await fn(bound, undefined);
      // Nested in an outer transaction: what committed here is undone with the outer one.
      this.journal?.push(...journal);
      return out;
    } catch (e) {
      for (const undo of journal.reverse()) undo();
      throw e;
    } finally {
      bound.journal = undefined;
    }
  }

  async findUserByPhone(phone: string) {
    return [...this.users.values()].find((u) => u.phone === phone);
  }
  async lockUserByPhone(phone: string) {
    return this.findUserByPhone(phone);
  }
  async findUser(partyId: string) {
    return this.users.get(partyId);
  }
  async shareUser(partyId: string) {
    return this.findUser(partyId);
  }
  async findUsers(partyIds: readonly string[]) {
    const found = new Map<string, UserAccount>();
    for (const id of partyIds) {
      const u = this.users.get(id);
      if (u) found.set(id, u);
    }
    return found;
  }
  async createUser(user: UserAccount) {
    this.put(this.users, user.partyId, user);
    return user;
  }
  async setUserStatus(partyId: string, status: UserStatus) {
    const u = this.users.get(partyId);
    if (u) this.put(this.users, partyId, { ...u, status });
  }

  async setUserRoles(partyId: string, roles: readonly string[]) {
    const u = this.users.get(partyId);
    if (u) this.put(this.users, partyId, { ...u, roles: [...roles] });
  }

  async recordOtpStart(record: OtpRecord) {
    const entry = { ...record, startId: String(++this.otpStartSeq.n) };
    this.otpStarts.push(entry);
    this.journal?.push(() => void this.otpStarts.splice(this.otpStarts.indexOf(entry), 1));
    return entry.startId;
  }
  async removeOtpStart(startId: string) {
    const at = this.otpStarts.findIndex((r) => r.startId === startId);
    if (at >= 0) this.otpStarts.splice(at, 1);
  }
  async countOtpStarts(phone: string, since: string) {
    return this.otpStarts.filter((r) => r.phone === phone && r.startedAt >= since).length;
  }
  async saveOtpSession(session: OtpSession) {
    this.put(this.otpSessions, session.token, session);
  }
  async findOtpSession(token: string) {
    const s = this.otpSessions.get(token);
    return s && !s.consumedAt ? s : undefined;
  }
  async takeOtpSession(token: string) {
    const s = this.otpSessions.get(token);
    if (!s || s.consumedAt) return undefined;
    this.put(this.otpSessions, token, { ...s, consumedAt: new Date().toISOString() });
    return s;
  }

  async addPasskey(p: StoredPasskey) {
    if (this.passkeys.has(p.credentialId)) throw passkeyStored();
    this.put(this.passkeys, p.credentialId, p);
  }
  async listPasskeys(partyId: string) {
    return [...this.passkeys.values()].filter((p) => p.partyId === partyId);
  }
  async findPasskey(credentialId: string) {
    return this.passkeys.get(credentialId);
  }
  async updatePasskeyCounter(credentialId: string, counter: number, usedAt: string) {
    const p = this.passkeys.get(credentialId);
    if (!p || !(p.counter < counter || (p.counter === 0 && counter === 0))) return false;
    this.put(this.passkeys, credentialId, { ...p, counter, lastUsedAt: usedAt });
    return true;
  }
  async removePasskeys(partyId: string) {
    for (const [id, p] of this.passkeys) if (p.partyId === partyId) this.del(this.passkeys, id);
  }
  async removePasskey(partyId: string, hint: string) {
    const removal = judgePasskeyRemoval([...this.passkeys.values()].filter((p) => p.partyId === partyId), hint);
    if (removal.outcome === 'removed') this.del(this.passkeys, removal.passkey.credentialId);
    return removal;
  }

  async upsertDevice(d: Device) {
    const key = `${d.partyId}|${d.deviceId}`;
    const prior = this.devices.get(key);
    this.put(this.devices, key, prior ? { ...prior, lastSeenAt: d.lastSeenAt, ...(d.pushToken ? { pushToken: d.pushToken } : {}) } : d);
    return { isNew: !prior };
  }
  async listDevices(partyId: string) {
    return [...this.devices.values()].filter((d) => d.partyId === partyId);
  }
  async setPushToken(partyId: string, deviceId: string, token: string | null) {
    const own = this.devices.get(`${partyId}|${deviceId}`);
    if (!own) return false;
    const without = (d: Device): Device => ({ partyId: d.partyId, deviceId: d.deviceId, firstSeenAt: d.firstSeenAt, lastSeenAt: d.lastSeenAt });
    this.put(this.devices, `${partyId}|${deviceId}`, token === null ? without(own) : { ...without(own), pushToken: token });
    for (const [key, d] of [...this.devices]) if (d.deviceId === deviceId && d.partyId !== partyId && d.pushToken) this.put(this.devices, key, without(d));
    return true;
  }
  async clearPushTokenIf(partyId: string, deviceId: string, token: string) {
    const own = this.devices.get(`${partyId}|${deviceId}`);
    if (!own || own.pushToken !== token) return false;
    this.put(this.devices, `${partyId}|${deviceId}`, { partyId: own.partyId, deviceId: own.deviceId, firstSeenAt: own.firstSeenAt, lastSeenAt: own.lastSeenAt });
    return true;
  }

  async dropPushToken(partyId: string, deviceId: string) {
    const own = this.devices.get(`${partyId}|${deviceId}`);
    if (own?.pushToken) this.put(this.devices, `${partyId}|${deviceId}`, { partyId: own.partyId, deviceId: own.deviceId, firstSeenAt: own.firstSeenAt, lastSeenAt: own.lastSeenAt });
  }
  async takePushToken(partyId: string, deviceId: string) {
    const token = this.devices.get(`${partyId}|${deviceId}`)?.pushToken;
    await this.dropPushToken(partyId, deviceId);
    return token;
  }

  async createSession(s: SessionFamily) {
    this.put(this.sessions, s.sessionId, s);
  }
  async findSession(sessionId: string) {
    return this.sessions.get(sessionId);
  }
  async findSessionByRefreshHash(hash: string) {
    for (const s of this.sessions.values()) {
      if (s.currentRefreshHash === hash) return { session: s, isCurrent: true };
      if (s.rotatedHashes.includes(hash)) return { session: s, isCurrent: false };
    }
    return undefined;
  }
  async rotateSession(sessionId: string, newHash: string, previousHash: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.revokedAt || s.currentRefreshHash !== previousHash) return false;
    this.put(this.sessions, sessionId, { ...s, currentRefreshHash: newHash, rotatedHashes: [...s.rotatedHashes, previousHash] });
    return true;
  }
  async revokeSession(sessionId: string, reason: string, at: string) {
    const s = this.sessions.get(sessionId);
    if (s && !s.revokedAt) this.put(this.sessions, sessionId, { ...s, revokedAt: at, revokedReason: reason });
  }
  async endSession(sessionId: string, reason: string, at: string) {
    await this.withTransaction((tx) => endSessionLocked(tx, sessionId, reason, at));
  }
  async listSessions(partyId: string) {
    return [...this.sessions.values()].filter((s) => s.partyId === partyId);
  }

  async setRestriction(partyId: string, until: string, reason: Restriction['reason']) {
    this.put(this.restrictions, partyId, { partyId, until, reason, createdAt: new Date().toISOString() });
  }
  async getRestriction(partyId: string) {
    return this.restrictions.get(partyId);
  }

  async saveCeremony(c: Ceremony, staleBefore: string) {
    for (const [k, v] of this.ceremonies) if (v.issuedAt < staleBefore) this.del(this.ceremonies, k);
    this.put(this.ceremonies, `${c.kind}|${c.key}`, c);
  }
  async takeCeremony(kind: CeremonyKind, key: string) {
    const k = `${kind}|${key}`;
    const c = this.ceremonies.get(k);
    if (!c || c.consumed) return undefined;
    this.put(this.ceremonies, k, { ...c, consumed: true });
    return c;
  }

  async hitAuthRate(addressIndex: Uint8Array, windowStart: string, staleBefore: string, via?: SqlClient) {
    const k = `${Buffer.from(addressIndex).toString('hex')}|${windowStart}`;
    const hits = (this.authRate.get(k)?.hits ?? 0) + 1;
    this.put(this.authRate, k, { windowStart, hits });
    if (hits === 1 && via === undefined) for (const [key, v] of this.authRate) if (v.windowStart < staleBefore) this.del(this.authRate, key);
    return hits;
  }

  async putStepUp(r: StepUpRecord, now: string, _via?: SqlClient) {
    for (const [k, v] of this.stepUps) if (v.expiresAt < now) this.del(this.stepUps, k);
    this.put(this.stepUps, r.sessionId, r);
  }
  async findStepUp(sessionId: string) {
    return this.stepUps.get(sessionId);
  }
  async deleteStepUp(sessionId: string) {
    this.del(this.stepUps, sessionId);
  }
  async deleteOtherStepUps(partyId: string, sessionId: string, now: string) {
    for (const [id, r] of this.stepUps) if (id !== sessionId && r.expiresAt >= now && this.sessions.get(id)?.partyId === partyId) this.del(this.stepUps, id);
  }

  async linkFederated(l: FederatedLinkInput): Promise<FederatedLinkResult> {
    const key = `${l.partyId}|${l.provider}`;
    if (this.federatedLinks.has(key)) return 'member_already_linked';
    for (const [k, subject] of this.federatedLinks) if (k.endsWith(`|${l.provider}`) && subject === l.subject) return 'subject_taken';
    this.put(this.federatedLinks, key, l.subject);
    if (l.refreshTokenSealed) this.put(this.federatedTokens, key, Uint8Array.from(l.refreshTokenSealed));
    return 'linked';
  }
  async findFederatedSubject(partyId: string, provider: FederatedLinkProvider) {
    return this.federatedLinks.get(`${partyId}|${provider}`);
  }
  async findFederatedToken(partyId: string, provider: FederatedLinkProvider) {
    return this.federatedTokens.get(`${partyId}|${provider}`);
  }
  async deleteFederatedToken(partyId: string, provider: FederatedLinkProvider) {
    return this.del(this.federatedTokens, `${partyId}|${provider}`);
  }

  async saveSocialFlow(flow: SocialFlowInput, now: string) {
    const cutoff = Date.parse(now) - SOCIAL_FLOW_KEEP_MS;
    for (const [id, row] of this.socialFlows) if (Date.parse(row.flow.expiresAt) < cutoff && !row.code?.refreshTokenSealed) this.del(this.socialFlows, id);
    const { state, ...rest } = flow;
    const expiresAt = new Date(Date.parse(now) + SOCIAL_STATE_TTL_MS).toISOString();
    this.put(this.socialFlows, flow.flowId, { flow: { ...rest, expiresAt }, stateHash: sha256Url(state), stateTaken: false, wrong: 0 });
    return expiresAt;
  }
  async takeSocialState(state: string, now: string) {
    const hash = sha256Url(state);
    for (const [id, row] of this.socialFlows) {
      if (row.stateHash !== hash || row.stateTaken || row.flow.expiresAt <= now) continue;
      this.put(this.socialFlows, id, { ...row, stateTaken: true });
      return { ...row.flow };
    }
    return undefined;
  }
  async saveSocialCode(flowId: string, code: SocialCodeInput, now: string) {
    const row = this.socialFlows.get(flowId);
    if (!row || !row.stateTaken || row.code) return false;
    const keepsToken = row.flow.mode === 'link' && row.flow.provider === 'apple';
    this.put(this.socialFlows, flowId, {
      ...row,
      code: {
        hash: sha256Url(code.code),
        expiresAt: new Date(Date.parse(now) + SOCIAL_CODE_TTL_MS).toISOString(),
        subject: code.subject,
        ...(keepsToken && code.refreshTokenSealed ? { refreshTokenSealed: Uint8Array.from(code.refreshTokenSealed) } : {}),
      },
    });
    return true;
  }
  async takeSocialCode(claim: SocialCodeClaim, now: string) {
    const hash = sha256Url(claim.code);
    for (const [id, row] of this.socialFlows) {
      const { flow, code } = row;
      if (!code || code.hash !== hash || code.expiresAt <= now || row.wrong >= SOCIAL_MAX_WRONG_VERIFIERS) continue;
      if (flow.deviceId !== claim.deviceId || flow.mode !== claim.mode || flow.partyId !== claim.partyId || flow.sessionId !== claim.sessionId) continue;
      if (flow.challenge !== sha256Url(claim.verifier)) {
        this.put(this.socialFlows, id, { ...row, wrong: row.wrong + 1 });
        return undefined;
      }
      this.del(this.socialFlows, id);
      return { flowId: id, provider: flow.provider, subject: code.subject, ...(code.refreshTokenSealed ? { refreshTokenSealed: code.refreshTokenSealed } : {}) };
    }
    return undefined;
  }
  async dropSocialFlow(flowId: string) {
    this.del(this.socialFlows, flowId);
  }
  async dropSocialFlows(partyId: string) {
    return this.removeFlows([...this.socialFlows.values()].filter((row) => row.flow.partyId === partyId));
  }
  async takeStaleFlowTokens(now: string, limit: number) {
    return this.removeFlows([...this.socialFlows.values()].filter((row) => row.code?.refreshTokenSealed && row.code.expiresAt <= now).slice(0, limit));
  }
  async keepRevocation({ partyId, refreshTokenSealed, origin }: PendingRevocation, now: string) {
    const key = revocationKey(refreshTokenSealed);
    if (!this.revocations.has(key)) this.put(this.revocations, key, { partyId, origin, refreshTokenSealed: Uint8Array.from(refreshTokenSealed), tries: 0, nextTryAt: nextRevocationTry(now, 0) });
  }
  async takeDueRevocations(now: string, limit: number) {
    const due = [...this.revocations].filter(([, r]) => r.nextTryAt <= now).sort(([, a], [, b]) => a.nextTryAt.localeCompare(b.nextTryAt)).slice(0, limit);
    return due.map(([key, { nextTryAt: _, ...row }]) => {
      const taken = { ...row, tries: row.tries + 1 };
      this.put(this.revocations, key, { ...taken, nextTryAt: nextRevocationTry(now, taken.tries) });
      return taken;
    });
  }
  async dropRevocation(refreshTokenSealed: Uint8Array) {
    return this.del(this.revocations, revocationKey(refreshTokenSealed));
  }
  private removeFlows(rows: readonly SocialFlowRow[]): FlowToken[] {
    for (const row of rows) this.del(this.socialFlows, row.flow.flowId);
    return rows.flatMap((row) => (row.flow.partyId && row.code?.refreshTokenSealed ? [{ partyId: row.flow.partyId, refreshTokenSealed: row.code.refreshTokenSealed }] : []));
  }

  async findSocialLink(provider: FederatedLinkProvider, subject: string) {
    for (const [k, s] of this.federatedLinks) if (s === subject && k.endsWith(`|${provider}`)) return k.slice(0, -(provider.length + 1));
    return undefined;
  }
  async listSocialLinks(partyId: string) {
    return (['apple', 'google'] as const).filter((p) => this.federatedLinks.has(`${partyId}|${p}`));
  }
  async endSocialLink(partyId: string, provider: FederatedLinkProvider, expectedToken?: Uint8Array | null) {
    const key = `${partyId}|${provider}`;
    if (!this.federatedLinks.has(key)) return false;
    if (expectedToken !== undefined) {
      const stored = this.federatedTokens.get(key);
      if (expectedToken === null ? stored !== undefined : stored === undefined || !Buffer.from(stored).equals(expectedToken)) return false;
    }
    this.del(this.federatedTokens, key);
    return this.del(this.federatedLinks, key);
  }
}

interface SocialFlowRow {
  flow: SocialFlow;
  stateHash: string;
  stateTaken: boolean;
  wrong: number;
  code?: { hash: string; expiresAt: string; subject: string; refreshTokenSealed?: Uint8Array };
}
