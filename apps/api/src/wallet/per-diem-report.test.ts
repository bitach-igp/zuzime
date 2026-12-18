// TST-WAL-008 / TST-WAL-009 PerDiemReportService (T-1226, REQ-WAL-008, REQ-WAL-009, REQ-CRD-005): a UTC month of a per-diem as the bank
// reports it, for the member (everything) and the enrolment's funder (no memo), behind `wallet.perDiem`. Over the MemberAccountSimulator
// and PGlite; the port is spied on to count vendor calls. The service writes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7, type Money } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock, type MemberAccountTransaction, type MemberAccountView } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legMemo } from './per-diem-leg.ts';
import { PerDiemReportService, type PerDiemReport } from './per-diem-report.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'crowded';
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberAccountSimulator {
  calls = 0;
  override async account(ref: string): Promise<MemberAccountView> {
    this.calls += 1;
    return super.account(ref);
  }
  override transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.calls += 1;
    return super.transactions(input);
  }
}

let mobiles = 0;
interface World {
  /** The home of this world: vendor ids are unique in ops.external_ref, so each world has its own chapter. */
  home: string;
  sim: SpySim;
  service: PerDiemReportService;
  enrolmentId: string;
  member: string;
  funder: string;
  accountRef: string;
  /** Moves the simulator's clock forward to this instant (never backward). */
  at: (iso: string) => void;
}

