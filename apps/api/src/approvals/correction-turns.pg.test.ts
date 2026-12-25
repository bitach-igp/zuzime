// T-1998 on real Postgres (REQ-LED-001, REQ-ADM-002): the execution of a ledger correction and a step of the journal's transfer, on two
// connections as `club_app`, take turns on the transfer's row. One side is parked right after it locked that row until the other is seen
// waiting for it (bounded, never slept for); then both run on. PGlite is one connection and cannot overlap them.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { reserveKey } from '../fx/service.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { P2pHoldService } from '../p2p/holds.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { holdKey, releaseKey, settleKey } from '../transfers/journal-keys.ts';
import type { TransferKind } from '../transfers/service.ts';
import type { TransferEvent, TransferState } from '../transfers/state-machine.ts';
import { LedgerCorrections } from './ledger-correction.ts';
import { ApprovalService, type Approver } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const AMOUNT = 700n;
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
const finance = (): Approver => ({ partyId: uuidv7(), role: 'finance' });

/** A transfer row's lock, the balance rows' and the journal's insert: where a side is parked, and where the other is seen waiting. */
const AT = {
  transfer: { statement: /from ops\.transfer where id = \$1 for update/, waits: '%ops.transfer%for update%' },
  balance: { statement: /insert into ops\.account_balance/, waits: '%insert into ops.account_balance%' },
  journal: { statement: /insert into ledger\.journal/, waits: '%insert into ledger.journal%' },
  wallet: { statement: /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/, waits: '%pg_advisory_xact_lock(hashtextextended($1, 0))%' },
};
type Point = (typeof AT)[keyof typeof AT];

