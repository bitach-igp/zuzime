// TST-LED-004, TST-WAL-003 (T-1470): the nightly hosted-load reconciliation run. No vendor is called: the port is `ReconVendor`, a scripted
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
import { settleKey } from '../transfers/journal-keys.ts';
import { HostedLoadRecon, RECON_READ_GAP_MS, type HostedLoadReconReport, type ReconSnapshot } from './load-recon.ts';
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
const recon = (over: { provider?: string; market?: 'US' | 'IL'; maxReads?: number } = {}): HostedLoadRecon =>
  new HostedLoadRecon({ db, loads, transfers: app.services.transfers, port: () => vendor.port, provider: over.provider ?? 'crowded', market: over.market ?? 'US', clock: () => NOW, sleep: async (ms) => void sleeps.push(ms), ...(over.maxReads ? { limits: { maxReads: over.maxReads } } : {}) });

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
    const a = await make({ state: 'submitted', ageDays: 40 });
    const b = await make({ state: 'settled', ageDays: 29 });
    await make({ state: 'settled', ageDays: 31 });
    await make({ provider: 'stripe' });
    await make({ kind: 'p2p' });
    await make({ link: false });
    await make({ market: 'IL' });
    await make({ state: 'failed', code: 'MEMBER_CLOSED', ageDays: 1 });
    const noCode = await make({ state: 'failed', ageDays: 1 });
    await db.query(`update ops.transfer set failure_code = null where id = $1`, [noCode.id]);
    const r = recon();
    const first = await r.run(NOW);
    expect(vendor.calls).toEqual([a.loadId, noCode.loadId, b.loadId]);
    expect(first).toMatchObject({ inWindow: 3, read: 3, notRead: 0, clean: 3 });
    expect(await r.run(NOW)).toMatchObject({ skipped: 'already_ran' });
    expect(vendor.calls).toHaveLength(3);
    await r.run(NOW, { force: true });
    expect(vendor.calls).toHaveLength(6);
    await r.run(new Date(NOW.getTime() + DAY));
    expect(vendor.calls).toHaveLength(9);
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
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'medium', payload: { reason: 'recon_capped', market: 'US', day: '2026-12-13', limit: 3 } });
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
