// T-1933 (TST-PAY-001, TST-PAY-005, TST-PAY-006): the source of a send, what its bank answers, and the lock on the other money.
// The per-diem service is the real one (T-1937) over a fake server and a memory device. Also the low notes of the #1404 review.
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { MyPerDiem, PayApi, PerDiemApi, PerDiemSend, PerDiemSendApi } from '../../src/api.ts';
import { COPY, t } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createOpenSends } from '../../src/open-send.ts';
import { createPerDiemSends, SendBlocked, type PerDiemSends, type SendOutcome } from '../../src/per-diem-send.ts';
import { memorySession } from '../../src/session.ts';
import { createSpentFlows } from '../../src/spent-flows.ts';
import { createUnansweredAsks } from '../../src/unanswered-asks.ts';
import { amountOf, createPayModel, createWhoHandoff, diemLines, seedFromAddress, type PayDeps, type PayState } from './pay.model.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const CAL = '33333333-3333-7333-8333-333333333333';
const E1 = '44444444-4444-7444-8444-444444444444';
const E2 = '55555555-5555-7555-8555-555555555555';
const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiProblem);
const lost = () => new Error('lost');
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const sendOf = (state: string, extra: Partial<PerDiemSend> = {}): PerDiemSend => ({ id: 's1', state: state as PerDiemSend['state'], amount: usd('5000'), createdAt: '2026-12-23T00:00:00Z', ...extra });
const account = (currency: 'ILS' | 'USD', minor: string) => ({ id: currency, currency, settled: { minor, currency }, holds: { minor: '0', currency }, available: { minor, currency } });

interface World {
  perDiems: string[] | 'off';
  reach: Record<string, 'yes' | 'no' | 'down'>;
  send: PerDiemSend | ApiError | Error;
  close: { closed: true } | { closed: false; send: PerDiemSend } | ApiError;
  cancel: PerDiemSend | ApiError | Error;
  get: PerDiemSend | ApiError;
  under: PerDiemSend[];
}

