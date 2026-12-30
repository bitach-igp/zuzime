// MemberAccountService (T-1162, REQ-WAL-002, ADR-019 decision 1, R6): opens a student's per-diem account ONCE, from the owner details the
// student stored (T-0738), in the institution's own master (T-1220 `perDiemHome`, injected as `homeOf`), behind `wallet.perDiem`.
// Building it opens nothing at a vendor: the flag is off, and the binding and the wiring into app.ts are later cards (T-1192).
//
// `open({ enrolmentId }, now)` runs in TWO transactions (T-1337), each of which first locks the `org.member` row (`for update`), so two processes
// can never both make a first call for one enrolment (the T-1161 review note). (A) runs the guard and commits a numbered `perdiem_open_attempt`
// marker; no port call is made in (A). (B) re-reads the refs, calls the port (always under the same key, so a retry is a replay at the bank and
// never a second account) and writes the refs. A definite refusal on a first call writes outcome `refused` inside (B), under the lock, and commits it;
// any other thrown port error rolls (B) back and then, outside any transaction, opens the `per_diem_open_unconfirmed` case. An attempt with no refs and no outcome blocks the
// closure (closure.ts). The guard in (A), in order, each step before any vendor call or row:
//   1. the flag `wallet.perDiem` and a binding that passes `isMemberAccountPort`: else FEATURE_OFF;
//   2. the enrolment (`org.member`) exists, has a student and is `verified` or `active`: else NOT_FOUND;
//   3. the stored refs: found, they are the answer and nobody is asked;
//   4. the institution's home (`homeOf`): none is FEATURE_OFF, before the owner details are read;
//   5. `eligible(enrolmentId)` (skipped on a replay of an unresolved attempt, which was admitted when it was made) (default: refuse);
//   6. the owner details (T-0738's reader): none is 422 `detailsRequired`; `ownerEligible` (T-2290, skipped on a replay like step 5) then decides by the date
//      of birth on file: 422 with the `reason`, or with `field: dateOfBirth` when there is no date. No refusal names the date or the age.
// Then ONE port call under `perdiem-account:{enrolmentId}`. A frozen or closed answer is FEATURE_OFF naming the status and writes no refs. An
// `owner_rejected` answer writes the owner ref only and opens ONE `perdiem_owner_rejected` case (the enrolment id, nothing personal); the
// close-and-reissue (R5) waits on Q63/Q74 and is not built here.
// T-2070: an answer is reported only with its refs stored for THIS enrolment. A ref that cannot be (it is another enrolment's) rolls (B) back, both
// refs together, answers 409 and opens the `per_diem_open_unconfirmed` case; an answered account also writes `perdiem_open_bank_answered`. Vendor ids live only in ops.external_ref. The refs are the service's answer,
// never an HTTP response body. Nothing here logs, and no error or case payload carries a name, mobile or email.
// T-2279: the bank makes a digital card with the account. The card it names is stored with the account's refs (`perdiem_card`, under this provider, where
// the card reads look). It is not part of the answer, and no card named, or one that another enrolment holds, changes nothing about the open.
// The owner reader and `homeOf` run inside the lock: the reader reads through its own connection, so it must not need the locked row.
//
// A CLOSED MEMBER (T-1336, REQ-WAL-012) is never given a first call. Right after `org.member ... for update` (and after the stored-refs answer, which
// is always returned), BOTH transactions run `noneClosed` (`for share` on the member's `identity.user_account` row, held to the commit): in (A) before
// the attempt is written, in (B) before the bank call. T-1335's closure takes `for update` on that row, so each transaction is serialised against
// it: the closure either committed first (the share read sees `closed` and nobody is asked) or waits for this commit and then sees the attempt (it
// blocks as `open_unconfirmed`). A refusal is 404 `NOT_FOUND` "Enrolment not found", the answer a missing enrolment gets, so it reveals nothing.
//   - Nothing to hide: no attempt is unresolved. (A) refuses before any marker; (B) (a first call that nothing replayed) ends its own attempt
//     `refused`, which is exact because no bank call was made for it; no case.
//   - Something to hide: an attempt with no outcome and no ref exists, which may have reached the bank (the lost-answer case of T-1337; it can pre-date
//     the closure only through the race this card closes). A replay or an aged attempt is NOT a leg with a stored ref, so "resume is never refused"
//     cannot mean calling the bank: a replay that found nothing there would open a NEW account for a closed member. The equivalent of the leg rule
//     is that the attempt stays unresolved and visible: no call, no new attempt, no outcome written, and after the commit the
//     `per_diem_open_unconfirmed` case is opened for each unresolved seq (as a lost answer does), so staff resolve it (T-1338) and a bank account is
//     never silently dropped. The case is written outside the transactions: its decision takes `org.member`, so it must never be written under it.
// Lock order (T-1336; nothing takes `identity.user_account` and then `org.member`): `open` takes `org.member for update`, then `user_account for
// share`, and `noneClosed` is the LAST lock each of its transactions takes (the owner reader and `homeOf` only read). T-1335's closure takes
// `user_account for update` alone and no `org.member` lock; `eraseClosed` is a single statement that takes no lock afterwards. Recovery (T-1884)
// takes `user_account for update` before `setUserStatus` and then only its member's auth rows (hold, sessions, passkeys, devices), no `org.member`. The one write after `noneClosed` that is not a ref or marker is (B)'s `owner_rejected` case: its row is locked only by
// its own decision, which takes neither `org.member` nor the user row, so nothing waiting on it can be waiting on us. It is a row lock: no advisory prefix is added (P8 unchanged). PGlite runs one transaction at a time, so the lock
// itself is proven only on real Postgres (a two-connection probe is a desktop-handoff follow-up).
import { DomainError } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountStatus, type OpenMemberAccountInput } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { allowBankCall, type Database, type SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf, type RefLink } from '../ops/external-ref.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { reopenableCase } from './load-cases.ts';
import { noneClosed } from './member-closed.ts';
import type { PerDiemAdmission, PerDiemEligibility } from './per-diem-eligibility.ts';
import type { OwnerDetailsReader } from './sub-accounts.ts';

