// TST-PAY-005 and TST-PAY-002 (T-1731) on real Postgres: one member key on one rail, and one monthly limit for both rails, on two real connections.
// PGlite is one connection and cannot show what one transaction does while another holds a lock. The ledger side is the real `P2pSendService`; the
// per-diem side is the transaction T-1734 will run: claim the key, read the replay, admit under the limit, insert. Both run as `club_app`; the owner
// URL only watches `pg_stat_activity` and reads. Every member and key is random per run. CI's `postgres` job sets both URLs and fails on a skip.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { periodStart } from '../billing/entitlements.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { claimSendKey, CLOSED_KEY_KIND, closedKeySubject, closeSendKey, insertSend, isClosed, mintSendIds, sendByKey, type PerDiemSend } from '../wallet/per-diem-send-store.ts';
import { P2P_ENTITLEMENT } from './limits.ts';
import { settleKey } from './send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-22T09:00:00Z');
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** Holds a side's transaction after the first statement that contains `marker`, until `release`. */
const holdAfter = (marker: string) => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const hook = async (sql: string): Promise<void> => {
    if (held || !sql.includes(marker)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, hook };
};
/** The pool, with each transaction tagged by the side's name, a barrier after each statement of the holding side, or one before a statement. */
const side = (base: Database, name: string, hook?: (sql: string) => Promise<void>, before?: (sql: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          if (before) await before(t);
          const r = await raw.query<R>(t, p);
          if (hook) await hook(t);
          return r;
        },
      });
    }),
});

