// T-1967 (REQ-PAY-001, REQ-PAY-004, REQ-PAY-005): an answer about a recipient, a preview or a request is used only for what is on the screen.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { PayApi, Transfer } from '../../src/api.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createUnansweredAsks, READ_MS, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { createPayModel, type PayDeps } from './pay.model.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const CAL = '33333333-3333-7333-8333-333333333333';
const refusal = (code: ApiProblem['code'], status: number) => new ApiError(status, { type: 'about:blank', title: code, status, code });

interface Call {
  name: string;
  input: unknown;
  n: number;
  ok: (answer?: unknown) => Promise<void>;
  fail: (e: unknown) => Promise<void>;
}
const settled = () => new Promise<void>((r) => setTimeout(r, 0));

/** A server that holds every call until the test answers it; `ok()` with nothing answers what was asked. */
function server() {
  const calls: Call[] = [];
  let n = 0;
  const held = (name: string, usual: (input: never, n: number) => unknown) => (input?: unknown) =>
    new Promise<never>((resolve, reject) => {
      const no = ++n;
      calls.push({ name, input, n: no, ok: async (answer) => (resolve((answer ?? usual(input as never, no)) as never), settled()), fail: async (e) => (reject(e), settled()) });
    });
  const pay = {
    resolveRecipient: held('resolve', (i: { memberId?: string }, no) => ({ partyId: i.memberId ?? BOB, displayName: `${i.memberId ?? BOB}#${no}`, canReceive: true })),
    preview: held('preview', (i: { toPartyId: string; amount: { minor: string; currency: string } }) => ({ amount: i.amount, received: { minor: '1', currency: i.amount.currency === 'ILS' ? 'USD' : 'ILS' }, rate: i.toPartyId })),
    listAccounts: held('accounts', () => ({ items: [] })),
    listRequests: held('requests', () => ({ items: [] })),
    createRequest: held('request', () => ({ id: 'r-1', status: 'open' })),
    createSplit: held('split', () => ({ requests: [] })),
  } as unknown as PayApi;
  /** The oldest call of this name not yet taken. */
  const take = (name: string): Call => {
    const i = calls.findIndex((c) => c.name === name);
    expect(i, name).toBeGreaterThanOrEqual(0);
    return calls.splice(i, 1)[0]!;
  };
  return { pay, calls, take };
}

function setup(extra: Partial<PayDeps> = {}, s = server(), asks: UnansweredAsks = createUnansweredAsks()) {
  let at = 0;
  let k = 0;
  let who = ME;
  const make = () => createPayModel({ pay: s.pay, router: memoryRouter('/pay'), newKey: () => `key-${++k}`, now: () => new Date((at += READ_MS)), me: ME, member: () => who, asks, names: new Map(), ...extra }, { recipient: BOB, amountText: '50', currency: 'ILS' });
  return { s, asks, make, m: make(), as: (v: string) => void (who = v) };
}

describe('T-1967 the name on the sheet', () => {
  const ANSWERS = [
    ['a name', (c: Call) => c.ok()],
    ['cannot receive', (c: Call) => c.ok({ partyId: BOB, displayName: 'Bob', canReceive: false })],
    ['gone', (c: Call) => c.fail(refusal('NOT_FOUND', 404))],
  ] as const;

  it.each(ANSWERS)('%s applies to the recipient, member and flow asked about, and to no other', async (_n, answer) => {
    for (const change of ['recipient', 'member', 'flow'] as const) {
      const t = setup({ camera: { scanOnce: async () => ({ status: 'scanned', payload: `zuz://pay?to=${BOB}` }) } as never });
      const out = t.m.resolveRecipient();
      if (change === 'recipient') t.m.setRecipient(CAL);
      if (change === 'member') t.as(CAL);
      if (change === 'flow') await t.m.scan();
      await answer(t.s.take('resolve'));
      await out;
      expect([t.m.store.get().recipientName, t.m.store.get().error], change).toEqual([undefined, undefined]);
    }
  });

  it('an older answer never replaces a newer one', async () => {
    const t = setup();
    const first = t.m.resolveRecipient();
    const second = t.m.resolveRecipient();
    const older = t.s.take('resolve');
    await t.s.take('resolve').ok();
    await older.fail(refusal('NOT_FOUND', 404));
    await Promise.all([first, second]);
    expect([t.m.store.get().recipientName, t.m.store.get().error]).toEqual([`${BOB}#2`, undefined]);
  });

  it('a name on the screen goes with its recipient', async () => {
    const t = setup();
    const out = t.m.resolveRecipient();
    await t.s.take('resolve').ok();
    await out;
    t.m.setRecipient(CAL);
    expect(t.m.store.get().recipientName).toBeUndefined();
  });

  it('a phone lookup is dropped for another member', async () => {
    const t = setup();
    t.m.setRecipient('+972500000001');
    const out = t.m.goAmount();
    t.as(CAL);
    await t.s.take('resolve').ok();
    await out;
    expect([t.m.store.get().recipient, t.m.store.get().recipientName]).toEqual(['+972500000001', undefined]);
  });
});

