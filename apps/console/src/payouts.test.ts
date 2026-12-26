// T-0612 I09 Payouts (screen rows of TST-PO-001, TST-PO-002, TST-INS-004, TST-INS-012): a withdrawal names no
// payee, only an amount and a reference (T-0625); the screen says where it goes, or why nothing can; a new
// account over ₪2,000 shows when its cooling-off ends; the requester cannot approve; a reject needs a reason;
// a step-up keeps the attempt key; more than the account holds is caught before the call.
// T-2222 (TST-PO-001): a withdrawal with no clear answer keeps its key and is said as not confirmed, through the real server actions.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as actions from '../app/payouts/actions.ts';
import type { Result } from './api.ts';
import { COPY } from './i18n.ts';
import type { Kept } from './keyed.ts';
import { approvePayout, canDecide, checkDraft, destination, noteKey, parseShekels, rejectPayout, submitPayout, type InstitutionPayout, type PayoutDeps, type PayoutRequest } from './payouts.ts';
import { withStepUp } from './step-up.ts';

vi.mock('next/headers', async () => {
  const { ACCESS_HEADER, encodeLanding, LANDING_HEADER } = await import('./session.ts');
  const landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Y', market: 'IL' }, role: 'finance', paymentReference: 'ZUZ-1' });
  return { headers: async () => new Headers({ [ACCESS_HEADER]: 'access', [LANDING_HEADER]: landing }), cookies: async () => ({ get: () => ({ value: 'su' }) }) };
});
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api.test/v1' }) }));

const payout = (over: Partial<InstitutionPayout> = {}): InstitutionPayout => ({ id: 'p1', state: 'awaiting_second_approval', amount: { minor: '600000', currency: 'ILS' }, payee: { name: 'Building Supplies Ltd', ibanLast4: '9999' }, reference: 'roof', createdAt: '2026-11-10T09:00:00Z', approvedBy: [{ displayName: 'Finance •••• 0109' }], requiredApprovals: 2, requestedByMe: false, ...over });

function fake(answers: Result<InstitutionPayout>[], stepUp = true) {
  const calls = { create: [] as { body: PayoutRequest; key: string }[], approve: [] as string[], reject: [] as { id: string; reason: string }[], stepUp: 0 };
  let n = 0;
  const next = () => answers.shift() ?? { ok: false as const, code: 'NOT_FOUND' };
  const deps: PayoutDeps = {
    async create(body, key) {
      calls.create.push({ body, key });
      return next();
    },
    async approve(_id, key) {
      calls.approve.push(key);
      return next();
    },
    async reject(id, reason) {
      calls.reject.push({ id, reason });
      return next();
    },
    async stepUp() {
      calls.stepUp += 1;
      return stepUp;
    },
    newKey: () => `key-${++n}`,
  };
  return { deps, calls };
}

