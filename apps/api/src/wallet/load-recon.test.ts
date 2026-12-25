// TST-LED-004, TST-WAL-003 (T-1470, T-1472): the nightly hosted-load reconciliation run. No vendor is called: the port is `ReconVendor`, a scripted
// FundingPort; `sleep` is a recording stub, so nothing waits. Over PGlite with the real schema and a real LoadService and TransferService.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FundingError, type AdvanceableClock, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { holdKey, settleKey } from '../transfers/journal-keys.ts';
import { closedKey } from './load-closed.ts';
import { HostedLoadRecon, hostedReconCovers, RECON_READ_GAP_MS, RECON_STUCK_AFTER_MS, type HostedLoadReconReport, type ReconSnapshot } from './load-recon.ts';
import { LoadService } from './loads.ts';

const NOW = new Date('2026-12-13T05:00:00Z');
const DAY = 86_400_000;
let db: TestDatabase;
let app: App;
let loads: LoadService;
let seq = 0;

const vendorLoad = (loadId: string): VendorLoad => ({ loadId, method: 'hosted', amount: money(10_000n, 'USD'), status: 'succeeded' });
type Script = (loadId: string, call: number) => VendorLoad | Promise<VendorLoad>;
const unavailable = (): FundingError => new FundingError('PROVIDER_UNAVAILABLE', 'down');
const marker = (): FundingError => new FundingError('PROVIDER_UNAVAILABLE', 'unreadable answer', { unreadable: true });

/** The scripted port: one answer (or throw) per load id and call number, and a log of the ids asked. */
class ReconVendor {
  readonly calls: string[] = [];
  script: Script = (id) => vendorLoad(id);
  get port(): FundingPort {
    return { getLoad: async (id: string) => { const n = this.calls.filter((c) => c === id).length + 1; this.calls.push(id); return this.script(id, n); } } as unknown as FundingPort;
  }
}

let vendor: ReconVendor;
let sleeps: number[];
const recon = (over: { provider?: string; market?: 'US' | 'IL'; maxReads?: number; clock?: () => Date } = {}): HostedLoadRecon =>
  new HostedLoadRecon({ db, loads, transfers: app.services.transfers, port: () => vendor.port, provider: over.provider ?? 'crowded', market: over.market ?? 'US', clock: over.clock ?? (() => NOW), sleep: async (ms) => void sleeps.push(ms), ...(over.maxReads ? { limits: { maxReads: over.maxReads } } : {}) });

interface Made { id: string; loadId: string }
/** A linked hosted load: the transfer, its vendor link, its state and `updated_at` set directly (a seed, not a path the code takes). */
async function make(f: { state?: string; ageDays?: number; ageMin?: number; market?: string; kind?: 'load' | 'p2p'; provider?: string; link?: boolean; code?: string } = {}): Promise<Made> {
  seq += 1;
  const key = `recon-load-${seq}-${uuidv7(NOW)}`;
  const t = await app.services.transfers.create({ idempotencyKey: key, kind: f.kind ?? 'load', fromPartyId: uuidv7(NOW), toPartyId: uuidv7(NOW), amount: money(10_000n, 'USD') }, NOW);
  const at = new Date(NOW.getTime() - (f.ageDays ?? 0) * DAY - (f.ageMin ?? 0) * 60_000);
  await db.query(`update ops.transfer set state = $2, market = $3, updated_at = $4, failure_code = $5 where id = $1`, [t.id, f.state ?? 'submitted', f.market ?? 'US', at, f.code ?? null]);
  const loadId = `ld_${seq}`;
  if (f.link !== false) await linkRef(db, { entityType: 'transfer', entityId: t.id, provider: f.provider ?? 'crowded', externalId: loadId });
  return { id: t.id, loadId };
}

