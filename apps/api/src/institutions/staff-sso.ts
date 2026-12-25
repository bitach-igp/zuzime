// Institution staff SSO (T-0792, REQ-AUTH-008), dark behind `auth.orgSso` and inert without an `org-idp` binding and `orgIdp.consoleUrl`.
// Four steps: a start (sign-in for a linked identity, or the one-time link of a signed-in staff member), the IdP's callback (302 to ONE
// fixed console URL), and an exchange of a one-time code for the normal token pair. All state lives in `ops.workflow_marker` (no migration; the rows
// are purged 70 minutes after they are written by the worker's `sso-marker-purge`, T-1125, `purgeSsoMarkers`):
//  - sso_state: SHA-256 of a 256-bit state in `claim`; value = institution, mode, party, session, invite id, device, challenge, cookie hash, expiry.
//  - sso_state_used: write-once, claimed AFTER the cookie and expiry checks and BEFORE the IdP call: one winner, and a holder of a leaked
//    state with no cookie cannot burn it (the IdP is then called with a decoy state, so it cannot burn the IdP's copy either).
//  - sso_code: SHA-256 of the exchange code; sso_code_attempt (wrong verifiers, cap 5, only for codes that exist); sso_code_used and
//    sso_code_released (a failed device write or token issue releases the claim, so the retry takes the next generation; a crash mid-issue kills the code).
// - The browser binding is a per-state `__Host-` cookie (HttpOnly, Secure, SameSite=Lax), so flows in one browser do not clash.
// - The institution comes only from the stored state; the IdP's email, name and groups are never read. A link is made only for a party who
//   proved control at start (a fresh step-up as active staff, or a valid pending invite, which is consumed here, after the IdP identity is
//   verified), never by email match. Sign-in needs a live link to an ACTIVE staff row; the token carries the user's own stored roles.
// - The invite path (T-1122): the IdP subject is shape-checked first, then accept and link run as ONE transaction (a failure of either leaves the
//   invite unconsumed, no staff row, no acceptance, no audit row); the token role and a finance/admin grant settle right after the commit.
//   If that settle fails the staff row and link stay without the role (T-1128): the exchange reconciles the role from the staff row at the next sign-in.
// - Lock order (T-1131, T-2110): the link transaction takes the (institution, subject) and party advisory locks first, then the account row (shared),
//   the starting session's row (shared), the staff rows and, through the audit rows, the audit chain lock, so two completions for one subject or
//   one party queue instead of deadlocking. Only 23505 and 23503 are the refusal.
// - A link is made only by what it began with (T-2110): behind those locks the account is not closed and carries no recovery hold, the starting
//   session is live and is that account's, neither the account nor the IdP subject has a live link, and no link of this person at this
//   institution has ended since the start. A one-time code names its link and is redeemed only while that same link is live.
// - Every refusal is the same 302 `#error=refused` (an IdP outage `#error=unavailable`) padded to one latency floor, with the same reads.
//   The one write of a refusal after the claim is the consumed state. Reasons go to the closed metric `staff.sso_refused` only.
// - The public start, the callback and the exchange count by source address and never by institution (T-2154): past the limit they answer
//   429 before anything is written or asked of the IdP. A request with no public address is not counted (auth/rate-limit.ts).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainError, guarded, isUuidShape, uuidv7, type Metrics } from '@zuz/domain';
import { OrgIdPError, type OrgIdPPort } from '@zuz/ports';
import type { AuthEventSink } from '../auth/auth-events.ts';
import { recordSignIn } from '../auth/passkeys.ts';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { TokenPair, TokenService } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { clientIp, rateBucketOf } from '../client-ip.ts';
import { isPgError, type Database, type SqlClient } from '../db.ts';
import { ok, requirePrincipal, route, type Handler, type HttpRequest } from '../http.ts';
import { getMarker, getMarkers, putMarker } from '../ops/workflow-marker.ts';
import { ORG_SSO_FLAG } from './staff-deprovision.ts';
import { isValidSubject, isWellFormed, linkLockKey, type StaffIdpLinks } from './staff-idp-link.ts';
import type { InstitutionTeam } from './team.ts';