export const PER_DIEM_FLAG = 'wallet.perDiem';
export const PERDIEM_OWNER_REF = 'perdiem_owner';
export const PERDIEM_ACCOUNT_REF = 'perdiem_account';
/** The enrolment's current per-diem card, a ref of MemberCardPort: read by `perDiemCardReader` and the card projection. */
export const PERDIEM_CARD_REF = 'perdiem_card';
export const OWNER_REJECTED_CASE = 'perdiem_owner_rejected';
/** T-1337: `ops.workflow_marker` kinds (subject the enrolment id, `seq` the attempt number): an attempt is written before the bank is asked; an outcome ends it. */
export const PERDIEM_OPEN_ATTEMPT = 'perdiem_open_attempt';
export const PERDIEM_OPEN_OUTCOME = 'perdiem_open_outcome';
/** `refused` is written by `open` after a definite refusal on a first call; `absent` only by T-1338's staff resolution. */
/** Written by (A), under the `org.member` lock, when a run is a replay of its seq: from then on no refusal under that seq is definite, whichever run gets it. */
export const PERDIEM_OPEN_REPLAY = 'perdiem_open_replay';
/** Written when the bank answered an account that no ref records (value `frozen`, `closed`, or `unstored`: its refs could not be stored, T-2070). Not an outcome: the attempt stays unresolved; T-1338 must refuse `absent` against it. */
export const PERDIEM_OPEN_BANK_ANSWERED = 'perdiem_open_bank_answered';
export const OPEN_OUTCOMES = ['refused', 'absent'] as const;
/**
 * T-1338: how long after an attempt was written a bank call may still be started for it. (B) makes no call for an older attempt (it answers
 * `stale`, and `open` starts a new seq under the same key), so after this window no FIRST call for the seq can newly land at the bank.
 * The attempt's `created_at` is the request's `now` (see `putAttempt`); (A) and (B) compare it with the live clock read at the comparison, never
 * earlier than the request's `now`, so a call held up between (A) and (B) is judged by when it actually starts.
 */