function setup(over: Partial<World> = {}, initial: Parameters<typeof createPayModel>[1] = {}, extra: Partial<PayDeps> = {}) {
  const world: World = { perDiems: [E1], reach: {}, send: sendOf('settled'), close: { closed: true }, cancel: sendOf('cancelled'), get: sendOf('settled'), under: [], ...over };
  const calls: { name: string; args: unknown[] }[] = [];
  const note = (name: string, ...args: unknown[]) => void calls.push({ name, args });
  const answer = <T>(v: T | Error): Promise<T> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  const perDiemApi = {
    list: async (): Promise<{ items: MyPerDiem[] }> => {
      note('list');
      if (world.perDiems === 'off') throw refusal('FEATURE_OFF', 404);
      return { items: world.perDiems.map((enrolmentId, i) => ({ enrolmentId, institutionId: 'i', institutionName: `School ${i + 1}`, hasCard: false })) };
    },
    resolveRecipient: async (id: string) => {
      note('resolve', id);
      const r = world.reach[id] ?? 'yes';
      if (r === 'no') throw refusal('NOT_FOUND', 404);
      if (r === 'down') throw lost();
      return { partyId: BOB };
    },
    send: async (id: string, body: unknown, key: string) => (note('diem.send', id, body, key), answer(world.send)),
    sends: async () => ({ items: world.under }),
    getSend: async (id: string, sendId: string) => (note('get', id, sendId), answer(world.get)),
    cancelSend: async (id: string, sendId: string, key: string) => (note('cancel', id, sendId, key), answer(world.cancel)),
    closeSendKey: async (key: string) => (note('close', key), answer(world.close)),
  } as unknown as PerDiemApi & PerDiemSendApi;
  const pay = {
    listAccounts: async () => ({ items: [account('ILS', '100000'), account('USD', '100')] }),
    listRequests: async () => ({ items: [] }),
    resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
    preview: async (i: { amount: unknown }) => (note('preview'), { amount: i.amount }),
    send: async (i: { amount: unknown }) => (note('pay.send'), { id: 't', state: 'settled', amount: i.amount }),
    payRequest: async () => (note('pay.request'), { transfer: { id: 't', state: 'settled' } }),
    cancelTransfer: async () => ({}),
  } as unknown as PayApi;
  const items = new Map<string, string>();
  const session = memorySession('d');
  session.signIn({ accessToken: jwt(ME), refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
  let keys = 0;
  /** The service of one run of the app, over the same device. */
  const run = () => createPerDiemSends({ api: perDiemApi, openSends: createOpenSends({ getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) }), session, locks: 'one_screen', newKey: () => `diem-key-${++keys}` });
  let sends = run();
  const make = (from: Parameters<typeof createPayModel>[1] = initial) => {
    const m = createPayModel({ pay, router: memoryRouter('/pay'), newKey: () => `k-${++keys}`, now: () => new Date(), me: ME, perDiem: { api: perDiemApi, sends }, names: new Map(), ...extra }, { recipient: BOB, ...from });
    m.diemOpen();
    return m;
  };
  const restart = () => void (sends = run());
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { world, make, restart, m: make(), sends, session, named, calls, perDiemApi, pay, items };
}

/** The amount step as a screen opens it. */
async function open(m: ReturnType<typeof setup>['m']) {
  await m.load();
  await m.loadPerDiems();
}
const lines = (s: PayState, locale: 'en' | 'he' = 'en') => {
  const kept = s.lock && 'kept' in s.lock ? s.lock.kept : undefined;
  if (!kept) return [];
  const send = kept.outcome.kind === 'sent' ? (s.diemNow?.[kept.outcome.send.id] ?? kept.outcome.send) : undefined;
  return diemLines(kept.outcome, send, locale, false).map((l) => t(l.key, locale, l.vars));
};
const keptId = (s: PayState) => (s.lock && 'kept' in s.lock ? s.lock.kept?.id : undefined);
/** A sheet for one per-diem send of $50, opened. */
async function sheet(over: Partial<World> = {}, extra: Partial<PayDeps> = {}) {
  const w = setup(over, { amountText: '50', source: E1 }, extra);
  await open(w.m);
  return w;
}

describe('the source on the amount step (TST-PAY-001)', () => {
  it('with no per-diem, the list off or failing, nothing is added and the purse send is as before', async () => {
    for (const perDiems of [[], 'off'] as const) {
      const w = setup({ perDiems: perDiems as never }, { amountText: '50' });
      await open(w.m);
      expect([w.m.store.get().perDiems ?? [], w.m.store.get().source]).toEqual([[], undefined]);
      await w.m.send();
      expect([w.named('pay.send').length, w.named('diem.send').length]).toEqual([1, 0]);
    }
  });

  it('one that reaches the recipient is preselected, in dollars, before anything is typed', async () => {
    const w = setup();
    await open(w.m);
    expect(w.m.store.get()).toMatchObject({ source: E1, currency: 'USD', perDiems: [{ enrolmentId: E1, institutionName: 'School 1', reach: 'yes' }] });
  });

  it('of two, the first that reaches is preselected', async () => {
    const w = setup({ perDiems: [E1, E2], reach: { [E1]: 'no' } });
    await open(w.m);
    expect(w.m.store.get().source).toBe(E2);
  });

  it('the pass is spent before the call, and a refusal of nothing taken lets the button be pressed again', async () => {
    const saved = new Map<string, string>();
    const store = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const flow = uuidv7();
    store.issue(ME, flow);
    for (const [send, after] of [[lost(), 'unanswered'], [sendOf('settled'), 'answered']] as const) {
      const w = setup({ send }, { amountText: '50', source: E1, flow }, { spent: store });
      await open(w.m);
      let during: string | undefined;
      const call = w.perDiemApi.send;
      w.perDiemApi.send = (...args) => ((during = store.check(ME, flow)), call(...args));
      await w.m.send();
      expect([during, store.check(ME, flow)]).toEqual(['unanswered', after]);
      store.release(ME, flow);
      store.issue(ME, flow);
    }
  });

  it.each(['no', 'down'] as const)('one that does not reach (%s) is disabled with its reason, and nothing is preselected', async (reach) => {
    const w = setup({ reach: { [E1]: reach } });
    await open(w.m);
    expect(w.m.store.get().perDiems?.[0]?.reach).toBe(reach === 'no' ? 'no' : 'failed');
    expect(w.m.store.get().source).toBeUndefined();
    w.m.setSource(E1);
    expect(w.m.store.get().source).toBeUndefined();
    w.m.setAmount('5');
    w.m.goConfirm();
    expect(w.m.store.get().error?.key).toBe('pay.perDiem.choose');
    w.m.setCurrency('ILS');
    expect(w.m.store.get().source).toBe('purse');
  });

  it.each([
    ['a code', { amountText: '5', currency: 'ILS' as const }],
    ['a typed amount', { amountText: '5' }],
  ])('%s keeps its currency: no per-diem takes its place', async (_n, initial) => {
    const w = setup({}, initial);
    await open(w.m);
    expect([w.m.store.get().source, w.m.store.get().currency]).toEqual(['purse', 'ILS']);
  });

  it('the source travels in the address, a purse never does', async () => {
    const router = memoryRouter('/pay');
    const w = setup({}, {}, { router });
    await open(w.m);
    w.m.setAmount('50');
    w.m.goConfirm();
    expect(router.current()).toContain(`from=${E1}`);
    w.m.setCurrency('ILS');
    w.m.goConfirm();
    expect(router.current()).not.toContain('from=');
  });

  it('an enrolment in the address that is not in the list, or a list that fails, sends nothing', async () => {
    for (const over of [{ perDiems: [E2] }, { perDiems: 'off' as const }]) {
      const w = setup(over, { amountText: '50', source: E1 });
      await open(w.m);
      await w.m.send();
      expect([w.named('diem.send').length, w.named('pay.send').length, w.m.store.get().error?.key]).toEqual([0, 0, 'pay.perDiem.gone']);
    }
  });

  it('dollars whatever purse was chosen, no purse balance compared and no preview asked (TST-PAY-006)', async () => {
    const w = setup({}, {});
    await open(w.m);
    w.m.setCurrency('ILS');
    w.m.setSource(E1);
    w.m.setAmount('50');
    await w.m.previewSend();
    await w.m.send();
    expect(w.named('diem.send')[0]!.args.slice(0, 2)).toEqual([E1, { toPartyId: BOB, amount: usd('5000') }]);
    expect([w.named('preview').length, w.named('pay.send').length]).toEqual([0, 0]);
  });
});

describe('no fallback from a per-diem, and none to one', () => {
  it.each([
    ['off', refusal('FEATURE_OFF', 404)],
    ['unavailable', refusal('PROVIDER_UNAVAILABLE', 503)],
    ['insufficient', refusal('INSUFFICIENT_FUNDS', 422)],
    ['not found', refusal('NOT_FOUND', 404)],
    ['conflict', refusal('IDEMPOTENCY_CONFLICT', 409)],
    ['network', lost()],
  ])('%s leaves the purse send uncalled', async (_n, send) => {
    const w = await sheet({ send });
    await w.m.send();
    await w.m.send();
    expect(w.named('pay.send')).toEqual([]);
  });

  it('a purse source never calls the per-diem', async () => {
    const w = setup({}, { amountText: '5', currency: 'ILS' });
    await open(w.m);
    await w.m.send();
    expect([w.named('pay.send').length, w.named('diem.send').length]).toEqual([1, 0]);
  });
});

describe('with a key open (TST-PAY-005)', () => {
  it('a lost answer, the sheet closed and opened, then sent: one key', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    w.m.closeConfirm();
    w.world.send = sendOf('pending');
    const again = w.make({ amountText: '50', source: E1 });
    await open(again);
    await again.send();
    expect(w.named('diem.send').map((c) => c.args[2])).toEqual(['diem-key-1', 'diem-key-1']);
  });

  it('a blocked purse send leaves its pass free, and the lost one stays spent', async () => {
    const saved = new Map<string, string>();
    const spent = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const [first, second] = [uuidv7(), uuidv7()];
    spent.issue(ME, first);
    spent.issue(ME, second);
    const w = setup({ send: lost() }, { amountText: '50', source: E1, flow: first }, { spent });
    await open(w.m);
    await w.m.send();
    const purse = w.make({ amountText: '5', currency: 'ILS', flow: second });
    await open(purse);
    await purse.send();
    // Nothing of the blocked one left; the first still has no answer.
    expect([spent.check(ME, second), spent.check(ME, first)]).toEqual(['free', 'unanswered']);
  });

  it('a purse send and a paid request make no call, and say why', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    const purse = w.make({ amountText: '5', currency: 'ILS' });
    await open(purse);
    await purse.send();
    expect([purse.store.get().error?.key, purse.store.get().busy]).toEqual(['pay.perDiem.blocked', false]);
    await purse.payRequest('r');
    expect(purse.store.get().error?.key).toBe('pay.perDiem.blocked');
    expect([w.named('pay.send').length, w.named('pay.request').length]).toEqual([0, 0]);
    expect(purse.store.get().lock?.state).toBe('locked');
    // The pass of the blocked send never left: it can be pressed again.
    w.world.close = { closed: true };
    await purse.diemCheck();
    await purse.diemDismiss(keptId(purse.store.get())!);
    await purse.send();
    expect(w.named('pay.send').length).toBe(1);
  });

  it('Try again sends under the same key; Check and stop says what it found', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    expect([w.m.store.get().diemOver, w.m.store.get().lock]).toEqual([true, { state: 'locked', retry: true }]);
    w.world.send = refusal('LIMIT_EXCEEDED', 422);
    await w.m.diemRetry();
    expect(w.m.store.get().diemSaid?.key).toBe('pay.amount.overLimitNoAmount');
    w.world.close = refusal('RATE_LIMITED', 429);
    await w.m.diemCheck();
    expect(w.m.store.get().diemSaid?.key).toBe('pay.perDiem.wait');
    w.world.close = refusal('FEATURE_OFF', 404);
    await w.m.diemCheck();
    expect(w.m.store.get().lock?.state).toBe('locked');
    w.world.close = { closed: true };
    await w.m.diemCheck();
    expect(lines(w.m.store.get())).toEqual([COPY.en['pay.perDiem.nothing']]);
    expect(w.m.store.get().diemOver).toBe(false);
    expect(await w.m.diemDismiss(keptId(w.m.store.get())!)).toBe(true);
    w.world.send = sendOf('settled');
    await w.m.send();
    expect(w.named('diem.send').at(-1)!.args[2]).not.toBe('diem-key-1');
  });

  it('other_operation and one_settled never say nothing was sent', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    w.world.close = refusal('IDEMPOTENCY_CONFLICT', 409, { reason: 'other_operation' });
    await w.m.diemCheck();
    for (const locale of ['en', 'he'] as const) expect(lines(w.m.store.get(), locale)).toEqual([COPY[locale]['pay.perDiem.lookFirst']]);
    expect(diemLines({ kind: 'one_settled' }, undefined, 'en', false).map((l) => l.key)).toEqual(['pay.perDiem.oneSettled']);
    expect(COPY.en['pay.perDiem.oneSettled']).not.toMatch(/nothing was sent/i);
  });

  it('a kept outcome stays until dismissed, on any screen, with the list off', async () => {
    const w = await sheet({ send: sendOf('settled') });
    await w.m.send();
    w.world.perDiems = 'off';
    const home = w.make({});
    await home.load();
    expect(lines(home.store.get())).toEqual(['Sent ⁨$50.00⁩.']);
    w.m.closeConfirm();
    expect(keptId(w.make({}).store.get())).toBeDefined();
    await home.diemDismiss(keptId(home.store.get())!);
    expect(lines(w.make({}).store.get())).toEqual([]);
  });

  it('a send not confirmed yet is shown first, and goes out once confirmed', async () => {
    const w = await sheet({ under: [sendOf('held', { id: 'old', recipientName: 'Cal' })] });
    await w.m.send();
    expect(w.m.store.get().diemOthers?.map((s) => s.id)).toEqual(['old']);
    expect(w.named('diem.send')).toEqual([]);
    await w.m.diemConfirm();
    expect([w.named('diem.send').length, w.m.store.get().diemOthers]).toEqual([1, undefined]);
  });
});