export const SIGN_IN_TTL_MS = 10 * 60_000;
export const LINK_TTL_MS = 5 * 60_000;
export const CODE_TTL_MS = 60_000;
export const MAX_VERIFIER_ATTEMPTS = 5;
export const LINK_STARTS_PER_WINDOW = 5;
const LINK_WINDOW_MS = 10 * 60_000;
/** Per source address in one window (T-2154): public starts in one bucket, callbacks and exchanges together in another. */
export const SSO_RATE_WINDOW_MS = 5 * 60_000;
export const SSO_STARTS_PER_WINDOW = 20;
export const SSO_RETURNS_PER_WINDOW = 60;
const START_BUCKET = 'identity.auth_rate_bucket.sso_start';
const RETURN_BUCKET = 'identity.auth_rate_bucket.sso_return';
const MAX_GENERATIONS = 5;
const ZERO = '00000000-0000-0000-0000-000000000000';
/** The closed reasons of `staff.sso_refused`; the caller never sees one. */
export const SSO_REFUSAL_REASONS = ['state_invalid', 'state_unbound', 'state_expired', 'state_replayed', 'idp_refused', 'idp_unavailable', 'org_mismatch', 'not_linked', 'link_refused', 'internal', 'exchange_unknown', 'exchange_expired', 'exchange_verifier', 'exchange_exhausted', 'exchange_stale', 'sso_start_capacity'] as const;
export type SsoRefusalReason = (typeof SSO_REFUSAL_REASONS)[number];

