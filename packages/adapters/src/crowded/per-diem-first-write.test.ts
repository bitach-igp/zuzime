// CrowdedPerDiemAccounts on a key ledger where the first write of a key wins (T-2040, REQ-INS-022, REQ-PAY-001): the memberAccountContract,
// and what a repeat of a key reads back. The ledger here behaves as the database one does: nothing is updated, a second put of another body
// hash is refused, and every read is a fresh copy. All names are made up; nothing here calls Crowded.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { InstitutionBankingError, type MemberAccountPort, type MemberAccountTransaction, type MoveResult } from '@zuz/ports';
import { memberAccountContract } from '@zuz/ports/contracts';
import { bookWireKey } from './book.ts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import type { KeyLedger } from './institution-banking.ts';
import { CrowdedPerDiemAccounts, RESEND_LIMIT_MS } from './per-diem-accounts.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const KEY = 'move-key-0001';
const WIRE = bookWireKey('perdiem:move:', KEY);
const USD = (minor: bigint) => money(minor, 'USD');

/** First write wins, as `PostgresVendorKeyLedger`: entries are stored as text, so a caller's object is never the stored one. */
function firstWrite() {
  const rows = new Map<string, { body: string; result: string }>();
  const putIfAbsent: NonNullable<KeyLedger['putIfAbsent']> = async (k, e) => {
    if (rows.has(k)) return false;
    rows.set(k, { body: e.body, result: JSON.stringify(e.result) });
    return true;
  };
  const ledger: KeyLedger = {
    get: async (k) => {
      const row = rows.get(k);
      return row ? { body: row.body, result: JSON.parse(row.result) as unknown } : undefined;
    },
    put: async (k, e) => {
      if (await putIfAbsent(k, e)) return;
      if (rows.get(k)!.body !== e.body) throw new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'Idempotency key reused with a different body');
    },
    putIfAbsent,
  };
  /** A new ledger holding only the entries whose keys pass `keep`. */
  const copy = (keep: (k: string) => boolean) => {
    const to = firstWrite();
    for (const [k, v] of rows) if (keep(k)) to.rows.set(k, v);
    return to;
  };
  return { ledger, rows, copy };
}

// ---- the contract ----------------------------------------------------------------------------------------------

const probe = new FakeCrowded({ token: TOKEN });
const HOMES = [probe.seedChapter('Home one'), probe.seedChapter('Home two')].map((c) => `h:${c}`) as [string, string];
const worlds = new WeakMap<object, { fake: FakeCrowded; clock: { t: Date } }>();
const of = (p: object) => worlds.get(p)!;
const chapterOf = (ref: string): string => ref.split(':')[1]!;
const accountIdOf = (ref: string): number => Number(ref.split(':')[2]);

memberAccountContract(
  'crowded per-diem accounts (fake), first write wins',
  (): MemberAccountPort => {
    const clock = { t: new Date('2026-11-03T09:00:00Z') };
    const fake = new FakeCrowded({ token: TOKEN, pageSize: 2, now: () => clock.t });
    fake.autoSettlePendingBook = true;
    fake.seedChapter('Home one');
    fake.seedChapter('Home two');
    const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
    const adapter = new CrowdedPerDiemAccounts({ client, hmacKey: MAC_KEY, ledger: firstWrite().ledger, now: () => clock.t });
    worlds.set(adapter, { fake, clock });
    return adapter;
  },
  {
    ownerFailEmail: 'ownerfail@example.test',
    frozenEmail: 'frozen@example.test',
    outageEmail: 'outage@example.test',
    homes: HOMES,
    controls: {
      fundHome: (p, home, amount) => of(p).fake.fund(chapterOf(home), amount.minor),
      credit: (p, ref, amount) => of(p).fake.creditWallet(accountIdOf(ref), amount.minor),
      setStatus: (p, ref, status) => of(p).fake.setAccountStatus(accountIdOf(ref), status === 'open' ? 'Open' : status === 'frozen' ? 'Frozen' : 'Closed'),
      losePaymentAnswer: (p, key) => of(p).fake.loseBookAnswer(bookWireKey('perdiem:move:', key)),
      pendingPayment: (p, key) => of(p).fake.bookStatus(bookWireKey('perdiem:move:', key), 'Pending', { settleIn: 0 }),
      homeBalance: (p, home) => USD(of(p).fake.checkingBalance(chapterOf(home))),
      homeRows: (p, home): MemberAccountTransaction[] =>
        of(p)
          .fake.accountRows(of(p).fake.checkingId(chapterOf(home)))
          .map((r, i) => ({
            transactionRef: `home-${i}`,
            ...(r.paymentId ? { paymentRef: `p:${chapterOf(home)}:${r.paymentId}` } : {}),
            kind: r.direction === 'Credit' ? ('credit' as const) : ('debit' as const),
            amount: USD(r.amount),
            postedAt: r.at.toISOString(),
            memo: r.title,
          })),
      advance: (p, ms) => void (of(p).clock.t = new Date(of(p).clock.t.getTime() + ms)),
    },
  },
);