const cases = async (like: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select kind, severity, payload from ops.case where dedupe_key like $1 order by dedupe_key`, [like])).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
  const s = app.services;
  loads = new LoadService({ db, port: host.simulators.funding, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: 'crowded' });
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  // Earlier tests' loads leave the window, and their cases go.
  await db.query(`update ops.transfer set state = 'failed', failure_code = 'SEED', updated_at = '2000-01-01T00:00:00Z'`);
  await db.query(`delete from ops.case`);
  vendor = new ReconVendor();
  sleeps = [];
});

describe('H1: the gate, the window and the day guard', () => {
  it('answers not_crowded on another binding and reads nothing', async () => {
    await make();
    const r = await recon({ provider: 'simulator' }).run(NOW);
    expect(r).toMatchObject({ skipped: 'not_crowded', read: 0 });
    expect(vendor.calls).toEqual([]);
  });

  it('reads the linked, in-window loads of its market only; a second run that day reads nothing unless forced', async () => {
    // T-1472: pending_hold, not submitted: a submitted load read succeeded for 40 days is now a paid_not_booked break.
    // T-1477: not terminal is read at any age (130 days, outside the 120-day window); settled is read at 31 and 119 days, not at 121.
    const a = await make({ state: 'pending_hold', ageDays: 130 });
    const mid = await make({ state: 'settled', ageDays: 31 });
    const b = await make({ state: 'settled', ageDays: 119 });
    await make({ state: 'settled', ageDays: 121 });
    await make({ provider: 'stripe' });
    await make({ kind: 'p2p' });
    await make({ link: false });
    await make({ market: 'IL' });
    await make({ state: 'failed', code: 'MEMBER_CLOSED', ageDays: 1 });
    const noCode = await make({ state: 'failed', ageDays: 1 });
    await db.query(`update ops.transfer set failure_code = null where id = $1`, [noCode.id]);
    const r = recon();
    const first = await r.run(NOW);
    expect(vendor.calls).toEqual([a.loadId, noCode.loadId, mid.loadId, b.loadId]);
    expect(first).toMatchObject({ inWindow: 4, read: 4, notRead: 0, clean: 4, deadline: false });
    expect(await cases('hosted-load-recon:capped:%')).toHaveLength(0);
    expect(await r.run(NOW)).toMatchObject({ skipped: 'already_ran' });
    expect(vendor.calls).toHaveLength(4);
    await r.run(NOW, { force: true });
    expect(vendor.calls).toHaveLength(8);
    // The test clock stays at NOW: a run a day later has a clock behind its start, which never stops it.
    await r.run(new Date(NOW.getTime() + DAY));
    expect(vendor.calls).toHaveLength(12);
  });
});

describe('H2: the budget and the pace', () => {
  it('reads the first maxReads, not-terminal first, counts the rest and opens one recon_capped case', async () => {
    const open = await make({ state: 'pending_hold', ageDays: 3 });
    const newest = await make({ state: 'settled', ageMin: 1 });
    const next = await make({ state: 'settled', ageMin: 2 });
    await make({ state: 'settled', ageMin: 3 });
    const r = await recon({ maxReads: 3 }).run(NOW);
    expect(vendor.calls).toEqual([open.loadId, newest.loadId, next.loadId]);
    expect(r).toMatchObject({ inWindow: 4, read: 3, notRead: 1, breaks: { recon_capped: 1 } });
    expect(sleeps).toEqual([RECON_READ_GAP_MS, RECON_READ_GAP_MS]);
    const rows = await cases('hosted-load-recon:capped:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'medium', payload: { reason: 'recon_capped', market: 'US', day: '2026-12-13', limit: 3, notRead: 1, cause: 'cap' } });
    // A second instance (past the in-process guard) opens no second case.
    expect((await recon({ maxReads: 3 }).run(NOW)).breaks).toEqual({});
    expect(await cases('hosted-load-recon:capped:%')).toHaveLength(1);
  });
});

describe('H3: the two stops', () => {
  const many = async (n: number): Promise<Made[]> => {
    const out: Made[] = [];
    for (let i = 0; i < n; i++) out.push(await make({ ageMin: i }));
    return out;
  };

  it('retries an unavailable load with 1 s then 2 s, then compares it', async () => {
    await make();
    vendor.script = (id, n) => {
      if (n < 3) throw unavailable();
      return vendorLoad(id);
    };
    const r = await recon().run(NOW);
    expect(vendor.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(r).toMatchObject({ read: 1, clean: 1, unavailable: 0 });
  });

  it('stops after 5 loads unavailable in a row with one provider_outage case, and resolves', async () => {
    await many(8);
    vendor.script = () => {
      throw unavailable();
    };
    const r = await recon().run(NOW);
    expect(vendor.calls).toHaveLength(15);
    expect(r).toMatchObject({ outage: true, unavailable: 5, notRead: 3, breaks: { provider_outage: 1 } });
    const rows = await cases('hosted-load-recon:outage:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ provider: 'crowded', reason: 'provider_outage', market: 'US', day: '2026-12-13', unavailable: 5 });
    const capped = await cases('hosted-load-recon:capped:US:2026-12-13');
    expect(capped).toHaveLength(1);
    expect(capped[0]!.payload).toMatchObject({ reason: 'recon_capped', notRead: 3, cause: 'outage' });
  });

  it('an unreadable answer resets the outage streak', async () => {
    const loads9 = await many(9);
    vendor.script = (id) => {
      if (id === loads9[4]!.loadId) throw marker();
      throw unavailable();
    };
    const r = await recon().run(NOW);
    expect(r).toMatchObject({ outage: false, unavailable: 8, unreadable: 1 });
  });

  it('stops after 10 loads that gave no answer with one run_errors case carrying counts only, and resolves', async () => {
    await many(12);
    vendor.script = () => {
      throw new Error('boom with a secret detail');
    };
    const r = await recon().run(NOW);
    expect(vendor.calls).toHaveLength(10);
    expect(r).toMatchObject({ stopped: true, outage: false, notRead: 2, breaks: { run_errors: 1 } });
    expect(r.errors).toHaveLength(10);
    const rows = await cases('hosted-load-recon:errors:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ provider: 'crowded', reason: 'run_errors', market: 'US', day: '2026-12-13', count: 10, stopped: true });
    const capped = await cases('hosted-load-recon:capped:US:2026-12-13');
    expect(capped).toHaveLength(1);
    expect(capped[0]!.payload).toMatchObject({ reason: 'recon_capped', notRead: 2, cause: 'error_stop' });
  });

  it('compares UNKNOWN_LOAD as read.kind unknown, after one call, and it counts toward neither stop', async () => {
    const [a] = await many(1);
    vendor.script = () => {
      throw new FundingError('UNKNOWN_LOAD', 'no such load');
    };
    const r = recon();
    const spy = vi.spyOn(r as unknown as { compare: (s: ReconSnapshot) => Promise<number> }, 'compare');
    const report = await r.run(NOW);
    expect(vendor.calls).toEqual([a!.loadId]);
    expect(spy).toHaveBeenCalledTimes(1);
    const snap = spy.mock.calls[0]![0];
    expect(snap.read).toEqual({ kind: 'unknown' });
    expect(snap.transfer.id).toBe(a!.id);
    expect(report).toMatchObject({ read: 1, unavailable: 0, stopped: false, outage: false });
  });

  it('a failed re-read of our side counts toward the error stop', async () => {
    await many(12);
    const orig = db.query.bind(db) as (t: string, p?: readonly unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, 'query').mockImplementation(((t: string, p?: readonly unknown[]) => (t.includes('ledger.journal') ? Promise.reject(new Error('db down')) : orig(t, p))) as typeof db.query);
    let r: HostedLoadReconReport;
    try {
      r = await recon().run(NOW);
    } finally {
      spy.mockRestore();
    }
    expect(vendor.calls).toHaveLength(10);
    expect(r).toMatchObject({ stopped: true, notRead: 2, breaks: { run_errors: 1 } });
  });

  it('a failing window query rejects the run', async () => {
    await make();
    const spy = vi.spyOn(db, 'query').mockRejectedValueOnce(new Error('db down'));
    try {
      await expect(recon().run(NOW)).rejects.toThrow('db down');
    } finally {
      spy.mockRestore();
    }
    expect(vendor.calls).toEqual([]);
  });
});

describe('H4: an unreadable load', () => {
  it('is not retried, opens one unreadable case with no amount, and a second day adds none', async () => {
    const a = await make();
    vendor.script = () => {
      throw marker();
    };
    const r = recon();
    const first = await r.run(NOW);
    expect(vendor.calls).toHaveLength(1);
    expect(first).toMatchObject({ unreadable: 1, breaks: { unreadable: 1 } });
    await r.run(new Date(NOW.getTime() + DAY));
    const rows = await cases('hosted-load-recon:unreadable:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.severity).toBe('medium');
    expect(rows[0]!.payload).toEqual({ provider: 'crowded', externalId: a.loadId, reason: 'unreadable', transferId: a.id, state: 'submitted' });
    expect(rows[0]!.payload).not.toHaveProperty('amount');
  });

  it('treats a read whose livePaymentIds cannot be parsed the same way', async () => {
    await make();
    vendor.script = (id) => ({ ...vendorLoad(id), metadata: { livePaymentIds: 'a,bad id' } });
    const r = await recon().run(NOW);
    expect(vendor.calls).toHaveLength(1);
    expect(r).toMatchObject({ unreadable: 1, read: 0, breaks: { unreadable: 1 } });
  });
});

describe('H5: nothing throws at the end', () => {
  it('a failing run_errors write sets caseWriteFailed and the run still resolves', async () => {
    await make();
    vendor.script = () => {
      throw new Error('boom');
    };
    const orig = db.query.bind(db) as (t: string, p?: readonly unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, 'query').mockImplementation(((t: string, p?: readonly unknown[]) => (t.includes('insert into ops.case') && JSON.stringify(p).includes(':errors:') ? Promise.reject(new Error('insert failed')) : orig(t, p))) as typeof db.query);
    let r: HostedLoadReconReport;
    try {
      r = await recon().run(NOW);
    } finally {
      spy.mockRestore();
    }
    expect(r).toMatchObject({ caseWriteFailed: true, errors: [{ error: 'boom' }] });
  });
});

describe('H6: our side is read after the vendor answers', () => {
  it('hands compare the transfer settled and its settle journal when a settle raced the read', async () => {
    const m = await make();
    const member = uuidv7(NOW);
    await db.query(`update ops.transfer set to_party_id = $2, from_party_id = $2 where id = $1`, [m.id, member]);
    vendor.script = async (id) => {
      const t = (await app.services.transfers.get(m.id))!;
      await loads.settle(t, vendorLoad(id), t.idempotencyKey, NOW);
      return vendorLoad(id);
    };
    const r = recon();
    const spy = vi.spyOn(r as unknown as { compare: (s: ReconSnapshot) => Promise<number> }, 'compare');
    await r.run(NOW);
    expect(spy).toHaveBeenCalledTimes(1);
    const snap = spy.mock.calls[0]![0];
    expect(snap.transfer.state).toBe('settled');
    expect(snap.journals.has(settleKey(snap.transfer.idempotencyKey))).toBe(true);
  });
});

// ---- T-1472: the money classes ----
const jcount = async (transferId: string): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where transfer_id = $1`, [transferId])).rows[0]!.n;
const available = async (partyId: string): Promise<bigint> => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'USD')?.available.minor ?? 0n;
const stateOf = async (id: string): Promise<string> => (await db.query<{ state: string }>(`select state from ops.transfer where id = $1`, [id])).rows[0]!.state;
const reads = (over: Partial<VendorLoad> & { ids?: string[] }) => (id: string): VendorLoad => {
  const { ids, ...rest } = over;
  return { ...vendorLoad(id), ...(ids ? { metadata: { livePaymentIds: ids.join(',') } } : {}), ...rest };
};
const breaks = (reason: string) => cases(`hosted-load-recon:${reason}:%`);

