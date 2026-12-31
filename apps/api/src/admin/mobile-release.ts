// Staff release a mobile that a refused open left claimed (T-2052, REQ-INS-022, REQ-PAY-001): `releaseMobile` of the bound port (T-2051),
// for a party (the `funding` binding) or an enrolment (the `member-account` binding, in the institution's home). The adapter alone decides
// what may be released; nothing here refuses a holder it would allow. `STAFF_STEP_UP_OPS` asks for the step-up.
//
// A release for an enrolment waits until an earlier open has settled (T-2069). In one transaction it takes the `org.member` row, which `open`
// holds across its provider call, `for update nowait`, and keeps it across the port's release. A held row, or an attempt with no outcome
// younger than `OPEN_SETTLE_MS` (stored refs or not), is 409: the port is not asked.
//
// The mobile is passed to the port and nowhere else: not to the audit, a log line or an answer. A reason that looks like it carries a
// number is refused. The port's own error text is never passed on.
//
// The audit entry of the request is committed before the port is asked, so a release is on record even if the call stops after it;
// `mobile.released` follows when the port released something, `mobile.release_nothing_held` when it answered that it held nothing, and
// `mobile.release_refused` when nothing was released: the port refused (`refusal` `mobile_in_use` or `not_accepted`) or an earlier open
// holds the release back (`open_in_progress` or `open_settling`). A repeat answers `released: false`, so the operation takes no
// Idempotency-Key. A request with none of the three after it has no recorded outcome (the port did not answer or failed in a way it
// does not name, or the record of its answer failed): a later `release_nothing_held` says so, as the earlier call may have released.
import { DomainError, isUuidShape } from '@zuz/domain';
import { FundingAccountError, MemberAccountError, type FundingAccountPort, type MemberAccountPort, type ReleaseMobileResult } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { allowBankCall, type Database, type SqlClient } from '../db.ts';
import { ok, route, type Handler, type HttpRequest } from '../http.ts';
import { newestOpenAttemptWithoutOutcomeAt, OPEN_SETTLE_MS } from '../wallet/member-accounts.ts';
import { requireStaff } from './staff-token.ts';

const ROLES = ['ops', 'admin'] as const;
const FIELDS = ['partyId', 'enrolmentId', 'mobile', 'reason'];
const MOBILE = /^\+[1-9]\d{7,14}$/;
/** Nine or more digits, however they are spaced or punctuated, dashes and invisible direction marks included. A date (eight) passes. */
const PHONE_LIKE = /\d(?:[\s().\-/\p{Pd}\p{Cf}\u2212]*\d){8,}/u;
/**
 * A real date (year 20xx) followed by a time of day, which would otherwise count as ten digits. Only a whole one is taken out: digits
 * that run into it, before or after, leave it in place, so the reason is refused.
 */
const DATE_TIME =
  /(?<!\d[\s().\-/]*)(?:20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])([./])(?:0?[1-9]|1[0-2])\1(?:20)?\d\d)(?:T|,? )(?:2[0-3]|[01]?\d):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?Z?(?![\s().\-/]*\d)/g;
const MAX_REASON = 500;
/** Postgres SQLSTATE lock_not_available, raised by `for update nowait`. */
const LOCK_NOT_AVAILABLE = '55P03';

export interface MobileReleaseDeps {
  db: Database;
  audit: AuditService;
  /** The `funding` binding; it releases only where it has `releaseMobile`. */
  partyPort: unknown;
  /** The `member-account` binding, or `undefined` where there is none. */
  enrolmentPort: unknown;
  /** `perDiemHome` (T-1220). */
  homeOf: (institutionId: string) => Promise<string | undefined>;
}

interface Input {
  target: 'party' | 'enrolment';
  id: string;
  mobile: string;
  reason: string;
}

const invalid = (message: string): DomainError => new DomainError('VALIDATION_FAILED', message);
/** The value of a decimal digit of any script: each script's ten are one run of code points, zero first. */
function digitValue(digit: string): string {
  const code = digit.codePointAt(0)!;
  let zero = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
  return String((code - zero) % 10);
}

const off = (): DomainError => new DomainError('FEATURE_OFF', 'Releasing a mobile is not available');

/** Why nothing was released, as `mobile.release_refused` records it. */
type Refusal = 'mobile_in_use' | 'not_accepted' | 'open_in_progress' | 'open_settling';

/** A release that an earlier open holds back; the port was not asked. */
class OpenNotSettled extends DomainError {
  readonly refusal: Refusal;
  constructor(message: string, reason: 'open_in_progress' | 'open_settling') {
    super('IDEMPOTENCY_CONFLICT', message, { reason });
    this.refusal = reason;
  }
}

/** Refuses while an open of the enrolment is in flight or may still be settling. The row lock it takes is held until the transaction ends. */
async function requireOpensSettled(tx: SqlClient, enrolmentId: string, now: Date): Promise<void> {
  try {
    await tx.query('select 1 from org.member where id = $1 for update nowait', [enrolmentId]);
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE) throw new OpenNotSettled('A call for this per-diem is in flight; try again shortly', 'open_in_progress');
    throw e;
  }
  const at = await newestOpenAttemptWithoutOutcomeAt(tx, enrolmentId);
  if (at && now.getTime() - at.getTime() < OPEN_SETTLE_MS) throw new OpenNotSettled('An open of this per-diem may still be settling; try again after a few minutes', 'open_settling');
}

