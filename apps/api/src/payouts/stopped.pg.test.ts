// T-2005 on real Postgres (REQ-PO-001, REQ-PO-002, REQ-LED-001; TST-PO-002, TST-LED-001): the worker takes up a payout that stopped while another worker,
// the member's repeat, their cancel or the rail's message takes the same step, on two connections as `club_app`. One reserve, one payout journal, one
// end, one notice, and no case for a payout that ended first. One side is parked right after a lock of the payout's row (or a claim) was granted, until
// the other is seen waiting for it (bounded, never slept for); then both run on. The same without a park, many at once. PGlite is one connection and
// cannot overlap them. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both
// name a migrated Postgres 16. Every party and key is random per run. The rail is a stub in this file: nothing here reaches a host.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import { PayoutError, type NotifySimulator, type PayoutPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { NoticeGate } from '../notify/gate.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { COOL_OFF_MS, FAILED_TEMPLATE, PayoutService, runPayout, STOPPED_AFTER_MS, STRANDED_AFTER_MS, type PayoutInput } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const T0 = new Date('2026-12-01T09:00:00Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const FUNDS = 1_000_000n;
const IBAN = 'IL620108000000099999999';
/** Above the waits of a test and its seeding. */
const TEST_MS = 90_000;
const rnd = () => randomBytes(6).toString('hex');
const ROW_LOCK = /^select (\*|state) from ops\.transfer where id = \$1 for update$/;
const ENDED = ['settled', 'failed', 'cancelled'];