describe('T-1967 the preview', () => {
  const edits = {
    recipient: (t: ReturnType<typeof setup>) => t.m.setRecipient(CAL),
    amount: (t: ReturnType<typeof setup>) => t.m.setAmount('60'),
    currency: (t: ReturnType<typeof setup>) => t.m.setCurrency('USD'),
    member: (t: ReturnType<typeof setup>) => t.as(CAL),
    closed: (t: ReturnType<typeof setup>) => t.m.closeConfirm(),
  };

  it.each(Object.keys(edits) as (keyof typeof edits)[])('an answer after the %s changed is not used, and nothing is still awaited', async (what) => {
    for (const how of ['ok', 'fail'] as const) {
      const t = setup();
      const out = t.m.previewSend();
      edits[what](t);
      const call = t.s.take('preview');
      await (how === 'ok' ? call.ok() : call.fail(refusal('LIMIT_EXCEEDED', 422)));
      await out;
      expect(t.m.store.get()).toMatchObject({ previewing: false });
      expect([t.m.store.get().preview, t.m.store.get().error]).toEqual([undefined, undefined]);
    }
  });

  it.each(['recipient', 'amount', 'currency'] as const)('a preview on the screen goes when the %s changes', async (what) => {
    const t = setup();
    const out = t.m.previewSend();
    await t.s.take('preview').ok();
    await out;
    expect(t.m.store.get().preview).toBeDefined();
    edits[what](t);
    expect(t.m.store.get().preview).toBeUndefined();
  });

  it('is awaited until the newest question is answered, and an older answer changes nothing', async () => {
    const t = setup();
    const first = t.m.previewSend();
    const second = t.m.previewSend();
    const older = t.s.take('preview');
    await older.ok();
    await first;
    expect([t.m.store.get().previewing, t.m.store.get().preview]).toEqual([true, undefined]);
    await t.s.take('preview').ok();
    await second;
    const shown = t.m.store.get().preview;
    const third = t.m.previewSend();
    const stale = t.s.take('preview');
    const fourth = t.m.previewSend();
    await t.s.take('preview').ok();
    await stale.fail(refusal('LIMIT_EXCEEDED', 422));
    await Promise.all([third, fourth]);
    expect([t.m.store.get().previewing, t.m.store.get().preview, t.m.store.get().error]).toEqual([false, shown, undefined]);
  });

  it('is asked again when the balances read moves the purse under it', async () => {
    const s = server();
    const m = createPayModel({ pay: s.pay, router: memoryRouter('/pay'), newKey: () => 'k', now: () => new Date(0), me: ME }, { recipient: BOB, amountText: '50' });
    const loading = m.load();
    const out = m.previewSend();
    await s.take('accounts').ok({ items: [{ id: 'u', currency: 'USD', settled: { minor: '90000', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '90000', currency: 'USD' } }] });
    await s.take('requests').ok();
    await loading;
    await s.take('preview').ok();
    await out;
    expect(m.store.get().previewing).toBe(true);
    await s.take('preview').ok();
    expect([m.store.get().currency, m.store.get().preview?.amount.currency, m.store.get().previewing]).toEqual(['USD', 'USD', false]);
  });
});

