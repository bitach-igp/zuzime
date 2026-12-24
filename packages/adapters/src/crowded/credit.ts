// The Crowded wallet credit (T-0741, REQ-WAL-003, ADR-018 A4/M1/M3): `FundingCreditPort.creditWallet` for a hosted load that settled.
// Flag: none of its own (an optional capability of the `funding` binding; the registry wiring and `CROWDED_FUND_HOLDING` are T-0709).
// FAKE-ONLY until Crowded answers README questions 29 and 35: fund holding is NOT enabled for our partner (`release-funds` answers 403
// "Held collection payments are not enabled"), the sandbox cannot drive a collection payment (question 37), and which account the money of
// a hosted collection lands in, and when, is unverified (question 35). Nothing here may be called live before those answers.
//
// Two modes, chosen by `fundHolding` (no default; a missing value crashes the constructor of `CrowdedFunding`):
// - `true`: `release-funds` for the amount (the held pool is pooled: "all held funds are consolidated"), then ONE book payment
//   `from_checking` to the member's wallet account.
// - `false`: no release call at all; the collected money is expected in the chapter's account already, so only the book payment is made.
//
// How the port's promises are kept on an API that gives less:
// - A refusal is final per key, a key is bound to its FIRST call (a replay answers the first answer, whatever the new input), and a
//   validation error is not cached (a bad call stores nothing). The record of a key (its load, account, amount and how far it got)
//   lives in the `KeyLedger`; a `pending` answer resumes from it, never from the new input.
// - The `KeyLedger` may keep the first write of a key for good, so nothing here is ever rewritten (T-2006). Each step is a key of its own,
//   written once, and whoever writes it first decides for every process: `credit:key:<key>` (what the key is bound to),
//   `credit:slot:<g>:<load>` (attempt `g` of a load: its key and memo), `credit:release:<g>:<load>` (release claim `g` of a load: the key
//   that made it and the wire key it goes under), `credit:release-rejected:<g>:<load>` (the vendor rejected claim `g`),
//   `credit:released:<load>`, `credit:book:<key>` (either "the book payment may be sent" or the refusal that forbids it),
//   `credit:final:<key>` (the answer) and `credit:credited:<load>`.
// - The wire keys are ours and derived (UUID v4, `bookWireKey`): `credit:release:` + the claiming key for a release, and for the book
//   payment the leg key is `bookWireKey('credit:', key)`, to which the mirror adds its own `mirror:` namespace, so a mirror leg and a credit of one
//   workflow id never share a wire key. (The release replay is an ASSUMPTION: Crowded may not replay a reused `release-funds` key, and
//   that cannot be probed while the 403 stands. So a release is only re-sent when the payment still reads `isReleased: false`.)
// - A load has one release in all (T-2111): the claim is written before the send and names the wire key, and only the key that made the
//   claim sends under it. Another key reuses a recorded outcome, or goes on when the payment reads `isReleased: true`; otherwise it
//   answers `pending` and sends nothing. Claim `g + 1`, with a new wire key, exists only after a recorded rejection of claim `g`.
//   `isReleased: false` alone never starts another release. A recorded rejection is the answer of the key that made the claim.
// - The book payment is made through the `MirrorPort` that is passed in (no second book client). Its memo is `load-credit:<load ref>:a<n>`,
//   at most 80 ASCII characters, unique per load AND attempt, no member text; `n` is the suffix of `{wf}:credit:{n}` when the key has one
//   and is unused for the load, else the next free number. An unknown outcome (`pending`, a lost answer) is resolved by `readBack` on that
//   memo before anything is resent, and the same leg key is the only one ever resent. A load takes attempt `g` only when every attempt
//   before it was refused, and claims it (`putIfAbsent`) before any money call.
// - An earlier attempt that recorded neither "may be sent" nor a refusal is closed by a later key of its load (T-2111): that key writes
//   the refusal NOT_SENT under the earlier attempt's gate, and the first writer of the gate decides for every process. NOT_SENT is final
//   for the earlier key. An earlier attempt whose book payment may have been sent is never booked beside: the later key reads it back and
//   answers `pending` unless it settled. An attempt that finds its own gate written before it sends a release claims none and sends none.
// - The credit is per load: a load already credited answers `credited` for any key without a final answer and moves nothing more. Calls
//   on one key, and on one load, run one at a time in this process; across processes the write-once keys above decide. A ledger with no
//   `putIfAbsent` gets a read then a write, which holds in one process only.
// - The member's account is checked BEFORE any money moves (stored account refs skip the T-0740 gate after the first load): the account
//   must read `open` at the vendor, else the credit is refused ACCOUNT_UNAVAILABLE and nothing moves (a ref the vendor does not know is
//   refused NOT_FOUND). It is checked again on a resumed call that has not booked yet; once the book payment has been sent it is not.
//   If it froze after a release, the released money stays in the chapter's account.
// - Only a load that reads `succeeded` is credited: it is read again before a release and again right before "may be sent" is written,
//   whichever call claimed the attempt. A read with no answer sends nothing and leaves the gate unwritten. A load on hold (an ACH before
//   its hold date) is refused NOT_SUCCEEDED: the port says money on hold is never credited. `CrowdedFunding.getLoad` reads an ACH
//   `succeeded` once its hold date has passed (T-0745), so the caller (T-0705) credits it after that date and not before.
// - Errors: fixed text, never vendor text, a name, a mobile or an url.
import { money, type Money } from '@zuz/domain';
import { FundingError, MirrorError, type CreditResult, type LoadStatus, type MirrorLeg, type MirrorLegResult, type MirrorPort } from '@zuz/ports';
import { bookWireKey } from './book.ts';
import { CrowdedApiError, CrowdedTransportError, type CrowdedClient } from './client.ts';
import type { KeyLedger } from './institution-banking.ts';
import { isRecord, parseFundingRef, str, uuidFromKey } from './map.ts';