/** Messages here are fixed: none repeats a value or a field name from the request. */
function parse(body: unknown): Input {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('Body must be a JSON object');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !FIELDS.includes(k))) throw invalid('Unknown field in body');
  const { partyId, enrolmentId, mobile } = b;
  if ((partyId === undefined) === (enrolmentId === undefined)) throw invalid('Exactly one of partyId and enrolmentId is required');
  const id = partyId ?? enrolmentId;
  if (typeof id !== 'string' || !isUuidShape(id)) throw invalid('partyId or enrolmentId must be a UUID');
  if (typeof mobile !== 'string' || !MOBILE.test(mobile)) throw invalid('mobile must be E.164');
  const reason = typeof b['reason'] === 'string' ? b['reason'].trim() : '';
  if (!reason || reason.length > MAX_REASON) throw invalid(`reason must be 1 to ${MAX_REASON} characters`);
  // NFKC folds full-width digits, then every script's digits are read as ASCII. The last seven digits also catch the national form and a
  // number quoted in part.
  const plain = reason.normalize('NFKC').replace(/\p{Nd}/gu, digitValue);
  if (PHONE_LIKE.test(plain.replace(DATE_TIME, ';')) || plain.replace(/\D/g, '').includes(mobile.slice(-7))) throw invalid('reason must not contain a phone number');
  // Lower-case: the per-diem adapter keys a claim on the id as given, and the audit is read by subject.
  return { target: partyId === undefined ? 'enrolment' : 'party', id: id.toLowerCase(), mobile, reason };
}

const releases = <P extends { releaseMobile?: unknown }>(port: unknown): port is P & Required<Pick<P, 'releaseMobile'>> =>
  typeof (port as { releaseMobile?: unknown } | null | undefined)?.releaseMobile === 'function';

/** The refusal an error stands for, or `undefined` where it does not say that nothing was released. */
function refusalOf(e: unknown): Refusal | undefined {
  if (e instanceof OpenNotSettled) return e.refusal;
  if (!(e instanceof FundingAccountError) && !(e instanceof MemberAccountError)) return undefined;
  if (e.code === 'DUPLICATE_MOBILE') return 'mobile_in_use';
  return e.code === 'VALIDATION_FAILED' ? 'not_accepted' : undefined;
}

/** The port's error as ours, with fixed text: an unknown one goes on and is answered as a 500 with no detail. */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof FundingAccountError) && !(e instanceof MemberAccountError)) return e;
  switch (e.code) {
    case 'DUPLICATE_MOBILE':
      return new DomainError('IDEMPOTENCY_CONFLICT', 'The mobile is still in use at the provider and was not released');
    case 'PROVIDER_UNAVAILABLE':
      return new DomainError('PROVIDER_UNAVAILABLE', 'The release could not be confirmed, so its outcome is unknown. Try again later.');
    case 'VALIDATION_FAILED':
      return invalid('The provider binding did not accept the request');
    default:
      return e;
  }
}

export function mobileReleaseHandlers(d: MobileReleaseDeps): Record<string, Handler> {
  /** The port call for this target, checked for availability before anything is written. */
  const prepare = async ({ target, id, mobile }: Input, now: Date): Promise<() => Promise<ReleaseMobileResult>> => {
    if (target === 'party') {
      const port = d.partyPort;
      if (!releases<FundingAccountPort>(port)) throw off();
      return () => port.releaseMobile({ partyId: id, mobile });
    }
    const port = d.enrolmentPort;
    if (!releases<MemberAccountPort>(port)) throw off();
    // Any status: a claim can outlive the enrolment's.
    const member = (await d.db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [id])).rows[0];
    if (!member) throw new DomainError('NOT_FOUND', 'Enrolment not found');
    const homeRef = await d.homeOf(member.institution_id);
    if (!homeRef) throw off();
    return () =>
      d.db.transaction(async (tx) => {
        await allowBankCall(tx);
        await requireOpensSettled(tx, id, now);
        return port.releaseMobile({ subjectId: id, homeRef, mobile });
      });
  };

  return {
    releaseAdminMobile: route(async (req: HttpRequest) => {
      const p = requireStaff(req, ...ROLES);
      const input = parse(req.body);
      const release = await prepare(input, req.now);
      const actorRole = ROLES.find((r) => p.roles.includes(r))!;
      const entry = { actorId: p.partyId, actorRole, subject: input.id, reason: input.reason, payload: { target: input.target } };
      const before = (await d.db.query<{ action: string; payload: Record<string, unknown> }>(`select action, payload from audit.entry where subject = $1 and action like 'mobile.%' order by seq desc limit 1`, [input.id])).rows[0];
      // An earlier release has no recorded outcome. A refusal carries that forward: it says nothing about the earlier call.
      const pending = before?.action === 'mobile.release_requested' || before?.payload['earlierOutcomeUnrecorded'] === true && before.action === 'mobile.release_refused';
      const note = (unrecorded: boolean) => ({ ...entry.payload, ...(unrecorded ? { earlierOutcomeUnrecorded: true } : {}) });
      await d.audit.record({ ...entry, action: 'mobile.release_requested' }, req.now);
      let result: ReleaseMobileResult;
      try {
        result = await release();
      } catch (e) {
        const refusal = refusalOf(e);
        if (refusal) await d.audit.record({ ...entry, action: 'mobile.release_refused', payload: { ...note(pending), refusal } }, req.now);
        throw mapPortError(e);
      }
      await d.audit.record({ ...entry, action: result.released ? 'mobile.released' : 'mobile.release_nothing_held', payload: note(!result.released && pending) }, req.now);
      return ok({ released: result.released });
    }),
  };
}