// ---- what a repeat reads back ----------------------------------------------------------------------------------

type Fetch = typeof globalThis.fetch;

async function world() {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, now: () => clock.t });
  const chapter = fake.seedChapter('Home');
  const store = firstWrite();
  const adapter = (ledger: KeyLedger = store.ledger, fetch: Fetch = fake.fetch) => new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), hmacKey: MAC_KEY, ledger, now: () => clock.t });
  const enrolment = { subjectId: 'enrol-1', homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001' } };
  const opened = await adapter().openAccount(enrolment, 'open-key-0001');
  if (!('accountRef' in opened)) throw new Error('no account');
  fake.fund(chapter, 10_000n);
  const input = { fromRef: `h:${chapter}`, toRef: opened.accountRef, amount: USD(500n), memo: 'week 1' };
  const move = (a: CrowdedPerDiemAccounts = adapter()): Promise<MoveResult> => a.move(input, KEY);
  const calls = (method: string, end: string) => fake.calls.filter((c) => c.method === method && c.path.endsWith(end)).length;
  const posts = () => calls('POST', '/payments');
  const lists = () => calls('GET', '/payments');
  const after = (ms: number) => void (clock.t = new Date(clock.t.getTime() + ms));
  const paymentId = () => fake.bookPaymentIds(chapter)[0]!.id;
  const ref = () => `p:${chapter}:${paymentId()}`;
  return { fake, chapter, clock, store, adapter, enrolment, opened, input, move, posts, lists, calls, after, paymentId, ref };
}

/** An entry set holding only the claim and request entries. */
const EARLIER = /^perdiem:(move|send|answered|used|subject|mobile|key):/;