describe('T-1967 the other reads', () => {
  const row = (id: string) => ({ items: [{ id, status: 'open' }] });
  const purse = (id: string) => ({ items: [{ id, currency: 'ILS', settled: { minor: '9000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '9000', currency: 'ILS' } }] });

  it('an older list of requests never replaces a newer one, and its failure says nothing', async () => {
    for (const how of ['ok', 'fail'] as const) {
      const t = setup();
      const first = t.m.load();
      const second = t.m.load();
      const older = [t.s.take('accounts'), t.s.take('requests')];
      await t.s.take('accounts').ok(purse('new'));
      await t.s.take('requests').ok(row('new'));
      await second;
      if (how === 'ok') {
        await older[0]!.ok(purse('old'));
        await older[1]!.ok(row('old'));
      } else await older[0]!.fail(new TypeError('x'));
      await first;
      const { mode, accounts, requests, error } = t.m.store.get();
      expect([mode, accounts.map((a) => a.id), requests.map((r) => r.id), error]).toEqual(['ready', ['new'], ['new'], undefined]);
    }
  });

  it('a list asked before a request was made does not take it off', async () => {
    const t = setup();
    const loading = t.m.load();
    const older = [t.s.take('accounts'), t.s.take('requests')];
    const asking = t.m.request();
    await t.s.take('request').ok();
    await t.s.take('requests').ok(row('made'));
    await asking;
    await older[0]!.ok();
    await older[1]!.ok(row('before'));
    await loading;
    expect([t.m.store.get().mode, t.m.store.get().requests.map((r) => r.id)]).toEqual(['ready', ['made']]);
  });

  it.each(['ok', 'fail'] as const)('an invitation answered (%s) after the number changed says nothing about the new one', async (how) => {
    const s = server();
    let finish!: () => void;
    let refuse!: (e: unknown) => void;
    const t = setup({ inviteRecipient: () => new Promise<void>((r, j) => ((finish = r), (refuse = j))) }, s);
    t.m.setRecipient('+972500000009');
    const looking = t.m.goAmount();
    await s.take('resolve').fail(refusal('NOT_FOUND', 404));
    await looking;
    const inviting = t.m.inviteRecipient();
    t.m.setRecipient('+972500000008');
    if (how === 'ok') finish();
    else refuse(refusal('RATE_LIMITED', 429));
    await inviting;
    expect(t.m.store.get()).toMatchObject({ busy: false, notice: undefined, error: undefined });
  });
});

describe('T-1967 a request or a split refused after its screen was left', () => {
  const KINDS = {
    request: { type: () => undefined, press: (m: ReturnType<typeof setup>['m']) => m.request() },
    split: {
      type: (m: ReturnType<typeof setup>['m']) => {
        m.setSplitTotal('90');
        m.addParticipant(CAL);
      },
      press: (m: ReturnType<typeof setup>['m']) => m.createSplit(),
    },
  };
  async function left(kind: keyof typeof KINDS, answer: (c: Call) => Promise<void>, t = setup()) {
    const first = t.make();
    const leave = first.attach(kind);
    KINDS[kind].type(first);
    // Not awaited: an answered press reads the list again, which this server holds.
    void KINDS[kind].press(first);
    leave();
    await answer(t.s.take(kind));
    return t;
  }

  it.each(['request', 'split'] as const)('a %s: owed until a screen has shown it, and never said as gone through', async (kind) => {
    const t = await left(kind, (c) => c.fail(refusal('LIMIT_EXCEEDED', 422)));
    const unread = t.make();
    unread.attach(kind)();
    const next = t.make();
    const away = next.attach(kind);
    expect(next.lateWords(kind).map((w) => w.key)).toEqual([`pay.ask.refused.${kind}`]);
    away();
    expect(t.make().lateWords(kind)).toEqual([]);
  });

  it.each(['request', 'split'] as const)('a %s that went through: a screen that never showed the word leaves it owed', async (kind) => {
    const t = await left(kind, (c) => c.ok());
    t.make().attach(kind)();
    expect(t.make().lateWords(kind).map((w) => w.key)).toEqual([`pay.ask.landed.${kind}`]);
  });

  it.each(['request', 'split'] as const)('a %s refused with an earlier try unanswered says nothing', async (kind) => {
    const t = await left(kind, (c) => c.fail(new TypeError('x')));
    await left(kind, (c) => c.fail(refusal('LIMIT_EXCEEDED', 422)), t);
    expect([t.make().lateWords(kind), t.make().unanswered(kind)]).toEqual([[], true]);
  });

  it('a conflict after leaving is told as a conflict, not as nothing made', async () => {
    const t = await left('request', (c) => c.fail(refusal('IDEMPOTENCY_CONFLICT', 409)));
    expect(t.make().lateWords('request').map((w) => w.key)).toEqual(['pay.ask.late.conflict.request']);
  });
});

/** What a screen of this kind is owed, as it would show it. */
const said = (m: ReturnType<typeof setup>['m'], kind: 'request' | 'split') => m.lateWords(kind).map((w) => `${w.key} ${w.vars.amount}`);

describe('T-1967 review', () => {
  async function leftRequest(t: ReturnType<typeof setup>, to: string, amount: string, answer: (c: Call) => Promise<void>) {
    const m = t.make();
    const leave = m.attach('request');
    m.setRecipient(to);
    m.setAmount(amount);
    void m.request();
    // Another one unanswered: the first press only shows that line.
    if (!t.s.calls.some((c) => c.name === 'request')) void m.request();
    leave();
    await answer(t.s.take('request'));
  }

  it('a refusal told as nothing made holds no press', async () => {
    const t = setup();
    await leftRequest(t, BOB, '50', (c) => c.fail(refusal('LIMIT_EXCEEDED', 422)));
    const m = t.make();
    m.attach('request');
    expect(said(m, 'request')).toEqual(['pay.ask.refused.request ₪50.00']);
    void m.request();
    expect([t.s.calls.filter((c) => c.name === 'request').length, m.store.get().heldBack]).toEqual([1, false]);
  });

  it.each([
    ['made', (c: Call) => c.ok(), 'pay.ask.landed.request'],
    ['conflict', (c: Call) => c.fail(refusal('IDEMPOTENCY_CONFLICT', 409)), 'pay.ask.late.conflict.request'],
  ] as const)('a word of one %s still holds a press', async (_n, answer, key) => {
    const t = setup();
    await leftRequest(t, BOB, '50', answer);
    const m = t.make();
    m.attach('request');
    expect(said(m, 'request')).toEqual([`${key} ₪50.00`]);
    void m.request();
    expect([t.s.calls.filter((c) => c.name === 'request').length, m.store.get().heldBack]).toEqual([0, true]);
  });

  it('two answered off the screen are each named, whatever became of them, and each is told once', async () => {
    const t = setup();
    await leftRequest(t, BOB, '50', (c) => c.ok());
    await leftRequest(t, CAL, '7', (c) => c.fail(refusal('LIMIT_EXCEEDED', 422)));
    await leftRequest(t, CAL, '8', (c) => c.ok());
    const m = t.make();
    const away = m.attach('request');
    expect(said(m, 'request').sort()).toEqual(['pay.ask.landed.request ₪50.00', 'pay.ask.landed.request ₪8.00', 'pay.ask.refused.request ₪7.00']);
    away();
    expect(said(t.make(), 'request')).toEqual([]);
  });

  it.each(['ok', 'fail'] as const)('Continue on the same number while its invitation is out keeps the outcome (%s)', async (how) => {
    for (const lookupFirst of [true, false]) {
      const s = server();
      let finish!: () => void;
      let refuse!: (e: unknown) => void;
      const t = setup({ inviteRecipient: () => new Promise<void>((r, j) => ((finish = r), (refuse = j))) }, s);
      t.m.setRecipient('+972500000009');
      const looking = t.m.goAmount();
      await s.take('resolve').fail(refusal('NOT_FOUND', 404));
      await looking;
      const inviting = t.m.inviteRecipient();
      const again = t.m.goAmount();
      const lookup = s.take('resolve');
      const invite = async () => {
        if (how === 'ok') finish();
        else refuse(refusal('RATE_LIMITED', 429));
        await inviting;
      };
      if (lookupFirst) {
        await lookup.fail(refusal('NOT_FOUND', 404));
        await again;
        await invite();
        expect(t.m.store.get()).toMatchObject(how === 'ok' ? { busy: false, canInvite: false, error: undefined, notice: { key: 'pay.invite.sent' } } : { busy: false, error: { key: 'pay.invite.tooMany' } });
      } else {
        await invite();
        await lookup.fail(refusal('NOT_FOUND', 404));
        await again;
        expect(t.m.store.get()).toMatchObject({ busy: false, canInvite: how !== 'ok' });
      }
    }
  });

  it('an invitation on one number is offered again by a later Continue', async () => {
    const s = server();
    const t = setup({ inviteRecipient: () => Promise.resolve() }, s);
    t.m.setRecipient('+972500000009');
    for (const round of [1, 2]) {
      const looking = t.m.goAmount();
      await s.take('resolve').fail(refusal('NOT_FOUND', 404));
      await looking;
      expect(t.m.store.get().canInvite, String(round)).toBe(true);
      await t.m.inviteRecipient();
    }
  });

  const USD_ONLY = { items: [{ id: 'u', currency: 'USD', settled: { minor: '90000', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '90000', currency: 'USD' } }] };

  it('a preview refused while the send is out says nothing when the send goes through', async () => {
    const t = sending();
    void t.m.previewSend();
    const stale = t.s.take('preview');
    void t.m.send();
    await stale.fail(refusal('LIMIT_EXCEEDED', 422));
    expect(t.m.store.get()).toMatchObject({ error: undefined, busy: true });
    await t.answer('sent');
    expect(t.m.store.get().error).toBeUndefined();
  });

  /** A model whose purse the balances read still picks. */
  const unpinned = () => {
    const s = server();
    (s.pay as { send: unknown }).send = () => Promise.resolve({ id: 't1', state: 'settled', amount: { minor: '5000', currency: 'ILS' } });
    return { s, m: createPayModel({ pay: s.pay, router: memoryRouter('/pay'), newKey: () => 'k', now: () => new Date(0), me: ME }, { recipient: BOB, amountText: '50' }) };
  };

  it('a sent sheet takes no preview error, and no purse move asks it again', async () => {
    const { s, m } = unpinned();
    void m.previewSend();
    await s.take('preview').ok();
    const sent = m.send();
    await settled();
    await s.take('accounts').ok(USD_ONLY);
    await s.take('requests').ok();
    await sent;
    expect(m.store.get().result).toBeDefined();
    expect(s.calls.filter((c) => c.name === 'preview')).toEqual([]);
    void m.previewSend();
    await s.take('preview').fail(refusal('LIMIT_EXCEEDED', 422));
    expect(m.store.get().error).toBeUndefined();
  });

  it('a closed sheet’s preview is not asked again when the purse moves', async () => {
    const { s, m } = unpinned();
    void m.previewSend();
    await s.take('preview').ok();
    m.closeConfirm();
    const loading = m.load();
    await s.take('accounts').ok(USD_ONLY);
    await s.take('requests').ok();
    await loading;
    expect(m.store.get().currency).toBe('USD');
    expect(s.calls.filter((c) => c.name === 'preview')).toEqual([]);
  });

  it('a failed read of the balances for another member says nothing', async () => {
    const t = setup();
    const loading = t.m.load();
    const before = t.m.store.get().mode;
    t.as(CAL);
    await t.s.take('accounts').fail(new Error('x'));
    await t.s.take('requests').ok();
    await loading;
    expect([t.m.store.get().mode, t.m.store.get().error]).toEqual([before, undefined]);
  });

  const sending = () => {
    const s = server();
    const sends: { ok: (t: unknown) => void; fail: (e: unknown) => void }[] = [];
    (s.pay as { send: unknown }).send = () => new Promise((ok, fail) => sends.push({ ok, fail }));
    const t = setup({}, s);
    const answer = async (how: 'sent' | 'held' | 'refused') => {
      if (how === 'refused') sends[0]!.fail(refusal('LIMIT_EXCEEDED', 422));
      else sends[0]!.ok({ id: 't1', state: how === 'held' ? 'pending_hold' : 'settled', amount: { minor: '5000', currency: 'ILS' } });
      await settled();
    };
    return { ...t, answer };
  };

  it('a preview refused after the send has settled says nothing on the sent sheet', async () => {
    const t = sending();
    void t.m.previewSend();
    const stale = t.s.take('preview');
    void t.m.send();
    await t.answer('sent');
    await stale.fail(refusal('LIMIT_EXCEEDED', 422));
    expect(t.m.store.get()).toMatchObject({ error: undefined, previewing: false, result: { id: 't1' } });
    expect(t.s.calls.filter((c) => c.name === 'preview')).toEqual([]);
  });

  it.each(['held', 'refused'] as const)('a preview retired by a send that ends %s is asked again, and a refusal of it adds no words', async (how) => {
    const t = sending();
    void t.m.previewSend();
    const stale = t.s.take('preview');
    void t.m.send();
    await t.answer(how);
    await stale.ok();
    expect(t.m.store.get().preview).toBeUndefined();
    const error = t.m.store.get().error;
    const again = t.s.take('preview');
    await again.fail(refusal('FEATURE_OFF', 404));
    expect([t.m.store.get().error, t.m.store.get().previewing]).toEqual([error, false]);
  });

  it('a name refused after the send has settled says nothing on the sent sheet', async () => {
    for (const how of ['cannot', 'gone'] as const) {
      const t = sending();
      void t.m.resolveRecipient();
      const late = t.s.take('resolve');
      void t.m.send();
      await t.answer('sent');
      if (how === 'gone') await late.fail(refusal('NOT_FOUND', 404));
      else await late.ok({ partyId: BOB, displayName: 'Bob', canReceive: false });
      expect(t.m.store.get().error, how).toBeUndefined();
    }
  });

  it('a preview refused before the balances move the purse is asked again, without its error', async () => {
    const s = server();
    const m = createPayModel({ pay: s.pay, router: memoryRouter('/pay'), newKey: () => 'k', now: () => new Date(0), me: ME }, { recipient: BOB, amountText: '50' });
    const loading = m.load();
    void m.previewSend();
    await s.take('preview').fail(refusal('LIMIT_EXCEEDED', 422));
    expect(m.store.get().error).toBeDefined();
    await s.take('accounts').ok({ items: [{ id: 'u', currency: 'USD', settled: { minor: '90000', currency: 'USD' }, holds: { minor: '0', currency: 'USD' }, available: { minor: '90000', currency: 'USD' } }] });
    await s.take('requests').ok();
    await loading;
    expect(m.store.get().error).toBeUndefined();
    await s.take('preview').ok();
    expect(m.store.get().preview?.amount.currency).toBe('USD');
  });

  it('balances, requests, the invite check and the invitation are dropped for another member', async () => {
    const t = setup();
    const loading = t.m.load();
    t.as(CAL);
    await t.s.take('accounts').ok({ items: [{ id: 'theirs', currency: 'ILS', settled: { minor: '1', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '1', currency: 'ILS' } }] });
    await t.s.take('requests').ok({ items: [{ id: 'r', status: 'open' }] });
    await loading;
    expect([t.m.store.get().accounts, t.m.store.get().requests]).toEqual([[], []]);
    t.as(ME);
    const asking = t.m.request();
    await t.s.take('request').ok();
    t.as(CAL);
    await t.s.take('requests').ok({ items: [{ id: 'r', status: 'open' }] });
    await asking;
    expect(t.m.store.get().requests).toEqual([]);

    let available!: (v: boolean) => void;
    let finish!: () => void;
    const s = server();
    const u = setup({ inviteRecipient: () => new Promise<void>((r) => (finish = r)), inviteAvailable: () => new Promise<boolean>((r) => (available = r)) }, s);
    u.m.setRecipient('+972500000009');
    const looking = u.m.goAmount();
    await s.take('resolve').fail(refusal('NOT_FOUND', 404));
    u.as(CAL);
    available(true);
    await looking;
    expect([u.m.store.get().canInvite, u.m.store.get().error]).toEqual([false, undefined]);
    u.as(ME);
    const second = u.m.goAmount();
    await s.take('resolve').fail(refusal('NOT_FOUND', 404));
    available(true);
    await second;
    const inviting = u.m.inviteRecipient();
    u.as(CAL);
    finish();
    await inviting;
    expect(u.m.store.get()).toMatchObject({ busy: false, notice: undefined });
  });
});

/** A small seeded generator, so a failing sequence can be run again by its number. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('T-1967 any order of edits and late answers', () => {
  it('the name and the preview on the screen are always of what is on the screen, and never older than one shown', async () => {
    const counts = { names: 0, previews: 0 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
      const t = setup();
      const trail: string[] = [];
      const newest = new Map<string, number>();
      let preview: number | undefined;
      for (let step = 0; step < 40; step += 1) {
        const action = pick(['name', 'preview', 'answer', 'answer', 'answer', 'recipient', 'amount', 'currency', 'close'] as const);
        trail.push(action);
        if (action === 'name') void t.m.resolveRecipient();
        if (action === 'preview') {
          const before = t.s.calls.length;
          void t.m.previewSend();
          if (t.s.calls.length > before) preview = t.s.calls.at(-1)!.n;
        }
        if (action === 'recipient') t.m.setRecipient(pick([BOB, CAL]));
        if (action === 'amount') t.m.setAmount(pick(['50', '60', '']));
        if (action === 'currency') t.m.setCurrency(pick(['ILS', 'USD'] as const));
        if (action === 'close') {
          t.m.closeConfirm();
          preview = undefined;
        }
        if (action === 'answer' && t.s.calls.length) {
          const [call] = t.s.calls.splice(Math.floor(random() * t.s.calls.length), 1);
          if (random() < 0.8) await call!.ok();
          else await call!.fail(refusal('NOT_FOUND', 404));
          if (call!.n === preview) preview = undefined;
        }
        const s = t.m.store.get();
        const why = `seed ${seed}: ${trail.join(', ')}`;
        if (s.recipientName) {
          const [of, no] = s.recipientName.split('#') as [string, string];
          expect(of, why).toBe(s.recipient);
          expect(Number(no), why).toBeGreaterThanOrEqual(newest.get(of) ?? 0);
          newest.set(of, Number(no));
          counts.names += 1;
        }
        if (s.preview) {
          expect([s.preview.rate, s.preview.amount.currency, s.preview.amount.minor], why).toEqual([s.recipient, s.currency, `${s.amountText}00`]);
          counts.previews += 1;
        }
        expect(s.previewing, why).toBe(preview !== undefined);
      }
    }
    expect(Math.min(counts.names, counts.previews)).toBeGreaterThan(100);
  }, 20_000);
});

describe('T-1967 any order of two requests with different details', () => {
  it('each answer off the screen is named and told once, and a refusal holds no press', async () => {
    const DETAILS = [
      [BOB, '50'],
      [CAL, '7'],
    ] as const;
    const counts = { made: 0, refused: 0, free: 0 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
      const t = setup();
      type Screen = { id: number; m: ReturnType<typeof setup>['m']; leave: () => void };
      let screens = 0;
      let current: Screen | undefined;
      const from = new Map<number, { screen: number; amount: string }>();
      /** What was answered where no screen showed it, by the words it must be told in, and the screen that told it. */
      const owedNow: { words: string; by?: number }[] = [];
      const trail: string[] = [];
      const why = () => `seed ${seed}: ${trail.join(', ')}`;
      const render = () => {
        if (!current || current.m.store.get().sent) return;
        const shown = said(current.m, 'request');
        // Every word shown is one that is owed or that this screen already showed.
        const left = owedNow.filter((o) => o.by === undefined || o.by === current!.id);
        for (const words of shown) {
          const i = left.findIndex((o) => o.words === words);
          expect(i, `${why()} shows ${words}`).toBeGreaterThanOrEqual(0);
          left.splice(i, 1)[0]!.by = current.id;
        }
      };
      const open = () => {
        const m = t.make();
        current = { id: ++screens, m, leave: m.attach('request') };
        render();
      };
      open();
      for (let step = 0; step < 40; step += 1) {
        const action = pick(['press', 'press', 'answer', 'answer', 'fill', 'leave', 'return'] as const);
        trail.push(action);
        if (action === 'return' && !current) open();
        if (action === 'leave' && current) {
          current.leave();
          current = undefined;
        }
        if (action === 'fill' && current && !current.m.store.get().busy) {
          const [to, amount] = pick(DETAILS);
          current.m.setRecipient(to);
          current.m.setAmount(amount);
          render();
        }
        if (action === 'press' && current && !current.m.store.get().busy && !current.m.store.get().sent) {
          const { m, id } = current;
          const amount = `₪${m.store.get().amountText}.00`;
          // Nothing of any request is unanswered or owed as made: nothing may hold this press.
          const free = !t.asks.open(ME, 'request') && !t.asks.words(ME, 'request').some((w) => w.word !== 'unmade');
          const before = t.s.calls.length;
          void m.request();
          await settled();
          const call = t.s.calls.length > before ? t.s.calls.at(-1) : undefined;
          if (call?.name === 'request') from.set(call.n, { screen: id, amount });
          if (free && m.store.get().amountText) {
            expect(call?.name, why()).toBe('request');
            counts.free += 1;
          }
          render();
        }
        if (action === 'answer') {
          const waiting = t.s.calls.filter((c) => c.name === 'request');
          if (!waiting.length) continue;
          const call = pick(waiting);
          t.s.calls.splice(t.s.calls.indexOf(call), 1);
          const how = pick(['ok', 'refused', 'lost'] as const);
          const sent = from.get(call.n)!;
          const keys = () => t.asks.store.get().items.map((x) => x.key);
          const before = keys();
          if (how === 'ok') await call.ok();
          else await call.fail(how === 'lost' ? new TypeError('x') : refusal('LIMIT_EXCEEDED', 422));
          // An answered press reads the list again.
          for (const c of t.s.calls.filter((c) => c.name === 'requests')) await c.ok();
          t.s.calls.splice(0, t.s.calls.length, ...t.s.calls.filter((c) => c.name !== 'requests'));
          const ended = before.length > keys().length;
          if (ended && current?.id !== sent.screen) {
            owedNow.push({ words: `pay.ask.${how === 'ok' ? 'landed' : 'refused'}.request ${sent.amount}` });
            counts[how === 'ok' ? 'made' : 'refused'] += 1;
          }
          render();
        }
      }
      current?.leave();
      current = undefined;
      open();
      render();
      current!.leave();
      // A screen that shows its own confirmation shows no word; this last one has none.
      expect(owedNow.filter((o) => o.by === undefined), why()).toEqual([]);
      expect(t.asks.words(ME, 'request'), why()).toEqual([]);
    }
    expect(Math.min(counts.made, counts.refused, counts.free)).toBeGreaterThan(50);
  }, 20_000);
});