/** Parks right after the first statement of its kind ran (its lock granted), until `release`. */
function park(statement: RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const after = async (sql: string): Promise<void> => {
    if (held || !statement.test(sql)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, after };
}
/** The pool, each transaction carrying the side's name; a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after?: (sql: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await after?.(t);
          return r;
        },
      });
    }),
});

run('a correction and a step of its transfer take turns on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let appOn: (db: Database) => App;

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    const signingKey = await generateSigningKey();
    appOn = (db) => createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW });
    seed = appOn(owner);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  interface Step {
    kind: TransferKind;
    /** The journal the correction names, and where it moved the money from the sender's wallet. */
    journal: (key: string) => string;
    to: 'recipient' | 'pending';
    events: readonly TransferEvent[];
    /** The end the step brings, and whether the money is then back in the sender's wallet. */
    end: TransferState;
    back: boolean;
    act: (db: Database, f: Flow) => Promise<unknown>;
  }
  interface Flow {
    id: string;
    key: string;
    from: string;
    journalId: string;
  }
  const holds = (db: Database) => {
    const { accounts, transfers } = appOn(db).services;
    return new P2pHoldService(db, new PostgresLedger(db), accounts, transfers);
  };
  const STEPS: Record<'settle' | 'release' | 'cancel' | 'failure' | 'return', Step> = {
    settle: { kind: 'p2p', journal: settleKey, to: 'recipient', events: ['submit'], end: 'settled', back: false, act: async (db, f) => appOn(db).services.p2p.settle((await seed.services.transfers.get(f.id))!, f.journalId, NOW) },
    release: { kind: 'p2p', journal: holdKey, to: 'pending', events: ['submit', 'hold'], end: 'settled', back: false, act: async (db, f) => holds(db).release((await seed.services.transfers.get(f.id))!, f.key, NOW) },
    cancel: { kind: 'p2p', journal: holdKey, to: 'pending', events: ['submit', 'hold'], end: 'cancelled', back: true, act: (db, f) => holds(db).cancel(f.id, f.from, NOW) },
    failure: { kind: 'load', journal: holdKey, to: 'pending', events: ['submit', 'hold'], end: 'failed', back: true, act: async (db, f) => appOn(db).services.loads.fail((await seed.services.transfers.get(f.id))!, 'RETURNED', NOW) },
    return: { kind: 'fx', journal: reserveKey, to: 'pending', events: ['submit', 'fail'], end: 'failed', back: true, act: (db, f) => appOn(db).services.fx.closeKey(f.from, f.key, NOW) },
  };
  type Name = keyof typeof STEPS;
  const NAMES = Object.keys(STEPS) as Name[];

  /** The execution of a correction of `journalId` that both approvers have approved and nobody has executed. */
  async function approved(journalId: string, subject: string) {
    const approvals = new ApprovalService(owner);
    const { id } = await approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:${subject}`, scope: 'platform', requestedBy: finance(), payload: { journalId, reason: 'posted twice' } }, NOW);
    for (let i = 0; i < 2; i += 1) await approvals.decide(id, finance(), 'approve', NOW, { expectedKind: 'ledger_correction' });
    return Object.assign((db: Database, by: Approver = finance()) => new LedgerCorrections(db, new ApprovalService(db), new PostgresLedger(db), new AuditService(db)).approve(id, by, NOW), { id });
  }
  /** A transfer with its journal posted, and a correction of that journal both approvers have approved and nobody has executed. */
  async function flow(name: Name) {
    const s = STEPS[name];
    const { accounts, transfers, ledger } = seed.services;
    const [from, to] = [uuidv7(), uuidv7()];
    const key = `t1998-${randomBytes(6).toString('hex')}`;
    const t = await transfers.create({ idempotencyKey: key, kind: s.kind, fromPartyId: from, toPartyId: s.kind === 'p2p' ? to : from, amount: money(AMOUNT, 'ILS') }, NOW);
    const wallet = await accounts.memberAccount(from, 'wallet', 'ILS');
    const other = await accounts.memberAccount(s.to === 'pending' ? from : to, s.to === 'pending' ? 'pending' : 'wallet', 'ILS');
    const recipient = await accounts.memberAccount(to, 'wallet', 'ILS');
    const j = await ledger.post({ idempotencyKey: s.journal(key), kind: s.kind, transferId: t.id, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: AMOUNT }, { accountId: other, currency: 'ILS', amountMinor: -AMOUNT }] });
    for (const e of s.events) await transfers.apply(t.id, e, NOW, e === 'hold' ? { journalId: j.id, holdReleasesAt: NOW } : {});
    const correct = await approved(j.id, key);
    const f: Flow = { id: t.id, key, from, journalId: j.id };
    const step = (db: Database) => s.act(db, f);
    const reversals = async () => (await owner.query<{ key: string }>('select idempotency_key as key from ledger.journal where reverses_id = $1', [j.id])).rows.map((r) => r.key);
    /** The step's end is recorded, and the transfer's journals sum to it: the money is back once (by either side) or with the recipient once. */
    const expectOneEnd = async (corrected: boolean) => {
      expect((await transfers.get(t.id))!.state).toBe(s.end);
      const back = s.back || corrected;
      const net = new Map((await owner.query<{ a: string; n: string }>('select p.account_id as a, sum(p.amount_minor)::text as n from ledger.posting p join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by 1 having sum(p.amount_minor) <> 0', [t.id])).rows.map((r) => [r.a, BigInt(r.n)]));
      expect(net).toEqual(back ? new Map() : new Map([[wallet, AMOUNT], [recipient, -AMOUNT]]));
      expect(await reversals()).toHaveLength(back ? 1 : 0);
      if (corrected) expect(await reversals()).toEqual([`${correct.id}:reverse`]);
    };
    return { ...f, correct, step, expectOneEnd };
  }
  const REFUSED = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } };
  const refusedWith = (words: string) => ({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(words) } });

  /** `first` holds the lock, `second` is seen waiting for it, then both run on. */
  async function turns(first: (db: Database) => Promise<unknown>, second: (db: Database) => Promise<unknown>, at: Point = AT.transfer) {
    const names = roundNames('t1998', 'first', 'second');
    const p = park(at.statement);
    const one = first(side(appDb, names.first, p.after));
    one.catch(() => undefined);
    let two: Promise<unknown> | undefined;
    try {
      await Promise.race([p.entered, one]);
      two = second(side(appDb, names.second));
      two.catch(() => undefined);
      await waitForLockWait(owner, { like: at.waits, waiter: names.second, holder: names.first });
    } finally {
      p.release();
      await Promise.allSettled([one, two]);
    }
    return Promise.allSettled([one, two]);
  }

  it.each(NAMES)('a %s holding the row makes the correction wait: it finds the transfer as the step left it', async (name) => {
    const f = await flow(name);
    const [step, correction] = await turns(f.step, f.correct);
    expect(step!.status).toBe('fulfilled');
    // The settle ends the transfer, so the correction that follows it is accepted; a return has ended it before, and has reversed the journal.
    if (name === 'settle') expect(correction!.status).toBe('fulfilled');
    else {
      expect(correction).toMatchObject(REFUSED);
      // The state of a release, a cancel or a failure is a second transaction: the correction gets the row between the two, or after both.
      const ended = name === 'release' ? 'correct that journal first' : 'already reversed';
      expect((correction as PromiseRejectedResult).reason.message).toMatch(new RegExp(name === 'return' ? ended : `has not ended|${ended}`));
    }
    await f.expectOneEnd(name === 'settle');
  });

  it.each(NAMES)('a correction holding the row makes the %s wait: an open transfer refuses it and the step goes on', async (name) => {
    const f = await flow(name);
    const [correction, step] = await turns(f.correct, f.step);
    expect(step!.status).toBe('fulfilled');
    // Only the return is of a transfer that has ended: the correction posts and the return finds the money back.
    if (name === 'return') expect(correction!.status).toBe('fulfilled');
    else expect(correction).toMatchObject(refusedWith('has not ended'));
    await f.expectOneEnd(name === 'return');
  });

  it.each(NAMES)('a %s and two executions at once, none of them parked, end with the money moved once', async (name) => {
    for (let i = 0; i < 4; i += 1) {
      const f = await flow(name);
      const [step, ...corrections] = await Promise.allSettled([f.step(side(appDb, 't1998-free')), f.correct(side(appDb, 't1998-free')), f.correct(side(appDb, 't1998-free'))]);
      expect(step!.status).toBe('fulfilled');
      for (const c of corrections) if (c.status === 'rejected') expect(c).toMatchObject(REFUSED);
      // The hold is not corrected while its release stands, whichever of the two came first.
      if (name === 'release') for (const c of corrections) expect(c.status).toBe('rejected');
      await f.expectOneEnd(corrections.some((c) => c.status === 'fulfilled'));
    }
  });

  it.each(['the hold is corrected', 'the release is put back'] as const)('a correction of a hold and one that puts its release back in force take turns: %s first, and the other is refused', async (order) => {
    const f = await flow('release');
    await f.step(owner);
    await expect(f.correct(appDb)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('correct that journal first') });
    await f.expectOneEnd(false);
    const release = (await owner.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [releaseKey(f.key)])).rows[0]!.id;
    const out = await new PostgresLedger(owner).reverse(release, `${f.key}:out`);
    const back = await approved(out.id, `${f.key}-back`);
    const holdFirst = order === 'the hold is corrected';
    const [won, lost] = await (holdFirst ? turns(f.correct, back) : turns(back, f.correct));
    expect(won!.status).toBe('fulfilled');
    expect(lost).toMatchObject(refusedWith(holdFirst ? 'has been corrected' : 'correct that journal first'));
    await f.expectOneEnd(holdFirst);
  });

  /** A journal between two members' wallets that belongs to no transfer, and those accounts. */
  async function moved() {
    const { accounts, ledger } = seed.services;
    const [a, b] = [await accounts.memberAccount(uuidv7(), 'wallet', 'ILS'), await accounts.memberAccount(uuidv7(), 'wallet', 'ILS')];
    const postings = [{ accountId: a, currency: 'ILS' as const, amountMinor: AMOUNT }, { accountId: b, currency: 'ILS' as const, amountMinor: -AMOUNT }];
    const j = await ledger.post({ idempotencyKey: `t2113-${randomBytes(6).toString('hex')}`, kind: 'adjustment', postings });
    return { journalId: j.id, accountId: a, postings };
  }
  const written = async (journalId: string) => ({
    reversals: (await owner.query<{ id: string }>('select id from ledger.journal where reverses_id = $1', [journalId])).rows.map((r) => r.id),
    entries: (await owner.query<{ actor: string; reversal: string }>(`select actor_id as actor, payload->>'reversalJournalId' as reversal from audit.entry where subject = $1 and action = 'ledger_correction.execute'`, [`journal:${journalId}`])).rows,
  });

  /** A journal between two club accounts, on the transfer named or on none: its correction takes from no wallet, so it takes no wallet lock. */
  async function movedInClub(transferId?: string) {
    const { accounts, ledger } = seed.services;
    const [a, b] = [await accounts.systemAccount('partner_settlement', 'ILS'), await accounts.systemAccount('fee_income', 'ILS')];
    const postings = [{ accountId: a, currency: 'ILS' as const, amountMinor: AMOUNT }, { accountId: b, currency: 'ILS' as const, amountMinor: -AMOUNT }];
    return (await ledger.post({ idempotencyKey: `t2150-${randomBytes(6).toString('hex')}`, kind: 'adjustment', postings, ...(transferId ? { transferId } : {}) })).id;
  }

  // T-2113: two finance users finish one approved correction at the same moment. The second waits for the first one's lock: the wallet's
  // when the correction takes from one (T-2150), else the transfer's row, else the journal's key.
  it.each([
    ['a transfer and a wallet', 'one user', AT.wallet],
    ['a transfer and a wallet', 'the other user', AT.wallet],
    ['no transfer and a wallet', 'one user', AT.wallet],
    ['no transfer and a wallet', 'the other user', AT.wallet],
    ['a transfer and club accounts', 'one user', AT.transfer],
    ['a transfer and club accounts', 'the other user', AT.transfer],
    ['no transfer and club accounts', 'one user', AT.journal],
    ['no transfer and club accounts', 'the other user', AT.journal],
  ] as const)('two executions of one correction of a journal with %s, %s first: one reversal, one entry naming the first, and both answers show it', async (of, order, at) => {
    let journalId: string;
    let correct: Awaited<ReturnType<typeof approved>>;
    if (of.startsWith('a transfer')) {
      const f = await flow('settle');
      await f.step(owner);
      [journalId, correct] = [f.journalId, f.correct];
      if (of === 'a transfer and club accounts') {
        journalId = await movedInClub(f.id);
        correct = await approved(journalId, `t2150-${randomBytes(6).toString('hex')}`);
      }
    } else {
      journalId = of === 'no transfer and a wallet' ? (await moved()).journalId : await movedInClub();
      correct = await approved(journalId, `t2113-${randomBytes(6).toString('hex')}`);
    }
    const users = [finance(), finance()];
    const [first, second] = order === 'one user' ? users : [...users].reverse();
    const answers = await turns((db) => correct(db, first), (db) => correct(db, second), at);
    const after = await written(journalId);
    expect(after.reversals).toHaveLength(1);
    expect(after.entries).toEqual([{ actor: first!.partyId, reversal: after.reversals[0] }]);
    for (const a of answers) expect(a).toMatchObject({ status: 'fulfilled', value: { reversal: { journalId: after.reversals[0] } } });
  });

  // Another audited write: a journal on the same accounts whose audit entry is the last step of its own posting transaction.
  it.each(['the correction', 'the other write'] as const)('a correction beside another audited write on the same accounts, %s holding a balance row first: both commit', async (order) => {
    const m = await moved();
    const correct = await approved(m.journalId, `t2113-${randomBytes(6).toString('hex')}`);
    const key = `t2113-${randomBytes(6).toString('hex')}`;
    const other = (db: Database) =>
      new PostgresLedger(db).post({ idempotencyKey: key, kind: 'adjustment', postings: m.postings }, undefined, async (tx) => {
        const inTx: Database = { query: tx.query, transaction: async (fn) => fn(tx) };
        await new AuditService(db).record({ actorId: uuidv7(), actorRole: 'finance', action: 'test.adjustment', subject: `test:${key}`, reason: 'beside a correction' }, NOW, inTx);
      });
    const sides: ((db: Database) => Promise<unknown>)[] = order === 'the correction' ? [correct, other] : [other, correct];
    const answers = await turns(sides[0]!, sides[1]!, AT.balance);
    for (const a of answers) expect(a.status, String((a as PromiseRejectedResult).reason)).toBe('fulfilled');
    expect((await written(m.journalId)).entries).toHaveLength(1);
    expect((await owner.query('select 1 from audit.entry where subject = $1', [`test:${key}`])).rows).toHaveLength(1);
  });

  // T-2150: the second approval of a correction that takes from a wallet, against money leaving that wallet.
  it.each([
    ['a send', 'the correction', AT.wallet],
    ['a send', 'the send', AT.wallet],
    // A debit that takes no wallet lock: the balance row is the only turn the two have.
    ['another debit', 'the other debit', AT.balance],
  ] as const)('the second approval of a correction and %s from the same wallet, %s first: one of the two takes the money and the wallet never reads below zero', async (kind, order, at) => {
    const { accounts, ledger } = seed.services;
    const [mine, theirs] = [await accounts.memberAccount(uuidv7(), 'wallet', 'ILS'), await accounts.memberAccount(uuidv7(), 'wallet', 'ILS')];
    const legs = (from: string, to: string) => [{ accountId: from, currency: 'ILS' as const, amountMinor: AMOUNT }, { accountId: to, currency: 'ILS' as const, amountMinor: -AMOUNT }];
    const key = `t2150-${randomBytes(6).toString('hex')}`;
    const given = await ledger.post({ idempotencyKey: key, kind: 'adjustment', postings: legs(theirs, mine) });
    const approvals = new ApprovalService(owner);
    const { id } = await approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:${key}`, scope: 'platform', requestedBy: finance(), payload: { journalId: given.id, reason: 'posted twice' } }, NOW);
    await approvals.decide(id, finance(), 'approve', NOW, { expectedKind: 'ledger_correction' });
    const correct = (db: Database) => new LedgerCorrections(db, new ApprovalService(db), new PostgresLedger(db), new AuditService(db)).approve(id, finance(), NOW);
    const out = { idempotencyKey: `${key}:out`, kind: 'p2p', postings: legs(mine, theirs) };
    const send = (db: Database) => (kind === 'a send' ? new PostgresLedger(db).postNoOverdraft(out) : new PostgresLedger(db).post(out));
    const correctionFirst = order === 'the correction';
    const [first, second] = await (correctionFirst ? turns(correct, send, at) : turns(send, correct, at));
    expect(first!.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'INSUFFICIENT_FUNDS' } });
    expect(await ledger.balance(mine, 'ILS')).toBe(0n);
    expect((await written(given.id)).reversals).toHaveLength(correctionFirst ? 1 : 0);
    expect(await approvals.get(id)).toMatchObject(correctionFirst ? { status: 'approved', approvals: 2 } : { status: 'awaiting_second_approval', approvals: 1 });
  });
});
