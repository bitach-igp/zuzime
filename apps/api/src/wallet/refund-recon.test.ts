// TST-LED-004 (T-1484): the nightly Crowded refund reconciliation. No vendor is called: the port is `RefundVendor`, a scripted FundingPort with `getRefund`;
// `sleep` is a recording stub. Over PGlite with the real schema. T-1521 adds R8 (`refund_stuck`), R10 (`refund_unlinked`) and R11 (the run errors case).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FundingError, type AdvanceableClock, type FundingPort, type Refund } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { RECON_ERROR_STOP, RECON_OUTAGE_AFTER, RECON_READ_GAP_MS, RECON_WINDOW_MS } from './load-recon.ts';
import { closedRefundKey } from './load-closed.ts';
import { REFUND_STUCK_AFTER_MS, RefundRecon } from './refund-recon.ts';

const NOW = new Date('2026-12-13T05:00:00Z');
const DAY = 86_400_000;
let db: TestDatabase;
let app: App;
let seq = 0;

const vendorRefund = (refundId: string, over: Partial<Refund> = {}): Refund => ({ refundId, loadId: 'ld_x', amount: money(1000n, 'USD'), status: 'succeeded', ...over });
type Script = (refundId: string, call: number) => Refund | Promise<Refund>;
const unavailable = (): FundingError => new FundingError('PROVIDER_UNAVAILABLE', 'down');

class RefundVendor {
  readonly calls: string[] = [];
  script: Script = (id) => vendorRefund(id);
  get port(): FundingPort {
    return { getRefund: async (id: string) => { const n = this.calls.filter((c) => c === id).length + 1; this.calls.push(id); return this.script(id, n); } } as unknown as FundingPort;
  }
}

let vendor: RefundVendor;
let sleeps: number[];
const recon = (over: { crowded?: boolean; market?: 'US' | 'IL'; maxReads?: number; clock?: () => Date } = {}): RefundRecon =>
  new RefundRecon({ db, transfers: app.services.transfers, port: () => vendor.port, crowdedMarkets: () => (over.crowded === false ? [] : ['US']), market: over.market ?? 'US', clock: over.clock ?? (() => NOW), sleep: async (ms) => void sleeps.push(ms), ...(over.maxReads ? { limits: { maxReads: over.maxReads } } : {}) });

interface Made { id: string; refundId: string; key: string; party: string }
/** A refund transfer with its vendor link; state, age and market set directly (a seed, not a path the code takes). `booked` posts the settle journal. */
async function make(f: { state?: string; ageMin?: number; ageDays?: number; amount?: bigint; booked?: bigint | boolean; link?: boolean; key?: string; kind?: 'refund' | 'load'; received?: bigint } = {}): Promise<Made> {
  seq += 1;
  const party = uuidv7(NOW);
  const key = f.key ?? `recon-refund-${seq}-${uuidv7(NOW)}`;
  let conversion;
  if (f.received) {
    const rateId = uuidv7(NOW);
    await db.query(`insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, proposed_by) values ($1, 'USD/ILS', $2, 3700000, 'manual', 'superseded', 'test')`, [rateId, seq]);
    conversion = { received: money(f.received, 'USD'), rateId, rateVersion: seq, rateScaled: 270_000n, markupBps: 0n };
  }
  const t = await app.services.transfers.create({ idempotencyKey: key, kind: f.kind ?? 'refund', fromPartyId: party, amount: money(f.amount ?? 1000n, f.received ? 'ILS' : 'USD'), ...(conversion ? { conversion } : {}) }, NOW);
  const at = new Date(NOW.getTime() - (f.ageDays ?? 0) * DAY - (f.ageMin ?? 0) * 60_000);
  await db.query(`update ops.transfer set state = $2, market = 'US', updated_at = $3, created_at = $3 where id = $1`, [t.id, f.state ?? 'submitted', at]);
  const refundId = `rf_${seq}`;
  if (f.link !== false) await linkRef(db, { entityType: 'refund', entityId: t.id, provider: 'crowded', externalId: refundId });
  if (f.booked) {
    const minor = typeof f.booked === 'bigint' ? f.booked : (f.received ?? f.amount ?? 1000n);
    const cur = 'USD';
    await app.services.ledger.post({
      idempotencyKey: settleKey(key), kind: 'refund', transferId: t.id, effectiveAt: NOW,
      postings: [
        { accountId: await app.services.accounts.memberAccount(party, 'wallet', cur), currency: cur, amountMinor: minor },
        { accountId: await app.services.accounts.systemAccount('partner_settlement', cur), currency: cur, amountMinor: -minor },
      ],
    });
  }
  return { id: t.id, refundId, key, party };
}