/** Parks right after the n-th lock of the payout's row (or the claim of a notice) was granted, until `release`. */
function park(nth: number) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let locks = 0;
  const hook = async (sql: string, params: readonly unknown[] = []): Promise<void> => {
    const claim = sql.startsWith('insert into ops.workflow_marker') && params[0] === 'payout_failed_told';
    if (!(ROW_LOCK.test(sql) || claim) || (locks += 1) !== nth) return;
    enter();
    await gate;
  };
  return { entered, release, hook, held: () => locks >= nth };
}
type Hook = (sql: string, params?: readonly unknown[]) => Promise<void>;
/** The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, hook: Hook = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await hook(t, p);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('a payout that stopped, taken up by two at once on real Postgres (T-2005)', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let base: App['services'];
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    base = createApp({ db: appDb, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, flags, pii, identity: new PostgresIdentityRepository(appDb, pii) }).services;
  }, TEST_MS);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  /** Where the payout stopped: made only (small, or to cool off); held with no reserve; reserved; sent with its answer lost; failed with its notice owed. */
  type Setup = 'small' | 'large' | 'cooling' | 'reserved' | 'lost' | 'untold';
  /** `broken` is a sweep whose first step fails with an error, so it goes on to the case at once; `hold` a run that has just had no answer from the rail; `tell` the sweep's notice. */
  type Msg = 'sweep' | 'broken' | 'hold' | 'repeat' | 'cancel' | 'settled' | 'tell';

  async function start(setup: Setup, at: Date) {
    const party = uuidv7();
    const key = `t2005-${rnd()}`;
    const identity = new PostgresIdentityRepository(owner, pii);
    await identity.createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: T0.toISOString() });
    await identity.upsertDevice({ partyId: party, deviceId: `d-${key}`, firstSeenAt: T0.toISOString(), lastSeenAt: T0.toISOString(), pushToken: `ExponentPushToken[${key}]` });
    const ledger = new PostgresLedger(owner);
    const accounts = new AccountService(owner, ledger);
    await accounts.provisionMember(party);
    const [wallet, partner] = [await accounts.memberAccount(party, 'wallet', 'ILS'), await accounts.systemAccount('partner_settlement', 'ILS')];
    await ledger.post({ idempotencyKey: `t2005-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: wallet, currency: 'ILS', amountMinor: -FUNDS }] });
    const payeeId = uuidv7();
    await owner.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [payeeId, party, IBAN, T0]);
    const amount = setup === 'small' || setup === 'lost' || setup === 'untold' ? 100_000n : 300_000n;
    const input: PayoutInput = { partyId: party, source: { kind: 'member' }, payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(amount, 'ILS'), reference: 'tuition' };
    const payoutId = `rail-${key}`;
    let mode: 'up' | 'down' | 'loses' | 'refuses' = setup === 'lost' ? 'loses' : setup === 'untold' ? 'refuses' : 'up';
    let made = 0;
    const port: PayoutPort = {
      validatePayee: async () => ({ valid: true, reasons: [] }),
      createPayout: async (i) => {
        if (mode === 'down') throw new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
        if (mode === 'refuses') throw new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
        // One payout for one key, however often it is asked for.
        made = 1;
        if (mode === 'loses') throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
        return { payoutId, payee: i.payee, amount: i.amount, status: 'processing' };
      },
      getPayout: async () => { throw new Error('not asked'); },
      parseWebhook: async () => { throw new Error('not asked'); },
    };
    // Every push asked for, also one the provider would drop by its key.
    let pushes = 0;
    const service = (db: Database) => {
      const gate = new NoticeGate({ db, identity: base.identity, port: host.simulators.notify, optOuts: { isOptedOut: async () => false }, clock: () => T0 });
      const noticeGate: Pick<NoticeGate, 'send'> = { send: (party, notice, ...rest) => ((pushes += notice.template === FAILED_TEMPLATE ? 1 : 0), gate.send(party, notice, ...rest)) };
      const l = new PostgresLedger(db);
      const transfers = new TransferService(db, 'IL');
      const approvals = new ApprovalService(db);
      return { transfers, payouts: new PayoutService({ db, port, ledger: l, accounts: new AccountService(db, l), transfers, approvals, noticeGate, flags, provider: 'simulator', kyb: base.kybGate, payoutAccounts: base.payoutAccounts, identity: base.identity, staffOf: base.staffOf }) };
    };
    const row = async () => (await new TransferService(owner, 'IL').byKey(key))!;
    const s = service(owner);
    if (setup === 'small' || setup === 'large') await s.payouts.begin(input, key, T0);
    else if (setup === 'cooling') await s.payouts.coolOff(await s.payouts.begin(input, key, T0), T0);
    else {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      if (setup === 'untold') vi.spyOn(s.payouts, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
      await runPayout(s.payouts, input, key, T0).catch(() => undefined);
      warn.mockRestore();
    }
    expect((await row()).state).toBe({ small: 'created', large: 'created', cooling: 'pending_hold', reserved: 'pending_hold', lost: 'submitted', untold: 'failed' }[setup]);
    // Tried before, so a sweep's mark of its try does not itself wait for the payout's row.
    await owner.query('insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2)', [(await row()).id, T0]);
    const listed = await row();
    const lists = () => (setup === 'untold' ? s.payouts.failedToBeTold(at, 100_000) : s.payouts.resumable(at, 100_000));
    mode = setup === 'lost' ? 'down' : 'up';

    const act = async (msg: Msg, db: Database): Promise<unknown> => {
      const { payouts, transfers } = service(db);
      if (msg === 'sweep') return payouts.resume(listed, at);
      if (msg === 'hold') return (payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(listed, 'no_answer', at);
      if (msg === 'tell') return payouts.tellFailed(listed, at);
      if (msg === 'cancel') return payouts.cancel(listed.id, party, at);
      if (msg === 'repeat') return payouts.request(party, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(input.amount), reference: 'tuition' }, key, at);
      if (msg === 'settled') return payouts.applyWebhook({ provider: 'payout', eventId: `evt-${rnd()}`, receivedAt: at.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId, status: 'settled', amount: toWire(input.amount) } } }, at);
      vi.spyOn(transfers, 'get').mockRejectedValueOnce(Object.assign(new Error('broken'), { code: 'BROKEN' }));
      return payouts.resume(listed, at);
    };
    const count = async (sql: string) => (await owner.query<{ n: number }>(`select count(*)::int as n from ${sql}`, [listed.id])).rows[0]!.n;
    const cases = () => count(`ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`);
    const whenCased: string[] = [];
    /** What was started is finished by the sweep; then everything agrees with where the payout is. */
    const expectAgrees = async (): Promise<string> => {
      for (let i = 1; i <= 2 && setup !== 'lost'; i += 1) await s.payouts.resume(await row(), new Date(at.getTime() + i * 10 * 60_000));
      expect(whenCased.filter((x) => ENDED.includes(x))).toEqual([]);
      const t = await row();
      const unpaid = t.state === 'failed' || t.state === 'cancelled';
      expect(await count(`ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')`)).toBe(ENDED.includes(t.state) ? 1 : 0);
      const keys = (await owner.query<{ k: string }>(`select substr(idempotency_key, length($2) + 2) as k from ledger.journal where transfer_id = $1 order by k`, [t.id, key])).rows.map((r) => r.k);
      expect(new Set(keys).size).toBe(keys.length);
      expect([keys.includes('reserve'), keys.includes('settle')]).toEqual(unpaid ? [keys.includes('unreserve'), keys.includes('settle:reversal')] : [keys.includes('reserve'), keys.includes('settle')]);
      // Ended unpaid or sent, never both.
      if (setup !== 'untold') expect([keys.includes('settle'), made]).toEqual(unpaid || t.state === 'pending_hold' ? [false, 0] : [true, 1]);
      const balances = Object.fromEntries((await owner.query<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows.map((r) => [r.type, -BigInt(r.b)]));
      expect(balances).toEqual({ wallet: unpaid ? FUNDS : FUNDS - amount, ...(t.state === 'pending_hold' ? { pending: amount } : {}) });
      expect([pushes, (host.simulators.notify as NotifySimulator).sent.filter((m) => m.template === FAILED_TEMPLATE && m.data['transferId'] === t.id).length]).toEqual(t.state === 'failed' ? [1, 1] : [0, 0]);
      return t.state;
    };
    /** What everyone else reads of the payout at the moment its case is written: never an end. */
    const live: Hook = async (sql) => {
      if (sql.startsWith('insert into ops.case')) whenCased.push((await row()).state);
    };
    return { act, live, cases, expectAgrees, listed: async () => (await lists()).some((t) => t.id === listed.id) };
  }
  /** A sweep that meets another run answers the payout as it stands; a member may be told that it moved on; only a step that is broken fails. */
  const expectTold = (msgs: readonly Msg[], all: readonly PromiseSettledResult<unknown>[]): void => {
    for (const [i, r] of all.entries()) {
      if (r.status === 'fulfilled') continue;
      const code = { cancel: 'IDEMPOTENCY_CONFLICT', broken: 'BROKEN', sweep: 'PROVIDER_UNAVAILABLE', hold: '', repeat: '', settled: '', tell: '' }[msgs[i]!];
      expect(r, `${msgs[i]}: ${(r.reason as Error).message}`).toMatchObject({ reason: { code } });
    }
  };

  const OLD = after(25 * 60 * 60_000);
  const SOON = after(10 * 60_000);
  const DUE = after(COOL_OFF_MS + 60_000);
  const HELD = after(STRANDED_AFTER_MS + 60_000);
  const STUCK = after(COOL_OFF_MS + STOPPED_AFTER_MS + 60_000);
  type Pair = [setup: Setup, first: Msg, second: Msg, at: Date];
  const PAIRS: readonly Pair[] = [
    ['small', 'sweep', 'sweep', SOON], ['large', 'sweep', 'sweep', SOON], ['reserved', 'sweep', 'sweep', DUE],
    ['small', 'sweep', 'repeat', OLD], ['small', 'repeat', 'sweep', OLD], ['large', 'sweep', 'repeat', OLD], ['large', 'repeat', 'sweep', OLD],
    ['large', 'sweep', 'cancel', SOON], ['cooling', 'sweep', 'cancel', SOON], ['cooling', 'cancel', 'sweep', SOON],
    ['reserved', 'sweep', 'cancel', DUE], ['reserved', 'cancel', 'sweep', DUE],
    ['lost', 'sweep', 'settled', HELD], ['lost', 'hold', 'settled', HELD], ['lost', 'settled', 'hold', HELD],
    ['reserved', 'broken', 'cancel', STUCK], ['reserved', 'cancel', 'broken', STUCK],
    ['untold', 'tell', 'tell', SOON],
  ];

  it.each(PAIRS)('%s: a %s that holds the payout makes the %s wait, and both agree on what became of it', async (setup, first, second, at) => {
    let waits = 0;
    const seen: { state: string; cases: number }[] = [];
    for (let nth = 1; ; nth += 1) {
      const l = await start(setup, at);
      if (nth === 1) expect(await l.listed()).toBe(true);
      const names = roundNames('t2005', 'first', 'second');
      const p = park(nth);
      const one = l.act(first, side(appDb, names.first, async (t, a) => (await l.live(t), p.hook(t, a))));
      one.catch(() => undefined);
      let two: Promise<unknown> = Promise.resolve();
      try {
        await Promise.race([p.entered, one.catch(() => undefined)]);
        if (!p.held()) break;
        let done = false;
        two = l.act(second, side(appDb, names.second, l.live)).finally(() => (done = true));
        two.catch(() => undefined);
        // The second may have nothing to wait for: it reads what the first has recorded so far and is told by that.
        const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
        await Promise.race([wait, two.catch(() => undefined)]);
      } finally {
        p.release();
        await Promise.allSettled([one, two]);
      }
      expectTold([first, second], await Promise.allSettled([one, two]));
      const cases = await l.cases();
      seen.push({ state: await l.expectAgrees(), cases });
    }
    expect(waits).toBeGreaterThan(0);
    // The payout that ended while the other waited has no case; the one whose case was written first keeps it.
    if (setup === 'lost' || first === 'broken' || second === 'broken') expect(seen.map((x) => x.cases)).toContain(first === 'cancel' || first === 'settled' ? 0 : 1);
  });

  it('many at once, none of them parked: each payout goes on or ends once, with no deadlock', async () => {
    const STORMS: readonly [Setup, readonly Msg[], Date][] = [
      ['small', ['sweep', 'repeat', 'sweep', 'repeat'], SOON],
      ['small', ['sweep', 'repeat', 'sweep', 'repeat'], OLD],
      ['large', ['sweep', 'repeat', 'sweep', 'cancel'], OLD],
      ['cooling', ['sweep', 'cancel', 'sweep', 'cancel'], SOON],
      ['reserved', ['sweep', 'cancel', 'repeat', 'sweep'], DUE],
      ['reserved', ['broken', 'cancel', 'broken', 'sweep'], STUCK],
      ['lost', ['sweep', 'settled', 'sweep'], HELD],
      ['untold', ['tell', 'tell', 'tell'], SOON],
    ];
    for (let i = 0; i < 4; i += 1) {
      for (const [setup, msgs, at] of STORMS) {
        const l = await start(setup, at);
        expectTold(msgs, await Promise.allSettled(msgs.map((m, k) => l.act(m, side(appDb, `t2005-storm-${k}`, l.live)))));
        expect(await l.cases()).toBeLessThanOrEqual(1);
        await l.expectAgrees();
      }
    }
  });
});