export const OPEN_CALL_WINDOW_MS = 60_000;
/**
 * The bank client's timeout for ONE HTTP request (`CrowdedClient` default `timeoutMs`, 15 s; configurable). It is per request, not per
 * `openAccount`, which may make several, so it does not bound a call. A call still in flight is covered by (B) holding the `org.member` lock
 * across it plus the decision's `for update nowait` (which refuses while the lock is held); the bound below covers a call that started at the
 * end of the window and a client that gave up while the bank went on. No JS race wraps the port.
 */
export const OPEN_PORT_TIMEOUT_MS = 15_000;
/** Slack for a call the client gave up on but the bank is still processing, and for clock skew between workers. */
export const OPEN_SETTLE_MARGIN_MS = 300_000;
/** An attempt younger than this may still have a bank call in flight or about to land: staff cannot resolve it `absent`, and the closure opens no case for it. */
export const OPEN_SETTLE_MS = OPEN_CALL_WINDOW_MS + OPEN_PORT_TIMEOUT_MS + OPEN_SETTLE_MARGIN_MS;
export const PERDIEM_OPEN_UNCONFIRMED_CASE = 'per_diem_open_unconfirmed';
export const perDiemOpenUnconfirmedKey = (enrolmentId: string, seq: number): string => `per-diem-open:${enrolmentId}:${seq}`;
export const perDiemKey = (enrolmentId: string): string => `perdiem-account:${enrolmentId}`;
export const ownerRejectedCaseKey = (enrolmentId: string): string => `perdiem-owner:${enrolmentId}`;