/** A load settled through the real `loads.settle` (a settle journal and a credit), then aged. */
async function settledLoad(ageDays = 1): Promise<Made & { member: string }> {
  const m = await make();
  const member = uuidv7(NOW);
  await db.query(`update ops.transfer set to_party_id = $2, from_party_id = $2 where id = $1`, [m.id, member]);
  const t = (await app.services.transfers.get(m.id))!;
  await loads.settle(t, vendorLoad(m.loadId), t.idempotencyKey, NOW);
  await db.query(`update ops.transfer set updated_at = $2 where id = $1`, [m.id, new Date(NOW.getTime() - ageDays * DAY)]);
  return { ...m, member };
}

describe('H7: paid_twice on a settled load with no event', () => {
  it('opens one case with both ids, posts nothing, and stays one through reruns, a resolution and the same read', async () => {
    const m = await settledLoad();
    const before = await available(m.member);
    vendor.script = reads({ ids: ['pay_a', 'pay_b'] });
    const first = await recon().run(NOW);
    expect(first).toMatchObject({ paymentCases: 1, clean: 0 });
    const rows = await cases('load-paid-twice:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ transferId: m.id, paymentIds: ['pay_a', 'pay_b'] });
    expect(BigInt((rows[0]!.payload['amount'] as { minor: string }).minor)).toBe(10_000n);
    expect(await jcount(m.id)).toBe(1);
    expect(await available(m.member)).toBe(before);
    await recon().run(new Date(NOW.getTime() + DAY));
    expect(await cases('load-paid-twice:%')).toHaveLength(1);
    await db.query(`update ops.case set status = 'resolved' where dedupe_key like 'load-paid-twice:%'`);
    await recon().run(new Date(NOW.getTime() + 2 * DAY));
    expect((await db.query<{ status: string }>(`select status from ops.case where dedupe_key like 'load-paid-twice:%'`)).rows).toEqual([{ status: 'resolved' }]);
    const resolved = await recon().run(new Date(NOW.getTime() + 2 * DAY), { force: true });
    expect(resolved).toMatchObject({ paymentCases: 0, clean: 1 });
    vendor.script = reads({ ids: ['pay_a', 'pay_b', 'pay_c'] });
    await recon().run(new Date(NOW.getTime() + 3 * DAY));
    expect((await db.query<{ status: string; ids: string[] }>(`select status, payload->'paymentIds' as ids from ops.case where dedupe_key like 'load-paid-twice:%'`)).rows).toEqual([{ status: 'open', ids: ['pay_a', 'pay_b', 'pay_c'] }]);
  });
});

describe('H8: paid_after_expiry past the 7-day watch', () => {
  it('opens one case for a PAGE_EXPIRED load failed 10 days ago and read succeeded; no journal, still failed', async () => {
    const m = await make({ state: 'failed', code: 'PAGE_EXPIRED', ageDays: 10 });
    vendor.script = reads({ ids: ['pay_a'] });
    expect(await recon().run(NOW)).toMatchObject({ paymentCases: 1 });
    const rows = await cases('load-paid-after-expiry:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ transferId: m.id, vendorStatus: 'succeeded' });
    expect(await jcount(m.id)).toBe(0);
    expect(await stateOf(m.id)).toBe('failed');
  });
});

describe('H9: paid_not_booked', () => {
  it('opens one high break at 60 minutes, none at 59, for succeeded and for on_hold', async () => {
    const early = await make({ ageMin: 59 });
    await recon().run(NOW);
    expect(await breaks('paid_not_booked')).toEqual([]);
    await db.query(`update ops.transfer set updated_at = $2 where id = $1`, [early.id, new Date(NOW.getTime() - 60 * 60_000)]);
    const r = await recon().run(NOW, { force: true });
    expect(r.breaks).toMatchObject({ paid_not_booked: 1 });
    let rows = await breaks('paid_not_booked');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'high' });
    expect(rows[0]!.payload).toMatchObject({ provider: 'crowded', externalId: early.loadId, transferId: early.id, state: 'submitted', vendorStatus: 'succeeded', amount: { minor: '10000', currency: 'USD' } });
    await recon().run(NOW, { force: true });
    expect(await breaks('paid_not_booked')).toHaveLength(1);
    const held = await make({ ageMin: 120 });
    vendor.script = reads({ status: 'on_hold' });
    await recon().run(NOW, { force: true });
    rows = await breaks('paid_not_booked');
    expect(rows.map((x) => x.payload['transferId']).sort()).toEqual([early.id, held.id].sort());
  });

  it('counts an unreversed hold as booked, and a reversed hold as not', async () => {
    const m = await make({ ageMin: 120 });
    const member = uuidv7(NOW);
    await db.query(`update ops.transfer set to_party_id = $2, from_party_id = $2 where id = $1`, [m.id, member]);
    const t = (await app.services.transfers.get(m.id))!;
    await loads.hold(t, '2026-12-20T00:00:00Z', NOW);
    await db.query(`update ops.transfer set state = 'submitted', updated_at = $2 where id = $1`, [m.id, new Date(NOW.getTime() - 2 * 3_600_000)]);
    const hold = (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [holdKey(t.idempotencyKey)])).rows[0]!;
    await recon().run(NOW);
    expect(await breaks('paid_not_booked')).toEqual([]);
    await app.services.ledger.reverse(hold.id, `${holdKey(t.idempotencyKey)}:reversal`);
    await recon().run(NOW, { force: true });
    expect((await breaks('paid_not_booked')).map((x) => x.payload['transferId'])).toEqual([m.id]);
  });

  it('counts an unreversed :closed as booked, and a reversed one as not', async () => {
    const closed = await make();
    const member = uuidv7(NOW);
    await db.query(`update ops.transfer set to_party_id = $2, from_party_id = $2 where id = $1`, [closed.id, member]);
    await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [member, Buffer.from(uuidv7(NOW).padEnd(32, '0')), Buffer.from('sealed-phone-0001'), NOW]);
    const t = (await app.services.transfers.get(closed.id))!;
    await loads.hold(t, '2026-12-20T00:00:00Z', NOW);
    expect(await stateOf(closed.id)).toBe('submitted');
    const journal = (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [closedKey(t.idempotencyKey)])).rows[0]!;
    await db.query(`update ops.transfer set updated_at = $2 where id = $1`, [closed.id, new Date(NOW.getTime() - 2 * 3_600_000)]);
    const heldLoad = await settledLoad();
    await db.query(`update ops.transfer set state = 'submitted' where id = $1`, [heldLoad.id]);
    vendor.script = reads({ status: 'on_hold' });
    await recon().run(NOW);
    expect(await breaks('paid_not_booked')).toEqual([]);
    await app.services.ledger.reverse(journal.id, `${closedKey(t.idempotencyKey)}:reversal`);
    await recon().run(NOW, { force: true });
    const rows = await breaks('paid_not_booked');
    expect(rows.map((x) => x.payload['transferId'])).toEqual([closed.id]);
  });
});