const cases = async (like: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select kind, severity, payload from ops.case where dedupe_key like $1 order by dedupe_key`, [like])).rows;
const breaks = (reason: string) => cases(`refund-recon:US:%:${reason}`);
const stateOf = async (id: string): Promise<string> => (await db.query<{ state: string }>(`select state from ops.transfer where id = $1`, [id])).rows[0]!.state;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  // Earlier tests' refunds leave the window, and their cases go.
  await db.query(`update ops.transfer set state = 'failed', failure_code = 'SEED', updated_at = '2000-01-01T00:00:00Z'`);
  await db.query(`delete from ops.case`);
  vendor = new RefundVendor();
  sleeps = [];
});

describe('R1: a refund the vendor paid and we have not booked', () => {
  it('opens one refund_unbooked case after the grace, none inside it', async () => {
    const old = await make({ ageMin: 120 });
    await make({ ageMin: 10 });
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ inWindow: 2, read: 2, breaks: { refund_unbooked: 1 } });
    const rows = await breaks('refund_unbooked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'high', payload: { reason: 'refund_unbooked', transferId: old.id, refundId: old.refundId, provider: 'crowded', day: '2026-12-13' } });
    expect(await stateOf(old.id)).toBe('submitted');
  });
});

describe('R2: the vendor failed a refund we booked', () => {
  it('opens one refund_failed_after_booking, high, for a settled transfer with its journal, and posts nothing', async () => {
    const m = await make({ state: 'settled', booked: true, ageDays: 2 });
    vendor.script = (id) => vendorRefund(id, { status: 'failed', failureCode: 'REFUND_FAILED' });
    await recon().run(NOW);
    const rows = await breaks('refund_failed_after_booking');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'high', payload: { transferId: m.id } });
    expect(await stateOf(m.id)).toBe('settled');
    expect((await db.query(`select 1 from ledger.journal where transfer_id = $1`, [m.id])).rows).toHaveLength(1);
  });
});

describe('R3: the vendor refunded another amount', () => {
  it('opens refund_amount_mismatch for 900 against 1000, not for a converted refund read on conversion.received', async () => {
    const plain = await make({ ageMin: 5 });
    await make({ ageMin: 5, amount: 3700n, received: 1000n });
    vendor.script = (id) => vendorRefund(id, { amount: money(id === plain.refundId ? 900n : 1000n, 'USD') });
    await recon().run(NOW);
    const rows = await breaks('refund_amount_mismatch');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ transferId: plain.id, expected: { minor: '1000', currency: 'USD' }, vendor: { minor: '900', currency: 'USD' } });
  });

  it('opens it for a booked refund whose settle journal differs from the amount asked', async () => {
    const m = await make({ state: 'settled', booked: 800n });
    await recon().run(NOW);
    expect((await breaks('refund_amount_mismatch'))[0]!.payload).toMatchObject({ transferId: m.id });
  });
});

describe('R4: clean refunds', () => {
  it('opens nothing for a booked succeeded refund or a pending one, and a rerun opens no duplicate', async () => {
    await make({ state: 'settled', booked: true });
    const pending = await make({ ageDays: 3 });
    vendor.script = (id) => vendorRefund(id, id === pending.refundId ? { status: 'pending' } : {});
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ read: 2, breaks: {} });
    expect(await cases('refund-recon:%')).toHaveLength(0);
    await make({ ageMin: 120 });
    await recon().run(NOW);
    expect((await recon().run(NOW)).breaks).toEqual({});
    expect(await breaks('refund_unbooked')).toHaveLength(1);
  });
});

describe('R5: the window', () => {
  it('reads submitted first, then newest; skips an old settled refund and a load; reads a MEMBER_CLOSED load\'s refund; opens refund_unlinked for a ref-less submitted one without reading it', async () => {
    const sub = await make({ ageDays: 130, booked: true });
    const fresh = await make({ state: 'settled', booked: true, ageMin: 1 });
    const older = await make({ state: 'failed', ageDays: 30 });
    const closed = await make({ state: 'settled', booked: true, ageDays: 5, key: closedRefundKey(uuidv7(NOW)) });
    await make({ state: 'settled', booked: true, ageDays: RECON_WINDOW_MS / DAY + 1 });
    await make({ kind: 'load' });
    await make({ link: false, ageMin: 120 });
    const r = await recon().run(NOW);
    expect(vendor.calls).toEqual([sub.refundId, fresh.refundId, closed.refundId, older.refundId]);
    expect(r).toMatchObject({ inWindow: 5, read: 4 });
    expect(await breaks('refund_unlinked')).toHaveLength(1);
  });

  // The closure-refunded settled load gives no `load_returned_after_release` from HostedLoadRecon: fails until the T-0706 successor lands (OPEN ITEM 2).
  it.todo('a closure-refunded settled load gives no break in either recon (T-0706 successor)');
});

describe('R6: the stop rules', () => {
  const many = async (n: number): Promise<Made[]> => {
    const out: Made[] = [];
    for (let i = 0; i < n; i++) out.push(await make({ state: 'settled', booked: true, ageMin: i + 1 }));
    return out;
  };

  it('stops after RECON_OUTAGE_AFTER refunds unavailable in a row with one outage case, without throwing', async () => {
    await many(8);
    vendor.script = () => {
      throw unavailable();
    };
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ outage: true, unavailable: RECON_OUTAGE_AFTER, notRead: 3, vendorReads: RECON_OUTAGE_AFTER * 3 });
    const rows = await cases('refund-recon:outage:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', payload: { reason: 'provider_outage', market: 'US', day: '2026-12-13' } });
    expect(sleeps).toContain(1000);
    expect(await cases('refund-recon:errors:US:2026-12-13')).toHaveLength(0);
  });

  it('opens an errors case for a plain error before an outage, counting only that one', async () => {
    await many(8);
    vendor.script = (id, call) => {
      if (id === vendor.calls[0] && call === 1) throw new Error('plain');
      throw unavailable();
    };
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ outage: true, unavailable: RECON_OUTAGE_AFTER });
    expect(await cases('refund-recon:outage:US:2026-12-13')).toHaveLength(1);
    const rows = await cases('refund-recon:errors:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ count: 1, stopped: false });
  });

  it('stops after RECON_ERROR_STOP non-answers with stopped: true, without throwing', async () => {
    await many(RECON_ERROR_STOP + 2);
    vendor.script = () => {
      throw new Error('boom');
    };
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ stopped: true, outage: false, notRead: 2, vendorReads: RECON_ERROR_STOP });
    const rows = await cases('refund-recon:errors:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ count: RECON_ERROR_STOP, stopped: true });
  });

  it('reads the first maxReads of a larger window and opens one capped case', async () => {
    await many(4);
    const r = await recon({ maxReads: 3 }).run(NOW);
    expect(r).toMatchObject({ inWindow: 4, read: 3, notRead: 1, capped: true });
    expect(sleeps.filter((s) => s === RECON_READ_GAP_MS)).toHaveLength(2);
    const rows = await cases('refund-recon:capped:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ reason: 'recon_capped', notRead: 1, limit: 3 });
  });

  it('stops reading at the deadline and counts the rest as not read', async () => {
    await many(3);
    const r = await recon({ clock: () => new Date(NOW.getTime() + (vendor.calls.length > 0 ? 80 * 60_000 : 0)) }).run(NOW);
    expect(r).toMatchObject({ deadline: true, read: 1, notRead: 2 });
  });

  it('runs on when a case write fails, and says so', async () => {
    await make({ ageMin: 120 });
    await make({ ageMin: 130 });
    const orig = db.query.bind(db) as (t: string, p?: readonly unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, 'query').mockImplementation(((t: string, p?: readonly unknown[]) => (t.includes('insert into ops.case') ? Promise.reject(new Error('db down')) : orig(t, p))) as typeof db.query);
    let r;
    try {
      r = await recon().run(NOW);
    } finally {
      spy.mockRestore();
    }
    expect(r).toMatchObject({ caseWriteFailed: true, read: 2, breaks: {} });
  });

  it('reads nothing on a second run the same day, also after a first run that failed after its first read', async () => {
    await make({ ageMin: 120 });
    const r = recon();
    const spy = vi.spyOn(db, 'query');
    vendor.script = (id) => {
      // The case write after this read throws nothing the run lets out; a throw from `settle` is counted, not raised.
      spy.mockRejectedValue(new Error('db down'));
      return vendorRefund(id);
    };
    const first = await r.run(NOW);
    spy.mockRestore();
    expect(first.vendorReads).toBe(1);
    expect(await r.run(NOW)).toMatchObject({ skipped: 'already_ran', vendorReads: 0 });
    expect(vendor.calls).toHaveLength(1);
  });
});

describe('R7: not Crowded', () => {
  it('answers not_crowded where funding is not bound to crowded, and reads nothing', async () => {
    await make({ ageMin: 120 });
    expect(await recon({ crowded: false }).run(NOW)).toMatchObject({ skipped: 'not_crowded', read: 0 });
    expect(vendor.calls).toEqual([]);
  });
});

describe('R9: a refund id the vendor does not know', () => {
  it('opens one refund_unknown_at_vendor, high, and goes on to the next refund', async () => {
    const a = await make({ ageMin: 1 });
    const b = await make({ ageMin: 2 });
    vendor.script = (id) => {
      if (id === a.refundId) throw new FundingError('UNKNOWN_REFUND', 'no such refund');
      return vendorRefund(id);
    };
    const r = await recon().run(NOW);
    expect(vendor.calls).toEqual([a.refundId, b.refundId]);
    expect(r).toMatchObject({ read: 2, unavailable: 0, stopped: false });
    const rows = await breaks('refund_unknown_at_vendor');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'high', payload: { transferId: a.id, refundId: a.refundId } });
  });
});

describe('R8: a refund the vendor leaves pending', () => {
  it('opens refund_stuck after ten days: medium unless our transfer failed, none under ten days, no duplicate', async () => {
    expect(REFUND_STUCK_AFTER_MS).toBe(10 * 86_400_000);
    const sub = await make({ ageDays: 11 });
    await make({ ageDays: 9 });
    const settled = await make({ state: 'settled', booked: true, ageDays: 11 });
    const failed = await make({ state: 'failed', ageDays: 11 });
    vendor.script = (id) => vendorRefund(id, { status: 'pending' });
    const r = await recon().run(NOW);
    expect(r.breaks).toEqual({ refund_stuck: 3 });
    const rows = await breaks('refund_stuck');
    expect(rows).toHaveLength(3);
    const byId = (id: string) => rows.find((c) => c.payload.transferId === id)!;
    expect(byId(sub.id)).toMatchObject({ severity: 'medium', payload: { reason: 'refund_stuck', refundId: sub.refundId, vendorStatus: 'pending' } });
    expect(byId(settled.id).severity).toBe('medium');
    expect(byId(failed.id).severity).toBe('high');
    expect((await recon().run(NOW)).breaks).toEqual({});
    expect(await breaks('refund_stuck')).toHaveLength(3);
  });
});

describe('R10: a submitted refund with no vendor ref', () => {
  it('opens refund_unlinked past the grace without calling the vendor, none inside it, none for a settled one', async () => {
    const old = await make({ link: false, ageMin: 120 });
    await make({ link: false, ageMin: 10 });
    const other = await make({ link: false, ageMin: 120 });
    await linkRef(db, { entityType: 'refund', entityId: other.id, provider: 'stripe', externalId: 're_other' });
    await make({ link: false, state: 'settled', ageMin: 120 });
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ inWindow: 3, read: 0, vendorReads: 0, breaks: { refund_unlinked: 2 } });
    expect(vendor.calls).toEqual([]);
    const rows = await breaks('refund_unlinked');
    expect(rows).toHaveLength(2);
    const row = rows.find((c) => c.payload.transferId === old.id)!;
    expect(row.severity).toBe('high');
    expect(row.payload).toEqual({ reason: 'refund_unlinked', transferId: old.id, provider: 'crowded', day: '2026-12-13', amount: { minor: '1000', currency: 'USD' } });
    expect(rows.some((c) => c.payload.transferId === other.id)).toBe(true);
    await recon().run(NOW);
    expect(await breaks('refund_unlinked')).toHaveLength(2);
  });
});

describe('R11: refunds attempted and not compared', () => {
  it('opens one errors case with counts and codes only, never a message', async () => {
    const a = await make({ ageMin: 1 });
    const b = await make({ ageMin: 2 });
    await make({ ageMin: 3 });
    await make({ ageMin: 4 });
    vendor.script = (id) => {
      if (id === a.refundId) throw new Error('boom with a secret detail');
      if (id === b.refundId) throw unavailable();
      return vendorRefund(id, { status: 'pending' });
    };
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ stopped: false, outage: false, unavailable: 1, read: 2 });
    expect(r.errors).toEqual([{ transferId: a.id, error: 'ERROR' }, { transferId: b.id, error: 'PROVIDER_UNAVAILABLE' }]);
    const rows = await cases('refund-recon:errors:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'medium' });
    expect(rows[0]!.payload).toEqual({ provider: 'crowded', reason: 'run_errors', market: 'US', day: '2026-12-13', count: 2, stopped: false });
    const text = JSON.stringify(r) + JSON.stringify(rows[0]!.payload);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('boom');
  });

  it('stores a FundingError code, not its message', async () => {
    const a = await make({ ageMin: 1 });
    vendor.script = () => {
      throw new FundingError('DECLINED', 'secret text');
    };
    const r = await recon().run(NOW);
    expect(r.errors).toEqual([{ transferId: a.id, error: 'DECLINED' }]);
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('adds an entry when our side\'s re-read throws', async () => {
    const a = await make({ ageMin: 1 });
    await make({ ageMin: 2 });
    const orig = db.query.bind(db) as (t: string, p?: readonly unknown[]) => Promise<unknown>;
    let thrown = false;
    const spy = vi.spyOn(db, 'query').mockImplementation(((t: string, p?: readonly unknown[]) => {
      if (!thrown && t.includes('ledger.journal j join')) {
        thrown = true;
        return Promise.reject(new Error('db down'));
      }
      return orig(t, p);
    }) as typeof db.query);
    let r;
    try {
      r = await recon().run(NOW);
    } finally {
      spy.mockRestore();
    }
    expect(r.errors).toEqual([{ transferId: a.id, error: 'ERROR' }]);
    expect((await cases('refund-recon:errors:US:2026-12-13'))[0]!.payload).toMatchObject({ count: 1 });
  });

  it('opens no errors case on a clean run, and flags a failed write', async () => {
    await make({ ageMin: 1 });
    expect((await recon().run(NOW)).errors).toEqual([]);
    expect(await cases('refund-recon:errors:%')).toHaveLength(0);
    await make({ ageMin: 2 });
    vendor.script = () => {
      throw new Error('x');
    };
    const orig = db.query.bind(db) as (t: string, p?: readonly unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, 'query').mockImplementation(((t: string, p?: readonly unknown[]) => (t.includes('insert into ops.case') ? Promise.reject(new Error('db down')) : orig(t, p))) as typeof db.query);
    let r;
    try {
      r = await recon().run(new Date(NOW.getTime() + 1000));
    } finally {
      spy.mockRestore();
    }
    expect(r).toMatchObject({ caseWriteFailed: true });
  });
});

describe('T-2132: a refund to be paid by hand is left out', () => {
  const mark = (id: string) => db.query(`insert into ops.workflow_marker (kind, subject_id, value) values ('closure_refund_by_hand', $1, 'test')`, [id]);

  it('a marked refund with no reference is neither read nor given a case, at any age; an unmarked one is as before', async () => {
    const unlinked = await make({ link: false, ageDays: 40 });
    await mark(unlinked.id);
    const other = await make({ link: false, ageDays: 40 });
    vendor.script = (id) => vendorRefund(id, { status: 'pending' });
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ inWindow: 1, breaks: { refund_unlinked: 1 } });
    expect(vendor.calls).toEqual([]);
    expect((await cases('refund-recon:%')).map((c) => c.payload['transferId'])).toEqual([other.id]);
  });

  it('a marked refund with a reference is read and compared as any other', async () => {
    const linked = await make({ ageDays: 40 });
    await mark(linked.id);
    const r = await recon().run(NOW);
    expect(vendor.calls).toEqual([linked.refundId]);
    expect(r).toMatchObject({ inWindow: 1, read: 1, breaks: { refund_unbooked: 1 } });
    expect((await breaks('refund_unbooked')).map((c) => c.payload['transferId'])).toEqual([linked.id]);
  });

  it('a refund marked after the run listed it opens no case', async () => {
    const marked = await make({ link: false, ageMin: 120 });
    const read = await make({ ageMin: 5 });
    vendor.script = async (id) => {
      await mark(marked.id);
      return vendorRefund(id, { status: 'pending' });
    };
    const r = await recon().run(NOW);
    expect(vendor.calls).toEqual([read.refundId]);
    expect(r).toMatchObject({ inWindow: 2, breaks: {}, caseWriteFailed: false });
    expect(await cases('refund-recon:%')).toHaveLength(0);
  });
});

describe('T-2133: a refund finance ended is a break while the provider may still pay it', () => {
  /** What two finance members leave: the journal they posted says `byHand`, and the refund has ended. */
  async function ended(how: 'paid' | 'not_paid'): Promise<Made> {
    const m = await make({ state: how === 'paid' ? 'settled' : 'failed', ageDays: 1 });
    await app.services.ledger.post({
      idempotencyKey: how === 'paid' ? settleKey(m.key) : `${m.key}:hold:reversal`, kind: how === 'paid' ? 'refund' : 'reversal', transferId: m.id, effectiveAt: NOW, metadata: { byHand: true },
      postings: [
        { accountId: await app.services.accounts.memberAccount(m.party, 'wallet', 'USD'), currency: 'USD', amountMinor: 1000n },
        { accountId: await app.services.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: -1000n },
      ],
    });
    return m;
  }

  it.each([['paid', 'succeeded'], ['paid', 'pending'], ['not_paid', 'succeeded'], ['not_paid', 'pending']] as const)('ended as %s, the provider says %s: one high case, whatever the amounts match', async (how, status) => {
    const m = await ended(how);
    vendor.script = (id) => vendorRefund(id, { status });
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ read: 1, breaks: { refund_ended_by_hand: 1 } });
    expect(await cases('refund-recon:%')).toEqual([{ kind: 'recon_break', severity: 'high', payload: { reason: 'refund_ended_by_hand', transferId: m.id, refundId: m.refundId, provider: 'crowded', day: '2026-12-13', vendorStatus: status, amount: { minor: '1000', currency: 'USD' } } }]);
  });

  it.each(['paid', 'not_paid'] as const)('ended as %s, the provider says failed: no case', async (how) => {
    await ended(how);
    vendor.script = (id) => vendorRefund(id, { status: 'failed' });
    expect(await recon().run(NOW)).toMatchObject({ read: 1, breaks: {} });
    expect(await cases('refund-recon:%')).toHaveLength(0);
  });
});
