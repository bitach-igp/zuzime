// T-2020 on real Postgres (REQ-PO-002, REQ-LED-001; TST-PO-002, TST-LED-001): the worker reads a payout the bank has while the rail's message, another
// worker's read or the member's next payout takes the same rows, on two connections as `club_app`. One end, one push, one case at most for each kind, and
// no case for a payout that ended first. One side is parked right after a lock of the payout's row (or a balance row, or the claim of a notice) was
// granted, until the other is seen waiting for it (bounded, never slept for); then both run on. The same without a park, many at once. PGlite is one
// connection and cannot overlap them. Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under
// test) both name a migrated Postgres 16. Every party and key is random per run. The rail is a stub in this file: nothing here reaches a host.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import type { NotifySimulator, Payout as VendorPayout, PayoutPort } from '@zuz/ports';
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
import { followPayouts, READ_EVERY_MS } from './follow.ts';
import { FAILED_TEMPLATE, PayoutService, runPayout, type PayoutInput } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const T0 = new Date('2026-12-01T09:00:00Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const FUNDS = 1_000_000n;
const AMOUNT = 100_000n;
const IBAN = 'IL620108000000099999999';
/** Above the waits of a test and its seeding. */
const TEST_MS = 90_000;
const rnd = () => randomBytes(6).toString('hex');
const ROW_LOCK = /^select (\*|state) from ops\.transfer where id = \$1 for update$/;
const BALANCE_WRITE = /^insert into ops\.account_balance /;
const FOLLOWABLE = /j\.effective_at as sent_at/;
const ENDED = ['settled', 'failed'];

/** Parks right after the n-th lock of the payout's row (or a write of a balance row, or the claim of a notice) was granted, until `release`. */
function park(nth: number, on: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let locks = 0;
  const hook = async (sql: string, params: readonly unknown[] = []): Promise<void> => {
    const claim = sql.startsWith('insert into ops.workflow_marker') && params[0] === 'payout_failed_told';
    if (!(on.test(sql) || claim) || (locks += 1) !== nth) return;
    enter();
    await gate;
  };
  return { entered, release, hook, held: () => locks >= nth };
}
type Hook = (sql: string, params?: readonly unknown[]) => Promise<void>;
/**
 * The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. The list of
 * payouts to read is cut to this round's one, so that what other tests left in the database is not read.
 */
const side = (base: Database, name: string, only: string, hook: Hook = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await hook(t, p);
          return FOLLOWABLE.test(t) ? { ...r, rows: r.rows.filter((row) => (row as { id: string }).id === only) } : r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('a payout the bank has, read while it is being ended, on real Postgres (T-2020)', { timeout: TEST_MS }, () => {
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

  /** What a read is answered with; `differs` is an answer about another payout. */
  type Says = 'settled' | 'failed' | 'processing' | 'differs';
  /** `read` is a sweep's read; `settled` and `failed` are the rail's messages; `another` is the member's next payout from the same purse. */
  type Msg = 'read' | 'settled' | 'failed' | 'another';

  /** A member's payout that the bank has, with its reference recorded. */
  async function start(says: Says, at: Date) {
    const party = uuidv7();
    const key = `t2020-${rnd()}`;
    const identity = new PostgresIdentityRepository(owner, pii);
    await identity.createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: T0.toISOString() });
    await identity.upsertDevice({ partyId: party, deviceId: `d-${key}`, firstSeenAt: T0.toISOString(), lastSeenAt: T0.toISOString(), pushToken: `ExponentPushToken[${key}]` });
    const ledger = new PostgresLedger(owner);
    const accounts = new AccountService(owner, ledger);
    await accounts.provisionMember(party);
    const [wallet, partner] = [await accounts.memberAccount(party, 'wallet', 'ILS'), await accounts.systemAccount('partner_settlement', 'ILS')];
    await ledger.post({ idempotencyKey: `t2020-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: wallet, currency: 'ILS', amountMinor: -FUNDS }] });
    const payeeId = uuidv7();
    await owner.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [payeeId, party, IBAN, T0]);
    const input: PayoutInput = { partyId: party, source: { kind: 'member' }, payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(AMOUNT, 'ILS'), reference: 'tuition' };
    const payoutId = `rail-${key}`;
    const port: PayoutPort = {
      validatePayee: async () => ({ valid: true, reasons: [] }),
      createPayout: async (i, k) => ({ payoutId: `rail-${k}`, payee: i.payee, amount: i.amount, status: 'processing' }),
      getPayout: async (id): Promise<VendorPayout> => ({
        payoutId: says === 'differs' ? 'another' : id,
        payee: input.payee,
        amount: input.amount,
        ...(says === 'failed' ? { status: 'failed', failureReason: 'ACCOUNT_CLOSED' } : { status: says === 'settled' ? 'settled' : 'processing' }),
      }),
      parseWebhook: async () => { throw new Error('not asked'); },
    };
    // Every push asked for, also one the provider would drop by its key.
    let pushes = 0;
    const service = (db: Database) => {
      const gate = new NoticeGate({ db, identity: base.identity, port: host.simulators.notify, optOuts: { isOptedOut: async () => false }, clock: () => T0 });
      const noticeGate: Pick<NoticeGate, 'send'> = { send: (party, notice, ...rest) => ((pushes += notice.template === FAILED_TEMPLATE ? 1 : 0), gate.send(party, notice, ...rest)) };
      const l = new PostgresLedger(db);
      return new PayoutService({ db, port, ledger: l, accounts: new AccountService(db, l), transfers: new TransferService(db, 'IL'), approvals: new ApprovalService(db), noticeGate, flags, provider: 'simulator', kyb: base.kybGate, payoutAccounts: base.payoutAccounts, identity: base.identity, staffOf: base.staffOf });
    };
    const row = async (k = key) => (await new TransferService(owner, 'IL').byKey(k))!;
    await runPayout(service(owner), input, key, T0);
    const id = (await row()).id;
    expect((await row()).state).toBe('submitted');
    // Read before, so a sweep's mark of its read does not itself wait for the payout's row.
    await owner.query('insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2)', [id, T0]);
    const another = `t2020-${rnd()}`;

    /** `later`: a second sweep runs a pace after the first, or it would not take a payout just marked as read. */
    const act = async (msg: Msg, db: Database, later = 0): Promise<unknown> => {
      const payouts = service(db);
      if (msg === 'read') {
        const report = await followPayouts(payouts, new Date(at.getTime() + later * READ_EVERY_MS), 0, 1_000_000);
        expect(report.errors).toEqual([]);
        return report;
      }
      if (msg === 'another') return payouts.request(party, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(input.amount), reference: 'books' }, another, at);
      return payouts.applyWebhook({ provider: 'payout', eventId: `evt-${rnd()}`, receivedAt: at.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId, status: msg, amount: toWire(input.amount), ...(msg === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } } }, at);
    };
    const count = async (sql: string) => (await owner.query<{ n: number }>(`select count(*)::int as n from ${sql}`, [id])).rows[0]!.n;
    const cases = () => count(`ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`);
    const disagreements = () => count(`ops.case where kind = 'payout_webhook_unmatched' and payload->>'transferId' = $1`);
    const whenCased: string[] = [];
    /** What everyone else reads of the payout at the moment its case is written: never an end. */
    const live: Hook = async (sql, p) => {
      if (sql.startsWith('insert into ops.case') && p?.[1] === 'payout_outcome_unknown') whenCased.push((await row()).state);
    };
    /** Everything agrees with how the payout ended: once, with its journals, its money, at most one push and at most one case of each kind. */
    const expectAgrees = async (said: readonly string[], msgs: readonly Msg[]): Promise<string> => {
      expect(whenCased.filter((x) => ENDED.includes(x))).toEqual([]);
      const t = await row();
      expect(said).toContain(t.state);
      const unpaid = t.state === 'failed';
      expect(await count(`ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')`)).toBe(ENDED.includes(t.state) ? 1 : 0);
      const keys = (await owner.query<{ k: string }>(`select substr(idempotency_key, length($2) + 2) as k from ledger.journal where transfer_id = $1 order by k`, [id, key])).rows.map((r) => r.k);
      expect(keys).toEqual(unpaid ? ['settle', 'settle:reversal'] : ['settle']);
      const sent = msgs.includes('another') ? AMOUNT : 0n;
      if (sent) expect((await row(another)).state).toBe('submitted');
      const balances = Object.fromEntries((await owner.query<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows.map((r) => [r.type, -BigInt(r.b)]));
      expect(balances).toEqual({ wallet: FUNDS - sent - (unpaid ? 0n : AMOUNT) });
      expect([pushes, (host.simulators.notify as NotifySimulator).sent.filter((m) => m.template === FAILED_TEMPLATE && m.data['transferId'] === id).length]).toEqual(unpaid ? [1, 1] : [0, 0]);
      expect(await cases()).toBeLessThanOrEqual(1);
      expect(await disagreements()).toBeLessThanOrEqual(1);
      return t.state;
    };
    return { id, act, live, cases, disagreements, expectAgrees };
  }

  const SOON = after(10 * 60_000);
  const LATE = after(6 * 24 * 60 * 60_000);
  /** `ends`: the states the payout may be left in. */
  type Pair = [says: Says, first: Msg, second: Msg, at: Date, ends: readonly string[]];
  const PAIRS: readonly Pair[] = [
    // A read and a message that agree.
    ['settled', 'read', 'settled', SOON, ['settled']], ['settled', 'settled', 'read', SOON, ['settled']],
    ['failed', 'read', 'failed', SOON, ['failed']], ['failed', 'failed', 'read', SOON, ['failed']],
    // And that disagree: one of the two ends stands.
    ['settled', 'read', 'failed', SOON, ['settled', 'failed']], ['settled', 'failed', 'read', SOON, ['settled', 'failed']],
    ['failed', 'read', 'settled', SOON, ['settled', 'failed']], ['failed', 'settled', 'read', SOON, ['settled', 'failed']],
    // Two sweeps.
    ['settled', 'read', 'read', SOON, ['settled']], ['failed', 'read', 'read', SOON, ['failed']],
    // The opening of a case and the payout's end.
    ['differs', 'read', 'settled', SOON, ['settled']], ['differs', 'settled', 'read', SOON, ['settled']],
    ['processing', 'read', 'failed', LATE, ['failed']], ['processing', 'failed', 'read', LATE, ['failed']],
    // A read that fails the payout and another payout of the same purse.
    ['failed', 'read', 'another', SOON, ['failed']], ['failed', 'another', 'read', SOON, ['failed']],
  ];

  it.each(PAIRS)('%s: a %s that holds its rows makes the %s wait, and both agree on what became of it', async (says, first, second, at, ends) => {
    let waits = 0;
    const seen: { cases: number; disagreements: number }[] = [];
    const withAnother = first === 'another' || second === 'another';
    // With another payout the two meet on the balance rows, not on a payout's row: park after those too.
    for (const on of withAnother ? [ROW_LOCK, BALANCE_WRITE] : [ROW_LOCK]) {
      for (let nth = 1; ; nth += 1) {
        const l = await start(says, at);
        const names = roundNames('t2020', 'first', 'second');
        const p = park(nth, on);
        const one = l.act(first, side(appDb, names.first, l.id, async (t, a) => (await l.live(t, a), p.hook(t, a))));
        one.catch(() => undefined);
        let two: Promise<unknown> = Promise.resolve();
        try {
          await Promise.race([p.entered, one.catch(() => undefined)]);
          if (!p.held()) break;
          let done = false;
          two = l.act(second, side(appDb, names.second, l.id, l.live), 1).finally(() => (done = true));
          two.catch(() => undefined);
          // The second may have nothing to wait for: it reads what the first has recorded so far and is told by that.
          const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
          await Promise.race([wait, two.catch(() => undefined)]);
        } finally {
          p.release();
          await Promise.allSettled([one, two]);
        }
        await Promise.all([one, two]);
        await l.expectAgrees(ends, [first, second]);
        seen.push({ cases: await l.cases(), disagreements: await l.disagreements() });
      }
    }
    expect(waits).toBeGreaterThan(0);
    // Two that say different things leave the case of it; a case for a person is written only before the end.
    if (ends.length > 1) expect(seen.map((x) => x.disagreements)).toContain(1);
    if (says === 'differs' || says === 'processing') expect(seen.map((x) => x.cases)).toContain(first === 'read' ? 1 : 0);
  });

  it('many at once, none of them parked: each payout ends once, with one push and no deadlock', async () => {
    const STORMS: readonly [Says, readonly Msg[], Date, readonly string[]][] = [
      ['settled', ['read', 'settled', 'read', 'settled'], SOON, ['settled']],
      ['failed', ['read', 'failed', 'read', 'failed'], SOON, ['failed']],
      ['failed', ['read', 'settled', 'read', 'another'], SOON, ['settled', 'failed']],
      ['settled', ['read', 'failed', 'read', 'another'], SOON, ['settled', 'failed']],
      ['differs', ['read', 'read', 'settled'], SOON, ['settled']],
      ['processing', ['read', 'read', 'failed'], LATE, ['failed']],
      ['failed', ['read', 'read', 'read', 'another'], SOON, ['failed']],
    ];
    for (let i = 0; i < 4; i += 1) {
      for (const [says, msgs, at, ends] of STORMS) {
        const l = await start(says, at);
        await Promise.all(msgs.map((m, k) => l.act(m, side(appDb, `t2020-storm-${k}`, l.id, l.live), k)));
        await l.expectAgrees(ends, msgs);
      }
    }
  });
});