export interface MemberAccountServiceDeps {
  db: Database;
  flags: FeatureFlags;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: unknown;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome({ banking, kyb, provider })` (T-1220): `h:<chapterId>` or `undefined`. Given the transaction's client. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  owners: OwnerDetailsReader;
  /** Default: nobody is eligible. The app wires both of `perDiemEligibility` (T-2290). */
  eligible?: PerDiemEligibility['eligible'];
  /** On the owner details step 6 reads: anything but `admitted` refuses. Skipped on a replay, like `eligible`. */
  ownerEligible?: PerDiemEligibility['ownerEligible'];
  /** T-1338: read live in (A) and (B) for the call window, so a call held up between them is judged by the time it would start. Default: the request's `now`. */
  clock?: { now(): Date };
}

export interface OpenedPerDiem {
  ownerRef: string;
  /** Absent when the vendor refused the owner. */
  accountRef?: string;
  status: MemberAccountStatus | 'owner_rejected';
  /** False when the refs were already stored and the vendor was not asked. */
  created: boolean;
}

/** The stored per-diem account ref of an enrolment, or `undefined` (none opened, or the owner was rejected). */
export async function perDiemAccountOf(db: SqlClient, enrolmentId: string, provider: string): Promise<string | undefined> {
  return refOf(db, PERDIEM_ACCOUNT_REF, enrolmentId, provider);
}

const NO_HOME = 'Per-diem accounts are not available for this institution';
const OPEN_CONFLICT = 'A per-diem account could not be opened for these details';

/** T-2070: thrown inside (B), so the transaction rolls back every ref of the answer. */
class RefNotStored extends DomainError {
  readonly accountAnswered: boolean;
  constructor(accountAnswered: boolean) {
    super('IDEMPOTENCY_CONFLICT', OPEN_CONFLICT);
    this.accountAnswered = accountAnswered;
  }
}

/** Returns only when the ref is stored for this enrolment: written now, or already there with the same id. */
async function storeRef(tx: SqlClient, link: RefLink, accountAnswered: boolean): Promise<void> {
  if (!(await linkRef(tx, link)) && (await refOf(tx, link.entityType, link.entityId, link.provider)) !== link.externalId) throw new RefNotStored(accountAnswered);
}

/** T-2290: the refusal of an admission. Fixed text, with no date and no age. */
function notEligible(a: PerDiemAdmission = 'not_open'): DomainError {
  if (a === 'date_of_birth_required') return new DomainError('VALIDATION_FAILED', 'A date of birth is needed first', { detailsRequired: true, field: 'dateOfBirth' });
  if (a === 'guardian_consent_required') return new DomainError('VALIDATION_FAILED', 'The consent of a parent or guardian is needed first', { eligibilityRequired: true, reason: a });
  return new DomainError('VALIDATION_FAILED', 'This member cannot have a per-diem account', { eligibilityRequired: true, ...(a === 'under_minimum_age' ? { reason: a } : {}) });
}

export class MemberAccountService {
  private readonly d: MemberAccountServiceDeps;
  constructor(deps: MemberAccountServiceDeps) {
    this.d = deps;
  }

  async open(input: { enrolmentId: string }, now: Date): Promise<OpenedPerDiem> {
    const { enrolmentId } = input;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(this.d.port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
    // (B) answers `stale` when the attempt (A) chose was resolved in between (another call's definite refusal, or staff): (A) runs again and
    // writes the next attempt. Bounded: a third stale answer is a retryable IDEMPOTENCY_CONFLICT, never an unbounded loop.
    for (let round = 0; round < 3; round += 1) {
      const plan = await this.admit(enrolmentId, now);
      if ('done' in plan) return plan.done;
      if ('closed' in plan) throw await this.refuseClosed(enrolmentId, plan.closed, now);
      const out = await this.call(enrolmentId, plan, now);
      if (out.kind === 'closed') throw await this.refuseClosed(enrolmentId, out.unresolved, now);
      if (out.kind === 'stale') continue;
      if (out.kind === 'refused') throw out.error;
      if (out.kind === 'answered') {
        await this.openUnconfirmedCase(enrolmentId, plan.seq, now, out.status);
        throw new DomainError('FEATURE_OFF', `Your per-diem account is ${out.status}`);
      }
      return out.value;
    }
    throw new DomainError('IDEMPOTENCY_CONFLICT', OPEN_CONFLICT);
  }

  /** The time the window is judged by: the live clock when there is one (never earlier than the request's `now`). */
  private live(now: Date): Date {
    const t = this.d.clock?.now();
    return t !== undefined && t.getTime() > now.getTime() ? t : now;
  }

  /** T-1336: a closed member is refused as a missing enrolment; every attempt still unresolved is surfaced to staff (outside any transaction), never hidden. */
  private async refuseClosed(enrolmentId: string, unresolved: number[], now: Date): Promise<DomainError> {
    for (const seq of unresolved) await this.openUnconfirmedCase(enrolmentId, seq, now);
    return new DomainError('NOT_FOUND', 'Enrolment not found');
  }

  /** (A) The guards and the attempt marker, committed BEFORE the bank is asked, so a lost answer can never leave the closure blind (T-1337). */
  private async admit(enrolmentId: string, now: Date): Promise<{ done: OpenedPerDiem } | { closed: number[] } | OpenPlan> {
    const { db, provider } = this.d;
    return db.transaction(async (tx) => {
      const m = await lockEnrolment(tx, enrolmentId);
      const stored = await storedAnswer(tx, enrolmentId, provider);
      if (stored) return { done: stored };
      // T-1336: `for share` on the user row, before the attempt is written and before anything else is read for the call. No marker, ref or case is written here.
      if (!(await noneClosed(tx, [m.member_party_id]))) return { closed: await unresolvedOpenAttempts(tx, enrolmentId) };

      const unresolved = await unresolvedOpenAttempt(tx, enrolmentId);
      // An unresolved attempt older than the call window is never called again under its seq: a new seq starts, with the same key (T-1338).
      // It stays unresolved and keeps blocking: the closure reads every attempt with no outcome, not only the latest.
      const aged = unresolved !== undefined && (await openAttemptAge(tx, enrolmentId, unresolved, () => this.live(now))) > OPEN_CALL_WINDOW_MS;
      const replay = unresolved !== undefined && !aged;
      // A replay was admitted when the attempt was made: the home and the owner details are read again only because the call needs them.
      const homeRef = await this.d.homeOf(m.institution_id, tx);
      if (!homeRef) throw new DomainError('FEATURE_OFF', NO_HOME);
      if (!replay && (!this.d.eligible || !(await this.d.eligible(enrolmentId)))) throw notEligible();
      const details = await this.d.owners.read(m.member_party_id);
      if (!details?.owner) throw new DomainError('VALIDATION_FAILED', 'Owner details are needed first', { detailsRequired: true });
      if (!replay && this.d.ownerEligible) {
        const admission = await this.d.ownerEligible(enrolmentId, details.owner, now);
        if (admission !== 'admitted') throw notEligible(admission);
      }

      if (unresolved !== undefined && !aged) {
        await putMarker(tx, { kind: PERDIEM_OPEN_REPLAY, subjectId: enrolmentId, seq: unresolved, value: 'replay' });
        return { seq: unresolved, replay, homeRef, owner: details.owner };
      }
      const seq = (await lastAttempt(tx, enrolmentId)) + 1;
      await putAttempt(tx, enrolmentId, seq, now);
      return { seq, replay, homeRef, owner: details.owner };
    });
  }

  /**
   * (B) The bank call and the refs, under the member row lock again. No admission here: (A) decided it, except that the attempt's outcome is
   * re-checked under this lock (a replay must never call the bank for an attempt another call has since resolved). A definite refusal on the
   * FIRST call for a seq writes outcome `refused` inside this transaction, under the lock, and commits it; the error is thrown after. Any other
   * thrown error rolls back and opens the unconfirmed case afterwards, outside any transaction.
   */
  private async call(enrolmentId: string, plan: OpenPlan, now: Date): Promise<CallOutcome> {
    const { db, provider } = this.d;
    const port = this.d.port;
    if (!isMemberAccountPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
    const { seq, replay } = plan;
    const unconfirmed: { error?: unknown } = {};
    try {
      return await db.transaction(async (tx): Promise<CallOutcome> => {
        await allowBankCall(tx);
        const member = await lockEnrolment(tx, enrolmentId);
        const stored = await storedAnswer(tx, enrolmentId, provider);
        if (stored) return { kind: 'done', value: stored };
        if (await getMarker(tx, PERDIEM_OPEN_OUTCOME, enrolmentId, seq)) return { kind: 'stale' };
        // No bank call for an attempt past the call window (T-1338): (A) starts a new seq. Read under the lock, so it is exact against a decision.
        if ((await openAttemptAge(tx, enrolmentId, seq, () => this.live(now))) > OPEN_CALL_WINDOW_MS) return { kind: 'stale' };
        // T-1336: the LAST lock of this transaction, held until the commit, so the closure is ordered against the bank call below.
        if (!(await noneClosed(tx, [member.member_party_id]))) {
          // A first call nothing replayed made no bank call for this seq, so ending it `refused` is exact; a replay may have reached the bank: it stays unresolved.
          if (!replay && (await getMarker(tx, PERDIEM_OPEN_REPLAY, enrolmentId, seq)) === undefined) await putMarker(tx, { kind: PERDIEM_OPEN_OUTCOME, subjectId: enrolmentId, seq, value: 'refused' });
          return { kind: 'closed', unresolved: await unresolvedOpenAttempts(tx, enrolmentId) };
        }

        let opened;
        try {
          opened = await port.openAccount({ subjectId: enrolmentId, homeRef: plan.homeRef, owner: plan.owner }, perDiemKey(enrolmentId));
        } catch (e) {
          unconfirmed.error = e;
          const code = e instanceof MemberAccountError ? e.code : undefined;
          // Definite only for a first call that no replay has touched: a replay marker for the seq (written under this lock by (A)) means another run may have bound the key.
          const first = !replay && (await getMarker(tx, PERDIEM_OPEN_REPLAY, enrolmentId, seq)) === undefined;
          // Every code needs every earlier attempt to have an outcome (T-1338): an earlier lost attempt may have bound the key, so a refusal now must not hide it.
          const definite = first && (await earlierAttemptsHaveOutcome(tx, enrolmentId, seq)) && (code === 'VALIDATION_FAILED' || code === 'DUPLICATE_MOBILE' || (code === 'IDEMPOTENCY_CONFLICT' && (await earlierAttemptsResolved(tx, enrolmentId, seq))));
          if (!definite) throw mapPortError(e);
          await putMarker(tx, { kind: PERDIEM_OPEN_OUTCOME, subjectId: enrolmentId, seq, value: 'refused' });
          delete unconfirmed.error;
          return { kind: 'refused', error: mapPortError(e) };
        }

        if (opened.status === 'owner_rejected') {
          await storeRef(tx, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider, externalId: opened.ownerRef }, false);
          // Rule (T-1338): never write, under `org.member`, a case kind whose decision takes `org.member`. `decide` takes it only for `per_diem_open_unconfirmed`; this kind's decision locks its own case row alone.
          await reopenableCase(tx, { kind: OWNER_REJECTED_CASE, dedupeKey: ownerRejectedCaseKey(enrolmentId), severity: 'medium', payload: { enrolmentId }, now });
          return { kind: 'done', value: { ownerRef: opened.ownerRef, status: 'owner_rejected', created: true } };
        }
        if (opened.status === 'frozen' || opened.status === 'closed') {
          // An account exists at the bank but no ref is stored: the attempt stays unresolved and blocks. The marker is committed here (under the lock), the case and the error follow the commit.
          await putMarker(tx, { kind: PERDIEM_OPEN_BANK_ANSWERED, subjectId: enrolmentId, seq, value: opened.status });
          return { kind: 'answered', status: opened.status };
        }
        await storeRef(tx, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider, externalId: opened.ownerRef }, true);
        await storeRef(tx, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider, externalId: opened.accountRef }, true);
        // Not `storeRef`: a card ref that cannot be stored must not undo an account that is open at the bank (T-2279).
        if (opened.cardRef) await linkRef(tx, { entityType: PERDIEM_CARD_REF, entityId: enrolmentId, provider, externalId: opened.cardRef });
        return { kind: 'done', value: { ownerRef: opened.ownerRef, accountRef: opened.accountRef, status: opened.status, created: true } };
      });
    } catch (e) {
      // The transaction has rolled back and no lock is held. A crash inside it that no port error or answer explains writes nothing (the closure opens the case).
      if (e instanceof RefNotStored && e.accountAnswered) await this.recordUnstoredAnswer(enrolmentId, seq);
      if (unconfirmed.error !== undefined || e instanceof RefNotStored) await this.openUnconfirmedCase(enrolmentId, seq, now);
      throw e;
    }
  }

  /** T-2070: written after the rollback, best effort. No decision can end the attempt before it has aged by `OPEN_SETTLE_MS`. */
  private async recordUnstoredAnswer(enrolmentId: string, seq: number): Promise<void> {
    try {
      await putMarker(this.d.db, { kind: PERDIEM_OPEN_BANK_ANSWERED, subjectId: enrolmentId, seq, value: 'unstored' });
    } catch {
      // Best effort by design: the attempt stays unresolved either way.
    }
  }

  /** Best effort, outside any transaction: if it fails the attempt stays unresolved, which blocks, and the closure opens the case itself. */
  private async openUnconfirmedCase(enrolmentId: string, seq: number, now: Date, bankAnswered?: 'frozen' | 'closed'): Promise<void> {
    try {
      await openCase(this.d.db, { kind: PERDIEM_OPEN_UNCONFIRMED_CASE, dedupeKey: perDiemOpenUnconfirmedKey(enrolmentId, seq), severity: 'medium', payload: { enrolmentId, seq, ...(bankAnswered ? { bankAnswered } : {}) }, now });
    } catch {
      // Best effort by design (T-1337).
    }
  }
}

interface OpenPlan {
  seq: number;
  replay: boolean;
  homeRef: string;
  owner: OpenMemberAccountInput['owner'];
}
type CallOutcome = { kind: 'done'; value: OpenedPerDiem } | { kind: 'refused'; error: unknown } | { kind: 'answered'; status: 'frozen' | 'closed' } | { kind: 'stale' } | { kind: 'closed'; unresolved: number[] };

async function lockEnrolment(tx: SqlClient, enrolmentId: string): Promise<{ institution_id: string; member_party_id: string }> {
  const m = (await tx.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1 for update', [enrolmentId])).rows[0];
  if (!m || !m.member_party_id || (m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', 'Enrolment not found');
  return { institution_id: m.institution_id, member_party_id: m.member_party_id };
}

/** The refs already stored are the answer and nobody is asked. */
async function storedAnswer(tx: SqlClient, enrolmentId: string, provider: string): Promise<OpenedPerDiem | undefined> {
  const ownerRef = await refOf(tx, PERDIEM_OWNER_REF, enrolmentId, provider);
  if (!ownerRef) return undefined;
  const accountRef = await refOf(tx, PERDIEM_ACCOUNT_REF, enrolmentId, provider);
  return accountRef ? { ownerRef, accountRef, status: 'open', created: false } : { ownerRef, status: 'owner_rejected', created: false };
}

/** The attempt marker, with `created_at` from the service's `now` (not the database clock) so the window and settle bound follow the same clock as the callers. First writer wins. */
async function putAttempt(tx: SqlClient, enrolmentId: string, seq: number, now: Date): Promise<void> {
  await tx.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing`, [PERDIEM_OPEN_ATTEMPT, enrolmentId, seq, 'attempt', now]);
}