const hex = (s: string): string => createHash('sha256').update(s).digest('hex');
const rand = (): string => randomBytes(32).toString('base64url');
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;
const STATE = /^[A-Za-z0-9_-]{43,128}$/;
const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
const refused = (): DomainError => new DomainError('UNAUTHENTICATED', 'Sign-in refused');
const cookieName = (state: string): string => `__Host-sso-${hex(state).slice(0, 24)}`;
const cookie = (name: string, value: string, maxAge: number): string => `${name}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
const equal = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export { linkLockKey };
/**
 * The link completion's own locks (T-1131), taken first in its transaction: one for (institution, subject), one for the party, in ascending key
 * order so two completions can never take them crosswise (even on a hash collision). Held to commit or rollback.
 */
export async function lockLinkKeys(tx: SqlClient, inst: string, subject: string, party: string): Promise<void> {
  const keys = [...new Set([linkLockKey('subject', inst, subject), linkLockKey('party', party)])].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  for (const k of keys) await tx.query('select pg_advisory_xact_lock($1::bigint)', [k]);
}

interface StateRec {
  inst: string;
  mode: 'sign_in' | 'link';
  party?: string;
  session?: string;
  invite?: string;
  /** Link mode: how many links of this person at this institution had ended when the start was made. */
  ended?: number;
  device: string;
  challenge: string;
  bind: string;
  exp: number;
}
interface CodeRec {
  party: string;
  /** The id of the link the code was made for. */
  link?: string;
  inst: string;
  device: string;
  challenge: string;
  exp: number;
}
export interface SsoStart {
  url: string;
  state: string;
  expiresAt: string;
}

export interface StaffSsoDeps {
  db: Database;
  flags: FeatureFlags;
  identity: Pick<IdentityRepository, 'findSession' | 'findUser' | 'listDevices' | 'upsertDevice' | 'getRestriction' | 'withTransaction'>;
  /** The same durable sink the passkey and social sign-ins emit `new_device_sign_in` to (`PasskeyService.events`, T-1127). */
  events: AuthEventSink;
  tokens: Pick<TokenService, 'issue'>;
  links: Pick<StaffIdpLinks, 'find' | 'link'>;
  team: Pick<InstitutionTeam, 'acceptById' | 'healRole'>;
  port: () => OrgIdPPort;
  /** An `org-idp` binding exists and the console and callback URLs are configured: otherwise every operation answers FEATURE_OFF. */
  configured: () => boolean;
  /** Institutions with a per-organisation record (the same records the adapter holds). */
  orgs: Readonly<Record<string, unknown>>;
  consoleUrl: string;
  callbackUrl: string;
  metrics: Metrics;
  /** Where the one line for a swallowed internal error goes (T-1125); the process log (`console.warn`) when unset. */
  log?: (line: string) => void;
  /** The callback never answers faster than this, so a refusal before the IdP call costs the same as one after it. */
  floorMs?: number;
  sleep?: (ms: number) => Promise<void>;
  hr?: () => number;
}

export class StaffSso {
  private readonly d: StaffSsoDeps;
  private readonly metrics: Metrics;
  constructor(deps: StaffSsoDeps) {
    this.d = deps;
    this.metrics = guarded(deps.metrics);
  }

  /** The flag and the configuration; a flag service that throws is off. Every operation starts here, and the callback and exchange again. */
  async requireOn(): Promise<void> {
    const on = await (async () => this.d.configured() && (await this.d.flags.isOn(ORG_SSO_FLAG)))().catch(() => false);
    if (!on) throw new DomainError('FEATURE_OFF', 'Staff sign-in through an institution IdP is not available');
  }

  private institution(id: string): string {
    const inst = isUuidShape(id) ? id.toLowerCase() : '';
    if (!inst || !Object.hasOwn(this.d.orgs, inst)) throw new DomainError('FEATURE_OFF', 'Staff sign-in through an institution IdP is not available');
    return inst;
  }

  /** Sign-in start (public): the institution must have an SSO record (one FEATURE_OFF answer for all else). Counted by address in the handler. */
  async startSignIn(institutionId: string, b: { deviceId: string; challenge: string }, now: Date): Promise<{ body: SsoStart; setCookie: string }> {
    return this.begin(this.institution(institutionId), { mode: 'sign_in', device: b.deviceId, challenge: b.challenge }, SIGN_IN_TTL_MS, now);
  }

  /** Link start: the caller proved a fresh step-up (the handler); membership comes first, and only a member learns anything else. */
  async startLink(p: { partyId: string; sessionId: string; deviceId: string }, institutionId: string, b: { deviceId?: string; challenge: string; inviteToken?: string }, now: Date): Promise<{ body: SsoStart; setCookie: string }> {
    const inst = isUuidShape(institutionId) ? institutionId.toLowerCase() : ZERO;
    const staff = await this.activeStaff(inst, p.partyId);
    const invite = staff || !b.inviteToken ? undefined : await this.pendingInvite('i.token_hash = $1', hex(b.inviteToken), inst, now);
    if (!staff && !invite) throw new DomainError('NOT_FOUND', 'Institution not found');
    this.institution(inst);
    const hold = await this.d.identity.getRestriction(p.partyId);
    assertNotRestricted(hold ? { restrictedUntil: hold.until } : {}, 'sign_in_method', now);
    // Counted before the live link is read: a link that ends from here on refuses this start's completion.
    const ended = await this.endedLinks(this.d.db, p.partyId, inst);
    if ((await this.d.db.query('select 1 from org.staff_idp_link where party_id = $1 and unlinked_at is null', [p.partyId])).rowCount) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This account is already linked to an IdP identity');
    await this.countStart(p.partyId, now);
    return this.begin(inst, { mode: 'link', device: b.deviceId ?? p.deviceId, challenge: b.challenge, party: p.partyId, session: p.sessionId, ended, ...(invite ? { invite } : {}) }, LINK_TTL_MS, now);
  }

  private async begin(inst: string, s: Pick<StateRec, 'mode' | 'device' | 'challenge' | 'party' | 'session' | 'invite' | 'ended'>, ttl: number, now: Date): Promise<{ body: SsoStart; setCookie: string }> {
    const state = rand();
    const binding = rand();
    let url: string;
    try {
      // A link start asks the IdP to authenticate the person again (T-1141, option A of T-1126): without it an IdP session the attacker fixated into the
      // victim's browser would link the attacker's subject. A sign-in start never does (it would re-prompt every login). Honoured only where the IdP does.
      const reauth = s.mode === 'link' ? ({ prompt: 'login', maxAge: 0 } as const) : {};
      url = (await this.d.port().startSso(inst, { state, redirectUri: this.d.callbackUrl, ...reauth })).url;
    } catch (e) {
      if (e instanceof OrgIdPError && e.code === 'UNKNOWN_ORG') throw new DomainError('FEATURE_OFF', 'Staff sign-in through an institution IdP is not available');
      if (e instanceof OrgIdPError && e.code === 'START_CAPACITY') {
        // T-1133: the institution holds its cap of logins in flight. The caller gets the outage answer; only the metric tells them apart.
        this.metrics.put({ 'staff.sso_refused': 1 }, { reason: 'sso_start_capacity' });
        throw new DomainError('PROVIDER_UNAVAILABLE', 'The institution sign-in is unavailable; try again');
      }
      if (e instanceof OrgIdPError && e.code === 'PROVIDER_UNAVAILABLE') throw new DomainError('PROVIDER_UNAVAILABLE', 'The institution sign-in is unavailable; try again');
      throw e;
    }
    const exp = now.getTime() + ttl;
    const rec: StateRec = { ...s, inst, bind: hex(binding), exp };
    if (!(await putMarker(this.d.db, { kind: 'sso_state', subjectId: uuidv7(now), value: JSON.stringify(rec), claim: hex(state) }))) throw new Error('sso state collision');
    return { body: { url, state, expiresAt: new Date(exp).toISOString() }, setCookie: cookie(cookieName(state), binding, ttl / 1000) };
  }

  /** The callback's whole answer: a fragment for the fixed console URL and the cookie to clear. Never throws once the flag is on. */
  async callback(q: { code?: string | undefined; state?: string | undefined; error?: string | undefined }, cookieHeader: string | undefined, now: Date): Promise<{ location: string; clear: string }> {
    await this.requireOn();
    const hr = this.d.hr ?? (() => performance.now());
    const t0 = hr();
    let reason: SsoRefusalReason | undefined;
    let fragment: string;
    const seen: { inst?: string } = {};
    try {
      const r = await this.callbackInner(q, cookieHeader, now, seen);
      fragment = r.fragment;
      reason = r.reason;
    } catch (e) {
      fragment = 'error=unavailable';
      reason = 'internal';
      this.logInternal(e, seen.inst);
    }
    if (reason) this.metrics.put({ 'staff.sso_refused': 1 }, { reason });
    const wait = (this.d.floorMs ?? 400) - (hr() - t0);
    if (wait > 0) await (this.d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(wait);
    return { location: `${this.d.consoleUrl}#${fragment}`, clear: cookie(cookieName(q.state ?? ''), '', 0) };
  }

  /**
   * One structured line for an error the callback swallowed (T-1125): the error's class and the stored state's institution id, nothing
   * else. Never the message (a driver message can carry a value), the stack, a subject, an email, a code, a state, a cookie or an IdP claim.
   * A logger that throws must not change the answer, so it is guarded.
   */
  private logInternal(e: unknown, inst: string | undefined): void {
    try {
      const errorClass = e instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.constructor.name) ? e.constructor.name : 'unknown';
      const line = JSON.stringify({ level: 'warn', event: 'staff.sso_callback_internal', errorClass, ...(inst ? { institutionId: inst } : {}) });
      (this.d.log ?? ((l: string) => console.warn(l)))(line);
    } catch {
      /* the log is best effort */
    }
  }

  /**
   * One metric (no dimensions) and one structured line for a staff SSO link written or an invite accepted through SSO. The line holds the event kind
   * and the institution id and nothing else: no party, subject, email, state, code or cookie. Both sinks are best effort and never change the answer.
   */
  private alarm(kind: 'staff.sso_link_written' | 'staff.sso_invite_accepted', inst: string): void {
    this.metrics.put({ [kind]: 1 });
    try {
      (this.d.log ?? ((l: string) => console.warn(l)))(JSON.stringify({ level: 'info', event: kind, institutionId: inst }));
    } catch {
      /* the log is best effort */
    }
  }

  private async callbackInner(q: { code?: string | undefined; state?: string | undefined; error?: string | undefined }, cookieHeader: string | undefined, now: Date, seen: { inst?: string }): Promise<{ fragment: string; reason?: SsoRefusalReason }> {
    const state = typeof q.state === 'string' && STATE.test(q.state) ? q.state : undefined;
    const code = typeof q.code === 'string' && q.code.length > 0 && q.code.length <= 2048 ? q.code : undefined;
    const row = (await this.d.db.query<{ subject_id: string; value: string }>("select subject_id, value from ops.workflow_marker where kind = 'sso_state' and claim = $1", [hex(state ?? '')])).rows[0];
    const rec = row ? (JSON.parse(row.value) as StateRec) : undefined;
    if (rec && typeof rec.inst === 'string') seen.inst = rec.inst;
    const name = cookieName(q.state ?? '');
    const sent = (cookieHeader ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
    // Constant work whether or not a cookie, a state or a binding exists: the compare always runs.
    const bound = equal(hex(sent ?? ''), rec?.bind ?? hex('')) && sent !== undefined && rec !== undefined;
    const live = rec !== undefined && now.getTime() < rec.exp;
    const usable = state !== undefined && code !== undefined && !q.error;
    let reason: SsoRefusalReason | undefined = !rec || !usable ? 'state_invalid' : !bound ? 'state_unbound' : !live ? 'state_expired' : undefined;
    let claimed = false;
    if (!reason && row) {
      claimed = await putMarker(this.d.db, { kind: 'sso_state_used', subjectId: row.subject_id, value: 'used' });
      if (!claimed) reason = 'state_replayed';
    } else await getMarker(this.d.db, 'sso_state_used', row?.subject_id ?? ZERO);
    // The IdP is called whatever the state was (one latency class); only a claimed state reaches it with the real state and code.
    let identity: Awaited<ReturnType<OrgIdPPort['handleCallback']>> | undefined;
    let outage = false;
    try {
      identity = await this.d.port().handleCallback({ code: claimed ? code! : rand(), state: claimed ? state! : rand() });
    } catch (e) {
      outage = e instanceof OrgIdPError && e.code === 'PROVIDER_UNAVAILABLE';
    }
    if (!claimed) identity = undefined;
    const inst = rec?.inst ?? ZERO;
    const orgOk = !!rec && !!identity && identity.orgId === inst && Object.hasOwn(this.d.orgs, inst);
    const linked = await this.d.links.find(inst, orgOk && isValidSubject(identity!.subject) ? identity!.subject : '');
    const staff = await this.activeStaff(inst, (rec?.mode === 'link' ? rec.party : linked) ?? ZERO);
    if (reason || !rec) return { fragment: 'error=refused', reason: reason ?? 'state_invalid' };
    if (outage) return { fragment: 'error=unavailable', reason: 'idp_unavailable' };
    if (!identity) return { fragment: 'error=refused', reason: 'idp_refused' };
    if (!orgOk) return { fragment: 'error=refused', reason: 'org_mismatch' };
    const made = rec.mode === 'sign_in' ? (staff && linked ? await this.signInLink(inst, identity.subject, linked) : undefined) : await this.completeLink(rec, identity.subject, linked, staff, now);
    if (!made) return { fragment: 'error=refused', reason: rec.mode === 'sign_in' ? 'not_linked' : 'link_refused' };
    const exchange = rand();
    const body: CodeRec = { ...made, inst, device: rec.device, challenge: rec.challenge, exp: now.getTime() + CODE_TTL_MS };
    if (!(await putMarker(this.d.db, { kind: 'sso_code', subjectId: uuidv7(now), value: JSON.stringify(body), claim: hex(exchange) }))) throw new Error('sso code collision');
    return { fragment: `code=${exchange}` };
  }

  /** The live link of this subject to this party: what a sign-in's code names. */
  private async signInLink(inst: string, subject: string, party: string): Promise<{ party: string; link: string } | undefined> {
    const r = await this.d.db.query<{ id: string }>('select id from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and party_id = $3 and unlinked_at is null', [inst, subject, party]);
    return r.rows[0] && { party, link: r.rows[0].id };
  }

  private async endedLinks(db: SqlClient, party: string, inst: string): Promise<number> {
    const r = await db.query<{ n: number }>('select count(*)::int as n from org.staff_idp_link where party_id = $1 and institution_id = $2 and unlinked_at is not null', [party, inst]);
    return r.rows[0]!.n;
  }

  /**
   * Read in the link's own transaction, behind the account row it shares (T-2110): a closure, a sign-out, a recovery, a directory removal and
   * the session end of an unlink take that row, so each commits either before these reads or after the link. The hold is the stored one.
   */
  private async mayLink(repo: IdentityRepository, tx: SqlClient, rec: StateRec, subject: string, now: Date): Promise<boolean> {
    const party = rec.party!;
    const user = await repo.shareUser(party);
    if (!user || user.status === 'closed') return false;
    // Shared too: what ends one session without the account row waits for the link.
    await tx.query('select 1 from identity.session where session_id = $1 for share', [rec.session]);
    const session = await repo.findSession(rec.session!);
    if (!session || session.revokedAt || session.partyId !== party) return false;
    const hold = await repo.getRestriction(party);
    if (hold && Date.parse(hold.until) > now.getTime()) return false;
    // The subject's link too, another person's included: refused here, the completion never holds the audit chain while it waits on that row.
    if ((await tx.query('select 1 from org.staff_idp_link where (party_id = $1 or (institution_id = $2 and idp_subject = $3)) and unlinked_at is null', [party, rec.inst, subject])).rowCount) return false;
    return (await this.endedLinks(tx, party, rec.inst)) === rec.ended;
  }

  /** Link completion: the starting session is alive, the party is still staff (or the invite is consumed now), nothing is linked yet. */
  private async completeLink(rec: StateRec, subject: string, linked: string | undefined, staff: boolean, now: Date): Promise<{ party: string; link: string } | undefined> {
    const party = rec.party!;
    const session = await this.d.identity.findSession(rec.session!);
    const user = await this.d.identity.findUser(party);
    if (!session || session.revokedAt || session.partyId !== party || !user || user.status === 'closed' || linked) return undefined;
    if ((await this.d.db.query('select 1 from org.staff_idp_link where party_id = $1 and unlinked_at is null', [party])).rowCount) return undefined;
    // The subject's shape is checked before anything is written (the link store's own rule), so a subject that could never link neither
    // answers differently nor burns an invite: the same refusal as every other cause.
    if (!isValidSubject(subject)) return undefined;
    if (!staff && (!rec.invite || !(await this.pendingInvite('i.id = $1', rec.invite, rec.inst, now)))) return undefined;
    // Accept and link are ONE transaction (T-1122): a failure of either leaves the invite unconsumed, no staff row, no acceptance, no audit row.
    let settle: (() => Promise<unknown>) | undefined;
    let link: string | undefined;
    try {
      link = await this.d.identity.withTransaction((repo, sql) => {
        const write = async (raw: SqlClient): Promise<string | undefined> => {
          const tx = inTx(raw);
          // One lock order for every link completion (T-1131): the subject's and the party's link locks FIRST, before any row is written and
          // before the audit chain lock (which the accept's grant row or the link's own audit row takes). Two completions that could collide on a
          // link row (same subject, or same party) now queue here holding nothing, so none can hold the audit lock while waiting on the other's row.
          await lockLinkKeys(raw, rec.inst, subject, party);
          if (!(await this.mayLink(repo, raw, rec, subject, now))) return undefined;
          if (!staff) settle = (await this.d.team.acceptById(rec.invite!, party, now, tx)).settle;
          return (await this.d.links.link(rec.inst, subject, party, { actorId: party, actorRole: 'org_staff' }, now, tx)).id;
        };
        // The identity store's transaction holds the account row; in memory it has no client, and the link's statements get their own.
        return sql ? write(sql) : this.d.db.transaction(write);
      });
    } catch (e) {
      // A refusal the caller could provoke (a taken subject, a party or invite that moved) is the uniform one: of the integrity class only a
      // unique (23505) or foreign-key (23503) violation (T-1131). Anything else, a not-null or check violation (a bug, not a race), a dropped
      // connection, a deadlock or a serialization failure, is an internal error: `unavailable` for every caller alike, and logged.
      if (e instanceof DomainError && (e.code === 'IDEMPOTENCY_CONFLICT' || e.code === 'NOT_FOUND' || e.code === 'VALIDATION_FAILED')) return undefined;
      if (isPgError(e, '23505') || isPgError(e, '23503')) return undefined;
      throw e;
    }
    if (!link) return undefined;
    // The alarms (T-1141, option D of T-1126): every link written and every invite accepted through SSO, right after the commit and before anything
    // that can fail. Institution id and kind only.
    this.alarm('staff.sso_link_written', rec.inst);
    if (!staff) this.alarm('staff.sso_invite_accepted', rec.inst);
    // After the commit: the token role and the grant of a finance or admin invite live outside SQL; both are idempotent.
    await settle?.();
    return { party, link };
  }

  /** Redeems the one-time code with its verifier: one uniform 401, a wrong verifier counts (cap 5) but does not consume the code. */
  async exchange(b: { code: string; verifier: string }, now: Date): Promise<{ tokens: TokenPair; institutionId: string }> {
    await this.requireOn();
    const fail = (reason: SsoRefusalReason): DomainError => {
      this.metrics.put({ 'staff.sso_refused': 1 }, { reason });
      return refused();
    };
    const row = (await this.d.db.query<{ subject_id: string; value: string }>("select subject_id, value from ops.workflow_marker where kind = 'sso_code' and claim = $1", [hex(b.code)])).rows[0];
    if (!row) throw fail('exchange_unknown');
    const rec = JSON.parse(row.value) as CodeRec;
    const attempts = [...Array(MAX_VERIFIER_ATTEMPTS).keys()];
    if ((await getMarkers(this.d.db, 'sso_code_attempt', row.subject_id, attempts)).size >= MAX_VERIFIER_ATTEMPTS) {
      this.metrics.put({ 'staff.sso_refused': 1 }, { reason: 'exchange_exhausted' });
      throw new DomainError('RATE_LIMITED', 'Too many attempts for this code; sign in again');
    }
    if (now.getTime() >= rec.exp) throw fail('exchange_expired');
    if (!equal(createHash('sha256').update(b.verifier).digest('base64url'), rec.challenge)) {
      for (const seq of attempts) if (await putMarker(this.d.db, { kind: 'sso_code_attempt', subjectId: row.subject_id, seq, value: 'wrong' })) break;
      throw fail('exchange_verifier');
    }
    // Re-checked at redemption: a removal in the 60 seconds since the callback is honoured. Only the link the code names counts.
    const linkLive = async (on: SqlClient): Promise<boolean> => (await on.query('select 1 from org.staff_idp_link l join org.staff s on s.party_id = l.party_id and s.institution_id = l.institution_id and s.active where l.party_id = $1 and l.institution_id = $2 and l.id = $3 and l.unlinked_at is null', [rec.party, rec.inst, rec.link ?? null])).rowCount > 0;
    const live = await linkLive(this.d.db);
    const found = await this.d.identity.findUser(rec.party);
    if (!live || !found || found.status === 'closed') throw fail('exchange_stale');
    // T-1128: a link accepted through an invite whose post-commit settle failed has a staff row and no token role; the role is reconciled from the
    // staff row before the token is issued, so the next sign-in is whole. A failure here fails the exchange and the code is not consumed.
    if (!(await this.d.team.healRole(rec.party))) throw fail('exchange_stale');
    for (let g = 0; g < MAX_GENERATIONS; g += 1) {
      if (!(await putMarker(this.d.db, { kind: 'sso_code_used', subjectId: row.subject_id, seq: g, value: 'used' }))) {
        if ((await getMarker(this.d.db, 'sso_code_released', row.subject_id, g)) !== undefined) continue;
        throw fail('exchange_unknown');
      }
      let confirming = false;
      try {
        // The device first (as passkey and social sign-in do), from the STORED state's device id, on the claimed generation only: a replayed or
        // refused code never reaches here. A failed write fails the exchange and releases the claim like a failed issue (fail closed: no token
        // without the device row, so no session without the alert). T-1127: the event goes to the durable outbox BEFORE the device row, so a
        // failure in between leaves the device unknown and the retry emits again (one row, by key): the alert survives the released claim.
        await recordSignIn(this.d.identity, this.d.events, rec.party, rec.device, now.toISOString());
        // T-1816: the link is read again in the session's own transaction, behind the account row it shares. An admin's unlink locks that row
        // before it ends the sessions, so a sign-in it did not see reads the ended link here.
        const tokens = await this.d.tokens.issue({ partyId: rec.party, deviceId: rec.device }, async (_tx, sql) => {
          confirming = true;
          if (!(await linkLive(sql ?? this.d.db))) throw fail('exchange_stale');
        });
        return { tokens, institutionId: rec.inst };
      } catch (e) {
        await putMarker(this.d.db, { kind: 'sso_code_released', subjectId: row.subject_id, seq: g, value: 'released' });
        // `issue` refuses a closed account before it asks `confirm` (T-2189): counted here, as a closure read above is.
        if (!confirming && e instanceof DomainError && e.code === 'UNAUTHENTICATED') throw fail('exchange_stale');
        throw e;
      }
    }
    throw fail('exchange_unknown');
  }

  private async activeStaff(inst: string, party: string): Promise<boolean> {
    return (await this.d.db.query('select 1 from org.staff where party_id = $1 and institution_id = $2 and active', [party, inst])).rowCount > 0;
  }

  /** The id of a pending, unexpired invite to THIS institution, read-only (`where` is a literal chosen by the caller). */
  private async pendingInvite(where: 'i.token_hash = $1' | 'i.id = $1', key: string, inst: string, now: Date): Promise<string | undefined> {
    const r = await this.d.db.query<{ id: string }>(`select i.id from org.staff_invite i left join org.staff_invite_acceptance a on a.invite_id = i.id where ${where} and i.institution_id = $2 and a.invite_id is null and i.expires_at > $3`, [key, inst, now]);
    return r.rows[0]?.id;
  }

  /** Per party, in the database (every API process sees it): at most 5 link starts in 10 minutes. */
  private async countStart(party: string, now: Date): Promise<void> {
    const r = await this.d.db.query<{ seq: number; value: string }>("select seq, value from ops.workflow_marker where kind = 'sso_link_start' and subject_id = $1 order by seq desc limit $2", [party, LINK_STARTS_PER_WINDOW]);
    const oldest = r.rows[LINK_STARTS_PER_WINDOW - 1];
    const full = oldest !== undefined && now.getTime() - Number(oldest.value) < LINK_WINDOW_MS;
    if (full || !(await putMarker(this.d.db, { kind: 'sso_link_start', subjectId: party, seq: (r.rows[0]?.seq ?? -1) + 1, value: String(now.getTime()) }))) throw new DomainError('RATE_LIMITED', 'Too many sign-in attempts; try again in a few minutes');
  }
}

