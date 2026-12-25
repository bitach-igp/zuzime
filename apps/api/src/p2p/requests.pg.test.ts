// T-1885 on real Postgres (REQ-PAY-004, REQ-LED-001): `pay` against `decline`, `cancel` and a second `pay` on two connections,
// in both orders, gives one outcome each time and a balanced ledger. PGlite is one connection and cannot overlap them. An owner
// transaction holds the request row, the two calls are parked behind it in the order under test, then released.
// Runs only when TEST_PG_URL (owner: seeds, the row lock, `pg_stat_activity`, the reads) and TEST_PG_URL_APP (`club_app`: the app
// under test) both name a migrated Postgres 16. "Waiting" is observed in `pg_stat_activity` (bounded), never slept for.
// Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import type { SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PAYER_TEXTS_PER_DAY, REQUEST_DECLINED_TEMPLATE, REQUEST_RECEIVED_TEMPLATE, REQUEST_TEXTS_PER_DAY } from './request-notices.ts';
import { payKey, REQUEST_TTL_MS } from './requests.ts';
import { RECEIVED_TEMPLATE, runSend, settleKey } from './send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const WAIT_MS = 10_000;
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

run('one outcome per payment request on real Postgres', { timeout: 40_000 }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let sut: App;
  const identity = new InMemoryIdentityRepository();
  let sim: NotifySimulator;

  async function member(): Promise<string> {
    const s = seed.services;
    const started = await s.otp.start({ phone: phone(), locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const deviceId = `d-${rnd()}`;
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa', response: await device.register(r1.options!) });
    const principal = await s.tokens.verifyAccess(r2.tokens!.accessToken);
    const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
    return principal.partyId;
  }
  async function fund(partyId: string, minor: bigint, tag = 'first'): Promise<void> {
    const wallet = await seed.services.accounts.memberAccount(partyId, 'wallet', 'ILS');
    const partner = await seed.services.accounts.systemAccount('partner_settlement', 'ILS');
    await seed.services.ledger.post({ idempotencyKey: `load:${partyId}:${tag}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
  }
  const available = async (partyId: string) => (await seed.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.notify as NotifySimulator;
    const common = { identity, registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) };
    seed = createApp({ ...common, db: owner });
    sut = createApp({ ...common, db: appDb });
  }, 90_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await owner.close(); await appDb.close(); });

  /** Polls until at least `n` club_app backends wait on a lock. */
  async function waitForWaiters(n: number): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const r = await owner.query<{ c: string }>(`select count(*)::text as c from pg_stat_activity where datname = current_database() and usename = 'club_app' and wait_event_type = 'Lock'`);
      if (Number(r.rows[0]!.c) >= n) return;
      if (Date.now() > deadline) throw new Error(`fewer than ${n} calls waiting after ${WAIT_MS} ms`);
      await new Promise((r2) => setTimeout(r2, 25));
    }
  }

  /** Parks `first`, then `second`, behind a held lock on the request row, releases it and returns both results. */
  const overlap = (requestId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) =>
    behind((tx) => tx.query('select 1 from ops.payment_request where id = $1 for update', [requestId]), first, second);
  /** The same behind any lock `lock` takes. */
  async function behind(lock: (tx: SqlClient) => Promise<unknown>, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await lock(tx);
      locked();
      await gate;
    });
    await got;
    const calls: Promise<unknown>[] = [];
    try {
      calls.push(first());
      calls[0]!.catch(() => undefined);
      await waitForWaiters(1);
      calls.push(second());
      calls[1]!.catch(() => undefined);
      await waitForWaiters(2);
    } finally {
      release();
      await holder;
    }
    return (await Promise.allSettled(calls)) as [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];
  }

  async function open() {
    const [a, b] = [await member(), await member()];
    await fund(b, 20_000n);
    const req = await sut.services.requests.create(a, { payerPartyId: b, amount: { minor: '5000', currency: 'ILS' } }, `t1885-${rnd()}`, NOW);
    return { a, b, id: req.id };
  }
  const pay = (b: string, id: string) => () => sut.services.requests.pay(b, id, NOW);
  const journals = async (id: string) =>
    (await owner.query<{ n: number }>(`select count(*)::int as n from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key like $1`, [`${payKey(id)}%`])).rows[0]!.n;
  const unbalanced = async (id: string) =>
    (await owner.query(`select p.currency from ledger.posting p join ledger.journal j on j.id = p.journal_id join ops.transfer t on t.id = j.transfer_id where t.idempotency_key like $1 group by p.currency having sum(p.amount_minor) <> 0`, [`${payKey(id)}%`])).rows.length;

  const answers = [
    ['decline', 'declined', (_a: string, b: string, id: string) => () => sut.services.requests.decline(b, id, NOW)],
    ['cancel', 'cancelled', (a: string, _b: string, id: string) => () => sut.services.requests.cancel(a, id, NOW)],
  ] as const;

  it.each(answers)('%s ahead of pay: the request is %s and nothing is posted', async (_verb, status, answer) => {
    const { a, b, id } = await open();
    const [first, second] = await overlap(id, answer(a, b, id), pay(b, id));
    expect(first).toMatchObject({ status: 'fulfilled', value: { status } });
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', extra: { requestStatus: status } } });
    expect(await sut.services.requests.get(id)).toMatchObject({ status });
    expect(await journals(id)).toBe(0);
    expect(await available(b)).toBe(20_000n);
    expect(await available(a)).toBe(0n);
  });

  it.each(answers)('pay ahead of %s: the request is paid once and the other answer is a conflict', async (_verb, _status, answer) => {
    const { a, b, id } = await open();
    const [first, second] = await overlap(id, pay(b, id), answer(a, b, id));
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'paid', transfer: { state: 'settled' } } });
    // The other answer is read between the claim and the settlement (on its way, `open`) or after it (`paid`) (T-2101).
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(['open', 'paid']).toContain((second as PromiseRejectedResult).reason.extra.requestStatus);
    expect(await sut.services.requests.get(id)).toMatchObject({ status: 'paid' });
    expect(await journals(id)).toBe(1);
    expect(await unbalanced(id)).toBe(0);
    expect(await available(b)).toBe(15_000n);
    expect(await available(a)).toBe(5_000n);
  });

  it('pay ahead of the expiry sweep: the request stays paid', async () => {
    const { b, id } = await open();
    const [first] = await overlap(id, pay(b, id), () => sut.services.requests.expireDue(new Date(NOW.getTime() + REQUEST_TTL_MS)));
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'paid' } });
    expect(await sut.services.requests.get(id)).toMatchObject({ status: 'paid' });
  });

  it('pay against a second pay: one transfer, one journal, and both answer it', async () => {
    const { a, b, id } = await open();
    const [first, second] = await overlap(id, pay(b, id), pay(b, id));
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'paid', transfer: { state: 'settled' } } });
    expect(second).toMatchObject({ status: 'fulfilled', value: { status: 'paid' } });
    const ids = [first, second].map((r) => (r as PromiseFulfilledResult<{ transferId: string }>).value.transferId);
    expect(ids[0]).toBe(ids[1]);
    expect(await journals(id)).toBe(1);
    expect(await unbalanced(id)).toBe(0);
    expect(await available(b)).toBe(15_000n);
    expect(await available(a)).toBe(5_000n);
  });

  /** The calls made to the port, not what the simulator keeps: it answers a repeated key by itself. */
  function port() {
    const send = vi.spyOn(sim, 'send');
    return (template: string) => send.mock.calls.filter(([x]) => x.template === template).length;
  }
  const ask = (a: string, b: string, key = `t1752-${rnd()}`) => sut.services.requests.create(a, { payerPartyId: b, amount: { minor: '100', currency: 'ILS' } }, key, NOW);

  it('creates at once each send their text up to the limit of the requester, and none past it (T-1752)', async () => {
    // A payer of their own each, so that only the requester's limit binds.
    const [a, ...payers] = await people(26) as [string, ...string[]];
    const texts = port();
    const first = await Promise.all(payers.slice(0, 15).map((b) => ask(a, b)));
    expect(texts(REQUEST_RECEIVED_TEMPLATE)).toBe(15);
    const second = await Promise.all(payers.slice(15).map((b) => ask(a, b)));
    expect(new Set([...first, ...second].map((r) => r.id)).size).toBe(25);
    expect(texts(REQUEST_RECEIVED_TEMPLATE)).toBe(REQUEST_TEXTS_PER_DAY);
  });

  it('25 people who ask one payer at once send 20 texts, and every request is made (T-2130)', async () => {
    const [payer, ...askers] = await people(26) as [string, ...string[]];
    const texts = port();
    const made = await Promise.all(askers.map((a) => ask(a, payer)));
    expect(new Set(made.map((r) => r.id)).size).toBe(25);
    expect(texts(REQUEST_RECEIVED_TEMPLATE)).toBe(PAYER_TEXTS_PER_DAY);
  });

  it('two members who ask each other at once are both told: no deadlock (T-2130)', async () => {
    const [a, b] = [await member(), await member()];
    const texts = port();
    const warn = vi.spyOn(console, 'warn');
    // Each transaction waits after its first lock until the other holds its first lock too.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    const transaction = appDb.transaction.bind(appDb);
    vi.spyOn(appDb, 'transaction').mockImplementation((fn) => transaction((tx) => {
      let first = true;
      return fn({ query: (async (sql: string, params?: unknown[]) => {
        const r = await tx.query(sql, params);
        if (first && sql.includes('pg_advisory_xact_lock')) {
          first = false;
          if (++arrived === 2) release();
          await both;
        }
        return r;
      }) as SqlClient['query'] });
    }));
    await Promise.all([ask(a, b), ask(b, a)]);
    expect(warn).not.toHaveBeenCalled();
    expect(texts(REQUEST_RECEIVED_TEMPLATE)).toBe(2);
  });

  it('creates at once under one key are one request and one text; declines at once are one text (T-1752)', async () => {
    const [a, b] = [await member(), await member()];
    const texts = port();
    const key = `t1752-${rnd()}`;
    const ids = [...new Set((await Promise.all([1, 2, 3, 4].map(() => ask(a, b, key)))).map((r) => r.id))];
    expect(ids).toHaveLength(1);
    expect(texts(REQUEST_RECEIVED_TEMPLATE)).toBe(1);
    const decline = () => sut.services.requests.decline(b, ids[0]!, NOW);
    const [first, second] = await overlap(ids[0]!, decline, decline);
    for (const r of [first, second]) expect(r).toMatchObject({ status: 'fulfilled', value: { status: 'declined' } });
    expect(texts(REQUEST_DECLINED_TEMPLATE)).toBe(1);
  });

  // T-1961. An owner transaction holds an uncommitted row under `key`, so a call that inserts that key is parked there; the owner
  // rolls back when `body` is done, so only the calls' own rows remain.
  async function holding(key: string, requester: string, payer: string, body: () => Promise<void>): Promise<void> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await tx.query(
        `insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, status, created_at, expires_at, updated_at)
         values ($1, $2, $3, $4, 1, 'ILS', 'open', $5, $5, $5)`,
        [uuidv7(NOW), key, requester, payer, NOW],
      );
      locked();
      await gate;
      throw new Error('roll back');
    });
    holder.catch(() => undefined);
    await got;
    try {
      await body();
    } finally {
      release();
      await holder.catch(() => undefined);
    }
  }
  const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
  const nine = { minor: '9000', currency: 'ILS' };
  const splitBy = (by: string, others: string[], key: string) => sut.services.requests.split(by, { total: nine, participants: others }, key, NOW);
  const askBy = (by: string, payer: string, key: string) => sut.services.requests.create(by, { payerPartyId: payer, amount: { minor: '100', currency: 'ILS' } }, key, NOW);
  const under = async (key: string) =>
    (await owner.query<{ idempotency_key: string; requester_party_id: string; payer_party_id: string; split_id: string | null }>(
      'select idempotency_key, requester_party_id, payer_party_id, split_id from ops.payment_request where idempotency_key = $1 or idempotency_key like $2 order by idempotency_key', [key, `${key}:%`])).rows;
  const conflict = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } };
  const people = async (n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i += 1) out.push(await member());
    return out;
  };

  it('two concurrent splits with one key make one split, one request for each other participant, and both answer it', async () => {
    const [a, b, c] = await people(3) as [string, string, string];
    const key = `t1961-${rnd()}`;
    const calls: ReturnType<typeof splitBy>[] = [];
    await holding(`${key}:0`, a, b, async () => {
      for (const n of [1, 2]) {
        calls.push(quiet(splitBy(a, [b, c], key)));
        await waitForWaiters(n);
      }
    });
    const [first, second] = await Promise.all(calls);
    expect(second).toEqual({ ...first!, total: { minor: '9000', currency: 'ILS' } });
    expect(first!.requests.map((x) => x.payerPartyId)).toEqual([b, c]);
    expect((await under(key)).map((x) => [x.split_id, x.payer_party_id])).toEqual([b, c].map((p) => [first!.id, p]));
  });

  it('two concurrent splits under one key text each payer once (T-1752, T-1961)', async () => {
    const [a, b, c] = await people(3) as [string, string, string];
    const key = `t1961-${rnd()}`;
    const send = vi.spyOn(sim, 'send');
    const calls: ReturnType<typeof splitBy>[] = [];
    await holding(`${key}:0`, a, b, async () => {
      for (const n of [1, 2]) {
        calls.push(quiet(splitBy(a, [b, c], key)));
        await waitForWaiters(n);
      }
    });
    const [first] = await Promise.all(calls);
    const told = send.mock.calls.filter(([x]) => x.template === REQUEST_RECEIVED_TEMPLATE).map(([x]) => x.data['requestId']);
    expect(told.sort()).toEqual(first!.requests.map((x) => x.id).sort());
  });

  it('a retry sent while the first split is still being written, a participant now closed, waits and answers that split', async () => {
    const [a, b, c] = await people(3) as [string, string, string];
    const key = `t1961-${rnd()}`;
    const calls: ReturnType<typeof splitBy>[] = [];
    await holding(`${key}:0`, a, b, async () => {
      calls.push(quiet(splitBy(a, [b, c], key)));
      await waitForWaiters(1);
      await identity.setUserStatus(c, 'closed');
      calls.push(quiet(splitBy(a, [b, c], key)));
      await waitForWaiters(2);
    });
    const [first, second] = await Promise.all(calls);
    expect(second).toEqual(first);
    expect(await under(key)).toHaveLength(2);
  });

  it('two members with one split key: one split, and the other member is refused with nothing written', async () => {
    const [a, b, d, e] = await people(4) as [string, string, string, string];
    const key = `t1961-${rnd()}`;
    const calls: Promise<unknown>[] = [];
    await holding(`${key}:0`, a, b, async () => {
      calls.push(quiet(splitBy(a, [b], key)));
      await waitForWaiters(1);
      calls.push(quiet(splitBy(d, [e], key)));
      await waitForWaiters(2);
    });
    const [first, second] = await Promise.allSettled(calls);
    expect(first).toMatchObject({ status: 'fulfilled', value: { requests: [{ requesterPartyId: a, payerPartyId: b }] } });
    expect(second).toMatchObject(conflict);
    expect((await under(key)).map((x) => x.requester_party_id)).toEqual([a]);
  });

  it('two members with one POST /requests key: one request, and the other member never gets it', async () => {
    const [a, b, d, e] = await people(4) as [string, string, string, string];
    const key = `t1961-${rnd()}`;
    const calls: Promise<unknown>[] = [];
    await holding(key, a, b, async () => {
      calls.push(quiet(askBy(a, b, key)));
      await waitForWaiters(1);
      calls.push(quiet(askBy(d, e, key)));
      await waitForWaiters(2);
    });
    const results = await Promise.allSettled(calls);
    const rows = await under(key);
    expect(rows).toHaveLength(1);
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toMatchObject([{ value: { requesterPartyId: rows[0]!.requester_party_id } }]);
    expect(results.filter((r) => r.status === 'rejected')).toMatchObject([conflict]);
  });

  it('a request written under a split key first: the split is refused and leaves none of its own', async () => {
    const [a, b, c, d] = await people(4) as [string, string, string, string];
    const key = `t1961-${rnd()}`;
    let split!: Promise<unknown>;
    await holding(`${key}:0`, a, b, async () => {
      split = quiet(splitBy(a, [b, c], key));
      await waitForWaiters(1);
      await askBy(d, b, `${key}:1`);
    });
    expect((await Promise.allSettled([split]))[0]).toMatchObject(conflict);
    expect((await under(key)).map((x) => [x.idempotency_key, x.requester_party_id])).toEqual([[`${key}:1`, d]]);
  });

  it('a split written first: another member\'s request under one of its keys is refused, not answered with the split\'s row', async () => {
    const [a, b, c, d, e] = await people(5) as [string, string, string, string, string];
    const key = `t1961-${rnd()}`;
    const calls: Promise<unknown>[] = [];
    await holding(`${key}:2`, a, b, async () => {
      calls.push(quiet(splitBy(a, [b, c, e], key)));
      await waitForWaiters(1);
      calls.push(quiet(askBy(d, b, `${key}:1`)));
      await waitForWaiters(2);
    });
    const [split, ask] = await Promise.allSettled(calls);
    expect(split).toMatchObject({ status: 'fulfilled' });
    expect(ask).toMatchObject(conflict);
    expect((await under(key)).map((x) => x.requester_party_id)).toEqual([a, a, a]);
  });

  it('a refusal for funds and a post of the same send key give one outcome: posted with one journal, and both runs answer it (T-1993)', async () => {
    const [a, b] = [await member(), await member()];
    await fund(b, 1_000n);
    const p2p = sut.services.p2p;
    const input = { fromPartyId: b, toPartyId: a, amount: money(5_000n, 'ILS') };
    const key = `t1885-same-${rnd()}`;
    await p2p.submit(await p2p.begin(input, key, NOW), NOW);

    // The first run is refused for funds and stops just before it ends the transfer.
    let refused!: () => void;
    const atFail = new Promise<void>((r) => (refused = r));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const transfers = sut.services.transfers;
    const apply = transfers.apply.bind(transfers);
    const spy = vi.spyOn(transfers, 'apply').mockImplementation(async (id, event, ...rest) => {
      if (event === 'fail') {
        refused();
        await gate;
      }
      return apply(id, event, ...rest);
    });
    const first = runSend(p2p, input, key, NOW);
    first.catch(() => undefined);
    await atFail;
    await fund(b, 10_000n, 'top-up');

    // The second run posts, and is parked inside its posting transaction on the sender's balance row.
    const wallet = await seed.services.accounts.memberAccount(b, 'wallet', 'ILS');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await tx.query('select 1 from ops.account_balance where account_id = $1 for update', [wallet]);
      locked();
      await held;
    });
    await got;
    const second = runSend(p2p, input, key, NOW);
    second.catch(() => undefined);
    try {
      await waitForWaiters(1);
      go();
      // The first run's end of the transfer either waits behind the post or has gone through.
      await Promise.race([first.catch(() => undefined), waitForWaiters(2)]);
    } finally {
      go();
      release();
      await holder;
    }
    const [r1, r2] = await Promise.allSettled([first, second]);
    spy.mockRestore();
    for (const r of [r1, r2]) expect(r).toMatchObject({ status: 'fulfilled', value: { transfer: { state: 'settled', idempotencyKey: key } } });
    expect((await sut.services.transfers.byKey(key))!.state).toBe('settled');
    expect((await owner.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]).toEqual({ n: 1 });
    expect(await available(b)).toBe(6_000n);
    expect(await available(a)).toBe(5_000n);
  });

  it.each([
    ['submit', 'created', '5000'],
    ['post', 'submitted', '5000'],
    ['submit', 'created', '60000'],
    ['hold', 'submitted', '60000'],
  ] as const)('two pays at once, both waiting at the %s of a %s transfer of %s, answer the one transfer (T-1993)', async (_step, state, minor) => {
    const [a, b] = [await member(), await member()];
    await fund(b, BigInt(minor));
    const { requests, p2p } = sut.services;
    const { id } = await requests.create(a, { payerPartyId: b, amount: { minor, currency: 'ILS' } }, `t1993-${rnd()}`, NOW);
    const begun = await p2p.begin({ fromPartyId: b, toPartyId: a, amount: money(BigInt(minor), 'ILS') }, payKey(id), NOW);
    if (state === 'submitted') await p2p.submit(begun, NOW);
    const texts = port();
    const results = await behind((tx) => tx.query('select 1 from ops.transfer where id = $1 for update', [begun.id]), pay(b, id), pay(b, id));
    const end = minor === '5000' ? 'settled' : 'pending_hold';
    for (const r of results) expect(r).toMatchObject({ status: 'fulfilled', value: { status: end === 'settled' ? 'paid' : 'open', transferId: begun.id, transfer: { id: begun.id, state: end } } });
    expect((results[0] as PromiseFulfilledResult<unknown>).value).toEqual((results[1] as PromiseFulfilledResult<unknown>).value);
    expect(await journals(id)).toBe(1);
    expect(await unbalanced(id)).toBe(0);
    expect(await available(b)).toBe(0n);
    expect(texts(RECEIVED_TEMPLATE)).toBe(end === 'settled' ? 1 : 0);
  });
});