describe('every other answer of the service (T-1738 item 6)', () => {
  it.each([
    [{ kind: 'wait' }, 'pay.perDiem.wait'],
    [{ kind: 'check_failed' }, 'pay.perDiem.checkFailed'],
    [{ kind: 'no_locks' }, 'pay.perDiem.noLocks'],
    [{ kind: 'busy' }, 'pay.perDiem.busy'],
    [{ kind: 'signed_out' }, 'pay.perDiem.signedOut'],
    [{ kind: 'cleared' }, 'pay.perDiem.cleared'],
    [{ kind: 'locked' }, undefined],
    [{ kind: 'unwritable' }, undefined],
    [{ kind: 'unreadable', clearable: true }, undefined],
    [{ kind: 'unseen', kept: { id: 1, outcome: { kind: 'one_settled' } } }, undefined],
  ] as [SendOutcome, string | undefined][])('%o: its words, the sheet not over, and the pass free again', async (outcome, key) => {
    const saved = new Map<string, string>();
    const spent = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const flow = uuidv7();
    spent.issue(ME, flow);
    const base = setup();
    const sends = { ...base.sends, send: async () => outcome } as PerDiemSends;
    const w = setup({}, { amountText: '50', source: E1, flow }, { spent, perDiem: { api: base.perDiemApi, sends } });
    await open(w.m);
    await w.m.send();
    expect([w.m.store.get().diemSaid?.key, w.m.store.get().diemOver ?? false, w.m.store.get().busy, spent.check(ME, flow)]).toEqual([key, false, false, 'free']);
    if (key) for (const locale of ['en', 'he'] as const) expect(COPY[locale][key as keyof (typeof COPY)['en']]).toBeTruthy();
  });

  it('a record that cannot be read can be cleared, after the sends under way are confirmed', async () => {
    const w = setup({ under: [sendOf('in_review', { id: 'old' })] });
    const seenBy: (readonly string[] | undefined)[] = [];
    const sends = { ...w.sends, clearUnreadable: async (seen?: readonly string[]) => (seenBy.push(seen), seen?.length ? ({ kind: 'cleared' } as const) : ({ kind: 'confirm', sends: w.world.under } as const)) } as PerDiemSends;
    const m = setup({}, {}, { perDiem: { api: w.perDiemApi, sends } }).m;
    await m.diemClear();
    expect(m.store.get().diemOthers?.length).toBe(1);
    await m.diemConfirm();
    expect([seenBy, m.store.get().diemSaid?.key]).toEqual([[[], ['old']], 'pay.perDiem.cleared']);
  });
});

