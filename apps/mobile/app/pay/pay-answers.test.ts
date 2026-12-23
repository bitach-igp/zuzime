// T-1967 (REQ-PAY-001, REQ-PAY-004, REQ-PAY-005): an answer about a recipient, a preview or a request is used only for what is on the screen.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { PayApi } from '../../src/api.ts';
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
  const make = () => createPayModel({ pay: s.pay, router: memoryRouter('/pay'), newKey: () => `key-${++k}`, now: () => new Date((at += READ_MS)), me: ME, member: () => who, asks, ...extra }, { recipient: BOB, amountText: '50', currency: 'ILS' });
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
    expect([next.unmade(kind), next.landed(kind)]).toEqual([`pay.ask.refused.${kind}`, false]);
    away();
    expect(t.make().unmade(kind)).toBeUndefined();
  });

  it.each(['request', 'split'] as const)('a %s that went through: a screen that never showed the word leaves it owed', async (kind) => {
    const t = await left(kind, (c) => c.ok());
    t.make().attach(kind)();
    expect([t.make().landed(kind), t.make().unmade(kind)]).toEqual([true, undefined]);
  });

  it.each(['request', 'split'] as const)('a %s refused with an earlier try unanswered says nothing', async (kind) => {
    const t = await left(kind, (c) => c.fail(new TypeError('x')));
    await left(kind, (c) => c.fail(refusal('LIMIT_EXCEEDED', 422)), t);
    expect([t.make().unmade(kind), t.make().unanswered(kind)]).toEqual([undefined, true]);
  });

  it('a conflict after leaving is told as a conflict, not as nothing made', async () => {
    const t = await left('request', (c) => c.fail(refusal('IDEMPOTENCY_CONFLICT', 409)));
    expect([t.make().unmade('request'), t.make().landed('request')]).toEqual(['pay.ask.conflict', false]);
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