/** When the attempt was written, if it was. */
export async function openAttemptCreatedAt(db: Pick<SqlClient, 'query'>, enrolmentId: string, seq: number): Promise<Date | undefined> {
  const r = await db.query<{ created_at: string | Date }>('select created_at from ops.workflow_marker where kind = $1 and subject_id = $2 and seq = $3', [PERDIEM_OPEN_ATTEMPT, enrolmentId, seq]);
  const at = r.rows[0]?.created_at;
  return at === undefined ? undefined : new Date(at);
}

/** Milliseconds since the attempt was written, at `now`; 0 when it has no row (never older than a window it does not have). */
async function openAttemptAge(db: Pick<SqlClient, 'query'>, enrolmentId: string, seq: number, now: () => Date): Promise<number> {
  const at = await openAttemptCreatedAt(db, enrolmentId, seq);
  // The clock is read after the row, so the age is the time at the comparison, not at the call.
  return at === undefined ? 0 : now().getTime() - at.getTime();
}

async function lastAttempt(db: Pick<SqlClient, 'query'>, enrolmentId: string): Promise<number> {
  const r = await db.query<{ seq: number | null }>('select max(seq) as seq from ops.workflow_marker where kind = $1 and subject_id = $2', [PERDIEM_OPEN_ATTEMPT, enrolmentId]);
  return r.rows[0]?.seq ?? 0;
}

