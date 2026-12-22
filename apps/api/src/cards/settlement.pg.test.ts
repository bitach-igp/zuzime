// T-1899 (TST-CRD-003; REQ-CRD-003, REQ-LED-001, REQ-LED-003): a card hold is ended by exactly one of its clearing, its release or the
// correction that reverses it, whichever commits first, on two real Postgres connections as `club_app`. A clearing that was corrected
// can be put back in force only while its hold is not corrected. In each round the first writer is
// held right after it takes the hold's lock, and the second is started and seen waiting on that lock in `pg_stat_activity` before the first
// goes on. Both orders run for correction and release, for correction and clearing, and for the correction of the hold and the correction
// that puts its clearing back in force; a clearing delivered twice at once and a correction
// completed twice at once answer one journal each. Afterwards the pending account holds nothing for the spend, and the purse is charged what
// was claimed or nothing. Holds are dated in 2020 and the release sweep is run as of that time, so it takes no hold of another test file on
// the same database.
// Runs only when TEST_PG_URL (owner: `pg_stat_activity`, reads) and TEST_PG_URL_APP (`club_app`: every service under test) name a migrated
// Postgres 16. No simulator: each hold is posted as JIT posts it. Every transaction sets a 15 s `lock_timeout`; every party is fresh per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import { holdKey } from './jit.ts';
import { CardSettlementService, HOLD_RELEASE_MS } from './settlement.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL and `club_app`'s. */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const HELD_AT = new Date('2020-01-01T09:00:00Z');
/** Just past the 7 days of a hold dated `HELD_AT`. */
const SWEEP_AT = new Date(HELD_AT.getTime() + HOLD_RELEASE_MS + 1_000);
const HELD = 1_000n;
const LOADED = 50_000n;
const ROUND_MS = 20_000;
/** The hold's lock statement, which the barrier sits behind and the waiter blocks on. */
const HOLD_LOCK = "hashtextextended('card-hold:'";
const FINANCE = [uuidv7(), uuidv7(), uuidv7()] as const;
const finance = (i: 0 | 1 | 2) => ({ partyId: FINANCE[i], role: 'finance' });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** The pool under one side's `application_name`, with a 15 s `lock_timeout`; `after` runs behind each statement of a transaction. */
const wrap = (base: Database, name: string, after?: (text: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (after) await after(t);
          return r;
        },
      });
    }),
});

const settlementOn = (db: Database) => new CardSettlementService(db, new PostgresLedger(db), new AccountService(db, new PostgresLedger(db)));
const correctionsOn = (db: Database) => new LedgerCorrections(db, new ApprovalService(db), new PostgresLedger(db), new AuditService(db));

interface Fixture {
  authId: string;
  holdId: string;
  wallet: string;
  pending: string;
  correctionId: string;
}