describe('the bank’s answer (REQ-PAY-003)', () => {
  it.each(['en', 'he'] as const)('each state has its line, and only settled says sent (%s)', (locale) => {
    const say = (state: string, extra: Partial<PerDiemSend> = {}) => diemLines({ kind: 'sent', send: sendOf(state, extra) }, sendOf(state, extra), locale, false).map((l) => t(l.key, locale, l.vars)).join(' ');
    const key = { settled: 'pay.perDiem.settled', pending: 'pay.perDiem.pending', held: 'pay.perDiem.held', failed: 'pay.perDiem.failed', returned: 'pay.perDiem.returned', in_review: 'pay.perDiem.inReview', cancelled: 'pay.perDiem.cancelled' } as const;
    for (const [state, k] of Object.entries(key)) expect(say(state, { holdReleasesAt: '2026-12-24T09:00:00Z' })).toContain(COPY[locale][k].split('{')[0]);
    expect(say('something_new')).toBe(say('pending'));
    if (locale === 'en') for (const state of ['pending', 'held', 'in_review', 'something_new']) expect(say(state, { recipientName: 'Ann' })).not.toMatch(/\bsent\b/i);
    expect(say('settled', { recipientName: 'Ann' })).toContain('\u2068Ann\u2069');
  });

  it.each(['INSUFFICIENT_FUNDS', 'SENDER_ACCOUNT_UNAVAILABLE', 'RECIPIENT_UNAVAILABLE', 'NOT_SENT', 'RECOVERY_HOLD'] as const)('%s has its own words', (code) => {
    expect(diemLines({ kind: 'sent', send: sendOf('failed') }, sendOf('failed', { failureCode: code }), 'en', false).map((l) => l.key)).toEqual([`pay.perDiem.failed.${code}`]);
  });

  it('a cancelled send carries the recovery words when it has that code, and lookFirst is added', () => {
    expect(diemLines({ kind: 'sent', send: sendOf('cancelled'), lookFirst: true }, sendOf('cancelled', { failureCode: 'RECOVERY_HOLD' }), 'en', false).map((l) => l.key)).toEqual(['pay.perDiem.failed.RECOVERY_HOLD', 'pay.perDiem.lookFirst']);
  });

  it('a 422 usd_only says this member does not receive dollars', async () => {
    const w = await sheet({ send: refusal('VALIDATION_FAILED', 422, { reason: 'usd_only' }) });
    await w.m.send();
    expect(lines(w.m.store.get())).toEqual([COPY.en['pay.perDiem.usdOnly']]);
  });

  it('a held send is cancelled with a key, and a 409 reads it again', async () => {
    const w = await sheet({ send: sendOf('held', { holdReleasesAt: '2026-12-24T09:00:00Z' }), cancel: refusal('IDEMPOTENCY_CONFLICT', 409), get: sendOf('pending') });
    await w.m.send();
    await w.m.diemCancel('s1');
    expect(w.named('cancel')[0]!.args.slice(0, 2)).toEqual([E1, 's1']);
    expect(String(w.named('cancel')[0]!.args[2]).length).toBeGreaterThan(0);
    expect(w.m.store.get().diemNow?.['s1']?.state).toBe('pending');
    w.world.cancel = sendOf('cancelled');
    await w.m.diemCancel('s1');
    expect(lines(w.m.store.get())).toEqual([COPY.en['pay.perDiem.cancelled']]);
  });

  it('on a screen that did not send it, the enrolment is found for a cancel and a re-read', async () => {
    const w = await sheet({ send: sendOf('pending'), perDiems: [E2, E1] });
    w.m.setSource(E1);
    await w.m.send();
    const home = w.make({});
    w.world.get = sendOf('settled');
    await home.diemAsk('s1');
    expect(home.store.get().diemNow?.['s1']?.state).toBe('settled');
  });

  it('the five answers go out with the send, and a refused field returns to its step', async () => {
    const handoff = createWhoHandoff();
    handoff.write({ me: ME, recipient: BOB, name: 'Bob', category: 'other', israelConnection: 'here', basis: 'other', organizationId: 'o1', done: true });
    const w = setup({ send: refusal('VALIDATION_FAILED', 422, { field: 'recipientContext.qualificationBasis' }) }, { amountText: '50', source: E1 }, { whoHandoff: handoff, capabilities: async () => ({ features: { 'phase1.recipientContext': true, 'phase1.sendWizard': true } }) });
    await open(w.m);
    await w.m.loadContext();
    await w.m.send();
    expect((w.named('diem.send')[0]!.args[1] as { recipientContext: unknown }).recipientContext).toEqual({ recipientName: 'Bob', category: 'other', israelConnection: 'here', qualificationBasis: 'other', organizationId: 'o1' });
    expect([w.m.store.get().error?.key, w.m.store.get().who.problem]).toEqual(['pay.who.refused', 'basis']);
    w.m.backToWho();
    await tick();
    expect(keptId(w.m.store.get())).toBeUndefined();
  });
});