/** What `CrowdedFunding` knows of a load for the credit: the seam that keeps this file off the load ledger. */
export interface CreditLoadView {
  /** The load as its intent names it (both names of one load give the same one): the reference in the memo and in the ledger. */
  loadRef: string;
  status: LoadStatus;
  /** What the member intended. */
  amount: Money;
  /** The payment that stands for the load, when there is one (it has an id and a creation time once it Succeeded). */
  paymentId?: string;
  paymentAt?: Date;
}

export interface CreditDeps {
  client: CrowdedClient;
  chapterId: string;
  mirror: MirrorPort;
  fundHolding: boolean;
  /** Reads a load from the ledger and the vendor; `UNKNOWN_LOAD` (no request) for a load id we never made. */
  loadPayment: (loadId: string) => Promise<CreditLoadView>;
  ledger: KeyLedger;
  /** Serialises calls per key and per load within the process. */
  locks: Map<string, Promise<unknown>>;
}

/** What a key is bound to by its first call. Plain JSON, so a ledger that persists can store it. */
interface Binding {
  loadId: string;
  loadRef: string;
  accountRef: string;
  /** Cents, as a decimal string. */
  amount: string;
}

/** One attempt at a load, claimed by one key. */
interface Slot {
  key: string;
  memo: string;
}

/** Written once per load and claim number, before a release is sent: only `key` sends that release, under `wire`. */
interface ReleaseClaim {
  key: string;
  wire: string;
}

/** Written once per key, before the book payment: it may be sent, or the refusal that means it never is. */
type Gate = { send: true } | { refused: CreditResult };

interface Attempt extends Binding {
  memo: string;
  legKey: string;
}

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const MEMO_MAX = 80;
/** The window around a payment's creation in which its `GET /collect-payments` row is looked for, and the rows read at most. */
const WINDOW_MS = 60_000;
const MAX_ROWS = 2_000;
const REASONS = new Set(['INSUFFICIENT_FUNDS', 'ACCOUNT_UNAVAILABLE', 'NOT_FOUND']);

const fail = (code: 'VALIDATION_FAILED' | 'UNKNOWN_LOAD' | 'PROVIDER_UNAVAILABLE', message: string): never => {
  throw new FundingError(code, message);
};
const unavailable = (): never => fail('PROVIDER_UNAVAILABLE', 'The funding provider is not available');
const refused = (reasonCode: string): CreditResult => ({ status: 'refused', reasonCode });
const pending: CreditResult = { status: 'pending' };

async function locked<T>(locks: Map<string, Promise<unknown>>, name: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(name) ?? Promise.resolve();
  const next = prev.then(() => fn());
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(name, tail);
  try {
    return await next;
  } finally {
    if (locks.get(name) === tail) locks.delete(name);
  }
}