run('T-1899 one end per card hold on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;

  beforeAll(() => void ((app = createPgDatabase(appUrl!, { max: 12 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  /** A member with a loaded purse, a hold of `HELD` on it, and a correction of that hold that lacks only its second approval. */
  async function fixture(): Promise<Fixture> {
    const accounts = new AccountService(app, new PostgresLedger(app));
    const ledger = new PostgresLedger(app);
    const party = uuidv7();
    const authId = `auth_t1899_${party}`;
    const wallet = await accounts.memberAccount(party, 'wallet', 'ILS');
    const pending = await accounts.memberAccount(party, 'pending', 'ILS');
    const partner = await accounts.systemAccount('partner_settlement', 'ILS');
    await ledger.post({ idempotencyKey: `load:${party}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: LOADED }, { accountId: wallet, currency: 'ILS', amountMinor: -LOADED }] });
    const hold = await ledger.post({ idempotencyKey: holdKey(authId), kind: 'auth_hold', effectiveAt: HELD_AT, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: HELD }, { accountId: pending, currency: 'ILS', amountMinor: -HELD }], metadata: { authId } });
    const corrections = correctionsOn(app);
    const c = await corrections.propose({ journalId: hold.id, reason: 'posted in error', idempotencyKey: `corr-${party}` }, finance(0), HELD_AT);
    await corrections.approve(c.id, finance(1), HELD_AT);
    return { authId, holdId: hold.id, wallet, pending, correctionId: c.id };
  }

  type Side = (db: Database) => Promise<unknown>;
  const correct = (f: Fixture): Side => (db) => correctionsOn(db).approve(f.correctionId, finance(2), HELD_AT);
  const sweep: Side = (db) => settlementOn(db).releaseExpired(SWEEP_AT);
  const clearing = (f: Fixture, claim: bigint): Side => (db) => {
    const event: InboundEvent = { provider: 'card-issuing', eventId: `clr_${f.authId}`, receivedAt: HELD_AT.toISOString(), signatureOk: true, payload: { eventId: `clr_${f.authId}`, type: 'authorization.cleared', authId: f.authId, amount: { minor: claim.toString(), currency: 'ILS' } } };
    return settlementOn(db).applyClearing(event, HELD_AT);
  };

  /** Runs `first` up to the point where it holds the hold's lock, starts `second`, sees it wait for that lock, then lets both finish. */
  async function race(first: Side, second: Side): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
    const entered = deferred();
    const gate = deferred();
    let held = false;
    const names = roundNames('t1899', 'first', 'second');
    const hook = async (text: string): Promise<void> => {
      if (held || !text.includes(HOLD_LOCK)) return;
      held = true;
      entered.release();
      await gate.p;
    };
    const a = quiet(first(wrap(app, names.first, hook)));
    let b: Promise<unknown> | undefined;
    try {
      await within(Promise.race([entered.p, a]), PG_WAIT_MS, 'the first writer at the lock');
      if (!held) {
        await a;
        throw new Error('the first writer settled without taking the hold lock');
      }
      b = quiet(second(wrap(app, names.second)));
      await waitForLockWait(admin, { like: '%card-hold:%', event: 'advisory', holder: names.first, waiter: names.second });
    } finally {
      gate.release();
    }
    return within(Promise.allSettled([a, b!]), ROUND_MS, 'both writers') as Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]>;
  }

  const value = <T,>(r: PromiseSettledResult<unknown>): T => {
    if (r.status === 'rejected') throw r.reason;
    return r.value as T;
  };
  const refused = (r: PromiseSettledResult<unknown>): void => {
    expect(r.status).toBe('rejected');
    expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  };
  /** The pending account is empty, the purse has paid `charged`, and the hold was reversed `reversed` times. */
  async function expectEnd(f: Fixture, charged: bigint, reversed: number): Promise<void> {
    const ledger = new PostgresLedger(app);
    expect(await ledger.balance(f.pending, 'ILS')).toBe(0n);
    expect(-(await ledger.balance(f.wallet, 'ILS'))).toBe(LOADED - charged);
    const r = await admin.query<{ n: number }>('select count(*)::int as n from ledger.journal where reverses_id = $1', [f.holdId]);
    expect(r.rows[0]!.n).toBe(reversed);
  }

  it('correction first, then the release: the correction ends the hold and nothing is released', async () => {
    const f = await fixture();
    const [c, r] = await race(correct(f), sweep);
    value(c);
    expect(value(r)).toMatchObject({ released: 0, errors: [] });
    await expectEnd(f, 0n, 1);
  }, 30_000);

  it('release first, then the correction: the release ends the hold and the correction is refused', async () => {
    const f = await fixture();
    const [r, c] = await race(sweep, correct(f));
    expect(value(r)).toMatchObject({ released: 1, errors: [] });
    refused(c);
    await expectEnd(f, 0n, 0);
  }, 30_000);

  it('correction first, then the clearing: the clearing is late and charges the whole claim', async () => {
    const f = await fixture();
    const [c, k] = await race(correct(f), clearing(f, 1_300n));
    value(c);
    expect(value(k)).toMatchObject({ late: true });
    await expectEnd(f, 1_300n, 1);
  }, 30_000);

  it('clearing first, then the correction: the clearing ends the hold and the correction is refused', async () => {
    const f = await fixture();
    const [k, c] = await race(clearing(f, 1_300n), correct(f));
    expect(value(k)).toMatchObject({ late: false });
    refused(c);
    await expectEnd(f, 1_300n, 0);
  }, 30_000);

  /** A fixture whose clearing has been posted and corrected, with the correction that would put it back lacking only its second approval. */
  async function clearedThenCorrected(claim: bigint): Promise<{ f: Fixture; putBack: Side }> {
    const f = await fixture();
    await clearing(f, claim)(app);
    const corrections = correctionsOn(app);
    const approved = async (journalId: string, key: string): Promise<string> => {
      const c = await corrections.propose({ journalId, reason: 'posted in error', idempotencyKey: key }, finance(0), HELD_AT);
      await corrections.approve(c.id, finance(1), HELD_AT);
      return c.id;
    };
    const end = await admin.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [`${holdKey(f.authId)}:end`]);
    const out = await corrections.approve(await approved(end.rows[0]!.id, `out-${f.authId}`), finance(2), HELD_AT);
    const id = await approved(out.reversal!.journalId, `back-${f.authId}`);
    return { f, putBack: (db) => correctionsOn(db).approve(id, finance(2), HELD_AT) };
  }

  it('correction of the hold first, then the one that puts its clearing back: the hold stays corrected and the purse is charged nothing', async () => {
    const { f, putBack } = await clearedThenCorrected(1_300n);
    const [c, p] = await race(correct(f), putBack);
    value(c);
    refused(p);
    await expectEnd(f, 0n, 1);
  }, 30_000);

  it('the clearing put back first, then the correction of the hold: the clearing is in force and the correction is refused', async () => {
    const { f, putBack } = await clearedThenCorrected(1_300n);
    const [p, c] = await race(putBack, correct(f));
    value(p);
    refused(c);
    await expectEnd(f, 1_300n, 0);
  }, 30_000);

  it('a clearing delivered twice at once answers one journal and charges once, on an open hold and on a corrected one', async () => {
    for (const corrected of [false, true]) {
      const f = await fixture();
      if (corrected) await correct(f)(app);
      const [a, b] = await race(clearing(f, 1_300n), clearing(f, 1_300n));
      expect(value(b)).toEqual(value(a));
      expect(value(a)).toMatchObject({ late: corrected });
      await expectEnd(f, 1_300n, corrected ? 1 : 0);
    }
  }, 45_000);

  it('a correction completed twice at once answers one reversal', async () => {
    const f = await fixture();
    await new ApprovalService(app).decide(f.correctionId, finance(2), 'approve', HELD_AT, { expectedKind: 'ledger_correction' });
    const [a, b] = await race(correct(f), correct(f));
    const first = value<{ reversal?: { journalId: string } }>(a);
    expect(first.reversal).toBeDefined();
    expect(value<{ reversal?: { journalId: string } }>(b).reversal).toEqual(first.reversal);
    await expectEnd(f, 0n, 1);
  }, 30_000);
});
