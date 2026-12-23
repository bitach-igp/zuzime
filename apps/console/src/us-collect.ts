// "Collect in the US" (T-1813, REQ-INS-023), behind institutions.usBanking: finance and admins send a USD fee batch's funders to the banking
// partner, which answers one payment page for each fee. A funder's name, email and mobile are personal data: they are in the form's own state
// and in the one request to the API, and in nothing this module answers. A request that was not answered may have made its pages, so it reads
// as `unknown` and its next press is the same request.
import { ApiError, type Schemas } from '@zuz/sdk';
import { codeOf } from './api.ts';
import type { Collections } from './collections.ts';
import type { CopyKey } from './i18n.ts';
import { keyFor, type Kept } from './webhooks.ts';

export type OwedFee = Collections['owed'][number];
export interface Contact {
  name: string;
  email: string;
  mobile: string;
}
export type Row = Contact & { feeItemId: string };
type Role = Schemas['MyInstitution']['role'];

export const FLAG = 'institutions.usBanking';
/** The API's ceiling for one request. */
export const MAX_FUNDERS = 200;
/** Together under the load balancer's 60 seconds, so that the browser gets this server's answer. */
export const COLLECT_TIMEOUT_MS = 50_000;
export const READ_TIMEOUT_MS = 5_000;

export const mayCollect = (role: Role): boolean => role === 'finance' || role === 'admin';

/** Finance and admins, while the capabilities say the flag is on; an answer that cannot be read offers nothing. */
export async function offered(role: Role, capabilities: (signal: AbortSignal) => Promise<{ features: Readonly<Record<string, boolean>> }>): Promise<boolean> {
  if (!mayCollect(role)) return false;
  try {
    return (await capabilities(AbortSignal.timeout(READ_TIMEOUT_MS))).features[FLAG] === true;
  } catch {
    return false;
  }
}

/** The fees of one batch the US page can collect. */
export const batchRows = (owed: readonly OwedFee[], batchId: string): OwedFee[] => owed.filter((o) => o.batchId === batchId && o.amount.currency === 'USD');

export interface UsBatch {
  batchId: string;
  description: string;
  dueAt: string;
  count: number;
  totalMinor: bigint;
}

/** The batches with USD fees still due, in the order the API lists their fees. */
export function usBatches(owed: readonly OwedFee[]): UsBatch[] {
  const ids = new Set(owed.flatMap((o) => (o.batchId && o.amount.currency === 'USD' ? [o.batchId] : [])));
  return [...ids].map((batchId) => {
    const rows = batchRows(owed, batchId);
    return { batchId, description: rows[0]!.description, dueAt: rows[0]!.dueAt, count: rows.length, totalMinor: rows.reduce((n, o) => n + BigInt(o.amount.minor), 0n) };
  });
}

export type RowProblem = 'half' | 'name' | 'email' | 'mobile';
export type Problems = { rows: Record<string, RowProblem>; list?: 'none' | 'too_many'; count: number };

// What the API accepts (apps/api institutions/us-collections.ts).
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const MOBILE = /^\+?\d{7,15}$/;

function problemOf(r: Row): RowProblem | undefined {
  if (!r.name || !r.email || !r.mobile) return 'half';
  if (r.name.length > 100) return 'name';
  if (!EMAIL.test(r.email)) return 'email';
  return MOBILE.test(r.mobile) ? undefined : 'mobile';
}

/** The rows to send: a blank one is left out, and every other one is complete or a named problem. */
export function checkFunders(rows: readonly Row[]): { ok: true; funders: Row[] } | ({ ok: false } & Problems) {
  const funders = rows
    .map((r) => ({ feeItemId: r.feeItemId, name: r.name.trim(), email: r.email.trim(), mobile: r.mobile.replace(/[\s()-]/g, '') }))
    .filter((r) => r.name || r.email || r.mobile);
  const found: Record<string, RowProblem> = {};
  for (const r of funders) {
    const p = problemOf(r);
    if (p) found[r.feeItemId] = p;
  }
  const count = funders.length;
  const list = count === 0 ? 'none' : count > MAX_FUNDERS ? 'too_many' : undefined;
  return list || Object.keys(found).length ? { ok: false, rows: found, count, ...(list ? { list } : {}) } : { ok: true, funders };
}

export interface Page {
  feeItemId: string;
  status: 'collecting' | 'paid';
  paymentUrl: string;
}
export type Why = 'not_approved' | 'kyb' | 'not_due' | 'other_contact' | 'contact' | 'invalid' | 'off' | 'forbidden' | 'signed_out' | 'try_again';
export type Refused = { kind: 'refused'; why: Why; feeItemId?: string };
/** The outcome is open. `waiting`: the API named a fee that has no page yet, and says whether the others in the request have theirs. */
export type Unknown = { kind: 'unknown'; waiting?: { feeItemId: string; others: boolean } };
export type Answer = { kind: 'done'; pages: Page[] } | Refused | Unknown;