export async function creditWallet(deps: CreditDeps, input: { loadId: string; accountRef: string; amount: Money }, key: string): Promise<CreditResult> {
  if (typeof key !== 'string' || !KEY.test(key)) return fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters of letters, digits and ._:-');
  return locked(deps.locks, `credit:key:${key}`, () => withKey(deps, input, key));
}

async function withKey(deps: CreditDeps, input: { loadId: string; accountRef: string; amount: Money }, key: string): Promise<CreditResult> {
  // A key is bound to its first call: its answer, if it has a final one, whatever this call asks.
  const final = await read<CreditResult>(deps, finalKey(key));
  if (final) return final;
  const bound = await read<Binding>(deps, bindingKey(key));
  if (bound) return locked(deps.locks, `credit:load:${bound.loadRef}`, () => proceed(deps, key, bound, undefined));

  // A new key: validate before anything is stored or sent (a bad call is not cached).
  if (!isRecord(input) || typeof input.loadId !== 'string' || input.loadId === '') return fail('VALIDATION_FAILED', 'loadId is required');
  const a = input.amount;
  if (!isRecord(a) || a['currency'] !== 'USD' || typeof a['minor'] !== 'bigint' || a['minor'] <= 0n) return fail('VALIDATION_FAILED', 'The credit is a positive USD amount');
  if (a['minor'] > SAFE) return fail('VALIDATION_FAILED', 'The amount is too large for the provider');
  if (typeof input.accountRef !== 'string' || input.accountRef === '') return fail('VALIDATION_FAILED', 'accountRef is required');
  // A contact ref is not an account: it is refused here, with no request.
  if (input.accountRef.startsWith('c:')) return fail('VALIDATION_FAILED', 'The credit goes to a wallet account, not a contact');
  const minor = a['minor'];
  const view = await deps.loadPayment(input.loadId);
  if (view.amount.currency !== 'USD' || view.amount.minor !== minor) return fail('VALIDATION_FAILED', 'The amount is not the load amount');
  return locked(deps.locks, `credit:load:${view.loadRef}`, () => start(deps, key, { loadId: input.loadId, loadRef: view.loadRef, accountRef: input.accountRef, amount: minor.toString() }, view));
}

const bindingKey = (key: string): string => `credit:key:${key}`;
const releasedKey = (loadRef: string): string => `credit:released:${loadRef}`;
const releaseClaimKey = (loadRef: string, g: number): string => `credit:release:${g}:${loadRef}`;
const rejectedKey = (loadRef: string, g: number): string => `credit:release-rejected:${g}:${loadRef}`;
const gateKey = (key: string): string => `credit:book:${key}`;
const finalKey = (key: string): string => `credit:final:${key}`;
const slotKey = (loadRef: string, g: number): string => `credit:slot:${g}:${loadRef}`;
const creditedKey = (loadRef: string): string => `credit:credited:${loadRef}`;

async function read<T>(deps: CreditDeps, name: string): Promise<T | undefined> {
  return (await deps.ledger.get(name))?.result as T | undefined;
}

/** Writes `value` under `name` unless something is there: `value` is what stands after, `mine` whether this call wrote it. */
async function once<T>(deps: CreditDeps, name: string, value: T): Promise<{ value: T; mine: boolean }> {
  const entry = { body: '', result: value };
  if (deps.ledger.putIfAbsent) {
    if (await deps.ledger.putIfAbsent(name, entry)) return { value, mine: true };
  } else if (!(await deps.ledger.get(name))) {
    await deps.ledger.put(name, entry);
    return { value, mine: true };
  }
  return { value: (await read<T>(deps, name))!, mine: false };
}

/** The final answer of a key: the first one written stands. The load is marked credited before the answer says so. */
async function finish(deps: CreditDeps, key: string, loadRef: string, result: CreditResult): Promise<CreditResult> {
  if (result.status === 'credited') await once(deps, creditedKey(loadRef), true);
  return (await once(deps, finalKey(key), result)).value;
}

/** Refuses a key before its book payment: undefined when the payment may already have been sent, so no refusal can be given. */
async function refuse(deps: CreditDeps, key: string, loadRef: string, result: CreditResult): Promise<CreditResult | undefined> {
  const gate = (await once<Gate>(deps, gateKey(key), { refused: result })).value;
  return 'refused' in gate ? finish(deps, key, loadRef, gate.refused) : undefined;
}

