// TST-LED-004 projection reconciliation per account (T-1442, REQ-LED-004): the sum of every row the bank listed against the bank's posted balance read now; a
// difference opens one projection_break case per account and delta; nothing is corrected. PGlite and the simulators. R1 to R9 are the card's ids.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ensureAccount } from '@zuz/api/ledger/projection';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, InstitutionBankingError, InstitutionBankingSimulator, MemberAccountError, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort, type MemberAccountView } from '@zuz/ports';
import { ProjectionBackfillJob } from '../ledger/projection-backfill.ts';
import { ProjectionRecon } from './projection-recon.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const usd = (n: bigint) => money(n, 'USD');
const ON = new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true });

class Bank extends MemberAccountSimulator {
  figureCalls = 0;
  down = new Set<string>();
  unknown = new Set<string>();
  /** Runs once, on the next `account` read (the clock passing during a run: a row listed seconds late). */
  onAccount: (() => void) | undefined;
  override async account(ref: string): Promise<MemberAccountView> {
    this.figureCalls += 1;
    const hook = this.onAccount;
    this.onAccount = undefined;
    hook?.();
    if (this.unknown.has(ref)) throw new MemberAccountError('UNKNOWN_ACCOUNT', 'closed');
    if (this.down.has(ref)) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    return super.account(ref);
  }
}

class Banking extends InstitutionBankingSimulator {
  down = false;
  override async account(entityRef: string) {
    if (this.down) throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down');
    return super.account(entityRef);
  }
}

