// T-0630 Deposits (screen rows of TST-INS-009): an amount parses to cents and anything else is refused before the
// API is called; a held pull shows its date and a returned one says so; a retry after a lost answer keeps its key
// and a new amount gets a new one; 404 and FEATURE_OFF read as sentences; an IL institution has no Deposits.
// T-2222 (TST-INS-009): a pull with no clear answer keeps its key and is said as not confirmed, through the real server action.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as actions from '../app/deposits/actions.ts';
import type { Result } from './api.ts';
import { COPY } from './i18n.ts';
import { errorKey, noteKey, parseDollars, showsDeposits, stateLine, submitPull, type AchPull, type AchPullRequest, type PullDeps } from './deposits.ts';
import type { Kept } from './keyed.ts';
import type { Landing } from './session.ts';

vi.mock('next/headers', async () => {
  const { ACCESS_HEADER, encodeLanding, LANDING_HEADER } = await import('./session.ts');
  const landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Y', market: 'US' }, role: 'finance', paymentReference: 'ZUZ-1' });
  return { headers: async () => new Headers({ [ACCESS_HEADER]: 'access', [LANDING_HEADER]: landing }), cookies: async () => ({ get: () => ({ value: 'su' }) }) };
});
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api.test/v1' }) }));

const pull = (over: Partial<AchPull> = {}): AchPull => ({ id: 'a1', state: 'on_hold', amount: { minor: '1000000', currency: 'USD' }, holdUntil: '2026-11-05', createdAt: '2026-11-02T09:00:00Z', ...over });

function fake(answers: Result<AchPull>[], stepUp = true) {
  const calls = { create: [] as { body: AchPullRequest; key: string }[], stepUp: 0 };
  let n = 0;
  const deps: PullDeps = {
    async create(body, key) {
      calls.create.push({ body, key });
      return answers.shift() ?? { ok: false, code: 'NOT_FOUND' };
    },
    async stepUp() {
      calls.stepUp += 1;
      return stepUp;
    },
    newKey: () => `key-${++n}`,
  };
  return { deps, calls };
}

describe('T-0630 Deposits', () => {
  it('parses dollars to cents and refuses anything else before calling the API', async () => {
    expect(parseDollars('10,000.50')).toBe(1_000_050n);
    expect(parseDollars('$250')).toBe(25_000n);
    for (const bad of ['', '0', '1.234', 'ten', '-5']) expect(parseDollars(bad), bad).toBeUndefined();
    const f = fake([]);
    expect(await submitPull(f.deps, '1.234', new Map())).toEqual({ kind: 'invalid' });
    expect(f.calls.create).toEqual([]);
  });

  it('a text that is not one dollar amount is refused and never pulled (TST-PO-001)', async () => {
    for (const bad of ['1,50', '1 50', '0,500', '1,0,00', '₪100']) {
      const f = fake([]);
      expect(await submitPull(f.deps, bad, new Map()), bad).toEqual({ kind: 'invalid' });
      expect(f.calls.create).toEqual([]);
    }
    expect([parseDollars('20,000.50'), parseDollars('90,071,992,547,409.93')]).toEqual([2_000_050n, 9_007_199_254_740_993n]);
    expect(COPY.en['deposits.form.problem']).toBe('Enter an amount above zero, like 10,000.00.');
    expect(COPY.he['deposits.form.problem']).toBe('יש להזין סכום גדול מאפס, למשל 10,000.00.');
  });

  it('a held pull shows its date, a settled one is the institution\'s, a returned one says so', () => {
    expect(stateLine(pull())).toEqual({ key: 'deposits.state.on_hold', vars: { date: '2026-11-05' } });
    expect(stateLine(pull({ state: 'settled' }))).toEqual({ key: 'deposits.state.settled' });
    expect(stateLine(pull({ state: 'failed', failureCode: 'VENDOR_FAILED' }))).toEqual({ key: 'deposits.state.failed', vars: { code: 'VENDOR_FAILED' } });
    expect(stateLine(pull({ state: 'processing' }))).toEqual({ key: 'deposits.state.processing' });
  });

  it('a retry of the same amount keeps its key, after a lost answer or a step-up; a new amount is a new pull', async () => {
    const f = fake([{ ok: false, code: 'UNCONFIRMED' }, { ok: false, code: 'STEP_UP_REQUIRED' }, { ok: true, value: pull() }, { ok: true, value: pull({ id: 'a2' }) }]);
    const kept: Kept = new Map();
    expect(await submitPull(f.deps, '10,000', kept)).toEqual({ kind: 'unknown' });
    expect(await submitPull(f.deps, ' 10000.00 ', kept)).toEqual({ kind: 'done', pull: pull() });
    expect(f.calls.create.map((c) => c.key)).toEqual(['key-1', 'key-1', 'key-1']);
    expect(f.calls.create[0]!.body).toEqual({ amount: { minor: '1000000', currency: 'USD' } });
    expect(f.calls.stepUp).toBe(1);
    await submitPull(f.deps, '500', kept);
    expect(f.calls.create.at(-1)!.key).toBe('key-2');
  });

  it('a cancelled passkey moves nothing; refusals read as sentences', async () => {
    const f = fake([{ ok: false, code: 'STEP_UP_REQUIRED' }], false);
    expect(await submitPull(f.deps, '100', new Map())).toEqual({ kind: 'cancelled' });
    expect(f.calls.create).toHaveLength(1);
    expect(errorKey('NOT_FOUND')).toBe('error.forbidden');
    expect(errorKey('FEATURE_OFF')).toBe('deposits.off');
    expect(errorKey('VALIDATION_FAILED')).toBe('error.generic');
    expect(errorKey('UNAUTHENTICATED')).toBe('error.signedOut');
  });

  it('only a US institution\'s finance staff see Deposits', () => {
    const at = (market: 'US' | 'IL', role: 'staff' | 'finance' | 'admin'): Landing => ({ kind: 'dashboard', institution: { id: 'i', name: 'Y', market }, role, paymentReference: 'ZUZ-1' });
    expect(showsDeposits(at('US', 'finance'))).toBe(true);
    expect(showsDeposits(at('IL', 'finance'))).toBe(false);
    expect(showsDeposits(at('US', 'staff'))).toBe(false);
    expect(showsDeposits({ kind: 'signed_out' })).toBe(false);
  });
});