describe('I09 payouts (T-0612)', () => {
  it('a withdrawal names no payee: the body is the amount and the reference; a bad draft never reaches the API', async () => {
    for (const [draft, problems] of [[{ amountText: 'abc', reference: 'x' }, ['amount']], [{ amountText: '100', reference: '  ' }, ['reference']], [{ amountText: '0', reference: 'r'.repeat(65) }, ['amount', 'reference']]] as const) {
      const { deps, calls } = fake([]);
      expect(await submitPayout(deps, draft, 10_000_000n, new Map())).toEqual({ kind: 'invalid', problems });
      expect(calls.create).toEqual([]);
    }
  });

  it('a good draft goes out trimmed, in agorot as a string; over the account balance is caught first', () => {
    expect(checkDraft({ amountText: '6,000.50', reference: ' roof ' }, 1_000_000n)).toEqual({ ok: true, body: { amount: { minor: '600050', currency: 'ILS' }, reference: 'roof' } });
    expect(checkDraft({ amountText: '10000.01', reference: 'r' }, 1_000_000n)).toEqual({ ok: false, problems: ['over_balance'] });
    expect([parseShekels('0'), parseShekels('1.234'), parseShekels('12.5')]).toEqual([undefined, undefined, 1_250n]);
  });

  it('an amount that is not one shekel amount is refused and never sent (TST-PO-001)', async () => {
    for (const amountText of ['1,50', '1 50', '0,500', '1,0,00', '$100']) {
      const { deps, calls } = fake([]);
      expect(await submitPayout(deps, { amountText, reference: 'r' }, 10_000_000n, new Map()), amountText).toEqual({ kind: 'invalid', problems: ['amount'] });
      expect(calls.create).toEqual([]);
    }
    expect([parseShekels('20,000.50'), parseShekels('₪250'), parseShekels('90,071,992,547,409.93')]).toEqual([2_000_050n, 25_000n, 9_007_199_254_740_993n]);
    expect([COPY.en['payouts.form.problem.amount'], COPY.he['payouts.form.problem.amount']]).toEqual(['Enter an amount above zero, like 1,250.00.', 'הזינו סכום גדול מאפס, למשל 1,250.00.']);
  });

  it('a new payee over ₪2,000 comes back cooling off with its end time; the step-up keeps the attempt key', async () => {
    const cooling = payout({ state: 'cooling_off', amount: { minor: '300000', currency: 'ILS' }, coolOffEndsAt: '2026-11-11T09:00:00Z', requiredApprovals: 0, approvedBy: [], requestedByMe: true });
    const { deps, calls } = fake([{ ok: false, code: 'STEP_UP_REQUIRED' }, { ok: true, value: cooling }]);
    expect(await submitPayout(deps, { amountText: '3000', reference: 'chairs' }, 10_000_000n, new Map())).toEqual({ kind: 'done', payout: cooling });
    expect([calls.create.map((c) => c.key), calls.stepUp]).toEqual([['key-1', 'key-1'], 1]);
  });

  it('the requester cannot approve; a second finance member can; staff never can; a cancelled step-up moves nothing', async () => {
    expect(canDecide(payout({ requestedByMe: true }), 'finance')).toBe(false);
    expect(canDecide(payout(), 'finance')).toBe(true);
    expect(canDecide(payout(), 'staff')).toBe(false);
    expect(canDecide(payout({ state: 'cooling_off' }), 'finance')).toBe(false);
    const { deps, calls } = fake([{ ok: false, code: 'STEP_UP_REQUIRED' }], false);
    expect(await approvePayout(deps, 'p1')).toEqual({ kind: 'cancelled' });
    expect(calls.approve).toEqual(['key-1']);
  });

  it('a reject needs a reason: a blank one is never sent', async () => {
    const { deps, calls } = fake([{ ok: true, value: payout({ state: 'rejected', failureCode: 'REJECTED' }) }]);
    expect(await rejectPayout(deps, 'p1', '   ')).toEqual({ kind: 'invalid', problems: ['reference'] });
    expect(calls.reject).toEqual([]);
    expect(await rejectPayout(deps, 'p1', ' Wrong supplier ')).toMatchObject({ kind: 'done', payout: { state: 'rejected' } });
    expect(calls.reject).toEqual([{ id: 'p1', reason: 'Wrong supplier' }]);
  });

  it('says where a withdrawal goes: the own account by its last four digits; nothing while none is verified or a change waits', () => {
    expect(destination({ account: { ibanMasked: 'IL62 •••• •••• 9999', holderName: 'Yeshivat Example' }, changePending: false })).toEqual({ kind: 'own', holderName: 'Yeshivat Example', last4: '9999' });
    expect(destination({ changePending: false })).toEqual({ kind: 'none' });
    expect(destination({ account: { ibanMasked: 'IL62 •••• •••• 9999', holderName: 'Yeshivat Example' }, changePending: true })).toEqual({ kind: 'pending' });
  });

  it('withStepUp passes anything but STEP_UP_REQUIRED straight through', async () => {
    let tries = 0;
    expect(await withStepUp(async () => (tries++, { ok: false, code: 'INSUFFICIENT_FUNDS' }), async () => true)).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    expect(tries).toBe(1);
  });
});

/** What the API, or the network, does with one request. */
type Heard = 'no answer' | number | 'made';
const CODES: Record<number, string> = { 408: 'INTERNAL', 409: 'IDEMPOTENCY_CONFLICT', 422: 'VALIDATION_FAILED', 500: 'INTERNAL', 503: 'PROVIDER_UNAVAILABLE' };