/** A database whose queries containing `needle` throw: a write or read that fails after the work before it was done. */
function failOn(real: TestDatabase, needle: string): TestDatabase {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop !== 'query') return Reflect.get(target, prop, receiver);
      return async (sql: string, params?: unknown[]) => {
        if (sql.includes(needle)) throw new Error('boom');
        return target.query(sql, params);
      };
    },
  });
}

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let n = 0;
async function world(o: { flags?: StaticFlags; market?: 'IL' | 'US' } = {}) {
  const provider = `recon-${++n}`;
  const clock = fixedClock('2026-12-14T12:00:00Z') as AdvanceableClock;
  const bank = new Bank(clock);
  const banking = new Banking(clock);
  const now = () => clock.now();
  const resolved = { n: 0 };
  const deps = { db, flags: o.flags ?? ON, market: o.market ?? ('IL' as const), provider: () => provider, clock: now };
  const homes = new Map<string, string>();
  const backfill = new ProjectionBackfillJob({ ...deps, port: () => bank as MemberAccountPort, banking: () => banking, homeOf: async (i) => homes.get(i) });
  const recon = new ProjectionRecon({ ...deps, port: () => (resolved.n++, bank as MemberAccountPort), banking: () => banking });
  const institution = uuidv7(now());
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  const home = `h:rc${n}`;
  bank.fundHome(home, usd(1_000_000n));
  const account = async () => {
    const enrolment = uuidv7(now());
    await db.query(`insert into org.member (id, institution_id, member_name, status) values ($1, $2, 'Noa', 'active')`, [enrolment, institution]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'T', lastName: 'O', email: `r${n}-${enrolment.slice(-6)}@example.test`, mobile: `+1415557${String(1000 + ++n)}` } }, `rc-open:${enrolment}`);
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider, externalId: opened.accountRef });
    return { enrolment, accountRef: opened.accountRef };
  };
  const projection = async (enrolment: string) => (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'per_diem' and subject_id = $1`, [enrolment])).rows[0]!.id;
  /** Time passes, then the backfill lists (the bank's rows posted before this instant). */
  const ingest = async (ms = 60_000) => {
    clock.advance(ms);
    await backfill.run();
  };
  const cases = async (kind: string, accountId: string) => (await db.query<{ dedupe_key: string; severity: string; payload: Record<string, unknown> }>(`select dedupe_key, severity, payload from ops.case where kind = $1 and payload->>'accountId' = $2 order by dedupe_key`, [kind, accountId])).rows;
  return { provider, clock, bank, banking, recon, backfill, institution, homes, resolved, account, projection, ingest, cases };
}

describe('projection reconciliation (T-1442, T-1443)', () => {
  // TST-LED-004
  it('R1 a per-diem whose rows were all ingested is ok and opens no case', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    w.bank.credit(a.accountRef, usd(250n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 1, ok: 1, breaks: 0, stale: 0, catchingUp: 0, unread: 0, repaired: 0, errors: 0, errorClasses: [] });
    expect(await w.cases('projection_break', id)).toEqual([]);
    const snap = await db.query<{ balance_minor: string; available_minor: string }>('select balance_minor, available_minor from ledger.projection_balance where account_id = $1 order by read_at desc, id desc limit 1', [id]);
    expect(BigInt(snap.rows[0]!.balance_minor)).toBe(1_250n);
    expect(BigInt(snap.rows[0]!.available_minor)).toBe(1_250n);
  });

  it('R2 a move not ingested opens one break; the same delta opens no second, a different delta opens a new one', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.adjustUnlisted(a.accountRef, usd(300n)); // the bank moved with no row the listing shows
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ checked: 1, ok: 0, breaks: 1 });
    const first = await w.cases('projection_break', id);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ severity: 'high', dedupe_key: `projection-break:${id}:300`, payload: { accountId: id, kind: 'per_diem', bankMinor: '1300', projectedMinor: '1000', deltaMinor: '300' } });
    await w.recon.run(w.clock.now()); // the same day, the same delta
    expect(await w.cases('projection_break', id)).toHaveLength(1);
    w.clock.advance(DAY);
    await w.recon.run(w.clock.now());
    expect(await w.cases('projection_break', id)).toHaveLength(1);
    w.bank.adjustUnlisted(a.accountRef, usd(5n));
    await w.recon.run(w.clock.now());
    const all = await w.cases('projection_break', id);
    expect(all.map((c) => c.dedupe_key).sort()).toEqual([`projection-break:${id}:300`, `projection-break:${id}:305`]);
    // Nothing is corrected: no entry was added by the recon.
    expect(BigInt((await db.query<{ n: string }>('select count(*) as n from ledger.projection_entry where account_id = $1', [id])).rows[0]!.n)).toBe(1n);
  });

  it('R2b a negative delta is a base-10 string with its sign', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(100n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    await db.query(`insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ($1, $2, 'credit', 40, 'USD', $3, $3)`, [uuidv7(w.clock.now()), id, w.clock.now()]);
    await w.recon.run(w.clock.now());
    expect((await w.cases('projection_break', id))[0]!.payload).toMatchObject({ deltaMinor: '-40', bankMinor: '100', projectedMinor: '140' });
  });

  it('R3 a home account whose history was listed from PROJECTION_HISTORY_FROM is ok', async () => {
    const w = await world();
    const a = await w.account();
    const { entityRef } = await w.banking.createEntity({ holder: 'institution', institutionId: w.institution, legalName: 'ent_ok American Friends', ein: '12-3456789', idempotencyKey: `ent-${uuidv7()}` });
    w.banking.decide(entityRef);
    w.banking.post(entityRef, 'credit', usd(9_000n), 'funding');
    w.banking.post(entityRef, 'debit', usd(2_000n), 'payout');
    w.homes.set(w.institution, `h:${entityRef}`);
    await w.ingest();
    const home = (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'home' and subject_id = $1`, [w.institution])).rows[0]!.id;
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 2, ok: 2, breaks: 0, stale: 0, catchingUp: 0, unread: 0, repaired: 0, errors: 0, errorClasses: [] });
    expect(await w.cases('projection_break', home)).toEqual([]);
    expect(await w.projection(a.enrolment)).toBeDefined();
  });

  it('R4 one account unavailable: unread is 1, no case, the others are still checked', async () => {
    const w = await world();
    const bad = await w.account();
    const good = await w.account();
    w.bank.credit(good.accountRef, usd(5n));
    await w.ingest();
    w.bank.down.add(bad.accountRef);
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 1, ok: 1, breaks: 0, stale: 0, catchingUp: 0, unread: 1, repaired: 0, errors: 0, errorClasses: [] });
    expect(await w.cases('projection_break', await w.projection(bad.enrolment))).toEqual([]);
  });

  it('R4b a home account the bank cannot answer for is unread too (the DomainError path)', async () => {
    const w = await world();
    await w.account();
    const { entityRef } = await w.banking.createEntity({ holder: 'institution', institutionId: w.institution, legalName: 'ent_ok American Friends', ein: '12-3456789', idempotencyKey: `ent-${uuidv7()}` });
    w.banking.decide(entityRef);
    w.banking.post(entityRef, 'credit', usd(9_000n), 'funding');
    w.homes.set(w.institution, `h:${entityRef}`);
    await w.ingest();
    w.banking.down = true;
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 1, ok: 1, breaks: 0, stale: 0, catchingUp: 0, unread: 1, repaired: 0, errors: 0, errorClasses: [] });
  });

  it('E1 an error that is not an outage on one account is counted by class and the others are still checked', async () => {
    const w = await world();
    const bad = await w.account(); // opened first, so it is read first
    const good = await w.account();
    w.bank.credit(good.accountRef, usd(5n));
    await w.ingest();
    w.bank.adjustUnlisted(good.accountRef, usd(2n));
    w.bank.unknown.add(bad.accountRef);
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 1, ok: 0, breaks: 1, stale: 0, catchingUp: 0, unread: 0, repaired: 0, errors: 1, errorClasses: ['NOT_FOUND'] });
    expect(await w.cases('projection_break', await w.projection(bad.enrolment))).toEqual([]);
  });

  it('R5 a cursor 25 hours old is one projection_stale case, no comparison, and a rerun the same day opens no second', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    const cursor = new Date(w.clock.now().getTime());
    w.clock.advance(25 * HOUR);
    w.bank.adjustUnlisted(a.accountRef, usd(7n)); // would be a break if compared
    const before = w.bank.figureCalls;
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ checked: 0, stale: 1, breaks: 0 });
    await w.recon.run(w.clock.now());
    expect(w.bank.figureCalls).toBe(before);
    const stale = await w.cases('projection_stale', id);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ severity: 'medium', dedupe_key: `projection-stale:${id}:2026-12-15`, payload: { accountId: id, listedThrough: cursor.toISOString() } });
    expect(await w.cases('projection_break', id)).toEqual([]);
  });

  it('R6 an account still catching up (no cursor, or older than 31 days) is counted and opens no case', async () => {
    const w = await world();
    const a = await w.account();
    const id = await ensureAccount(db, { kind: 'per_diem', subjectId: a.enrolment, accountRef: a.accountRef, provider: w.provider, currency: 'USD', market: 'IL', now: w.clock.now() });
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ catchingUp: 1, checked: 0, stale: 0 });
    await db.query('insert into ops.projection_cursor (account_id, listed_through, updated_at) values ($1, $2, $3)', [id, new Date(w.clock.now().getTime() - 32 * DAY), w.clock.now()]);
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ catchingUp: 1, stale: 0 });
    expect((await db.query('select 1 from ops.case where payload->>\'accountId\' = $1', [id])).rows).toHaveLength(0);
  });

  it('R7 flag off: skipped, no port resolved or called', async () => {
    for (const flags of [new StaticFlags(undefined, { 'ledger.projection': false, 'wallet.perDiem': true }), new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': false })]) {
      const w = await world({ flags });
      await w.account();
      await expect(w.recon.run(w.clock.now())).resolves.toEqual({ skipped: 'flag_off' });
      expect(w.resolved.n).toBe(0);
      expect(w.bank.figureCalls).toBe(0);
    }
  });

  it('R8 the case payloads hold exactly the contract keys: no ref, memo or name', async () => {
    const w = await world();
    const a = await w.account();
    const b = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    w.bank.credit(b.accountRef, usd(10n));
    await w.ingest();
    w.bank.adjustUnlisted(a.accountRef, usd(3n));
    await w.recon.run(w.clock.now());
    w.clock.advance(25 * HOUR);
    await w.recon.run(w.clock.now());
    const brk = (await w.cases('projection_break', await w.projection(a.enrolment)))[0]!;
    expect(Object.keys(brk.payload).sort()).toEqual(['accountId', 'bankMinor', 'deltaMinor', 'kind', 'projectedMinor']);
    expect(Object.values(brk.payload).every((v) => typeof v === 'string')).toBe(true);
    const st = (await w.cases('projection_stale', await w.projection(b.enrolment)))[0]!;
    expect(Object.keys(st.payload).sort()).toEqual(['accountId', 'listedThrough']);
    expect(JSON.stringify([brk, st])).not.toContain(a.accountRef);
  });

  it('R9 a row listed late gives one transient difference that clears once it is listed, and never again', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.creditListedLater(a.accountRef, usd(400n), 5 * 60_000); // the balance moves now; the row is listed 5 minutes later
    await w.ingest(60_000); // the snapshot balance holds the credit, the listing does not
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ breaks: 1 });
    expect((await w.cases('projection_break', id)).map((c) => c.payload['deltaMinor'])).toEqual(['400']);
    await w.ingest(10 * 60_000); // the clock passed the lag: the overlap window lists the row
    for (let night = 0; night < 2; night++) {
      await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ checked: 1, ok: 1, breaks: 0 });
      await w.ingest(DAY - 60_000);
    }
    expect(BigInt((await db.query<{ n: string }>('select count(*) as n from ledger.projection_entry where account_id = $1', [id])).rows[0]!.n)).toBe(2n);
    expect(await w.cases('projection_break', id)).toHaveLength(1);
  });

  // TST-LED-004 (T-1443)
  it('N1 a move made in the simulator and not ingested is repaired: posted once, repaired 1, no break', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.credit(a.accountRef, usd(300n)); // the event was missed
    w.clock.advance(60_000);
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 1, ok: 1, breaks: 0, stale: 0, catchingUp: 0, unread: 0, repaired: 1, errors: 0, errorClasses: [] });
    expect(await w.cases('projection_break', id)).toEqual([]);
    expect(BigInt((await db.query<{ n: string }>('select count(*) as n from ledger.projection_entry where account_id = $1', [id])).rows[0]!.n)).toBe(2n);
    w.clock.advance(60_000);
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ ok: 1, repaired: 0 }); // the second run posts nothing again
  });

  it('N1b a row from the previous Israel business day, behind the cursor, is repaired too', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(100n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.credit(a.accountRef, usd(60n)); // 2026-12-14 14:00 IL, never listed; the cursor then moves past it
    w.clock.advance(20 * HOUR); // 2026-12-15 10:01 IL; the previous IL day is the 14th, whose start is before the row
    await db.query('update ops.projection_cursor set listed_through = $2 where account_id = $1', [id, new Date(w.clock.now().getTime() - HOUR)]);
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ checked: 1, ok: 1, breaks: 0, repaired: 1 });
  });

  it('N2 an unlisted balance change is a break after the repair and the confirming pass', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.adjustUnlisted(a.accountRef, usd(-75n));
    w.clock.advance(60_000);
    const before = w.bank.figureCalls;
    await expect(w.recon.run(w.clock.now())).resolves.toMatchObject({ checked: 1, ok: 0, breaks: 1, repaired: 0 });
    // repair (1 read in ingestWindow) + compare (1) + confirming re-list (1) + fresh figures (1)
    expect(w.bank.figureCalls - before).toBe(4);
    expect((await w.cases('projection_break', id)).map((c) => c.payload)).toEqual([{ accountId: id, kind: 'per_diem', bankMinor: '925', projectedMinor: '1000', deltaMinor: '-75' }]);
  });

  it('N5 a row listed seconds late is absorbed by the confirming pass: no break, posted once', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.creditListedLater(a.accountRef, usd(400n), 30_000); // listed 30 s after it moved the balance
    w.bank.onAccount = () => w.clock.advance(30_000); // the lag passes during the run, after the repair listed nothing
    await expect(w.recon.run(new Date(w.clock.now().getTime() + 60_000))).resolves.toMatchObject({ checked: 1, ok: 1, breaks: 0, repaired: 1 });
    expect(await w.cases('projection_break', id)).toEqual([]);
    expect(BigInt((await db.query<{ n: string }>('select count(*) as n from ledger.projection_entry where account_id = $1', [id])).rows[0]!.n)).toBe(2n);
  });

  it('N3 a repair the bank cannot answer is unread: no compare, no case', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(1_000n));
    await w.ingest();
    const id = await w.projection(a.enrolment);
    w.bank.adjustUnlisted(a.accountRef, usd(50n)); // would be a break if compared
    w.bank.down.add(a.accountRef);
    w.clock.advance(60_000);
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 0, ok: 0, breaks: 0, stale: 0, catchingUp: 0, unread: 1, repaired: 0, errors: 0, errorClasses: [] });
    expect(await w.cases('projection_break', id)).toEqual([]);
    expect((await db.query('select 1 from ledger.projection_balance where account_id = $1 and read_at > $2', [id, new Date(w.clock.now().getTime() - 30_000)])).rows).toHaveLength(0);
  });

  it('C1 counters move only after the write: an account whose sum query throws is counted in errors only', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    await w.ingest();
    w.clock.advance(60_000);
    const failing = new ProjectionRecon({ db: failOn(db, 'from ledger.projection_entry'), flags: ON, market: 'IL', provider: () => w.provider, port: () => w.bank as MemberAccountPort, banking: () => w.banking });
    await expect(failing.run(w.clock.now())).resolves.toMatchObject({ checked: 0, ok: 0, breaks: 0, errors: 1 });
  });

  it('C2 an account whose break case cannot be written, or whose stale case cannot, is counted in errors only', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    await w.ingest();
    w.bank.adjustUnlisted(a.accountRef, usd(4n));
    w.clock.advance(60_000);
    const failing = new ProjectionRecon({ db: failOn(db, 'insert into ops.case'), flags: ON, market: 'IL', provider: () => w.provider, port: () => w.bank as MemberAccountPort, banking: () => w.banking });
    await expect(failing.run(w.clock.now())).resolves.toMatchObject({ checked: 0, ok: 0, breaks: 0, stale: 0, errors: 1 });
    w.clock.advance(25 * HOUR);
    await expect(failing.run(w.clock.now())).resolves.toMatchObject({ checked: 0, breaks: 0, stale: 0, errors: 1 });
  });

  it('C3 rows repaired before a failing break-case write are counted once', async () => {
    const w = await world();
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    await w.ingest();
    w.bank.credit(a.accountRef, usd(6n)); // a missed row: repaired
    w.bank.adjustUnlisted(a.accountRef, usd(4n)); // then a real break
    w.clock.advance(60_000);
    const failing = new ProjectionRecon({ db: failOn(db, 'insert into ops.case'), flags: ON, market: 'IL', provider: () => w.provider, port: () => w.bank as MemberAccountPort, banking: () => w.banking });
    await expect(failing.run(w.clock.now())).resolves.toMatchObject({ repaired: 1, errors: 1, breaks: 0, checked: 0 });
  });

  it('M1 an account of the other market is neither read nor compared', async () => {
    const w = await world({ market: 'IL' });
    const a = await w.account();
    w.bank.credit(a.accountRef, usd(10n));
    await w.ingest();
    await db.query(`update ledger.projection_account set market = 'US' where kind = 'per_diem' and subject_id = $1`, [a.enrolment]);
    w.bank.credit(a.accountRef, usd(9n));
    const before = w.bank.figureCalls;
    await expect(w.recon.run(w.clock.now())).resolves.toEqual({ checked: 0, ok: 0, breaks: 0, stale: 0, catchingUp: 0, unread: 0, repaired: 0, errors: 0, errorClasses: [] });
    expect(w.bank.figureCalls).toBe(before);
  });
});