describe('the low notes of the #1404 review', () => {
  const asks = () => createUnansweredAsks();
  async function leftRequest(w: ReturnType<typeof setup>, to: string) {
    const m = w.make({ recipient: to, amountText: '50', currency: 'ILS' });
    await m.resolveRecipient();
    const leave = m.attach('request');
    let done!: () => void;
    (w.pay as { createRequest: unknown }).createRequest = () => new Promise((r) => (done = () => r({ id: 'r', status: 'open' })));
    const out = m.request();
    if (!done) {
      await m.request();
    }
    leave();
    done();
    await out;
  }

  it('1: a late request names the person when the name is known, isolated, and never an id', async () => {
    const names = new Map<string, string>();
    const w = setup({}, {}, { asks: asks(), names });
    await leftRequest(w, BOB);
    const m = w.make({});
    expect(m.lateWords('request').map((l) => [l.key, l.vars])).toEqual([['pay.ask.landed.requestTo', { amount: '₪50.00', name: 'Bob E.' }]]);
    names.clear();
    expect(m.lateWords('request').map((l) => [l.key, l.vars])).toEqual([['pay.ask.landed.request', { amount: '₪50.00' }]]);
    expect(JSON.stringify(m.lateWords('request').map((l) => l.vars))).not.toContain(BOB);
  });

  it('1: a name one member read is never said to another', async () => {
    const names = new Map<string, string>();
    const w = setup({}, {}, { asks: asks(), names });
    await leftRequest(w, BOB);
    const other = createPayModel({ pay: w.pay, router: memoryRouter('/pay'), newKey: () => 'k', now: () => new Date(), me: CAL, names, asks: asks() });
    other.knowName(BOB, 'Robert');
    expect(w.make({}).lateWords('request')[0]!.vars.name).toBe('Bob E.');
  });

  it.each(['closed', 'signed out'] as const)('2: a preview retired by a send is not asked again once the sheet is %s', async (how) => {
    let who = ME;
    const w = setup({}, { amountText: '5', currency: 'ILS' }, { member: () => who });
    let previews = 0;
    let fail!: (e: unknown) => void;
    (w.pay as { preview: unknown }).preview = () => (previews++, new Promise(() => undefined));
    (w.pay as { send: unknown }).send = () => new Promise((_, j) => (fail = j));
    void w.m.previewSend();
    const out = w.m.send();
    await tick();
    if (how === 'closed') w.m.closeConfirm();
    else who = CAL;
    fail(refusal('LIMIT_EXCEEDED', 422));
    await out;
    expect(previews).toBe(1);
  });

  it('3: a list asked before a cancel does not put the row back as open', async () => {
    const w = setup();
    const row = { id: 'r', status: 'open', requesterPartyId: ME, payerPartyId: BOB, amount: { minor: '1', currency: 'ILS' }, createdAt: 'x', expiresAt: 'x' };
    let late!: () => void;
    let first = true;
    (w.pay as { listRequests: unknown }).listRequests = () => (first ? ((first = false), Promise.resolve({ items: [row] })) : new Promise((r) => (late = () => r({ items: [row] }))));
    (w.pay as { cancelRequest: unknown }).cancelRequest = async () => ({ ...row, status: 'cancelled' });
    await w.m.load();
    const loading = w.m.load();
    await w.m.cancelRequest('r');
    late();
    await loading;
    expect(w.m.store.get().requests.map((r) => r.status)).toEqual(['cancelled']);
  });

  it('4: organizations read for another member are dropped, and no handoff is written', async () => {
    let who = ME;
    let answer!: () => void;
    const written: unknown[] = [];
    const w = setup({}, {}, { member: () => who, whoHandoff: { read: () => undefined, write: (e) => void written.push(e), clear: () => undefined }, capabilities: async () => ({ features: { 'phase1.recipientContext': true, 'phase1.sendWizard': true } }) });
    (w.pay as { organizations: unknown }).organizations = () => new Promise((r) => (answer = () => r({ items: [{ id: 'o', name: 'O' }] })));
    await w.m.loadContext();
    const out = w.m.loadOrganizations();
    who = CAL;
    answer();
    await out;
    expect([w.m.store.get().who.organizations.items, w.m.store.get().who.organizationId, written]).toEqual([[], undefined, []]);
  });
});

/** A screen's model as `usePayModel` makes it: from the address the step before pushed. */
function screenAt(w: ReturnType<typeof setup>, address: string, extra: Partial<PayDeps> = {}) {
  const router = memoryRouter(address);
  const params = Object.fromEntries(new URLSearchParams(address.split('?')[1] ?? ''));
  const m = createPayModel({ pay: w.pay, router, newKey: () => 'k', now: () => new Date(), me: ME, perDiem: { api: w.perDiemApi, sends: w.sends }, names: new Map(), ...extra }, seedFromAddress(params));
  m.diemOpen();
  return { m, router };
}