/** The console's own server actions over a stubbed API; a status with no code of ours answers as a gateway does, with a page. */
function throughActions(heard: Heard[]) {
  const keys: (string | undefined)[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    keys.push((init?.headers as Record<string, string>)['idempotency-key']);
    const a = heard.shift() ?? 'made';
    if (a === 'no answer') throw new TypeError('fetch failed');
    if (a === 'made') return Response.json(payout());
    return CODES[a] ? Response.json({ type: 'about:blank', title: 'x', status: a, code: CODES[a] }, { status: a }) : new Response('<html>gateway</html>', { status: a });
  });
  let n = 0;
  const deps: PayoutDeps = { create: actions.createPayout, approve: actions.approvePayout, reject: actions.rejectPayout, stepUp: async () => true, newKey: () => `key-${++n}` };
  return { deps, keys };
}

const OPEN: Heard[] = ['no answer', 500, 502, 503, 504, 408, 409];
const draft = { amountText: '6,000.00', reference: 'roof' };

describe('a withdrawal with no clear answer (T-2222, TST-PO-001)', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it.each(OPEN)('%s reads as not confirmed, and pressing again is the same request until the API answers it', async (answer) => {
    const { deps, keys } = throughActions([answer, 422, 'made', 'made']);
    const kept: Kept = new Map();
    const first = await submitPayout(deps, draft, 10_000_000n, kept);
    expect(first).toEqual({ kind: 'unknown' });
    expect(noteKey({ kind: 'unknown' }, 'withdrawal')).toBe('payouts.unknown');
    // The amount written another way is the same request; a later refusal does not settle it.
    expect(await submitPayout(deps, { amountText: '6000', reference: ' roof ' }, 10_000_000n, kept)).toEqual({ kind: 'unknown' });
    expect(await submitPayout(deps, draft, 10_000_000n, kept)).toMatchObject({ kind: 'done' });
    await submitPayout(deps, draft, 10_000_000n, kept);
    expect(keys).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('422 with no unclear press before it shows its own words, and the next press is a new request', async () => {
    const { deps, keys } = throughActions([422, 'made']);
    const kept: Kept = new Map();
    expect(await submitPayout(deps, draft, 10_000_000n, kept)).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
    expect(noteKey({ kind: 'error', code: 'VALIDATION_FAILED' }, 'withdrawal')).toBe('error.generic');
    await submitPayout(deps, draft, 10_000_000n, kept);
    expect(keys).toEqual(['key-1', 'key-2']);
  });

  it('the same contents still go when the balance no longer covers them: the withdrawal that was not confirmed may have taken it', async () => {
    const { deps, keys } = throughActions(['no answer', 'made']);
    const kept: Kept = new Map();
    await submitPayout(deps, draft, 1_000_000n, kept);
    expect(await submitPayout(deps, { ...draft, reference: 'other' }, 400_000n, kept)).toEqual({ kind: 'invalid', problems: ['over_balance'] });
    expect(await submitPayout(deps, draft, 400_000n, kept)).toMatchObject({ kind: 'done' });
    expect(keys).toEqual(['key-1', 'key-1']);
  });

  it('a passkey call that fails sends nothing more and reads as a cancelled one', async () => {
    const { deps } = fake([{ ok: false, code: 'STEP_UP_REQUIRED' }]);
    deps.stepUp = async () => Promise.reject(new Error('network down'));
    expect(await submitPayout(deps, draft, 10_000_000n, new Map())).toEqual({ kind: 'cancelled' });
  });

  it.each(OPEN)('an approval or a rejection answered by %s is not confirmed', async (answer) => {
    const { deps } = throughActions([answer, answer]);
    expect(await approvePayout(deps, 'p1')).toEqual({ kind: 'unknown' });
    expect(await rejectPayout(deps, 'p1', 'why')).toEqual({ kind: 'unknown' });
    expect(noteKey({ kind: 'unknown' }, 'decision')).toBe('payouts.decide.unknown');
  });

  it('a refused approval shows its own words', async () => {
    const { deps } = throughActions([422]);
    expect(await approvePayout(deps, 'p1')).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
  });

  it('the words of a press that was not confirmed say so, what to do, and never that nothing was paid', () => {
    expect(COPY.en['payouts.unknown']).toMatch(/could not confirm.*Stay on this page.*without changing anything.*list/);
    expect(COPY.en['payouts.decide.unknown']).toMatch(/could not confirm.*list/);
    for (const key of ['payouts.unknown', 'payouts.decide.unknown'] as const) {
      expect(COPY.en[key]).not.toMatch(/nothing (was|has been)/i);
      expect(COPY.he[key]).toMatch(/לא הצלחנו לברר.*רשימ/);
      expect(COPY.he[key]).not.toContain('לא שולם');
    }
  });
});