describe('a settle journal counts as booked only while it stands (T-2159, TST-LED-004, TST-LED-001)', () => {
  /** What a staff correction posts: the reversal of the settle journal under a key of its own. */
  const correct = async (id: string) => {
    const key = (await app.services.transfers.get(id))!.idempotencyKey;
    const j = (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!;
    await app.services.ledger.reverse(j.id, `ledger-correction-${key}`);
  };
  const found = async (reason: string) => (await breaks(reason)).map((x) => x.payload['transferId']);

  it.each(['settled', 'submitted'] as const)('a %s load, its settle reversed: paid at the provider is paid_not_booked, unpaid is nothing, and neither is booked_not_paid', async (state) => {
    const paid = await settledLoad();
    const unpaid = await settledLoad();
    for (const m of [paid, unpaid]) {
      await db.query(`update ops.transfer set state = $2 where id = $1`, [m.id, state]);
      await correct(m.id);
    }
    vendor.script = (id) => (id === unpaid.loadId ? { ...vendorLoad(id), status: 'failed', failureCode: 'REFUNDED' } : vendorLoad(id));
    await recon().run(NOW);
    expect(await found('paid_not_booked')).toEqual([paid.id]);
    expect(await found('booked_not_paid')).toEqual([]);
    // Only a load that has not ended is also a payment on a load that will fail: a settled one did not fail.
    expect((await kindRows('load_paid_after_failure')).map((x) => x.payload['transferId'])).toEqual(state === 'submitted' ? [paid.id] : []);
  });
});

describe('H10: booked_not_paid', () => {
  it('opens one break for a settled load read failed REFUNDED, reverses nothing, and stays quiet once resolved', async () => {
    const m = await settledLoad();
    const before = await available(m.member);
    vendor.script = reads({ status: 'failed', failureCode: 'REFUNDED' });
    await recon().run(NOW);
    const rows = await breaks('booked_not_paid');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'high', payload: { transferId: m.id, state: 'settled', vendorStatus: 'failed', vendorFailureCode: 'REFUNDED', amount: { minor: '10000', currency: 'USD' } } });
    expect(await stateOf(m.id)).toBe('settled');
    expect(await jcount(m.id)).toBe(1);
    expect(await available(m.member)).toBe(before);
    await db.query(`update ops.case set status = 'resolved' where dedupe_key like 'hosted-load-recon:booked_not_paid:%'`);
    await recon().run(new Date(NOW.getTime() + DAY));
    expect((await db.query<{ status: string }>(`select status from ops.case where dedupe_key like 'hosted-load-recon:booked_not_paid:%'`)).rows).toEqual([{ status: 'resolved' }]);
  });

  it('raises none when load_returned_after_release exists, for a pending_hold load read failed or processing, or a settled load read succeeded', async () => {
    const told = await settledLoad();
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_returned_after_release', $2, 'high', 'resolved', '{}', $3)`, [uuidv7(NOW), `load-returned:${told.id}`, NOW]);
    await make({ state: 'pending_hold', ageDays: 1 });
    const slow = await make({ state: 'pending_hold', ageDays: 1 });
    vendor.script = (id) => ({ ...vendorLoad(id), status: id === slow.loadId ? 'processing' : 'failed' });
    await recon().run(NOW);
    expect(await breaks('booked_not_paid')).toEqual([]);
    expect((await db.query<{ status: string }>(`select status from ops.case where kind = 'load_returned_after_release'`)).rows).toEqual([{ status: 'resolved' }]);
    await db.query(`delete from ops.case`);
    vendor.script = reads({});
    await recon().run(NOW, { force: true });
    expect(await breaks('booked_not_paid')).toEqual([]);
  });
});