/** The pages answered, and only their own fields; an answer that lacks one of the fees sent is not known. */
export function answerOfPages(body: unknown, sent: readonly Row[]): Answer {
  const items = (body as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return { kind: 'unknown' };
  const pages = items.flatMap((i: Partial<Page> | null): Page[] => (typeof i?.feeItemId === 'string' && typeof i.paymentUrl === 'string' ? [{ feeItemId: i.feeItemId, status: i.status === 'paid' ? 'paid' : 'collecting', paymentUrl: i.paymentUrl }] : []));
  return sent.every((f) => pages.some((p) => p.feeItemId === f.feeItemId)) ? { kind: 'done', pages } : { kind: 'unknown' };
}

/**
 * A 4xx is the API's refusal, read by its status and code; the problem's text is not passed on. No answer, a timeout and a 5xx leave the
 * outcome open, and so does a conflict that names no fee: it says the bank's answer could not be read.
 */
export function answerOfError(e: unknown): Refused | Unknown {
  if (!(e instanceof ApiError)) return { kind: 'unknown' };
  const fee = e.problem['feeItemId'];
  if (e.status === 503 && typeof fee === 'string') return { kind: 'unknown', waiting: { feeItemId: fee, others: Number(e.problem['linked']) > 0 } };
  if (e.status >= 500 || e.status === 408) return { kind: 'unknown' };
  const named = typeof fee === 'string' ? { feeItemId: fee } : undefined;
  switch (`${e.status} ${codeOf(e)}`) {
    case '409 IDEMPOTENCY_CONFLICT':
      return named ? { kind: 'refused', why: e.problem['reason'] === 'other_contact' ? 'other_contact' : 'not_due', ...named } : { kind: 'unknown' };
    case '422 VALIDATION_FAILED':
      return named ? { kind: 'refused', why: 'contact', ...named } : { kind: 'refused', why: 'invalid' };
    case '404 FEATURE_OFF':
      return { kind: 'refused', why: e.problem['kyb'] === undefined ? 'off' : 'kyb' };
    case '404 NOT_FOUND':
      return { kind: 'refused', why: 'off' };
    case '403 FORBIDDEN':
      return { kind: 'refused', why: 'forbidden' };
    case '401 UNAUTHENTICATED':
      return { kind: 'refused', why: 'signed_out' };
    default:
      return { kind: 'refused', why: 'try_again' };
  }
}

export interface CollectDeps {
  collect(batchId: string, funders: Row[], idempotencyKey: string): Promise<Answer>;
  newKey(): string;
}

/** One press. Its key stays with the same contents until they are answered; a later refusal does not settle a press that was not. */
export async function submitCollect(d: CollectDeps, batchId: string, rows: readonly Row[], kept: Kept): Promise<Answer | ({ kind: 'invalid' } & Problems)> {
  const checked = checkFunders(rows);
  if (!checked.ok) return { kind: 'invalid', rows: checked.rows, count: checked.count, ...(checked.list ? { list: checked.list } : {}) };
  const what = JSON.stringify(checked.funders);
  const key = keyFor(kept, what, d.newKey);
  const a = await d.collect(batchId, checked.funders, key).catch((): Answer => ({ kind: 'unknown' }));
  if (a.kind === 'unknown') kept.set(what, { key, unclear: true });
  else if (a.kind === 'done' || !kept.get(what)?.unclear) kept.delete(what);
  return a;
}

/** The sentence for an answer without pages. A refused fee, and one still without a page, is named as the page lists it. */
export function noteOf(a: Refused | Unknown, rows: readonly OwedFee[]): { key: CopyKey; vars: Record<string, string> } {
  if (a.kind === 'unknown') {
    const fee = a.waiting && rows.find((r) => r.feeItemId === a.waiting!.feeItemId);
    return fee ? { key: a.waiting!.others ? 'usCollect.waiting.others' : 'usCollect.waiting', vars: { member: fee.memberName, description: fee.description } } : { key: 'usCollect.unknown', vars: {} };
  }
  if (a.why !== 'not_due' && a.why !== 'other_contact' && a.why !== 'contact') return { key: `usCollect.refused.${a.why}`, vars: {} };
  const row = rows.find((r) => r.feeItemId === a.feeItemId);
  return row ? { key: `usCollect.refused.${a.why}`, vars: { member: row.memberName, description: row.description } } : { key: 'usCollect.refused.invalid', vars: {} };
}

/** The address of a payment page when it is https, else nothing: the page renders no other link. */
export function httpsUrl(url: unknown): string | undefined {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : undefined;
  } catch {
    return undefined;
  }
}