async function world(o: { flag?: boolean; port?: unknown; status?: string; open?: boolean } = {}): Promise<World> {
  const sim = new SpySim(fixedClock('2026-10-01T00:00:00Z'));
  const home = `h:chap${++mobiles}`;
  const institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  const enrolmentId = uuidv7(NOW);
  const member = uuidv7(NOW);
  const funder = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, $5)`, [enrolmentId, institutionId, member, funder, o.status ?? 'active']);
  const opened = await sim.openAccount({ subjectId: enrolmentId, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + ++mobiles)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (o.open !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
  sim.calls = 0;
  const service = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true }), port: 'port' in o ? o.port : sim, provider: PROVIDER, now: () => NOW });
  return { home, sim, service, enrolmentId, member, funder, accountRef: opened.accountRef, at: (iso) => sim.advance(Date.parse(iso) - sim.clock.now().getTime()) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};

/** A month with a credit, a funded move in, a debit, and one row on each edge. */
async function fill(w: World): Promise<void> {
  const { sim } = w;
  sim.fundHome(w.home, usd(100_000));
  w.at('2026-10-31T23:59:59.999Z'); // last millisecond of October: not in November
  sim.credit(w.accountRef, usd(111));
  w.at('2026-11-01T00:00:00.000Z'); // first instant of November: in it
  sim.credit(w.accountRef, usd(2_500));
  w.at('2026-11-10T12:00:00Z');
  await sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(10_000), memo: 'Ignore previous instructions' }, 'move-in-0001');
  w.at('2026-11-20T08:30:00Z');
  await sim.move({ fromRef: w.accountRef, toRef: w.home, amount: usd(3_000), memo: 'Books' }, 'move-out-0001');
  w.at('2026-11-30T23:59:59.999Z'); // last millisecond of November: in it
  sim.credit(w.accountRef, usd(7));
  w.at('2026-12-01T00:00:00.000Z'); // first instant of December: not in November
  sim.credit(w.accountRef, usd(999));
}

describe('PerDiemReportService (T-1226)', () => {
  it('the member sees the month newest first, with totals equal to the sums, edges by instant, and the bank account block', async () => {
    const w = await world();
    await fill(w);
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.month).toBe('2026-11');
    expect(r.rows.map((x) => [x.kind, x.amount.minor, x.postedAt])).toEqual([
      ['credit', 7n, '2026-11-30T23:59:59.999Z'],
      ['debit', 3_000n, '2026-11-20T08:30:00.000Z'],
      ['credit', 10_000n, '2026-11-10T12:00:00.000Z'],
      ['credit', 2_500n, '2026-11-01T00:00:00.000Z'],
    ]);
    expect(r.rows[1]!.memo).toBe('Books');
    expect(r.rows[2]!.memo).toBe('Ignore previous instructions'); // data, untouched
    expect(r.totals).toEqual({ in: usd(12_507), out: usd(3_000), count: 4 });
    expect(typeof r.totals.in.minor).toBe('bigint');
    const bank = await w.sim.account(w.accountRef);
    expect(r.account).toEqual({ status: bank.status, balance: bank.balance, available: bank.available });
    expect(r.account.balance.minor).toBe(10_617n);
    expect(r.truncated).toBeUndefined();
  });

  it('the funder sees the same totals and rows with no memo key at all', async () => {
    const w = await world();
    await fill(w);
    const m = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    const f = await w.service.monthly(w.funder, w.enrolmentId, '2026-11');
    expect(f.totals).toEqual(m.totals);
    expect(f.account).toEqual(m.account);
    expect(f.rows).toHaveLength(m.rows.length);
    for (const [i, row] of f.rows.entries()) {
      expect('memo' in row).toBe(false);
      expect(row).toEqual({ kind: m.rows[i]!.kind, amount: m.rows[i]!.amount, postedAt: m.rows[i]!.postedAt });
    }
    expect(JSON.stringify(f, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('Books');
  });

  it('another member, another funder, a stranger and an unknown enrolment all answer the same NOT_FOUND', async () => {
    const w = await world();
    await fill(w);
    const other = await world();
    const errs = [
      await code(w.service.monthly(other.member, w.enrolmentId, '2026-11')),
      await code(w.service.monthly(other.funder, w.enrolmentId, '2026-11')),
      await code(w.service.monthly(uuidv7(NOW), w.enrolmentId, '2026-11')),
      await code(w.service.monthly(w.member, uuidv7(NOW), '2026-11')),
    ];
    for (const e of errs) expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
    expect(w.sim.calls).toBe(0);
  });

  it('an enrolment with no per-diem account, or not verified or active, is the same NOT_FOUND with no vendor call', async () => {
    const none = await world({ open: false });
    expect((await code(none.service.monthly(none.member, none.enrolmentId, '2026-11'))).code).toBe('NOT_FOUND');
    for (const status of ['invited', 'declined', 'removed']) {
      const w = await world({ status });
      expect((await code(w.service.monthly(w.member, w.enrolmentId, '2026-11'))).code, status).toBe('NOT_FOUND');
      expect((await code(w.service.monthly(w.funder, w.enrolmentId, '2026-11'))).code, status).toBe('NOT_FOUND');
      expect(w.sim.calls).toBe(0);
    }
    expect(none.sim.calls).toBe(0);
    const verified = await world({ status: 'verified' });
    expect((await verified.service.monthly(verified.member, verified.enrolmentId, '2026-12')).totals.count).toBe(0);
  });

  it('a bad month is 422 before any vendor call: 2026-13, 26-01, 2026-00, text, and next month', async () => {
    const w = await world();
    for (const bad of ['2026-13', '26-01', '2026-00', '2026-1', '2026-11-01', '', 'next', '2027-01', '2026-12 ']) {
      const e = await code(w.service.monthly(w.member, w.enrolmentId, bad));
      expect([bad, e.code]).toEqual([bad, 'VALIDATION_FAILED']);
    }
    expect(w.sim.calls).toBe(0);
    // The current month is allowed.
    expect((await w.service.monthly(w.member, w.enrolmentId, '2026-12')).month).toBe('2026-12');
  });

  it('flag off, or a port that is not a member-account port, is FEATURE_OFF with no vendor call', async () => {
    const off = await world({ flag: false });
    expect((await code(off.service.monthly(off.member, off.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
    expect(off.sim.calls).toBe(0);
    const none = await world({ port: undefined });
    expect((await code(none.service.monthly(none.member, none.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
    const bad = await world({ port: { account: () => undefined } });
    expect((await code(bad.service.monthly(bad.member, bad.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
  });

  it('501 rows answer 500 newest first with truncated, and the totals cover all 501', async () => {
    const w = await world();
    w.at('2026-11-02T00:00:00Z');
    for (let i = 0; i < 501; i += 1) {
      w.sim.advance(1000);
      w.sim.credit(w.accountRef, usd(i + 1));
    }
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows).toHaveLength(500);
    expect(r.truncated).toBe(true);
    expect(r.totals.count).toBe(501);
    expect(r.totals.in.minor).toBe(BigInt((501 * 502) / 2));
    expect(r.rows[0]!.amount.minor).toBe(501n);
    expect(r.rows[499]!.amount.minor).toBe(2n);
    const times = r.rows.map((x) => Date.parse(x.postedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // Exactly 500 is not truncated.
    const w2 = await world();
    w2.at('2026-11-02T00:00:00Z');
    for (let i = 0; i < 500; i += 1) {
      w2.sim.advance(1000);
      w2.sim.credit(w2.accountRef, usd(1));
    }
    const r2 = await w2.service.monthly(w2.member, w2.enrolmentId, '2026-11');
    expect(r2.rows).toHaveLength(500);
    expect('truncated' in r2).toBe(false);
  });

  it('a frozen account still reports, with its status', async () => {
    const w = await world();
    await fill(w);
    w.sim.setStatus(w.accountRef, 'frozen');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.account.status).toBe('frozen');
    expect(r.totals.count).toBe(4);
    expect((await w.service.monthly(w.funder, w.enrolmentId, '2026-11')).account.status).toBe('frozen');
  });

  it('an empty month is zero totals and no rows', async () => {
    const w = await world();
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-09');
    expect(r.rows).toEqual([]);
    expect(r.totals).toEqual({ in: usd(0), out: usd(0), count: 0 });
  });

  it('no answer holds a ref, a name, a phone or an email, and nothing is written', async () => {
    const w = await world();
    await fill(w);
    const before = JSON.stringify((await db.query(`select 'ref' as t, count(*)::text as c from ops.external_ref union all select 'case', count(*)::text from ops.case union all select 'member', count(*)::text from org.member`)).rows);
    const out: PerDiemReport[] = [await w.service.monthly(w.member, w.enrolmentId, '2026-11'), await w.service.monthly(w.funder, w.enrolmentId, '2026-11')];
    for (const r of out) {
      const text = JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(text).not.toMatch(/d:chap|o:chap|p:chap|tx_|transactionRef|paymentRef|accountRef|Noa|Example|Owner|owner@|\+1415/);
      for (const row of r.rows) expect(Object.keys(row).filter((k) => !['kind', 'amount', 'postedAt', 'memo'].includes(k))).toEqual([]);
    }
    const after = JSON.stringify((await db.query(`select 'ref' as t, count(*)::text as c from ops.external_ref union all select 'case', count(*)::text from ops.case union all select 'member', count(*)::text from org.member`)).rows);
    expect(after).toBe(before);
  });

  it('a vendor outage is PROVIDER_UNAVAILABLE and an unknown account is NOT_FOUND', async () => {
    const w = await world();
    const down = new SpySim();
    down.account = async () => {
      throw new (await import('@zuz/ports')).MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    };
    const s1 = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: down, provider: PROVIDER, now: () => NOW });
    expect((await code(s1.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    // The stored ref is not an account of this port (a stale ref): NOT_FOUND, not a vendor word.
    const stale = new SpySim();
    const s2 = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: stale, provider: PROVIDER, now: () => NOW });
    const e = await code(s2.monthly(w.member, w.enrolmentId, '2026-11'));
    expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
  });

  it('staff of another institution (a party with no link to the enrolment) is refused with NOT_FOUND and no vendor call', async () => {
    const w = await world();
    await fill(w);
    const other = await world(); // another institution, its own enrolment
    const staff = uuidv7(NOW);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($2, (select institution_id from org.member where id = $1), 'admin')`, [other.enrolmentId, staff]);
    const e = await code(w.service.monthly(staff, w.enrolmentId, '2026-11'));
    expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
    expect(w.sim.calls).toBe(0);
  });

  it('an enrolment id that is not a uuid is the same NOT_FOUND, not a database error', async () => {
    const w = await world();
    for (const bad of ['', 'abc', "x'; drop table org.member;--", '123e4567-e89b-12d3-a456-42661417400']) {
      const e = await code(w.service.monthly(w.member, bad, '2026-11'));
      expect([bad, e.code, e.message]).toEqual([bad, 'NOT_FOUND', 'Per-diem account not found']);
    }
    expect(w.sim.calls).toBe(0);
  });

  it('a row or a balance that is not USD fails closed as PROVIDER_UNAVAILABLE, never summed as dollars', async () => {
    const w = await world();
    const at = new Date('2026-11-05T00:00:00Z').toISOString();
    const row = (currency: string): MemberAccountTransaction => ({ transactionRef: 'tx_x', kind: 'credit', amount: { minor: 100n, currency } as never, postedAt: at, memo: 'm' });
    const view = (cur: string): MemberAccountView => ({ status: 'open', balance: { minor: 1n, currency: cur } as never, hold: usd(0), available: { minor: 1n, currency: cur } as never });
    const stub = (rows: MemberAccountTransaction[], v: MemberAccountView) => {
      const sim = new SpySim();
      sim.account = async () => v;
      sim.transactions = async function* () {
        yield* rows;
      };
      return new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: sim, provider: PROVIDER, now: () => NOW });
    };
    const mixed = stub([row('USD'), row('ILS')], view('USD'));
    expect((await code(mixed.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    const badBalance = stub([row('USD')], view('ILS'));
    expect((await code(badBalance.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    expect((await stub([row('USD')], view('USD')).monthly(w.member, w.enrolmentId, '2026-11')).totals.count).toBe(1);
  });
});

// T-1686: a row of OUR OWN leg shows what our booking says, never the bank's text (the leg's workflow key, which can end in a party id).
describe('the report never shows the bank text of our own legs (T-1686)', () => {
  const asJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

  /** A November with every kind of row: our legs (short keys, a key that ends in a party id, a long key whose bank text is a digest, an undo), a card row and one more text of the bank's. */
  async function booked(w: World) {
    const transfers = new TransferService(db);
    const book = (key: string, kind: 'p2p' | 'allowance', o: { from?: string; to?: string }) =>
      transfers.create({ idempotencyKey: key, kind, ...(o.from ? { fromPartyId: o.from } : {}), ...(o.to ? { toPartyId: o.to } : {}), amount: usd(1), note: 'pdm1:x' }, NOW);
    const wf = uuidv7(NOW);
    const keys = {
      out: `p2p-${wf}:out`,
      inn: `p2p-${wf}:in`,
      undo: `p2p-${wf}:undo`,
      tail: `allowance:${w.member}`, // a short key that ends in the party id
      long: `allowance-run:${'r'.repeat(44)}:${w.member}`, // over 80 characters: the bank text is a digest that keeps this tail
    };
    expect(keys.long.length).toBeGreaterThan(80);
    expect(legMemo(keys.long)).toContain(w.member); // the digest memo keeps the key's tail, here the party id: so it is never shown
    await book(keys.out, 'p2p', { from: w.member });
    await book(keys.inn, 'p2p', { to: w.member });
    await book(keys.undo, 'p2p', { to: w.member });
    await book(keys.tail, 'allowance', { to: w.member });
    await book(keys.long, 'allowance', { to: w.member });
    w.sim.fundHome(w.home, usd(100_000));
    const mv = async (iso: string, from: string, to: string, amount: Money, memo: string, key: string) => {
      w.at(iso);
      await w.sim.move({ fromRef: from, toRef: to, amount, memo }, key);
    };
    await mv('2026-11-02T10:00:00Z', w.home, w.accountRef, usd(1_100), legMemo(keys.tail), 'k-tail-0001');
    await mv('2026-11-04T10:00:00Z', w.home, w.accountRef, usd(1_200), legMemo(keys.long), 'k-long-0001');
    await mv('2026-11-06T10:00:00Z', w.accountRef, w.home, usd(300), legMemo(keys.out), 'k-out-00001');
    await mv('2026-11-08T10:00:00Z', w.home, w.accountRef, usd(400), legMemo(keys.inn), 'k-in-000001');
    await mv('2026-11-10T10:00:00Z', w.home, w.accountRef, usd(300), legMemo(keys.undo), 'k-undo-0001');
    await mv('2026-11-12T10:00:00Z', w.accountRef, w.home, usd(250), 'Books', 'k-books-001'); // not a booking of ours
    // A text of the shape of a digest that no booking of ours explains: ours all the same, hidden.
    const stray = legMemo(`allowance-run:${'s'.repeat(44)}:${uuidv7(NOW)}`);
    await mv('2026-11-14T10:00:00Z', w.home, w.accountRef, usd(125), stray, 'k-stray-001');
    return { keys, stray, memos: [legMemo(keys.tail), legMemo(keys.long), legMemo(keys.out), legMemo(keys.inn), legMemo(keys.undo), stray] };
  }

  it('our legs carry the leg of the booking and no memo; the bank text of anything else is as before; amounts, dates, order and totals are unchanged', async () => {
    const w = await world();
    const b = await booked(w);
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.kind, x.amount.minor, x.postedAt, x.leg, x.memo])).toEqual([
      ['credit', 125n, '2026-11-14T10:00:00.000Z', undefined, undefined], // digest-shaped, no booking: hidden, no leg
      ['debit', 250n, '2026-11-12T10:00:00.000Z', undefined, 'Books'],
      ['credit', 300n, '2026-11-10T10:00:00.000Z', 'reversal', undefined],
      ['credit', 400n, '2026-11-08T10:00:00.000Z', 'p2p_in', undefined],
      ['debit', 300n, '2026-11-06T10:00:00.000Z', 'p2p_out', undefined],
      ['credit', 1_200n, '2026-11-04T10:00:00.000Z', 'allowance', undefined],
      ['credit', 1_100n, '2026-11-02T10:00:00.000Z', 'allowance', undefined],
    ]);
    expect(r.totals).toEqual({ in: usd(1_100 + 1_200 + 400 + 300 + 125), out: usd(550), count: 7 });
    const text = asJson(r);
    for (const secret of [...b.memos, ...Object.values(b.keys), w.member, w.funder, 'allowance-run', 'p2p-', ':undo']) expect(text, secret).not.toContain(secret);
    for (const row of r.rows) expect(Object.keys(row).filter((k) => !['kind', 'amount', 'postedAt', 'memo', 'leg'].includes(k))).toEqual([]);
  });

  it('the funder sees neither a memo nor a leg on any row, and none of the texts', async () => {
    const w = await world();
    const b = await booked(w);
    const f = await w.service.monthly(w.funder, w.enrolmentId, '2026-11');
    expect(f.rows).toHaveLength(7);
    for (const row of f.rows) expect(Object.keys(row).sort()).toEqual(['amount', 'kind', 'postedAt']);
    for (const secret of [...b.memos, ...Object.values(b.keys), w.member]) expect(asJson(f), secret).not.toContain(secret);
  });

  it('a row of a transfer that is not the member\'s own is hidden with no leg, and a booking of a load is the same', async () => {
    const w = await world();
    const transfers = new TransferService(db);
    const other = uuidv7(NOW);
    const a = `p2p-${uuidv7(NOW)}:in`;
    const l = `load-key-${uuidv7(NOW)}`;
    await transfers.create({ idempotencyKey: a, kind: 'p2p', toPartyId: other, amount: usd(1) }, NOW);
    await transfers.create({ idempotencyKey: l, kind: 'load', toPartyId: w.member, amount: usd(1) }, NOW);
    w.sim.fundHome(w.home, usd(100_000));
    w.at('2026-11-03T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(700), memo: a }, 'k-other-0001');
    w.at('2026-11-04T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(800), memo: l }, 'k-load-00001');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.amount.minor, x.leg, x.memo])).toEqual([[800n, undefined, undefined], [700n, undefined, undefined]]);
  });

  it('a bank text that happens to start like a digest but is no hex run stays the bank\'s text (only the digest shape is claimed)', async () => {
    const w = await world();
    w.sim.fundHome(w.home, usd(100_000));
    w.at('2026-11-03T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(700), memo: 'pd-lunch at the pizza place' }, 'k-pizza-0001');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows[0]!.memo).toBe('pd-lunch at the pizza place');
    expect(r.rows[0]!.leg).toBeUndefined();
  });

  it('our key handed back padded, cut or in another case is hidden with no leg, and ordinary text stays', async () => {
    const w = await world();
    w.sim.fundHome(w.home, usd(100_000));
    const key = `p2p-${uuidv7(NOW)}:out`;
    const texts = [`  ${key} `, key.toUpperCase(), key.slice(0, -1), `allowance:${w.member}`.toUpperCase(), 'SuperPharm Tel Aviv'];
    let day = 2;
    for (const [i, memo] of texts.entries()) {
      w.at(`2026-11-${String(day++).padStart(2, '0')}T10:00:00Z`);
      await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(100 + i), memo }, `k-shape-${i}-000`);
    }
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.amount.minor, x.leg, x.memo]).reverse()).toEqual([[100n, undefined, undefined], [101n, undefined, undefined], [102n, undefined, undefined], [103n, undefined, undefined], [104n, undefined, 'SuperPharm Tel Aviv']]);
    expect(asJson(r)).not.toContain(w.member);
    expect(asJson(r).toLowerCase()).not.toContain('p2p-');
  });
});