run('one key, one rail and one limit on real Postgres (two connections as club_app)', () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let appOn: (db: Database) => App;
  let plain: App;

  const usd = (minor: bigint) => money(minor, 'USD');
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
  async function fund(partyId: string, currency: 'ILS' | 'USD', minor: bigint): Promise<void> {
    const wallet = await seed.services.accounts.memberAccount(partyId, 'wallet', currency);
    const partner = await seed.services.accounts.systemAccount('partner_settlement', currency);
    await seed.services.ledger.post({ idempotencyKey: `load:${partyId}:${currency}`, kind: 'load', postings: [{ accountId: partner, currency, amountMinor: minor }, { accountId: wallet, currency, amountMinor: -minor }] });
  }
  /** A funded sender and a recipient. */
  async function pair(): Promise<[string, string]> {
    const [a, b] = [await member(), await member()];
    await fund(a, 'USD', 500_000n);
    return [a, b];
  }

  const ledgerSend = (db: Database, from: string, to: string, key: string, minor = 1_000n, currency: 'ILS' | 'USD' = 'USD') =>
    appOn(db).services.p2p.send(from, { toPartyId: to, amount: { minor: String(minor), currency } }, key, NOW);
  /** What T-1734 does to record a send: the key, the replay under it, the limit, the row. */
  const perDiemSend = async (db: Database, from: string, key: string, minor = 1_000n): Promise<PerDiemSend> => {
    const { p2pLimits } = plain.services;
    const plan = await p2pLimits.planFor(from);
    return db.transaction(async (tx) => {
      await claimSendKey(tx, from, key, 'per_diem');
      const prior = await sendByKey(tx, from, key);
      if (prior) return prior;
      const ids = mintSendIds(NOW);
      await p2pLimits.admitPerDiem(tx, from, usd(minor), plan, `${ids.workflowId}:usage`, NOW);
      return insertSend(tx, ids, { fromPartyId: from, idempotencyKey: key, senderEnrolmentId: randomUUID(), recipientEnrolmentId: randomUUID(), toPartyId: randomUUID(), amount: usd(minor), market: 'IL', state: 'started', now: NOW });
    });
  };

  /**
   * `first` runs until it has made the statement containing `marker` and stays in that transaction; `second` must then be seen waiting on a lock of
   * `first`'s backend (an advisory lock, in a statement naming `lock`) before `first` goes on. Both outcomes are returned settled.
   */
  async function race<A, B>(marker: string, lock: string, first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t1731', 'first', 'second');
    const h = holdAfter(marker);
    const a = first(side(appDb, names.first, h.hook));
    a.catch(() => undefined);
    let b: Promise<B> | undefined;
    try {
      await Promise.race([h.entered, a]);
      b = second(side(appDb, names.second));
      b.catch(() => undefined);
      await waitForLockWait(owner, { like: `%${lock}%`, waiter: names.second, holder: names.first, event: 'advisory' });
    } finally {
      h.release();
      await Promise.allSettled([a, b]);
    }
    return (await Promise.allSettled([a, b!])) as [PromiseSettledResult<A>, PromiseSettledResult<B>];
  }
  const value = <T,>(r: PromiseSettledResult<T>): T => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  };
  const reason = (r: PromiseSettledResult<unknown>): unknown => (r.status === 'rejected' ? r.reason : `not refused: ${String(r.status)}`);

  const count = async (from: string, params: unknown[]): Promise<number> => (await owner.query<{ n: number }>(`select count(*)::int as n from ${from}`, params)).rows[0]!.n;
  /** How many sends each rail holds under the key, and how many journals the key posted. */
  const under = async (key: string) => ({
    ledger: await count('ops.transfer where idempotency_key = $1', [key]),
    perDiem: await count('ops.per_diem_send where idempotency_key = $1', [key]),
    journals: await count('ledger.journal where idempotency_key = $1', [settleKey(key)]),
  });
  const LEDGER = { ledger: 1, perDiem: 0, journals: 1 };
  const PER_DIEM = { ledger: 0, perDiem: 1, journals: 0 };
  const NEITHER = { ledger: 0, perDiem: 0, journals: 0 };
  const TAKEN = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another operation' };
  const CLOSED = { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'start_new_send' } };

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 16, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) };
    seed = createApp({ ...common, db: owner });
    appOn = (db) => createApp({ ...common, db });
    plain = appOn(appDb);
  }, 90_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  it('the same key on both rails, the ledger first: the per-diem insert waits and is refused', async () => {
    const [a, b] = await pair();
    const key = `rail-l-${rnd()}`;
    const [l, p] = await race('member-send-key', 'member-send-key', (db) => ledgerSend(db, a, b, key), (db) => perDiemSend(db, a, key));
    expect(value(l).state).toBe('settled');
    expect(reason(p)).toMatchObject(TAKEN);
    expect(await under(key)).toEqual(LEDGER);
  }, 30_000);

  it('the same key on both rails, the per-diem first: the ledger send waits and is refused, with no transfer', async () => {
    const [a, b] = await pair();
    const key = `rail-p-${rnd()}`;
    const [p, l] = await race('insert into ops.per_diem_send', 'member-send-key', (db) => perDiemSend(db, a, key), (db) => ledgerSend(db, a, b, key));
    expect(value(p).state).toBe('started');
    expect(reason(l)).toMatchObject(TAKEN);
    expect(await under(key)).toEqual(PER_DIEM);
  }, 30_000);

  it('the same key on both rails at once, unforced: always exactly one send', async () => {
    const [a, b] = await pair();
    await seed.services.p2pLimits.setTier(a, 'trusted', 'staff:ops-1', 'test', NOW);
    for (let i = 0; i < 12; i++) {
      const key = `rail-u-${rnd()}`;
      const out = await Promise.allSettled([ledgerSend(appDb, a, b, key), perDiemSend(appDb, a, key)]);
      expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(reason(out.find((o) => o.status === 'rejected')!)).toMatchObject(TAKEN);
      const rows = await under(key);
      expect(rows.ledger + rows.perDiem).toBe(1);
      expect(rows.journals).toBe(rows.ledger);
    }
  }, 60_000);

  /**
   * A request that has read "no send under this key" and opened its insert transaction, stopped just before it takes the key, while `meanwhile`
   * runs to its end. Then it goes on.
   */
  async function late<T>(request: (db: Database) => Promise<T>, meanwhile: () => Promise<void>): Promise<PromiseSettledResult<T>> {
    const h = holdAfter('member-send-key');
    const running = request(side(appDb, roundNames('t1731', 'late').late, undefined, h.hook));
    running.catch(() => undefined);
    try {
      await Promise.race([h.entered, running]);
      await meanwhile();
    } finally {
      h.release();
    }
    return (await Promise.allSettled([running]))[0]!;
  }
  /** No call of the store leaves both a transfer and a closed marker; `marker` puts one there, to show the transfer is read first. */
  async function close(partyId: string, key: string, marker: boolean): Promise<void> {
    await expect(closeSendKey(appDb, partyId, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'other_operation' } });
    expect(await isClosed(appDb, partyId, key)).toBe(false);
    if (marker) await putMarker(appDb, { kind: CLOSED_KEY_KIND, subjectId: closedKeySubject(partyId, key), value: 'closed' });
  }

  it.each([false, true])('two ledger requests under one key, the second late: it replays the first, with one journal (marker standing: %s)', async (marker) => {
    const [a, b] = await pair();
    const key = `late-l-${rnd()}`;
    let first: string | undefined;
    const out = await late((db) => ledgerSend(db, a, b, key), async () => {
      first = (await ledgerSend(appDb, a, b, key)).id;
      await close(a, key, marker);
    });
    expect(value(out)).toMatchObject({ id: first, state: 'settled' });
    expect(await under(key)).toEqual(LEDGER);
  }, 30_000);

  it.each([false, true])('a per-diem request late behind a ledger send under its key: the plain 409, never start_new_send (marker standing: %s)', async (marker) => {
    const [a, b] = await pair();
    const key = `late-x-${rnd()}`;
    const out = await late((db) => perDiemSend(db, a, key), async () => {
      await ledgerSend(appDb, a, b, key);
      await close(a, key, marker);
    });
    expect(reason(out)).toMatchObject({ ...TAKEN, extra: {} });
    expect(await under(key)).toEqual(LEDGER);
  }, 30_000);

  it('two per-diem requests under one key, the second late: the close answers the first send and the second replays it', async () => {
    const [a] = await pair();
    const key = `late-p-${rnd()}`;
    let first: string | undefined;
    const out = await late((db) => perDiemSend(db, a, key), async () => {
      first = (await perDiemSend(appDb, a, key)).id;
      expect(await closeSendKey(appDb, a, key)).toMatchObject({ id: first });
    });
    expect(value(out).id).toBe(first);
    expect(await under(key)).toEqual(PER_DIEM);
  }, 30_000);

  it.each(['per_diem', 'ledger'] as const)('a close first: the %s insert under the key waits and is refused, and nothing is recorded', async (rail) => {
    const [a, b] = await pair();
    const key = `close-first-${rnd()}`;
    const [c, s] = await race(
      'insert into ops.workflow_marker',
      'member-send-key',
      (db) => closeSendKey(db, a, key),
      (db): Promise<unknown> => (rail === 'ledger' ? ledgerSend(db, a, b, key) : perDiemSend(db, a, key)),
    );
    expect(value(c)).toBeUndefined();
    expect(reason(s)).toMatchObject(CLOSED);
    expect(await under(key)).toEqual(NEITHER);
  }, 30_000);

  it('an insert first: the close under the key waits and answers that send, and the key is not closed', async () => {
    const [a] = await pair();
    const key = `insert-first-${rnd()}`;
    const [s, c] = await race('insert into ops.per_diem_send', 'member-send-key', (db) => perDiemSend(db, a, key), (db) => closeSendKey(db, a, key));
    expect(value(c)).toMatchObject({ id: value(s).id, state: 'started' });
    expect(await under(key)).toEqual(PER_DIEM);
    expect((await perDiemSend(appDb, a, key)).id).toBe(value(s).id);
  }, 30_000);

  it('a close and an insert at once, unforced: the send the close answers, or a closed key and no send, never both', async () => {
    const [a] = await pair();
    await seed.services.p2pLimits.setTier(a, 'trusted', 'staff:ops-1', 'test', NOW);
    for (let i = 0; i < 12; i++) {
      const key = `close-u-${rnd()}`;
      const [s, c] = await Promise.allSettled([perDiemSend(appDb, a, key), closeSendKey(appDb, a, key)]);
      if (s.status === 'fulfilled') {
        expect(value(c)).toMatchObject({ id: s.value.id });
        expect(await under(key)).toEqual(PER_DIEM);
      } else {
        expect(s.reason).toMatchObject(CLOSED);
        expect(value(c)).toBeUndefined();
        expect(await under(key)).toEqual(NEITHER);
      }
    }
  }, 60_000);

  // The new tier's USD month is 300.00. 100.00 is used, so 150.00 fits once and not twice; neither send is large enough to hold.
  async function nearTheLimit(): Promise<[string, string]> {
    const [a, b] = await pair();
    await perDiemSend(appDb, a, `seed-${rnd()}`, 10_000n);
    return [a, b];
  }

  it('two sends that fit one at a time, the ledger posting first: the per-diem insert waits for it and is refused', async () => {
    const [a, b] = await nearTheLimit();
    const [lk, pk] = [`limit-l-${rnd()}`, `limit-p-${rnd()}`];
    const [l, p] = await race('member-send-limit', 'member-send-limit', (db) => ledgerSend(db, a, b, lk, 15_000n), (db) => perDiemSend(db, a, pk, 15_000n));
    expect(value(l).state).toBe('settled');
    expect(reason(p)).toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '5000', limitedBy: 'risk' } });
    expect(await under(pk)).toEqual(NEITHER);
  }, 30_000);

  it('two sends that fit one at a time, the per-diem insert first: the ledger posting waits for it and moves nothing', async () => {
    const [a, b] = await nearTheLimit();
    const [lk, pk] = [`limit-l-${rnd()}`, `limit-p-${rnd()}`];
    const [p, l] = await race('insert into ops.per_diem_send', 'member-send-limit', (db) => perDiemSend(db, a, pk, 15_000n), (db) => ledgerSend(db, a, b, lk, 15_000n));
    expect(value(p).state).toBe('started');
    expect(reason(l)).toMatchObject({ code: 'LIMIT_EXCEEDED', extra: { remaining: '5000', limitedBy: 'risk' } });
    expect(await under(lk)).toEqual({ ledger: 1, perDiem: 0, journals: 0 });
    expect((await owner.query<{ s: string }>('select state::text as s from ops.transfer where idempotency_key = $1', [lk])).rows[0]!.s).toBe('failed');
  }, 30_000);

  it('two currencies and the per-diem rail at once, under a plan: no deadlock, every send lands and the counter adds up', async () => {
    const [a, b] = await pair();
    await fund(a, 'ILS', 500_000n);
    await seed.services.p2pLimits.setTier(a, 'trusted', 'staff:ops-1', 'test', NOW);
    const planCode = `t1731-${rnd()}`;
    await seed.services.plans.ensurePlan(planCode, planCode);
    await seed.services.plans.createVersion({ planCode, price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '1000000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const ms = await seed.services.memberships.create({ idempotencyKey: `m-${a}`, memberPartyId: a, funderPartyId: a, funderEmail: 'a@example.com', planCode }, NOW);
    await seed.services.memberships.setStatus(ms.id, 'active', NOW);
    for (let round = 0; round < 4; round++) {
      await Promise.all([
        ledgerSend(appDb, a, b, `mix-u-${rnd()}`, 1_000n, 'USD'),
        ledgerSend(appDb, a, b, `mix-i-${rnd()}`, 1_000n, 'ILS'),
        perDiemSend(appDb, a, `mix-p-${rnd()}`, 1_000n),
        perDiemSend(appDb, a, `mix-q-${rnd()}`, 1_000n),
        closeSendKey(appDb, a, `mix-c-${rnd()}`),
      ]);
    }
    const used = await owner.query<{ used: string }>('select used::text as used from billing.entitlement_usage where membership_id = $1 and key = $2 and period_start = $3', [ms.id, P2P_ENTITLEMENT, periodStart('month', NOW, new Date(ms.createdAt))]);
    expect(used.rows[0]!.used).toBe('16000');
  }, 60_000);
});