/** The memo: `load-credit:<intent id>:a<n>`; the intent id is `[A-Za-z0-9_-]`, so it is ASCII, and a long one is replaced by a hash. */
function memoFor(loadRef: string, n: number): string {
  const short = loadRef.split(':').at(-1) ?? loadRef;
  const m = `load-credit:${short}:a${n}`;
  return m.length <= MEMO_MAX ? m : `load-credit:${uuidFromKey(loadRef).replaceAll('-', '')}:a${n}`;
}

async function start(deps: CreditDeps, key: string, input: Binding, view: CreditLoadView): Promise<CreditResult> {
  const bound = await once(deps, bindingKey(key), input);
  // A load that is not succeeded is refused on its first call, whatever else is open on it.
  if (bound.mine && view.status !== 'succeeded' && !(await read(deps, creditedKey(input.loadRef)))) {
    const r = await refuse(deps, key, input.loadRef, refused('NOT_SUCCEEDED'));
    if (r) return r;
  }
  // The binding that stands may be another process's: its load, not this call's.
  return proceed(deps, key, bound.value, bound.value.loadRef === view.loadRef ? view : undefined);
}

/**
 * The key's attempt on its load: the one it holds, or the next one once every attempt before it was refused. Otherwise the credit's
 * answer: the load is credited, another attempt may still move money (`pending`), or the load no longer reads succeeded.
 */
async function claimAttempt(deps: CreditDeps, key: string, b: Binding, known: CreditLoadView | undefined): Promise<Slot | { answer: CreditResult }> {
  const memos: string[] = [];
  let view = known;
  for (let g = 0; ; g++) {
    let slot = await read<Slot>(deps, slotKey(b.loadRef, g));
    if (!slot) {
      view ??= await deps.loadPayment(b.loadId);
      if (view.status !== 'succeeded') return { answer: refused('NOT_SUCCEEDED') };
      // The attempt number: the key's own `:credit:<n>` when the load has not used that memo, else the next free one.
      const suffix = /:credit:(\d{1,6})$/.exec(key);
      let n = suffix ? Number(suffix[1]) : g + 1;
      while (memos.includes(memoFor(b.loadRef, n))) n++;
      // Claimed before any money call; a key that loses reads the winner's.
      slot = (await once(deps, slotKey(b.loadRef, g), { key, memo: memoFor(b.loadRef, n) })).value;
    }
    if (slot.key === key) return slot;
    // An earlier attempt: closed if it has not recorded a send, read back if it has. Never booked beside.
    const prior = await settlePrior(deps, b.loadRef, slot);
    if (prior?.status === 'credited') return { answer: prior };
    if (prior?.status !== 'refused') return { answer: pending };
    memos.push(slot.memo);
  }
}

/** What an earlier attempt became, its answer recorded once known: undefined when it cannot be told. */
async function settlePrior(deps: CreditDeps, loadRef: string, slot: Slot): Promise<CreditResult | undefined> {
  const final = await read<CreditResult>(deps, finalKey(slot.key));
  if (final) return final;
  // With no gate yet, this writes the refusal there: the earlier attempt can send nothing after it.
  const gate = (await once<Gate>(deps, gateKey(slot.key), { refused: refused('NOT_SENT') })).value;
  if ('refused' in gate) return finish(deps, slot.key, loadRef, gate.refused);
  const b = await read<Binding>(deps, bindingKey(slot.key));
  if (!b) return undefined;
  const r = await readBack(deps, { ...b, memo: slot.memo, legKey: bookWireKey('credit:', slot.key) }).catch(() => undefined);
  return r && r.status !== 'pending' ? finish(deps, slot.key, loadRef, r) : undefined;
}

/** The book result as a credit result; a leg that is not the one we sent is never called credited. */
function fromLeg(r: MirrorLegResult, a: Attempt): CreditResult {
  if (r.status === 'refused') return refused(r.reasonCode && REASONS.has(r.reasonCode) ? r.reasonCode : 'PAYMENT_FAILED');
  if (r.status !== 'booked') return pending;
  const l = r.leg;
  if (l && (l.memo !== a.memo || l.accountRef !== a.accountRef || l.direction !== 'from_checking' || l.amount.currency !== 'USD' || l.amount.minor.toString() !== a.amount)) return pending;
  return { status: 'credited' };
}