describe('H11: unknown_at_vendor', () => {
  it('opens one break with no vendorStatus or paymentIds after one call', async () => {
    const m = await settledLoad();
    vendor.script = () => {
      throw new FundingError('UNKNOWN_LOAD', 'no such load');
    };
    await recon().run(NOW);
    expect(vendor.calls).toEqual([m.loadId]);
    const rows = await breaks('unknown_at_vendor');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'high', payload: { transferId: m.id, externalId: m.loadId } });
    expect(rows[0]!.payload).not.toHaveProperty('vendorStatus');
    expect(rows[0]!.payload).not.toHaveProperty('paymentIds');
  });
});

describe('H12: the fresh re-read reaches the classes', () => {
  it('raises no paid_not_booked when a webhook settled the load before the read answered succeeded', async () => {
    const m = await make({ ageMin: 120 });
    const member = uuidv7(NOW);
    await db.query(`update ops.transfer set to_party_id = $2, from_party_id = $2 where id = $1`, [m.id, member]);
    vendor.script = async (id) => {
      const t = (await app.services.transfers.get(m.id))!;
      await loads.settle(t, vendorLoad(id), t.idempotencyKey, NOW);
      return vendorLoad(id);
    };
    expect(await recon().run(NOW)).toMatchObject({ clean: 1 });
    expect(await breaks('paid_not_booked')).toEqual([]);
  });
});