/** Every attempt before `seq` has an outcome marker (refused or absent). */
async function earlierAttemptsHaveOutcome(db: Pick<SqlClient, 'query'>, enrolmentId: string, seq: number): Promise<boolean> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from ops.workflow_marker a where a.kind = $1 and a.subject_id = $2 and a.seq < $3
       and not exists (select 1 from ops.workflow_marker o where o.kind = $4 and o.subject_id = a.subject_id and o.seq = a.seq)`,
    [PERDIEM_OPEN_ATTEMPT, enrolmentId, seq, PERDIEM_OPEN_OUTCOME],
  );
  return (r.rows[0]?.n ?? 0) === 0;
}

/**
 * Every attempt before `seq` was refused by the bank, so nothing ever bound the key to an account. A staff `absent` does not count: the bank
 * answering a conflict on the key means an earlier call did bind it, whatever staff were told.
 */
async function earlierAttemptsResolved(db: Pick<SqlClient, 'query'>, enrolmentId: string, seq: number): Promise<boolean> {
  const r = await db.query<{ n: number }>(
    `select count(*)::int as n from ops.workflow_marker a where a.kind = $1 and a.subject_id = $2 and a.seq < $3
       and not exists (select 1 from ops.workflow_marker o where o.kind = $4 and o.subject_id = a.subject_id and o.seq = a.seq and o.value = $5)`,
    [PERDIEM_OPEN_ATTEMPT, enrolmentId, seq, PERDIEM_OPEN_OUTCOME, 'refused'],
  );
  return (r.rows[0]?.n ?? 0) === 0;
}

/**
 * EVERY attempt seq of the enrolment with no outcome marker, ascending, while no `perdiem_account` and no `perdiem_owner` ref is stored for
 * the enrolment (any provider). An aged attempt stays here after a newer seq starts: a later refusal or answer never hides it (T-1338). It
 * reads Zuz's own rows only.
 */
export async function unresolvedOpenAttempts(db: Pick<SqlClient, 'query'>, enrolmentId: string): Promise<number[]> {
  const r = await db.query<{ seq: number }>(
    `select a.seq from ops.workflow_marker a
      where a.kind = $3 and a.subject_id = $1
        and not exists (select 1 from ops.external_ref where entity_type = any($2::text[]) and entity_id = $1)
        and not exists (select 1 from ops.workflow_marker o where o.kind = $4 and o.subject_id = a.subject_id and o.seq = a.seq)
      order by a.seq`,
    [enrolmentId, [PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF], PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME],
  );
  return r.rows.map((x) => x.seq);
}

/** When the newest attempt with no outcome marker was written, stored refs or not (T-2069: a release waits for it to settle), or `undefined`. */
export async function newestOpenAttemptWithoutOutcomeAt(db: Pick<SqlClient, 'query'>, enrolmentId: string): Promise<Date | undefined> {
  const r = await db.query<{ at: string | Date | null }>(
    `select max(a.created_at) as at from ops.workflow_marker a
      where a.kind = $2 and a.subject_id = $1
        and not exists (select 1 from ops.workflow_marker o where o.kind = $3 and o.subject_id = a.subject_id and o.seq = a.seq)`,
    [enrolmentId, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME],
  );
  const at = r.rows[0]?.at;
  return at ? new Date(at) : undefined;
}

/** The newest unresolved attempt seq (the one a replay targets), or `undefined` when none is unresolved. */
export async function unresolvedOpenAttempt(db: Pick<SqlClient, 'query'>, enrolmentId: string): Promise<number | undefined> {
  return (await unresolvedOpenAttempts(db, enrolmentId)).pop();
}

/** The mapping recorded in `member-account.ts` (T-1159); fixed text, never the vendor's words. No new code in the closed set. */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof MemberAccountError)) return e;
  switch (e.code) {
    case 'DUPLICATE_MOBILE':
    case 'IDEMPOTENCY_CONFLICT':
      return new DomainError('IDEMPOTENCY_CONFLICT', OPEN_CONFLICT);
    case 'PROVIDER_UNAVAILABLE':
      return new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem accounts are unavailable right now. Please try again later.');
    case 'VALIDATION_FAILED':
      return new DomainError('VALIDATION_FAILED', 'The owner details were not accepted');
    case 'UNKNOWN_ACCOUNT':
      return new DomainError('NOT_FOUND', 'Per-diem account not found');
  }
}