describe('the source through the addresses of the flow (review 1)', () => {
  const wizard = { whoHandoff: createWhoHandoff(), capabilities: async () => ({ features: { 'phase1.recipientContext': true, 'phase1.sendWizard': true } }) };
  async function toAmount(w: ReturnType<typeof setup>, extra: Partial<PayDeps> = {}) {
    const recipient = screenAt(w, '/pay/recipient', extra);
    recipient.m.setRecipient(BOB);
    await recipient.m.goAmount();
    const amount = screenAt(w, recipient.router.current(), extra);
    await open(amount.m);
    return { amount, from: recipient.router.current() };
  }

  it('the recipient step leads to an amount step with the per-diem preselected, the wallet second', async () => {
    const w = setup();
    const { amount, from } = await toAmount(w);
    expect(from).toContain('currency=ILS');
    expect([amount.m.store.get().source, amount.m.store.get().currency]).toEqual([E1, 'USD']);
  });

  it('one that cannot reach the person leaves nothing preselected', async () => {
    const w = setup({ reach: { [E1]: 'no' } });
    const { amount } = await toAmount(w);
    expect(amount.m.store.get().source).toBeUndefined();
  });

  it('through the who step, and back to it from the sheet of a purse send', async () => {
    const w = setup();
    const recipient = screenAt(w, '/pay/recipient', wizard);
    recipient.m.setRecipient(BOB);
    await recipient.m.goAmount();
    expect(recipient.router.current()).toContain('/pay/who?');
    const who = screenAt(w, recipient.router.current(), wizard);
    await who.m.loadContext();
    who.m.setWhoName('Bob');
    who.m.setContextCategory('other');
    who.m.setContextConnection('here');
    who.m.setQualificationBasis('other');
    (w.pay as { organizations: unknown }).organizations = async () => ({ items: [{ id: 'o', name: 'O' }] });
    await who.m.loadOrganizations();
    who.m.goWhoNext();
    const amount = screenAt(w, who.router.current(), wizard);
    await open(amount.m);
    expect(amount.m.store.get().source).toBe(E1);
    // A purse the member tapped, with an amount typed for it, is still the choice after going back.
    amount.m.setCurrency('ILS');
    amount.m.setAmount('5');
    amount.m.goConfirm();
    const sheetAt = screenAt(w, amount.router.current(), wizard);
    await sheetAt.m.loadContext();
    sheetAt.m.backToWho();
    const whoAgain = screenAt(w, sheetAt.router.current(), wizard);
    await whoAgain.m.loadContext();
    await whoAgain.m.loadOrganizations();
    whoAgain.m.goWhoNext();
    const back = screenAt(w, whoAgain.router.current(), wizard);
    await open(back.m);
    expect([back.m.store.get().source, back.m.store.get().currency]).toEqual(['purse', 'ILS']);
  });
});

describe('an older send and this sheet (review 3)', () => {
  /** A lost $50 to Cal, then a sheet for $50 to Bob. */
  async function older(over: Partial<World> = {}) {
    const w = setup({ send: lost(), ...over }, { amountText: '50', source: E1, recipient: CAL });
    await open(w.m);
    await w.m.send();
    const bob = w.make({ amountText: '50', source: E1 });
    await open(bob);
    return { w, bob };
  }

  it.each(['diemRetry', 'diemCheck'] as const)('%s settles it, and this payment stays unsent and sendable', async (press) => {
    const { w, bob } = await older();
    w.world.send = sendOf('settled');
    w.world.close = { closed: false, send: sendOf('settled') };
    await bob[press]();
    expect([bob.store.get().diemOver ?? false, bob.store.get().diemMine]).toEqual([false, undefined]);
    await bob.diemDismiss(keptId(bob.store.get())!);
    await bob.send();
    expect(w.named('diem.send').at(-1)!.args[1]).toMatchObject({ toPartyId: BOB });
    expect(bob.store.get().diemOver).toBe(true);
    expect(bob.store.get().diemMine).toBeDefined();
  });

  it('this sheet’s own send, settled by Try again, is this sheet’s', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    w.world.send = sendOf('settled');
    await w.m.diemRetry();
    const s = w.m.store.get();
    expect([s.diemOver, s.lock && 'kept' in s.lock && s.lock.kept?.outcome === s.diemMine]).toEqual([true, true]);
  });

  it('with a second key open, a check does not say which was settled, and the sheet sends nothing more', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    // Another tab's key, on the record beside this run's.
    w.items.set(`zuz.openSend.${ME}`, 'another-tab-key');
    w.world.close = { closed: false, send: sendOf('settled') };
    await w.m.diemCheck();
    expect([w.m.store.get().diemMine, w.m.store.get().diemOver]).toEqual([undefined, true]);
    w.world.close = { closed: true };
    await w.m.diemCheck();
    expect(w.m.store.get().diemOver).toBe(true);
  });
});

describe('after a key is settled (review 4)', () => {
  const flows = () => {
    const saved = new Map<string, string>();
    const spent = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const flow = uuidv7();
    spent.issue(ME, flow);
    return { spent, flow };
  };

  it.each([
    ['Try again', 'diemRetry', 'answered'],
    ['Check and stop, sent', 'diemCheck', 'answered'],
    ['Check and stop, nothing sent', 'diemCheck', 'free'],
  ] as const)('%s on another screen: the pass no longer says it got no answer', async (name, press, after) => {
    const { spent, flow } = flows();
    const w = setup({ send: lost() }, { amountText: '50', source: E1, flow }, { spent });
    await open(w.m);
    await w.m.send();
    const home = w.make({});
    w.world.send = sendOf('settled');
    w.world.close = name.endsWith('nothing sent') ? { closed: true } : { closed: false, send: sendOf('settled') };
    await home[press]();
    expect(spent.check(ME, flow)).toBe(after);
  });

  it('after a restart, a check on the sheet of the address takes the words away', async () => {
    const { spent, flow } = flows();
    spent.mark(ME, flow);
    const w = setup({ close: { closed: false, send: sendOf('settled') } }, { source: E1, amountText: '50', flow }, { spent });
    w.items.set(`zuz.openSend.${ME}`, 'key-from-before');
    await open(w.m);
    expect(w.m.store.get().unanswered).toBe(true);
    await w.m.diemCheck();
    expect([w.m.store.get().unanswered, spent.check(ME, flow)]).toEqual([false, 'answered']);
  });

  it('a slower read never overwrites a newer state', async () => {
    const w = await sheet({ send: sendOf('held') });
    await w.m.send();
    let slow!: (s: PerDiemSend) => void;
    const get = w.perDiemApi.getSend;
    w.perDiemApi.getSend = () => new Promise<PerDiemSend>((r) => (slow = r));
    const asking = w.m.diemAsk('s1');
    await tick();
    w.perDiemApi.getSend = get;
    await w.m.diemCancel('s1');
    slow(sendOf('held'));
    await asking;
    expect(w.m.store.get().diemNow?.['s1']?.state).toBe('cancelled');
  });

  it.each([
    ['insufficient', refusal('INSUFFICIENT_FUNDS', 422), 'pay.perDiem.refused.fundsNoAmount'],
    ['conflict', refusal('IDEMPOTENCY_CONFLICT', 409), 'pay.perDiem.refused.conflict'],
    ['not found', refusal('NOT_FOUND', 404), 'pay.perDiem.cannotPay'],
    ['unavailable', refusal('PROVIDER_UNAVAILABLE', 503), 'pay.perDiem.refused.unavailable'],
  ] as const)('a per-diem refusal (%s) has its own words', (_n, error, key) => {
    for (const locale of ['en', 'he'] as const) {
      const said = diemLines({ kind: 'nothing_sent', problem: error.problem }, undefined, locale, false).map((l) => t(l.key, locale, l.vars));
      expect(said[0]).toBe((COPY[locale] as Record<string, string>)[key]);
      expect(said.join(' ')).not.toMatch(/purse|request|ארנק|הבקשה/i);
    }
  });
});