// ---- T-1473: the last classes ----
const kindRows = async (kind: string) => (await db.query<{ status: string; severity: string; payload: Record<string, unknown> }>(`select status, severity, payload from ops.case where kind = $1 order by dedupe_key`, [kind])).rows;

describe('H13: amount_mismatch', () => {
  it('opens one break with provider and recorded (no amount key) and skips the payment classes', async () => {
    const m = await settledLoad();
    vendor.script = reads({ amount: money(9_000n, 'USD'), ids: ['x:1:a', 'x:1:b'] });
    await recon().run(NOW);
    const rows = await breaks('amount_mismatch');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'high', payload: { reason: 'amount_mismatch', transferId: m.id, externalId: m.loadId, state: 'settled', vendorStatus: 'succeeded' } });
    expect(BigInt((rows[0]!.payload['provider'] as { minor: string }).minor)).toBe(9_000n);
    expect(BigInt((rows[0]!.payload['recorded'] as { minor: string }).minor)).toBe(10_000n);
    expect(rows[0]!.payload).not.toHaveProperty('amount');
    expect(await kindRows('load_paid_twice')).toEqual([]);
    await recon().run(NOW, { force: true });
    expect(await breaks('amount_mismatch')).toHaveLength(1);
    expect(await stateOf(m.id)).toBe('settled');
  });

  it('also opens for a currency difference', async () => {
    await settledLoad();
    vendor.script = reads({ amount: money(10_000n, 'ILS') });
    await recon().run(NOW);
    expect(await breaks('amount_mismatch')).toHaveLength(1);
  });
});