/** What the API, or the network, does with one request. */
type Heard = 'no answer' | number | 'made';
const CODES: Record<number, string> = { 408: 'INTERNAL', 409: 'IDEMPOTENCY_CONFLICT', 422: 'VALIDATION_FAILED', 500: 'INTERNAL', 503: 'PROVIDER_UNAVAILABLE' };

/** The console's own server action over a stubbed API; a status with no code of ours answers as a gateway does, with a page. */
function throughAction(heard: Heard[]) {
  const keys: (string | undefined)[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    keys.push((init?.headers as Record<string, string>)['idempotency-key']);
    const a = heard.shift() ?? 'made';
    if (a === 'no answer') throw new TypeError('fetch failed');
    if (a === 'made') return Response.json(pull());
    return CODES[a] ? Response.json({ type: 'about:blank', title: 'x', status: a, code: CODES[a] }, { status: a }) : new Response('<html>gateway</html>', { status: a });
  });
  let n = 0;
  const deps: PullDeps = { create: actions.createAchPull, stepUp: async () => true, newKey: () => `key-${++n}` };
  return { deps, keys };
}

describe('a bank pull with no clear answer (T-2222, TST-INS-009)', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it.each(['no answer', 500, 502, 503, 504, 408, 409] as Heard[])('%s reads as not confirmed, and pressing again is the same request until the API answers it', async (answer) => {
    const { deps, keys } = throughAction([answer, 422, 'made', 'made']);
    const kept: Kept = new Map();
    expect(await submitPull(deps, '10,000', kept)).toEqual({ kind: 'unknown' });
    expect(noteKey({ kind: 'unknown' })).toBe('deposits.unknown');
    // The amount written another way is the same request; a later refusal does not settle it.
    expect(await submitPull(deps, '10000.00', kept)).toEqual({ kind: 'unknown' });
    expect(await submitPull(deps, '10,000', kept)).toMatchObject({ kind: 'done' });
    await submitPull(deps, '10,000', kept);
    expect(keys).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('422 with no unclear press before it shows its own words, and the next press is a new request', async () => {
    const { deps, keys } = throughAction([422, 'made']);
    const kept: Kept = new Map();
    expect(await submitPull(deps, '100', kept)).toEqual({ kind: 'error', code: 'VALIDATION_FAILED' });
    expect(noteKey({ kind: 'error', code: 'VALIDATION_FAILED' })).toBe('error.generic');
    await submitPull(deps, '100', kept);
    expect(keys).toEqual(['key-1', 'key-2']);
  });

  it('a passkey call that fails sends nothing more and reads as a cancelled one', async () => {
    const f = fake([{ ok: false, code: 'STEP_UP_REQUIRED' }]);
    f.deps.stepUp = async () => Promise.reject(new Error('network down'));
    expect(await submitPull(f.deps, '100', new Map())).toEqual({ kind: 'cancelled' });
  });

  it('the words of a press that was not confirmed say so, what to do, and never that nothing moved', () => {
    expect(COPY.en['deposits.unknown']).toMatch(/could not confirm.*Stay on this page.*without changing anything.*list/);
    expect(COPY.en['deposits.unknown']).not.toMatch(/nothing (was|has been)/i);
    expect(COPY.he['deposits.unknown']).toMatch(/לא הצלחנו לברר.*רשימ/);
    expect(COPY.he['deposits.unknown']).not.toMatch(/לא שולם|לא נמשך/);
  });
});