describe('a pass of an earlier run (review 5)', () => {
  it('is marked answered and never released, whichever key a check settles', async () => {
    const saved = new Map<string, string>();
    const spent = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const [first, second] = [uuidv7(), uuidv7()];
    spent.issue(ME, first);
    spent.issue(ME, second);
    const bob = { amountText: '50', source: E1, flow: first };
    const w = setup({ send: lost() }, bob, { spent });
    await open(w.m);
    await w.m.send();
    w.restart();
    const home = w.make({});
    w.world.close = { closed: false, send: sendOf('settled') };
    await home.diemCheck();
    await home.diemDismiss(keptId(home.store.get())!);
    const cal = w.make({ recipient: CAL, amountText: '50', source: E1, flow: second });
    await open(cal);
    await cal.send();
    // Back in the browser to Bob's sheet: the check is of Cal's key.
    const back = w.make(bob);
    await open(back);
    w.world.close = { closed: true };
    await back.diemCheck();
    expect([spent.check(ME, first), spent.check(ME, second)]).toEqual(['answered', 'free']);
    expect(w.make(bob).store.get().amountText).toBe('');
  });
});

describe('a figure typed while the account is checked (review 5)', () => {
  /** The amount step with the reach still unanswered; `usd`: the shekel purse is empty, so the figure has a dollar sign. */
  async function typing(usd_: boolean, reach: 'yes' | 'no' = 'yes', readBalances = true) {
    const w = setup({ reach: { [E1]: reach } }, {});
    if (usd_) (w.pay as { listAccounts: unknown }).listAccounts = async () => ({ items: [account('ILS', '0'), account('USD', '10000')] });
    let come!: () => void;
    const gate = new Promise<void>((r) => (come = r));
    const resolve = w.perDiemApi.resolveRecipient;
    w.perDiemApi.resolveRecipient = async (...args) => (await gate, resolve(...args));
    if (readBalances) await w.m.load();
    const checking = w.m.loadPerDiems();
    await tick();
    w.m.setAmount('5');
    w.m.goConfirm();
    const before = [w.m.store.get().source, w.m.store.get().error?.key];
    return { w, before, done: async () => (come(), await checking) };
  }

  it('fixes no source while the check is out', async () => {
    const { before } = await typing(true);
    expect(before).toEqual([undefined, 'pay.perDiem.choose']);
  });

  it('typed as dollars: the per-diem that reaches is preselected', async () => {
    const t = await typing(true);
    await t.done();
    expect([t.w.m.store.get().source, t.w.m.store.get().currency, t.w.m.store.get().amountText]).toEqual([E1, 'USD', '5']);
  });

  it('typed under the shekel sign: it stays, and nothing is selected until a tap', async () => {
    const t = await typing(false);
    await t.done();
    expect([t.w.m.store.get().source, t.w.m.store.get().currency, t.w.m.store.get().amountText]).toEqual([undefined, 'ILS', '5']);
  });

  it('with a per-diem that cannot reach the person, nothing is selected', async () => {
    const t = await typing(true, 'no');
    await t.done();
    expect(t.w.m.store.get().source).toBeUndefined();
  });

  it('keeps its currency when the balances come after it', async () => {
    const t = await typing(true, 'yes', false);
    await t.w.m.load();
    expect(t.w.m.store.get().currency).toBe('ILS');
  });

  it('Continue also waits while the list itself is being read', async () => {
    const w = setup({}, {});
    w.perDiemApi.list = () => new Promise(() => undefined);
    void w.m.loadPerDiems();
    w.m.setAmount('5');
    w.m.goConfirm();
    expect(w.m.store.get().error?.key).toBe('pay.perDiem.choose');
  });
});

