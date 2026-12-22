// When a refused per-diem move is final (T-1909, REQ-PAY-001): only when no earlier request under the same key can still land. Run over
// FakeCrowded with an injected clock, two adapter instances standing for two processes on one key ledger, and both kinds of ledger: one that
// overwrites on `put` (in memory) and one where the first write wins (as the database one does). All names are made up.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import type { MoveResult } from '@zuz/ports';
import { bookWireKey } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import { InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { CrowdedPerDiemAccounts, LATE_REQUEST_MS, RESEND_LIMIT_MS, SEND_WITHIN_MS } from './per-diem-accounts.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const KEY = 'move-key-0001';
const WIRE = bookWireKey('perdiem:move:', KEY);
const MINUTE = 60_000;
const UNSURE = { code: 'PROVIDER_UNAVAILABLE', message: 'The funding provider is not available' };
const REASONS = ['ACCOUNT_FROZEN', 'ACCOUNT_CLOSED', 'INSUFFICIENT_FUNDS'] as const;

/** A ledger where the first write of a key wins and nothing is updated, with the atomic insert-if-absent. */
function insertOnly(): KeyLedger {
  const inner = new InMemoryKeyLedger();
  return { get: (k) => inner.get(k), put: async (k, e) => void (await inner.putIfAbsent(k, e)), putIfAbsent: (k, e) => inner.putIfAbsent(k, e) };
}

type Fetch = typeof globalThis.fetch;
const urlOf = (input: Parameters<Fetch>[0]): string => (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
const isBookPost = (input: Parameters<Fetch>[0], init: Parameters<Fetch>[1]): boolean => init?.method === 'POST' && urlOf(input).endsWith('/payments');

const signal = () => {
  let fire!: () => void;
  const fired = new Promise<void>((r) => (fire = r));
  return { fire, fired };
};

/** The next book request waits on the way to the vendor until `release`. */
function held(real: Fetch) {
  const arrived = signal();
  const gate = signal();
  let armed = true;
  const fetch: Fetch = async (input, init) => {
    if (armed && isBookPost(input, init)) {
      armed = false;
      arrived.fire();
      await gate.fired;
    }
    return real(input, init);
  };
  return { fetch, arrived: arrived.fired, release: gate.fire };
}

/** The next book request is given up on by the caller; `land` delivers it to the vendor later. */
function late(real: Fetch) {
  let request: Parameters<Fetch> | undefined;
  let armed = true;
  const fetch: Fetch = async (input, init) => {
    if (armed && isBookPost(input, init)) {
      armed = false;
      request = [input, { ...init, signal: null }];
      throw new TypeError('the connection was lost');
    }
    return real(input, init);
  };
  return { fetch, land: async () => void (await real(...request!)) };
}

/** The same ledger, pausing its caller once, right after it counted a request and before it sends it. */
function stalled(inner: KeyLedger) {
  const counted = signal();
  const gate = signal();
  let armed = true;
  const ledger: KeyLedger = {
    get: (k) => inner.get(k),
    put: (k, e) => inner.put(k, e),
    putIfAbsent: async (k, e) => {
      const stored = await inner.putIfAbsent!(k, e);
      if (armed && k.startsWith('perdiem:send:')) {
        armed = false;
        counted.fire();
        await gate.fired;
      }
      return stored;
    },
  };
  return { ledger, counted: counted.fired, resume: gate.fire };
}

async function world(ledger: KeyLedger) {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, now: () => clock.t });
  const chapter = fake.seedChapter('Home');
  const adapter = (fetch: Fetch = fake.fetch, over: { ledger?: KeyLedger; now?: () => Date } = {}) =>
    new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), hmacKey: MAC_KEY, ledger: over.ledger ?? ledger, now: over.now ?? (() => clock.t) });
  const opened = await adapter().openAccount({ subjectId: 'enrol-1', homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001' } }, 'open-key-0001');
  if (!('accountRef' in opened)) throw new Error('no account');
  fake.fund(chapter, 10_000n);
  const input = { fromRef: `h:${chapter}`, toRef: opened.accountRef, amount: money(500n, 'USD'), memo: 'week 1' };
  const move = (a: CrowdedPerDiemAccounts): Promise<MoveResult> => a.move(input, KEY);
  const posts = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/payments')).length;
  const lists = () => fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/payments')).length;
  const paid = () => fake.bookPaymentIds(chapter).filter((p) => p.status === 'sent');
  const after = (ms: number) => void (clock.t = new Date(clock.t.getTime() + ms));
  return { fake, chapter, clock, adapter, input, move, posts, lists, paid, after };
}

describe.each([
  ['a ledger that overwrites', () => new InMemoryKeyLedger() as KeyLedger],
  ['a ledger where the first write wins', insertOnly],
])('when a refused per-diem move is final, over %s (T-1909)', (_name, ledger) => {
  it.each(REASONS)('R1 %s while an earlier request is on its way is retryable; that request lands once and the key never reads rejected', async (reason) => {
    const w = await world(ledger());
    const h = held(w.fake.fetch);
    const first = w.move(w.adapter(h.fetch));
    await h.arrived;
    const second = w.adapter();
    w.fake.refuseBook(WIRE, reason);
    await expect(w.move(second)).rejects.toMatchObject(UNSURE);
    h.release();
    expect(await first).toMatchObject({ status: 'sent' });
    expect(await w.move(second)).toMatchObject({ status: expect.stringMatching(/^(sent|pending)$/) });
    expect(w.paid()).toHaveLength(1);
    expect(w.fake.checkingBalance(w.chapter)).toBe(9_500n);
  });

  it('R2 one process: while a request it gave up on may still land, a refusal of the next is retryable, and a payment is found afterwards', async () => {
    const w = await world(ledger());
    const l = late(w.fake.fetch);
    const a = w.adapter(l.fetch);
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    await l.land();
    const found = await w.move(a);
    expect(found).toMatchObject({ status: 'pending' });
    expect(await a.moveStatus((found as { paymentRef: string }).paymentRef)).toEqual({ status: 'sent' });
    expect(w.paid()).toHaveLength(1);
  });

  it.each(REASONS)('R3 a first and only request refused %s is final at once, with no list read, and replays without a request', async (reason) => {
    const w = await world(ledger());
    w.fake.refuseBook(WIRE, reason);
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason });
    expect(w.lists()).toBe(0);
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason });
    expect(w.posts()).toBe(1);
  });

  it('R4 a refusal is retryable until the earlier request is 10 minutes old, then final when no payment is found', async () => {
    const w = await world(ledger());
    const l = late(w.fake.fetch);
    await expect(w.move(w.adapter(l.fetch))).rejects.toMatchObject(UNSURE);
    for (const step of [0, 10 * MINUTE - 1]) {
      w.after(step);
      w.fake.refuseBook(WIRE, 'ACCOUNT_CLOSED');
      await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
    }
    w.after(1);
    const lists = w.lists();
    w.fake.refuseBook(WIRE, 'ACCOUNT_CLOSED');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_CLOSED' });
    expect(w.lists()).toBeGreaterThan(lists);
    const posts = w.posts();
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_CLOSED' });
    expect(w.posts()).toBe(posts);
    expect(w.paid()).toHaveLength(0);
  });

  it('R5 the age is that of the latest request still unanswered, and answered requests do not extend it', async () => {
    const w = await world(ledger());
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    w.after(9 * MINUTE);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    // Many answered refusals, each too early to be final.
    for (let i = 0; i < 9; i++) {
      w.after(MINUTE);
      w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
      await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
    }
    w.after(MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  it('R6 a request that provably was not processed leaves nothing to wait for: the next refusal is final at once', async () => {
    const w = await world(ledger());
    let limited = true;
    const a = w.adapter(async (input, init) => {
      if (limited && isBookPost(input, init)) {
        limited = false;
        return new Response('{"message":"Too many requests"}', { status: 429 });
      }
      return w.fake.fetch(input, init);
    });
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.refuseBook(WIRE, 'SOMETHING_NEW'); // an answered refusal we do not map
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(a)).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  it('R7 a payment that shows on the read-back after a refusal is the answer, and reads sent', async () => {
    const w = await world(ledger());
    const h = held(w.fake.fetch);
    const first = w.move(w.adapter(h.fetch));
    await h.arrived;
    // The earlier request lands between the second one's refusal and its read-back.
    const second = w.adapter(async (input, init) => {
      const res = await w.fake.fetch(input, init);
      if (isBookPost(input, init)) {
        h.release();
        await first;
      }
      return res;
    });
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    const r = await w.move(second);
    expect(r).toMatchObject({ status: 'pending' });
    expect(await second.moveStatus((r as { paymentRef: string }).paymentRef)).toEqual({ status: 'sent' });
    expect(w.paid()).toHaveLength(1);
  });

  it('R8 a refusal of the earlier request is retryable while a later one is on its way', async () => {
    const w = await world(ledger());
    const one = held(w.fake.fetch);
    const two = held(w.fake.fetch);
    const first = w.move(w.adapter(one.fetch));
    await one.arrived;
    const second = w.move(w.adapter(two.fetch));
    await two.arrived;
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    const refusedFirst = expect(first).rejects.toMatchObject(UNSURE);
    one.release();
    await refusedFirst;
    two.release();
    expect(await second).toMatchObject({ status: 'sent' });
    expect(w.paid()).toHaveLength(1);
  });

  it('R9 after a final refusal nothing more is sent under the key, even by a process that started before it', async () => {
    const w = await world(ledger());
    const arrived = signal();
    const gate = signal();
    const slow = w.adapter(async (input, init) => {
      if (/\/accounts(\?|$)/.test(urlOf(input))) {
        arrived.fire();
        await gate.fired;
      }
      return w.fake.fetch(input, init);
    });
    const started = w.move(slow);
    await arrived.fired;
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    gate.fire();
    expect(await started).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    expect(w.posts()).toBe(1);
  });

  it('R10 a rejected payment the vendor holds for the key is final at once: a repeat of the key answers that payment', async () => {
    const w = await world(ledger());
    const h = held(w.fake.fetch);
    const first = w.move(w.adapter(h.fetch));
    await h.arrived;
    w.fake.bookStatus(WIRE, 'Rejected');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    h.release();
    expect(await first).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    expect(w.paid()).toHaveLength(0);
  });

  it('R11 a record that does not say its requests were counted is treated as holding one of unknown age', async () => {
    const source = ledger();
    const w = await world(source);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    // The same record as an earlier version stored it: the input hash and the start time, nothing else.
    const record = (await source.get(`perdiem:move:${KEY}`))!;
    const target = ledger();
    await target.put(`perdiem:move:${KEY}`, { body: record.body, result: { at: (record.result as { at: string }).at } });
    const old = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: w.fake.fetch }), hmacKey: MAC_KEY, ledger: target, now: () => w.clock.t });
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    await expect(w.move(old)).rejects.toMatchObject(UNSURE);
    w.after(10 * MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(old)).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  /** A first request given up on (it never arrives), then a repeat of the key answered as `code`. */
  async function usedKey(w: Awaited<ReturnType<typeof world>>, code: string) {
    const a = w.adapter(late(w.fake.fetch).fetch);
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.refuseBook(WIRE, code);
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    return a;
  }

  it.each(REASONS)('R12 once the vendor said the key was used, a later %s with no payment on the list never closes it', async (reason) => {
    const w = await world(ledger());
    const a = await usedKey(w, 'DUPLICATE_PAYMENT');
    for (const step of [10 * MINUTE, 24 * 60 * MINUTE]) {
      w.after(step);
      w.fake.refuseBook(WIRE, reason);
      await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    }
  });

  it('R13 the same when the first request itself is told the key was used', async () => {
    const w = await world(ledger());
    w.fake.refuseBook(WIRE, 'DUPLICATE_PAYMENT');
    await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
    w.after(10 * MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
  });

  it('R14 a whole request answered 409 says the same', async () => {
    const w = await world(ledger());
    let conflict = true;
    const a = w.adapter(async (input, init) => {
      if (conflict && isBookPost(input, init)) {
        conflict = false;
        return new Response('{"message":"Duplicate request","code":"DUPLICATE_REQUEST"}', { status: 409 });
      }
      return w.fake.fetch(input, init);
    });
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.after(10 * MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
  });

  it('R15 a used key is rejected only by a payment on the list that is itself failed', async () => {
    const w = await world(ledger());
    const l = late(w.fake.fetch);
    const a = w.adapter(l.fetch);
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.refuseBook(WIRE, 'DUPLICATE_PAYMENT');
    await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    w.fake.bookStatus(WIRE, 'Rejected');
    await l.land();
    expect(await w.move(a)).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
  });

  it('R16 a request stalled between being counted and being sent is not sent once the key was closed', async () => {
    const source = ledger();
    const w = await world(source);
    const stall = stalled(source);
    const first = w.move(w.adapter(w.fake.fetch, { ledger: stall.ledger }));
    await stall.counted;
    w.after(10 * MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    stall.resume();
    expect(await first).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    expect(w.posts()).toBe(1);
    expect(w.paid()).toHaveLength(0);
  });

  it('R17 the closing entry is read again before sending, whatever the age by the own clock', async () => {
    const source = ledger();
    const w = await world(source);
    const stall = stalled(source);
    const first = w.move(w.adapter(w.fake.fetch, { ledger: stall.ledger }));
    await stall.counted;
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    // Another process whose clock is ahead sees the counted request as old.
    expect(await w.move(w.adapter(w.fake.fetch, { now: () => new Date(w.clock.t.getTime() + 11 * MINUTE) }))).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    stall.resume();
    expect(await first).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    expect(w.posts()).toBe(1);
  });

  it('R18 a request counted too long ago is not sent, and is not waited for', async () => {
    const source = ledger();
    const w = await world(source);
    const stall = stalled(source);
    const first = w.move(w.adapter(w.fake.fetch, { ledger: stall.ledger }));
    await stall.counted;
    w.after(SEND_WITHIN_MS);
    const refused = expect(first).rejects.toMatchObject(UNSURE);
    stall.resume();
    await refused;
    expect(w.posts()).toBe(0);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  it('R19 a request counted just inside the limit is sent', async () => {
    const source = ledger();
    const w = await world(source);
    const stall = stalled(source);
    const first = w.move(w.adapter(w.fake.fetch, { ledger: stall.ledger }));
    await stall.counted;
    w.after(SEND_WITHIN_MS - 1);
    stall.resume();
    expect(await first).toMatchObject({ status: 'sent' });
  });

  it('R20 the limit to send by stays far inside the wait for an earlier request', () => {
    expect(LATE_REQUEST_MS).toBe(10 * MINUTE);
    expect(SEND_WITHIN_MS).toBeLessThanOrEqual(LATE_REQUEST_MS / 10);
    expect(SEND_WITHIN_MS).toBeGreaterThan(0);
  });

  it('R21 a record without the count waits for its own age and for the first counted request', async () => {
    const source = ledger();
    const w = await world(source);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    const record = (await source.get(`perdiem:move:${KEY}`))!;
    const target = ledger();
    await target.put(`perdiem:move:${KEY}`, { body: record.body, result: { at: (record.result as { at: string }).at } });
    const a = w.adapter(w.fake.fetch, { ledger: target });
    w.after(60 * MINUTE); // the record is old; nothing has been counted yet
    for (const step of [0, 10 * MINUTE - 1]) {
      w.after(step);
      w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
      await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    }
    w.after(1);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(a)).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  it('R22 a record without the count stamped ahead of the first counted request waits for its own time too', async () => {
    const source = ledger();
    const w = await world(source);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    const record = (await source.get(`perdiem:move:${KEY}`))!;
    const target = ledger();
    await target.put(`perdiem:move:${KEY}`, { body: record.body, result: { at: new Date(w.clock.t.getTime() + 5 * MINUTE).toISOString() } });
    const a = w.adapter(w.fake.fetch, { ledger: target });
    for (const step of [0, 10 * MINUTE]) {
      w.after(step);
      w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
      await expect(w.move(a)).rejects.toMatchObject(UNSURE);
    }
    w.after(5 * MINUTE);
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    expect(await w.move(a)).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });

  /** The next book request is answered with this status and error code, and never reaches the vendor. */
  const answering = (real: Fetch, status: number, code: string): Fetch => {
    let armed = true;
    return async (input, init) => {
      if (armed && isBookPost(input, init)) {
        armed = false;
        return new Response(JSON.stringify({ message: 'refused', code }), { status });
      }
      return real(input, init);
    };
  };

  describe.each(['DUPLICATE_REQUEST', 'DUPLICATE_PAYMENT'])('a whole request answered with %s', (code) => {
    it.each([400, 401, 403, 404, 422, 429, 500])('R23 with status %i marks the key as used', async (status) => {
      const w = await world(ledger());
      await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
      await expect(w.move(w.adapter(answering(w.fake.fetch, status, code)))).rejects.toMatchObject(UNSURE);
      w.after(10 * MINUTE);
      w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
      await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
    });
  });

  it('R24 nothing is sent under a key once its first request is 24 hours old; the list is still read', async () => {
    const w = await world(ledger());
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    for (const step of [RESEND_LIMIT_MS, 30 * RESEND_LIMIT_MS]) {
      w.after(step);
      const lists = w.lists();
      await expect(w.move(w.adapter())).rejects.toMatchObject(UNSURE);
      expect(w.lists()).toBeGreaterThan(lists);
    }
    expect(w.posts()).toBe(0);
  });

  it('R25 just under 24 hours the key is still sent', async () => {
    const w = await world(ledger());
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    w.after(RESEND_LIMIT_MS - 1);
    expect(await w.move(w.adapter())).toMatchObject({ status: 'sent' });
  });

  it('R26 past 24 hours a payment on the list is the answer', async () => {
    const w = await world(ledger());
    const l = late(w.fake.fetch);
    await expect(w.move(w.adapter(l.fetch))).rejects.toMatchObject(UNSURE);
    await l.land();
    w.after(3 * RESEND_LIMIT_MS);
    expect(await w.move(w.adapter())).toMatchObject({ status: 'pending' });
  });

  it('R27 a record without the count is not sent once it is 24 hours old', async () => {
    const source = ledger();
    const w = await world(source);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    const record = (await source.get(`perdiem:move:${KEY}`))!;
    const target = ledger();
    await target.put(`perdiem:move:${KEY}`, { body: record.body, result: { at: (record.result as { at: string }).at } });
    w.after(RESEND_LIMIT_MS);
    const posts = w.posts();
    await expect(w.move(w.adapter(w.fake.fetch, { ledger: target }))).rejects.toMatchObject(UNSURE);
    expect(w.posts()).toBe(posts);
    expect(await target.get(`perdiem:send:${KEY}:0`)).toBeUndefined();
  });

  it('R28 a key with a record but no request counted may be sent days later', async () => {
    const inner = ledger();
    const w = await world(inner);
    let fail = true;
    const broken: KeyLedger = {
      get: (k) => inner.get(k),
      put: (k, e) => inner.put(k, e),
      putIfAbsent: async (k, e) => {
        if (fail && k.startsWith('perdiem:send:')) {
          fail = false;
          throw new Error('the ledger is away');
        }
        return inner.putIfAbsent!(k, e);
      },
    };
    await expect(w.move(w.adapter(w.fake.fetch, { ledger: broken }))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.after(3 * RESEND_LIMIT_MS);
    expect(await w.move(w.adapter())).toMatchObject({ status: 'sent' });
  });

  it('R29 a request counted inside the 24 hours is not sent once they have passed', async () => {
    const source = ledger();
    const w = await world(source);
    await expect(w.move(w.adapter(late(w.fake.fetch).fetch))).rejects.toMatchObject(UNSURE);
    w.after(RESEND_LIMIT_MS - 1);
    const stall = stalled(source);
    const second = w.move(w.adapter(w.fake.fetch, { ledger: stall.ledger }));
    await stall.counted;
    w.after(1);
    const refused = expect(second).rejects.toMatchObject(UNSURE);
    stall.resume();
    await refused;
    expect(w.posts()).toBe(0);
  });

  it('R30 the resend limit is above the wait for an earlier request and at most 24 hours', () => {
    expect(RESEND_LIMIT_MS).toBeGreaterThan(LATE_REQUEST_MS);
    expect(RESEND_LIMIT_MS).toBeLessThanOrEqual(24 * 60 * MINUTE);
  });

  it('R31 a key closed as rejected still answers so after 24 hours', async () => {
    const w = await world(ledger());
    w.fake.refuseBook(WIRE, 'ACCOUNT_FROZEN');
    await w.move(w.adapter());
    w.after(3 * RESEND_LIMIT_MS);
    expect(await w.move(w.adapter())).toEqual({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
  });
});