describe('H14: vendor_stuck', () => {
  it('opens one medium break for a submitted load read processing at 10 days, none a millisecond before', async () => {
    const m = await make();
    await db.query(`update ops.transfer set created_at = $2 where id = $1`, [m.id, new Date(NOW.getTime() - RECON_STUCK_AFTER_MS + 1)]);
    vendor.script = reads({ status: 'processing' });
    await recon().run(NOW);
    expect(await breaks('vendor_stuck')).toEqual([]);
    await db.query(`update ops.transfer set created_at = $2 where id = $1`, [m.id, new Date(NOW.getTime() - RECON_STUCK_AFTER_MS)]);
    await recon().run(NOW, { force: true });
    const rows = await breaks('vendor_stuck');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: 'medium', payload: { transferId: m.id, vendorStatus: 'processing', amount: { minor: '10000', currency: 'USD' } } });
    expect(await stateOf(m.id)).toBe('submitted');
  });
});

describe('H15: load_paid_after_failure', () => {
  it('opens one case for a payment on a failed load, stays resolved on the same read, reopens on a new id, and posts nothing', async () => {
    const m = await make({ state: 'failed', code: 'VENDOR_FAILED' });
    vendor.script = reads({ ids: ['x:1:a'] });
    await recon().run(NOW);
    let rows = await kindRows('load_paid_after_failure');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', severity: 'high', payload: { failureCode: 'VENDOR_FAILED', transferId: m.id, paymentIds: ['x:1:a'] } });
    await db.query(`update ops.case set status = 'resolved' where kind = 'load_paid_after_failure'`);
    await recon().run(NOW, { force: true });
    expect((await kindRows('load_paid_after_failure'))[0]!.status).toBe('resolved');
    vendor.script = reads({ ids: ['x:1:a', 'x:1:b'] });
    await recon().run(NOW, { force: true });
    rows = await kindRows('load_paid_after_failure');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'open', payload: { paymentIds: ['x:1:a', 'x:1:b'] } });
    expect(await jcount(m.id)).toBe(0);
    expect(await stateOf(m.id)).toBe('failed');
  });

  it('never opens for PAGE_EXPIRED, and the window excludes MEMBER_CLOSED; cancelled and reversed loads do', async () => {
    await make({ state: 'failed', code: 'PAGE_EXPIRED' });
    await make({ state: 'failed', code: 'MEMBER_CLOSED' });
    vendor.script = reads({ ids: ['x:1:a'] });
    await recon().run(NOW);
    expect(await kindRows('load_paid_after_failure')).toEqual([]);
    await make({ state: 'cancelled' });
    await make({ state: 'reversed' });
    await recon().run(NOW, { force: true });
    expect(await kindRows('load_paid_after_failure')).toHaveLength(2);
  });

  it('opens none for a failed load with no live payment', async () => {
    await make({ state: 'failed', code: 'VENDOR_FAILED' });
    vendor.script = reads({ status: 'failed' });
    await recon().run(NOW);
    expect(await kindRows('load_paid_after_failure')).toEqual([]);
  });
});

