// T-1993 on real Postgres (REQ-PAY-005, REQ-LED-001): two sends under one Idempotency-Key on two connections are one transfer and one
// journal, and both callers read that transfer. PGlite is one connection and cannot overlap them. An owner transaction holds the transfer's
// row, both sends are parked (each seen waiting under its own name in `pg_stat_activity`, bounded, never slept for), then released together.
// Runs only when TEST_PG_URL (owner: seeds, the row lock, the reads) and TEST_PG_URL_APP (`club_app`: the app under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { roundNames, tagTransaction } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { holdKey } from './holds.ts';
import { RECEIVED_TEMPLATE, settleKey } from './send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const WAIT_MS = 10_000;
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** The pool, with each transaction carrying the side's name. */
const side = (base: Database, name: string): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (tx) => {
      await tagTransaction(tx, name);
      return fn(tx);
    }),
});

run('two sends under one key on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let appOn: (db: Database) => App;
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
  /** A sender with exactly `minor`, and a recipient. */
  async function pair(minor: bigint): Promise<[string, string]> {
    const [a, b] = [await member(), await member()];
    const wallet = await seed.services.accounts.memberAccount(a, 'wallet', 'ILS');
    const partner = await seed.services.accounts.systemAccount('partner_settlement', 'ILS');
    await seed.services.ledger.post({ idempotencyKey: `load:${a}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: wallet, currency: 'ILS', amountMinor: -minor }] });
    return [a, b];
  }
  const purse = async (partyId: string) => {
    const p = (await seed.services.accounts.purses(partyId)).find((x) => x.currency === 'ILS')!;
    return { available: p.available.minor, holds: p.holds.minor };
  };

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.notify as NotifySimulator;
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) };
    seed = createApp({ ...common, db: owner });
    appOn = (db) => createApp({ ...common, db });
  }, 90_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await owner.close(); await appDb.close(); });

  async function waiting(name: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const r = await owner.query(`select 1 from pg_stat_activity where usename = 'club_app' and application_name = $1 and wait_event_type = 'Lock'`, [name]);
      if (r.rows.length > 0) return;
      if (Date.now() > deadline) throw new Error(`${name} was not seen waiting after ${WAIT_MS} ms`);
      await new Promise((r2) => setTimeout(r2, 25));
    }
  }

  /** Parks the first call, then the second, behind the transfer's row, and lets both go. */
  async function together<T>(transferId: string, call: (app: App) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
    const names = roundNames('t1993', 'first', 'second');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const got = new Promise<void>((r) => (locked = r));
    const holder = owner.transaction(async (tx) => {
      await tx.query('select 1 from ops.transfer where id = $1 for update', [transferId]);
      locked();
      await gate;
    });
    await got;
    const calls: Promise<T>[] = [];
    try {
      for (const name of [names.first, names.second]) {
        const c = call(appOn(side(appDb, name)));
        c.catch(() => undefined);
        calls.push(c);
        await waiting(name);
      }
    } finally {
      release();
      await holder;
    }
    return Promise.allSettled(calls);
  }

  const send = (a: string, b: string, minor: bigint, key: string) => (app: App) => app.services.p2p.send(a, { toPartyId: b, amount: { minor: minor.toString(), currency: 'ILS' } }, key, NOW);

  /** One transfer, one journal, one answer; the ledger balances and the sender paid (or reserved) the amount once. */
  async function expectOne(results: PromiseSettledResult<unknown>[], a: string, b: string, minor: bigint, key: string, told: number): Promise<void> {
    const held = minor > 50_000n;
    const t = (await seed.services.transfers.byKey(key))!;
    for (const r of results) expect(r).toMatchObject({ status: 'fulfilled', value: { id: t.id, state: held ? 'pending_hold' : 'settled' } });
    expect(new Set(results.map((r) => JSON.stringify((r as PromiseFulfilledResult<unknown>).value))).size).toBe(1);
    expect((await seed.services.transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'submitted', held ? 'pending_hold' : 'settled']);
    expect((await owner.query<{ k: string }>('select idempotency_key as k from ledger.journal where transfer_id = $1', [t.id])).rows).toEqual([{ k: held ? holdKey(key) : settleKey(key) }]);
    expect((await owner.query('select p.currency from ledger.posting p join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by p.currency having sum(p.amount_minor) <> 0', [t.id])).rows).toEqual([]);
    expect(await purse(a)).toEqual({ available: 0n, holds: held ? minor : 0n });
    expect(await purse(b)).toEqual({ available: held ? 0n : minor, holds: 0n });
    expect(told).toBe(held ? 0 : 1);
  }
  function texts() {
    const spy = vi.spyOn(sim, 'send');
    return () => spy.mock.calls.filter(([n]) => n.template === RECEIVED_TEMPLATE).length;
  }

  describe.each([
    ['settles', 5_000n],
    ['is held', 60_000n],
  ] as const)('a send that %s', (_what, minor) => {
    it.each(['created', 'submitted'] as const)('both find it %s and are released together: one transfer, one journal, one answer', async (state) => {
      const [a, b] = await pair(minor);
      const key = `t1993-${rnd()}`;
      const { p2p } = appOn(appDb).services;
      const begun = await p2p.begin({ fromPartyId: a, toPartyId: b, amount: money(minor, 'ILS') }, key, NOW);
      if (state === 'submitted') await p2p.submit(begun, NOW);
      const told = texts();
      const results = await together(begun.id, send(a, b, minor, key));
      await expectOne(results, a, b, minor, key, told());
    });

    it('several at once, none of them parked, are one send of the whole balance', async () => {
      const [a, b] = await pair(minor);
      const app = appOn(appDb);
      const key = `t1993-${rnd()}`;
      const told = texts();
      await expectOne(await Promise.allSettled(Array.from({ length: 6 }, () => send(a, b, minor, key)(app))), a, b, minor, key, told());
    });
  });
});