async function proceed(deps: CreditDeps, key: string, b: Binding, known: CreditLoadView | undefined): Promise<CreditResult> {
  const final = await read<CreditResult>(deps, finalKey(key));
  if (final) return final;
  const done = (r: CreditResult) => finish(deps, key, b.loadRef, r);
  const stop = async (r: CreditResult) => (await refuse(deps, key, b.loadRef, r)) ?? pending;
  // A refusal recorded before the answer was written is that answer.
  const gate = await read<Gate>(deps, gateKey(key));
  if (gate && 'refused' in gate) return done(gate.refused);
  if (await read(deps, creditedKey(b.loadRef))) return done({ status: 'credited' });

  const turn = await claimAttempt(deps, key, b, known);
  if ('answer' in turn) {
    if (turn.answer.status === 'credited') return done(turn.answer);
    return turn.answer.status === 'refused' ? stop(turn.answer) : turn.answer;
  }
  const a: Attempt = { ...b, memo: turn.memo, legKey: bookWireKey('credit:', key) };

  if (!gate) {
    // Before any money moves: the member's account must be open at the vendor, now.
    const status = await accountStatus(deps, a.accountRef);
    if (status !== 'open') return stop(refused(status));

    if (deps.fundHolding && !(await read(deps, releasedKey(a.loadRef)))) {
      const view = await deps.loadPayment(a.loadId);
      if (view.status !== 'succeeded') return stop(refused('NOT_SUCCEEDED'));
      const out = await release(deps, key, a, view);
      if (out !== 'released') return out.status === 'refused' ? stop(out) : out;
      await once(deps, releasedKey(a.loadRef), true);
    }
    // The load as it reads now. A read with no answer throws here: nothing is booked and no gate is written.
    if ((await deps.loadPayment(a.loadId)).status !== 'succeeded') return stop(refused('NOT_SUCCEEDED'));
    const sending = await once<Gate>(deps, gateKey(key), { send: true });
    if ('refused' in sending.value) return done(sending.value.refused);
    if (!sending.mine) {
      // Another process of this key recorded the send just now: read it, and leave the sending to it.
      const found = await readBack(deps, a);
      return found && found.status !== 'pending' ? done(found) : pending;
    }
  } else {
    // The book payment may have been sent: read it back by its memo before anything is resent.
    const found = await readBack(deps, a);
    if (found) return found.status === 'pending' ? found : done(found);
  }

  const leg: MirrorLeg = { direction: 'from_checking', accountRef: a.accountRef, amount: money(BigInt(a.amount), 'USD'), memo: a.memo, idempotencyKey: a.legKey };
  let result: MirrorLegResult | undefined;
  try {
    [result] = await deps.mirror.bookBatch([leg], deps.chapterId);
  } catch (e) {
    if (!(e instanceof MirrorError)) return unavailable();
    if (e.code === 'OUTCOME_UNKNOWN') return pending;
    if (e.code === 'NOT_FOUND') return done(refused('NOT_FOUND'));
    if (e.code === 'VALIDATION_FAILED') return done(refused('PAYMENT_FAILED'));
    return unavailable();
  }
  if (!result) return pending;
  if (result.status === 'unknown') {
    // The vendor may hold it (Pending, or an answer we could not read): `pending`, and the SAME key's next call reads it back by its memo.
    return pending;
  }
  const mapped = fromLeg(result, a);
  return mapped.status === 'pending' ? mapped : done(mapped);
}

async function readBack(deps: CreditDeps, a: Attempt): Promise<CreditResult | undefined> {
  try {
    const rb = await deps.mirror.readBack({ chapterRef: deps.chapterId, memo: a.memo, accountRef: a.accountRef, direction: 'from_checking', amount: money(BigInt(a.amount), 'USD') });
    if (rb.status === 'found') return fromLeg(rb.result, a);
    // Two payments under one memo: never guess which is ours.
    return rb.status === 'ambiguous' ? pending : undefined;
  } catch {
    return unavailable();
  }
}

/** `open`, or the reason the member's account cannot take the credit. Nothing has moved when this refuses. */
async function accountStatus(deps: CreditDeps, accountRef: string): Promise<'open' | 'ACCOUNT_UNAVAILABLE' | 'NOT_FOUND'> {
  if (parseFundingRef('a', accountRef) === undefined) return 'NOT_FOUND';
  try {
    const b = await deps.mirror.accountBalance(accountRef);
    return b.status === 'open' ? 'open' : 'ACCOUNT_UNAVAILABLE';
  } catch (e) {
    if (e instanceof MirrorError && e.code === 'NOT_FOUND') return 'NOT_FOUND';
    return unavailable();
  }
}