describe('H16: the 120-day window reaches expiry watches and ACH returns', () => {
  it('reads a PAGE_EXPIRED load failed 60 days ago (paid after expiry) and not one failed 121 days ago', async () => {
    const m = await make({ state: 'failed', code: 'PAGE_EXPIRED', ageDays: 60 });
    const old = await make({ state: 'failed', code: 'PAGE_EXPIRED', ageDays: 121 });
    vendor.script = reads({ ids: ['pay_a'] });
    expect(await recon().run(NOW)).toMatchObject({ inWindow: 1, read: 1, paymentCases: 1 });
    expect(vendor.calls).toEqual([m.loadId]);
    const rows = await cases('load-paid-after-expiry:%');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ transferId: m.id, vendorStatus: 'succeeded' });
    expect(await jcount(m.id)).toBe(0);
    expect(await stateOf(m.id)).toBe('failed');
    expect(await jcount(old.id)).toBe(0);
  });

  it('an ACH return at day 60 on a settled load opens one booked_not_paid break and changes nothing', async () => {
    const m = await settledLoad(60);
    vendor.script = reads({ status: 'failed', failureCode: 'REFUNDED' });
    await recon().run(NOW);
    const rows = await breaks('booked_not_paid');
    expect(rows).toHaveLength(1);
    expect(BigInt((rows[0]!.payload.amount as { minor: string }).minor)).toBe(10_000n);
    expect(await stateOf(m.id)).toBe('settled');
  });
});

describe('H17: the 05:45 IL stop', () => {
  const MIN = 60_000;
  const il = (hhmm: string): Date => new Date(Date.parse(`2026-12-13T${hhmm}:00Z`) - 2 * 3_600_000); // Israel is UTC+2 in December
  /** A clock the scripted vendor moves on by `step` minutes per call. */
  const ticking = (start: Date, step: number) => {
    let at = start.getTime();
    const seen: string[] = [];
    vendor.script = (id) => {
      at += step * MIN;
      return vendorLoad(id);
    };
    return { clock: (): Date => { const d = new Date(at); seen.push(d.toISOString()); return d; }, seen };
  };
  const five = async (): Promise<Made[]> => {
    const out: Made[] = [];
    for (let i = 0; i < 5; i++) out.push(await make({ state: 'pending_hold', ageMin: i }));
    return out;
  };

  it('stops before the fifth read at 05:50, cases the unread load as capped with cause deadline and drops the cover', async () => {
    const made = await five();
    // The fifth, unread load stands for any load of the market: its cover is what the capped case drops.
    const sixth = made[4]!;
    const settled = await settledLoad(2);
    expect(await hostedReconCovers(db, 'crowded', sixth.loadId, il('03:00'), ['US'])).toBe(true);
    expect(await hostedReconCovers(db, 'crowded', settled.loadId, il('03:00'), ['US'])).toBe(true);
    const t = ticking(il('04:30'), 20);
    const r = await recon({ clock: t.clock }).run(il('04:30'));
    expect(vendor.calls).toEqual(made.slice(0, 4).map((m) => m.loadId));
    expect(t.seen.slice(0, 5)).toEqual(['04:30', '04:50', '05:10', '05:30', '05:50'].map((h) => il(h).toISOString()));
    // The settled load is in the window too and is read after the pending ones, so two loads are left unread.
    expect(r).toMatchObject({ deadline: true, notRead: 2, read: 4 });
    const rows = await cases('hosted-load-recon:capped:US:2026-12-13');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ reason: 'recon_capped', notRead: 2, cause: 'deadline' });
    const next = new Date(il('03:00').getTime() + DAY);
    expect(await hostedReconCovers(db, 'crowded', sixth.loadId, next, ['US'])).toBe(false);
    // Market-wide: the settled load, also in the window, loses the cover too.
    expect(await hostedReconCovers(db, 'crowded', settled.loadId, next, ['US'])).toBe(false);
  });

  it('a run started at 10:00 (a forced run) gets 75 minutes, then stops with cause deadline', async () => {
    const made = await five();
    const t = ticking(il('10:00'), 20);
    const r = await recon({ clock: t.clock }).run(il('10:00'), { force: true });
    expect(vendor.calls).toEqual(made.slice(0, 4).map((m) => m.loadId));
    expect(r).toMatchObject({ deadline: true, notRead: 1 });
    expect((await cases('hosted-load-recon:capped:US:2026-12-13'))[0]!.payload).toMatchObject({ cause: 'deadline', notRead: 1 });
  });

  it('a run whose clock never moves reads all five, no deadline and no capped case', async () => {
    await five();
    const r = await recon({ clock: () => il('04:30') }).run(il('04:30'));
    expect(r).toMatchObject({ deadline: false, read: 5, notRead: 0 });
    expect(await cases('hosted-load-recon:capped:%')).toHaveLength(0);
  });

  it('stops when the Israel day changes, and never when the clock is behind the start', async () => {
    await five();
    const rolled = ticking(il('04:30'), 24 * 60);
    expect(await recon({ clock: rolled.clock }).run(il('04:30'))).toMatchObject({ deadline: true, read: 1, notRead: 4 });
    vendor.calls.length = 0;
    const behind = await recon({ clock: () => new Date(il('04:30').getTime() - DAY) }).run(il('04:30'), { force: true });
    expect(behind).toMatchObject({ deadline: false, read: 5 });
  });
});