describe('CrowdedPerDiemAccounts where the first write wins (T-2040)', () => {
  it('F1 a sent move answers sent again, from the ledger alone, days later and after a restart', async () => {
    const w = await world();
    const first = await w.move();
    expect(first).toEqual({ status: 'sent', paymentRef: w.ref() });
    w.after(30 * RESEND_LIMIT_MS);
    const before = w.fake.calls.length;
    expect(await w.move()).toEqual(first);
    expect(w.fake.calls.length).toBe(before);
  });

  it('F2 a payment the vendor answered as pending is read by its id: no list read, no second post', async () => {
    const w = await world();
    w.fake.bookStatus(WIRE, 'Pending');
    expect(await w.move()).toEqual({ status: 'pending', paymentRef: w.ref() });
    const lists = w.lists();
    w.fake.settleBook(w.paymentId());
    expect(await w.move()).toEqual({ status: 'sent', paymentRef: w.ref() });
    expect(w.lists()).toBe(lists);
    const before = w.fake.calls.length;
    expect(await w.move()).toEqual({ status: 'sent', paymentRef: w.ref() });
    expect(w.fake.calls.length).toBe(before);
    expect(w.posts()).toBe(1);
  });

  it('F3 a payment found by read-back is kept: the next call reads it by id', async () => {
    const w = await world();
    w.fake.loseNextResponse();
    expect(await w.move()).toEqual({ status: 'pending', paymentRef: w.ref() });
    const lists = w.lists();
    expect(await w.move()).toEqual({ status: 'sent', paymentRef: w.ref() });
    expect(w.lists()).toBe(lists);
    expect(w.posts()).toBe(1);
  });

  it('F4 a rejected payment is answered again from the ledger alone', async () => {
    const w = await world();
    w.fake.bookStatus(WIRE, 'Rejected');
    const first = await w.move();
    expect(first).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    const before = w.fake.calls.length;
    expect(await w.move()).toEqual(first);
    expect(w.fake.calls.length).toBe(before);
  });

  it('F5 an account id is kept: a later open of the enrolment creates no account again', async () => {
    const w = await world();
    const creates = w.calls('POST', '/accounts');
    expect(await w.adapter().openAccount(w.enrolment, 'open-key-0001')).toEqual(w.opened);
    expect(await w.adapter().openAccount(w.enrolment, 'open-key-0002')).toEqual(w.opened);
    expect(w.calls('POST', '/accounts')).toBe(creates);
  });

  it('F6 a process that read the key before another one finished it posts nothing', async () => {
    const w = await world();
    let arrived!: () => void;
    let release!: () => void;
    const at = new Promise<void>((r) => (arrived = r));
    const gate = new Promise<void>((r) => (release = r));
    const slow = w.adapter(w.store.ledger, async (input, init) => {
      if (String(input).includes('/accounts')) {
        arrived();
        await gate;
      }
      return w.fake.fetch(input, init);
    });
    const started = w.move(slow);
    await at;
    const done = await w.move();
    release();
    expect(await started).toEqual(done);
    expect(w.posts()).toBe(1);
  });

  it('F7 a move recorded with its first entry only is read back, never sent again, and then answers sent', async () => {
    const w = await world();
    await w.move();
    const old = w.store.copy((k) => EARLIER.test(k));
    w.after(3 * RESEND_LIMIT_MS);
    expect(await w.move(w.adapter(old.ledger))).toEqual({ status: 'pending', paymentRef: w.ref() });
    expect(await w.move(w.adapter(old.ledger))).toEqual({ status: 'sent', paymentRef: w.ref() });
    expect(w.posts()).toBe(1);
  });

  it('F8 an enrolment recorded without an account id gets the same account', async () => {
    const w = await world();
    const old = w.store.copy((k) => EARLIER.test(k));
    expect(await w.adapter(old.ledger).openAccount(w.enrolment, 'open-key-0001')).toEqual(w.opened);
    expect(w.fake.count('perdiem')).toBe(1);
  });

  /** A store that overwrote could hold the later state inside the first entry. */
  const inside = async (state: Record<string, unknown>) => {
    const w = await world();
    await w.move();
    const old = w.store.copy((k) => EARLIER.test(k));
    const k = `perdiem:move:${KEY}`;
    const row = old.rows.get(k)!;
    old.rows.set(k, { body: row.body, result: JSON.stringify({ ...(JSON.parse(row.result) as object), ...state }) });
    return { w, a: w.adapter(old.ledger) };
  };

  it('F9 a first entry that holds a final answer is answered from it, with no request', async () => {
    for (const final of [{ status: 'sent', paymentId: 'bp999999' }, { status: 'rejected', reason: 'ACCOUNT_FROZEN' }]) {
      const { w, a } = await inside({ final });
      const before = w.fake.calls.length;
      expect(await w.move(a)).toEqual(final.status === 'sent' ? { status: 'sent', paymentRef: `p:${w.chapter}:bp999999` } : final);
      expect(w.fake.calls.length).toBe(before);
    }
  });

  it('F10 a first entry that holds a payment id is read by that id', async () => {
    const w0 = await world();
    await w0.move();
    const { w, a } = await inside({ paymentId: w0.paymentId() });
    const lists = w.lists();
    expect(await w.move(a)).toEqual({ status: 'sent', paymentRef: w.ref() });
    expect(w.lists()).toBe(lists);
    expect(w.posts()).toBe(1);
  });

  it('F11 an account id held inside the enrolment entry is used, with no account create', async () => {
    const w = await world();
    const old = w.store.copy((k) => EARLIER.test(k));
    const [k, row] = [...old.rows].find(([key]) => key.startsWith('perdiem:subject:'))!;
    old.rows.set(k, { body: row.body, result: JSON.stringify({ ...(JSON.parse(row.result) as object), accountId: String(accountIdOf(w.opened.accountRef!)) }) });
    const creates = w.calls('POST', '/accounts');
    expect(await w.adapter(old.ledger).openAccount(w.enrolment, 'open-key-0001')).toEqual(w.opened);
    expect(w.calls('POST', '/accounts')).toBe(creates);
  });

  it('F12 a sent answer on record is never hidden by a rejection on record', async () => {
    const w = await world();
    const sent = await w.move();
    const body = w.store.rows.get(`perdiem:move:${KEY}`)!.body;
    await w.store.ledger.put(`perdiem:rejected:${KEY}`, { body, result: { status: 'rejected', reason: 'ACCOUNT_CLOSED' } });
    expect(await w.move()).toEqual(sent);
  });

  it('F13 the id from the vendor answer to the post is read before an id matched on the list', async () => {
    const w = await world();
    w.fake.bookStatus(WIRE, 'Pending');
    const first = await w.move();
    const body = w.store.rows.get(`perdiem:move:${KEY}`)!.body;
    await w.store.ledger.put(`perdiem:found:${KEY}`, { body, result: { paymentId: 'bp999999' } });
    expect(await w.move()).toEqual(first);
  });

  /** Closes the key with a rejection and records it as sent too: `perdiem:send:<KEY>:<n>` is the next free request number. */
  const closeAndRecordSent = async (w: Awaited<ReturnType<typeof world>>, n: number) => {
    const body = w.store.rows.get(`perdiem:move:${KEY}`)!.body;
    await w.store.ledger.put(`perdiem:sent:${KEY}`, { body, result: { status: 'sent', paymentId: 'bp999999' } });
    await w.store.ledger.put(`perdiem:send:${KEY}:${n}`, { body, result: { at: w.clock.t.toISOString(), final: { status: 'rejected', reason: 'ACCOUNT_FROZEN' } } });
  };

  /** A claim with no request under it: the ledger fails the first time a request is counted. */
  const claimOnly = async () => {
    const w = await world();
    const failing: KeyLedger = {
      ...w.store.ledger,
      putIfAbsent: async (k, e) => {
        if (k.startsWith('perdiem:send:')) throw new Error('the ledger is away');
        return w.store.ledger.putIfAbsent!(k, e);
      },
    };
    await expect(w.move(w.adapter(failing))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    return w;
  };

  it('F14 a key found closed when its request is counted answers sent where sent is on record', async () => {
    const w = await claimOnly();
    let closed = false;
    const a = w.adapter(w.store.ledger, async (input, init) => {
      if (!closed && String(input).includes('/payments?')) {
        closed = true;
        await closeAndRecordSent(w, 0);
      }
      return w.fake.fetch(input, init);
    });
    expect(await w.move(a)).toEqual({ status: 'sent', paymentRef: `p:${w.chapter}:bp999999` });
    expect(w.posts()).toBe(0);
  });

  it('F15 a key found closed just before the send answers sent where sent is on record', async () => {
    const w = await world();
    const closing: KeyLedger = {
      ...w.store.ledger,
      putIfAbsent: async (k, e) => {
        const stored = await w.store.ledger.putIfAbsent!(k, e);
        if (k === `perdiem:send:${KEY}:0`) await closeAndRecordSent(w, 1);
        return stored;
      },
    };
    expect(await w.move(w.adapter(closing))).toEqual({ status: 'sent', paymentRef: `p:${w.chapter}:bp999999` });
    expect(w.posts()).toBe(0);
  });

  it('F16 a call that lost the claim reads back before it sends, when the winner left no answer and no payment id', async () => {
    const w = await world();
    let arrived!: () => void;
    let release!: () => void;
    const at = new Promise<void>((r) => (arrived = r));
    const gate = new Promise<void>((r) => (release = r));
    const slow = w.adapter(w.store.ledger, async (input, init) => {
      if (String(input).includes('/accounts')) {
        arrived();
        await gate;
      }
      return w.fake.fetch(input, init);
    });
    let listFails = true;
    const winner = w.adapter(w.store.ledger, async (input, init) => {
      if (listFails && String(input).includes('/payments?')) {
        listFails = false;
        return new Response('{"message":"Unavailable"}', { status: 503 });
      }
      return w.fake.fetch(input, init);
    });
    const started = w.move(slow);
    await at;
    w.fake.loseNextResponse(); // the payment lands, its answer is lost, and the winner's read-back fails
    await expect(w.move(winner)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    release();
    expect(await started).toEqual({ status: 'pending', paymentRef: w.ref() });
    expect(w.posts()).toBe(1);
  });
});

// ---- the mobile of an enrolment (T-2044) ------------------------------------------------------------------------

/** The store, dead from its `n`th write on (0 is the first): that write and every later one throws, as for a process that stopped there. */
function diesAtWrite(inner: KeyLedger, n: number) {
  const state = { writes: 0 };
  const live = () => {
    if (state.writes++ >= n) throw new Error('stopped');
  };
  const ledger: KeyLedger = {
    get: (k) => inner.get(k),
    put: async (k, e) => (live(), inner.put(k, e)),
    putIfAbsent: async (k, e) => (live(), inner.putIfAbsent!(k, e)),
  };
  return { ledger, state };
}

describe('CrowdedPerDiemAccounts, the mobile of an enrolment where the first write wins (T-2044)', () => {
  function home() {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapter = fake.seedChapter('Home');
    const store = firstWrite();
    const adapter = (ledger: KeyLedger = store.ledger) => new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), hmacKey: MAC_KEY, ledger });
    const enrol = (n: number, mobile: string) => ({ subjectId: `enrol-${n}`, homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: `Levi${n}`, email: `s${n}@example.test`, mobile } });
    const open = (a: CrowdedPerDiemAccounts, n: number, key = `open-key-000${n}`, mobile = '+14155551001') => a.openAccount(enrol(n, mobile), key);
    const subjects = () => [...store.rows.keys()].filter((k) => k.startsWith('perdiem:subject:')).length;
    return { fake, store, adapter, open, subjects };
  }

  it('M1 two processes opening two enrolments with one mobile at once: one gets the account, the other DUPLICATE_MOBILE', async () => {
    const h = home();
    const got = await Promise.allSettled([h.open(h.adapter(), 1), h.open(h.adapter(), 2)]);
    expect(got.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(got.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
    expect([h.fake.count('contacts'), h.fake.count('perdiem'), h.subjects()]).toEqual([1, 1, 1]);
  });

  it('M2 one enrolment asked for twice at once under two keys answers both with the same account', async () => {
    const h = home();
    const [a, b] = await Promise.all([h.open(h.adapter(), 1, 'open-key-000a'), h.open(h.adapter(), 1, 'open-key-000b')]);
    expect(a).toEqual(b);
    expect([h.fake.count('contacts'), h.fake.count('perdiem'), h.subjects()]).toEqual([1, 1, 1]);
  });

  it('M3 an open that stops at any ledger write leaves the mobile with at most one enrolment', async () => {
    const clean = home();
    const counted = diesAtWrite(clean.store.ledger, Number.MAX_SAFE_INTEGER);
    await clean.open(clean.adapter(counted.ledger), 1);
    expect(counted.state.writes).toBeGreaterThan(2);
    for (let n = 0; n < counted.state.writes; n++) {
      const h = home();
      await expect(h.open(h.adapter(diesAtWrite(h.store.ledger, n).ledger), 1), `write ${n}`).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const reached = h.fake.count('contacts') > 0;
      const calls = h.fake.calls.length;
      const other = await h.open(h.adapter(), 2).then(
        () => 'opened',
        (e: unknown) => (e as { code?: string }).code,
      );
      // Once the vendor holds a contact for the first enrolment, no other enrolment takes its mobile, and none is asked about it.
      if (reached) expect([other, h.fake.calls.length], `write ${n}`).toEqual(['DUPLICATE_MOBILE', calls]);
      const first = await h.open(h.adapter(), 1).then(
        () => 'opened',
        (e: unknown) => (e as { code?: string }).code,
      );
      expect([first, other].sort(), `write ${n}`).toEqual(['DUPLICATE_MOBILE', 'opened']);
      expect([h.fake.count('contacts'), h.fake.count('perdiem'), h.subjects()], `write ${n}`).toEqual([1, 1, 1]);
    }
  });

  it('M4 the mobile stays with the enrolment that asked first when the vendor did not answer', async () => {
    const h = home();
    const down: Fetch = async () => {
      throw new TypeError('network');
    };
    const offline = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: down }), hmacKey: MAC_KEY, ledger: h.store.ledger });
    await expect(h.open(offline, 1)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(h.open(h.adapter(), 2)).rejects.toMatchObject({ code: 'DUPLICATE_MOBILE' });
    expect(await h.open(h.adapter(), 1)).toMatchObject({ status: 'open' });
  });

  it('M5 the mobile stays with an enrolment whose details the vendor refused with a 422, and that enrolment may ask again', async () => {
    const h = home();
    const refusing: Fetch = async (input, init) => (init?.method === 'POST' && String(input).endsWith('/contacts') ? new Response('{"message":"Refused"}', { status: 422 }) : h.fake.fetch(input, init));
    const refused = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: refusing }), hmacKey: MAC_KEY, ledger: h.store.ledger });
    await expect(h.open(refused, 1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect([h.fake.count('contacts'), h.subjects()]).toEqual([0, 0]);
    const calls = h.fake.calls.length;
    await expect(h.open(h.adapter(), 2)).rejects.toMatchObject({ code: 'DUPLICATE_MOBILE' });
    expect(h.fake.calls.length).toBe(calls);
    expect(await h.open(h.adapter(), 1)).toMatchObject({ status: 'open' });
  });

  /** Enrolment 1 opened, then its mobile's claim removed: the enrolment is bound and nothing holds its mobile. */
  async function unclaimed() {
    const h = home();
    await h.open(h.adapter(), 1);
    h.store.rows.delete([...h.store.rows.keys()].find((k) => k.startsWith('perdiem:mobile:'))!);
    return h;
  }

  it('M6 an enrolment already bound with no claim on its mobile claims it on its next open, before any request', async () => {
    const h = await unclaimed();
    const down: Fetch = async () => {
      throw new TypeError('network');
    };
    const offline = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: down }), hmacKey: MAC_KEY, ledger: h.store.ledger });
    await expect(h.open(offline, 1)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const calls = h.fake.calls.length;
    await expect(h.open(h.adapter(), 2)).rejects.toMatchObject({ code: 'DUPLICATE_MOBILE' });
    expect(h.fake.calls.length).toBe(calls);
  });

  it('M7 a bound enrolment asked with other details claims the mobile its contact holds, not the one in the call', async () => {
    const h = await unclaimed();
    await h.open(h.adapter(), 1, 'open-key-000a', '+14155551002');
    await expect(h.open(h.adapter(), 2)).rejects.toMatchObject({ code: 'DUPLICATE_MOBILE' });
    expect(await h.open(h.adapter(), 3, 'open-key-0003', '+14155551002')).toMatchObject({ status: 'open' });
  });
});