const bad = (m: string): DomainError => new DomainError('VALIDATION_FAILED', m);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;
const str = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length >= min && v.length <= max;

export function staffSsoHandlers(sso: StaffSso, stepUp: StepUpService, rate: Pick<CeremonyRateLimiter, 'checkKey'>): Record<string, Handler> {
  const count = async (req: HttpRequest, bucket: string, limit: number): Promise<void> => {
    const address = clientIp(req);
    if (address !== undefined) await rate.checkKey(rateBucketOf(address), bucket, req.now, 'Too many sign-in attempts from this network; try again in a few minutes', undefined, limit);
  };
  const startBody = (req: HttpRequest, link: boolean): { deviceId?: string; challenge: string; inviteToken?: string } => {
    const b = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : undefined;
    if (!b) throw bad('A JSON body is required');
    if (typeof b['challenge'] !== 'string' || !CHALLENGE.test(b['challenge'])) throw bad('challenge must be the 43-character base64url SHA-256 of the verifier');
    if (b['deviceId'] !== undefined ? !str(b['deviceId'], 1, 128) || CONTROL.test(b['deviceId']) || !isWellFormed(b['deviceId']) : !link) throw bad('deviceId is required: 1 to 128 characters, without control characters');
    if (b['inviteToken'] !== undefined && (!link || !str(b['inviteToken'], 1, 128))) throw bad('inviteToken must be 1 to 128 characters');
    return { challenge: b['challenge'], ...(b['deviceId'] !== undefined ? { deviceId: b['deviceId'] as string } : {}), ...(b['inviteToken'] !== undefined ? { inviteToken: b['inviteToken'] as string } : {}) };
  };
  const started = (r: { body: SsoStart; setCookie: string }) => ({ ...ok(r.body), headers: { 'set-cookie': r.setCookie } });
  return {
    startStaffSso: route(async (req) => {
      await sso.requireOn();
      await count(req, START_BUCKET, SSO_STARTS_PER_WINDOW);
      const b = startBody(req, false);
      return started(await sso.startSignIn(req.params['id'] ?? '', { deviceId: b.deviceId!, challenge: b.challenge }, req.now));
    }),
    startStaffSsoLink: route(async (req) => {
      await sso.requireOn();
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      return started(await sso.startLink(p, req.params['id'] ?? '', startBody(req, true), req.now));
    }),
    completeStaffSso: route(async (req) => {
      await sso.requireOn();
      await count(req, RETURN_BUCKET, SSO_RETURNS_PER_WINDOW);
      const header = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'cookie')?.[1];
      const r = await sso.callback({ code: req.query['code'], state: req.query['state'], error: req.query['error'] }, header, req.now);
      return { status: 302, headers: { location: r.location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': r.clear } };
    }),
    exchangeStaffSso: route(async (req) => {
      await sso.requireOn();
      await count(req, RETURN_BUCKET, SSO_RETURNS_PER_WINDOW);
      const b = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
      if (!str(b['code'], 43, 128) || typeof b['verifier'] !== 'string' || !VERIFIER.test(b['verifier'])) throw bad('code and verifier are required: 43 to 128 characters, the verifier base64url');
      return ok(await sso.exchange({ code: b['code'], verifier: b['verifier'] }, req.now));
    }),
  };
}