/** The payment's own row in `GET /collect-payments`, narrowed by chapter and a window around its creation, matched by id. */
async function isReleased(deps: CreditDeps, paymentId: string, at: Date): Promise<boolean> {
  try {
    let rows = 0;
    for await (const row of deps.client.list('/collect-payments', { 'filter[chapterId]': deps.chapterId, 'filter[createdAt][min]': new Date(at.getTime() - WINDOW_MS).toISOString(), 'filter[createdAt][max]': new Date(at.getTime() + WINDOW_MS).toISOString() })) {
      if (++rows > MAX_ROWS) break;
      if (isRecord(row) && str(row['id']) === paymentId) return row['isReleased'] === true;
    }
  } catch {
    return unavailable();
  }
  // Not found: what the release did cannot be told, so nothing moves.
  return unavailable();
}

/** What a written gate means for an attempt that has not sent its release: its refusal, or `pending` where the send is recorded. */
async function gateAnswer(deps: CreditDeps, key: string): Promise<CreditResult | undefined> {
  const gate = await read<Gate>(deps, gateKey(key));
  return gate && ('refused' in gate ? gate.refused : pending);
}

/**
 * Release the held funds for the amount, once for the load. `released` when they are (the payment already reads `isReleased`, or the
 * release reported Sent); otherwise the credit's answer (pending, a refusal) or a throw (nothing was sent, or fund holding is off).
 */
async function release(deps: CreditDeps, key: string, a: Attempt, view: CreditLoadView): Promise<'released' | CreditResult> {
  if (!view.paymentId || !view.paymentAt) return unavailable();
  // The load's current claim number: the first with no recorded rejection.
  let g = 0;
  for (; ; g++) {
    const rejected = await read<CreditResult>(deps, rejectedKey(a.loadRef, g));
    if (!rejected) break;
    if ((await read<ReleaseClaim>(deps, releaseClaimKey(a.loadRef, g)))?.key === key) return rejected;
  }
  if (await isReleased(deps, view.paymentId, view.paymentAt)) return 'released';
  // A later key may have closed this attempt since it began: a closed attempt claims no release and sends none.
  const before = await gateAnswer(deps, key);
  if (before) return before;
  const claim = (await once<ReleaseClaim>(deps, releaseClaimKey(a.loadRef, g), { key, wire: bookWireKey('credit:release:', key) })).value;
  // Read again, so an attempt closed while it claimed sends nothing.
  const after = await gateAnswer(deps, key);
  if (after) return after;
  // Another key's claim with no recorded outcome: that key alone sends it. This one waits for the payment to read released.
  if (claim.key !== key) return pending;
  let data: unknown;
  try {
    data = (await deps.client.post(`/chapters/${deps.chapterId}/payments/release-funds`, { amount: Number(a.amount), idempotencyKey: claim.wire })).data;
  } catch (e) {
    if (e instanceof CrowdedApiError) {
      // Only the "not enabled" 403 names fund holding; any other 403, a 401 and a 429 are the plain outage answer. A 400 or 422 is a
      // request problem of ours, not a verdict on the member's credit: it is never a final refusal, which would burn the key.
      if (e.status === 403 && /not enabled/i.test(e.message)) return fail('PROVIDER_UNAVAILABLE', 'Fund holding is not enabled for the funding provider, so the held funds cannot be released');
      if (e.isAuth || e.status === 429 || e.status === 400 || e.status === 422) return unavailable();
      return pending;
    }
    // A transport failure or anything unforeseen after the request may have left: the outcome is unknown.
    if (e instanceof CrowdedTransportError) return pending;
    return pending;
  }
  const status = isRecord(data) && typeof data['status'] === 'string' ? data['status'].toLowerCase() : '';
  if (status === 'sent') return 'released';
  if (status === 'rejected') {
    const code = isRecord(data) && typeof data['reasonCode'] === 'string' ? data['reasonCode'].toLowerCase() : '';
    const rejection = refused(code === 'insufficientfunds' ? 'INSUFFICIENT_FUNDS' : code === 'accountclosed' || code === 'accountfrozen' ? 'ACCOUNT_UNAVAILABLE' : 'PAYMENT_FAILED');
    return (await once(deps, rejectedKey(a.loadRef, g), rejection)).value;
  }
  return pending;
}