describe('words (review 5)', () => {
  it.each([
    ['unavailable', refusal('PROVIDER_UNAVAILABLE', 503)],
    ['gone', refusal('NOT_FOUND', 404)],
    ['network', lost()],
  ])('a cancel that fails (%s) has its own words', async (_n, cancel) => {
    const w = await sheet({ send: sendOf('held'), cancel });
    await w.m.send();
    await w.m.diemCancel('s1');
    expect(w.m.store.get().diemSaid?.key).toBe('pay.perDiem.cancelFailed');
    for (const locale of ['en', 'he'] as const) expect((COPY[locale] as Record<string, string>)['pay.perDiem.cancelFailed']).toBeTruthy();
  });

  it('Hebrew has one word for per-diem', () => {
    expect(Object.entries(COPY.he).filter(([, v]) => /אש[״"]ל|דמי היום|דמי יום|דמי ה?כלכלה/.test(v)).map(([k]) => k)).toEqual([]);
  });
});

describe('the purse while another tab has a press out (T-1974)', () => {
  it.each(['send', 'payRequest'] as const)('%s makes no call and says another payment is under way', async (press) => {
    const base = setup();
    const sends = { ...base.sends, pass: async () => Promise.reject(new SendBlocked('busy')) } as PerDiemSends;
    const w = setup({}, { amountText: '5', currency: 'ILS' }, { perDiem: { api: base.perDiemApi, sends } });
    await open(w.m);
    await (press === 'send' ? w.m.send() : w.m.payRequest('r'));
    expect([w.m.store.get().error?.key, w.m.store.get().busy, w.named('pay.send').length + w.named('pay.request').length]).toEqual(['pay.perDiem.busy', false, 0]);
  });
});

describe('a purse call that does not end, and one that was not made (T-1974)', () => {
  it('says the member was signed out, not that a per-diem waits', async () => {
    const base = setup();
    const sends = { ...base.sends, pass: async () => Promise.reject(new SendBlocked('signed_out')) } as PerDiemSends;
    const w = setup({}, { amountText: '5', currency: 'ILS' }, { perDiem: { api: base.perDiemApi, sends } });
    await open(w.m);
    await w.m.send();
    expect(w.m.store.get().error?.key).toBe('pay.perDiem.signedOut');
  });

  it('is marked as out only while it is, so a screen can say what to do', async () => {
    const w = setup({}, { amountText: '5', currency: 'ILS' });
    let done!: () => void;
    (w.pay as { send: unknown }).send = () => new Promise((r) => (done = () => r({ id: 't', state: 'settled', amount: { minor: '500', currency: 'ILS' } })));
    await open(w.m);
    const out = w.m.send();
    await tick();
    expect(w.m.store.get().paying).toBe(true);
    done();
    await out;
    expect(w.m.store.get().paying).toBe(false);
  });

  it('the words for a taken lock say a payment is still being made and what to do', () => {
    expect(COPY.en['pay.perDiem.busy']).toMatch(/still being made.*close that tab.*activity/i);
    expect(COPY.en['pay.perDiem.dismissBusy']).toMatch(/still being made.*close that tab/i);
  });
});

describe('the third review of #1420', () => {
  it('a check of a key another tab sent gives no amount of an earlier payment of this tab', async () => {
    const w = await sheet({ send: lost() });
    await w.m.send();
    w.world.send = sendOf('settled');
    await w.m.diemRetry();
    await w.m.diemDismiss(keptId(w.m.store.get())!);
    // The other tab, with its own service over the same record, loses a payment of $700.
    w.restart();
    const other = w.make({ recipient: CAL, amountText: '700', source: E1 });
    await open(other);
    w.world.send = lost();
    await other.send();
    expect(w.named('diem.send')).toHaveLength(3);
    await w.m.diemCheck();
    const kept = w.m.store.get().lock;
    const outcome = kept && 'kept' in kept ? kept.kept?.outcome : undefined;
    expect(outcome?.kind).toBe('nothing_sent');
    expect(amountOf(outcome!)).toBeUndefined();
  });

  it('"Yes, this is another payment" sends nothing when the pass was paid in another tab', async () => {
    const saved = new Map<string, string>();
    const spent = createSpentFlows({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) });
    const flow = uuidv7();
    spent.issue(ME, flow);
    const bob = { amountText: '50', source: E1, flow };
    const w = setup({ under: [sendOf('held', { id: 'old', recipientName: 'Cal' })] }, bob, { spent });
    await open(w.m);
    await w.m.send();
    expect(w.m.store.get().diemOthers).toHaveLength(1);
    const duplicate = w.make(bob);
    await open(duplicate);
    w.world.under = [];
    await duplicate.send();
    expect(w.named('diem.send')).toHaveLength(1);
    await duplicate.diemDismiss(keptId(duplicate.store.get())!);
    await w.m.diemConfirm();
    expect(w.named('diem.send')).toHaveLength(1);
    expect([w.m.store.get().amountText, w.m.store.get().diemOthers]).toEqual(['', undefined]);
  });
});

// T-1739: the flow the account screen opens (`from` and `currency=USD`, nothing typed yet) keeps that account through the steps.
describe('a flow opened from the account screen (T-1739, TST-PAY-001)', () => {
  const seed = () => seedFromAddress({ from: E2, currency: 'USD' });
  const address = (href: string) => Object.fromEntries(new URLSearchParams(href.slice(href.indexOf('?') + 1)));

  it('keeps its source through the recipient, the questions and the amount', async () => {
    const router = memoryRouter('/per-diem');
    const capabilities = async () => ({ features: { 'phase1.recipientContext': true, 'phase1.sendWizard': true } });
    const w = setup({ perDiems: [E1, E2] }, {}, { router, capabilities });
    const step = async (from: ReturnType<typeof seed>) => {
      const m = createPayModel({ pay: w.pay, router, newKey: () => 'k-step', now: () => new Date(), me: ME, perDiem: { api: w.perDiemApi, sends: w.sends }, names: new Map(), whoHandoff: createWhoHandoff(), capabilities }, from);
      await m.load();
      return m;
    };
    const who = await step(seed());
    who.setRecipient(BOB);
    await who.goAmount();
    expect(router.current()).toMatch(/^\/pay\/who\?/);
    expect(address(router.current())).toMatchObject({ from: E2, currency: 'USD' });

    const questions = await step(seedFromAddress(address(router.current())));
    await questions.loadContext();
    await questions.loadPerDiems();
    expect(questions.store.get().source).toBe(E2);

    const amount = await step(seedFromAddress(address(router.current())));
    await amount.loadPerDiems();
    // The second account stays, though the first reaches the person too.
    expect(amount.store.get()).toMatchObject({ source: E2, currency: 'USD' });
    amount.setAmount('12');
    amount.goConfirm();
    expect(router.current()).toMatch(/^\/pay\/confirm\?/);
    expect(address(router.current())).toMatchObject({ from: E2, currency: 'USD', amount: '12' });
  });

  // A shekel code must never be read as dollars from the account: the code's currency wins, as T-1933 has it.
  it.each([
    ['ILS', { amount: '5.00', currency: 'ILS' }, undefined],
    ['USD', { amount: '5.00', currency: 'USD' }, E2],
  ] as const)('a scanned code with a %s amount never becomes dollars it was not', async (currency, expected, from) => {
    const router = memoryRouter('/pay/recipient');
    const camera = { scanOnce: async () => ({ status: 'ok' as const, payload: `zuz://pay?to=${BOB}&amount=500&currency=${currency}` }) };
    const w = setup({ perDiems: [E1, E2] }, seed(), { router, camera: camera as never });
    await w.m.scan();
    expect(address(router.current())).toMatchObject(expected);
    expect(address(router.current())['from']).toBe(from);
  });
});