describe("TST-PAY-003, TST-PAY-005 one key for a held send's cancel until the server answers (T-2206)", () => {
  const amount = { minor: '60000', currency: 'ILS' as const };
  const heldSend = (id: string): Transfer => ({ id, state: 'pending_hold', amount, holdReleasesAt: '2026-11-11T09:00:00Z' });
  const cancelled = async (id: string): Promise<Transfer> => ({ id, state: 'cancelled', amount });
  const throws = (e: unknown) => async (): Promise<Transfer> => {
    throw e;
  };
  const lost = throws(new TypeError('Network request failed'));

  /** One API client; `open` is another sheet showing a held send, `answer` is what the next cancel gets. */
  function world() {
    const cancels: string[] = [];
    let next: (id: string) => Promise<Transfer> = lost;
    const pay = {
      cancelTransfer: (id: string, key: string) => (cancels.push(`${id} ${key}`), next(id)),
      listAccounts: async () => ({ items: [] }),
      listRequests: async () => ({ items: [] }),
    } as unknown as PayApi;
    let k = 0;
    const open = (id = 't-1') => {
      const m = createPayModel({ pay, router: memoryRouter('/pay'), newKey: () => `key-${++k}`, now: () => new Date(0), me: ME });
      m.store.patch({ result: heldSend(id) });
      return m;
    };
    return { cancels, open, answer: (f: typeof next) => void (next = f) };
  }

  it.each([
    ['no answer', lost],
    ['a timeout', throws(refusal('PROVIDER_UNAVAILABLE', 408))],
    ['a 500', throws(refusal('PROVIDER_UNAVAILABLE', 500))],
    ['a 503', throws(refusal('PROVIDER_UNAVAILABLE', 503))],
  ])('after %s, the next tries send the same key, also from a sheet opened again', async (_name, failure) => {
    const w = world();
    w.answer(failure);
    const first = w.open();
    await first.cancelHold();
    await first.cancelHold();
    first.closeConfirm();
    await w.open().cancelHold();
    expect(w.cancels).toEqual(['t-1 key-1', 't-1 key-1', 't-1 key-1']);
  });

  it.each([
    ['a 200', cancelled],
    ['a 409', throws(refusal('IDEMPOTENCY_CONFLICT', 409))],
  ])('%s ends the key: a later cancel has a new one', async (_name, answer) => {
    const w = world();
    await w.open().cancelHold();
    w.answer(answer);
    await w.open().cancelHold();
    w.answer(lost);
    await w.open().cancelHold();
    expect(w.cancels).toEqual(['t-1 key-1', 't-1 key-1', 't-1 key-2']);
  });

  it('another transfer never shares the key', async () => {
    const w = world();
    await w.open('t-1').cancelHold();
    await w.open('t-2').cancelHold();
    await w.open('t-1').cancelHold();
    expect(w.cancels).toEqual(['t-1 key-1', 't-2 key-2', 't-1 key-1']);
  });
});
