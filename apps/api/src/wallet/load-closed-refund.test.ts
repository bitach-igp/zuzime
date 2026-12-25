// A refund of a closed member's load is followed to the end (T-1352, REQ-WAL-005). TST-WAL-005: `pendingClosedRefunds` selects the `closed-load:` refund
// transfers left `submitted` with a vendor ref (never the closure's), and `applyClosedRefund` settles (release journal, once) or fails (the
// refund-failed case, the money still in suspense) one of them, however often and however concurrently it runs. The sweep that drives them is
// tested in apps/worker/src/wallet/load-workflow.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { uuidv7 } from '@zuz/domain';
import { TransferService } from '../transfers/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { settleKey, type LoadInput, type LoadService } from './loads.ts';
import { applyClosedRefund, closedKey, closedRefundKey, markRefundRead, openUnconfirmedRefundCase, pendingClosedRefunds, REFUND_UNCONFIRMED_AFTER_MS } from './load-closed.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z');
const HOUR = 3_600_000;
let seq = 0;

async function register(phone: string): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
}

const count = async (sql: string, args: unknown[]) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const journals = (key: string) => count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key]);
const usd = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'USD')!;
const cases = async (kind: string) => (await db.query<{ status: string; severity: string; dedupe_key: string; payload: Record<string, unknown> }>(`select status, severity, dedupe_key, payload from ops.case where kind = $1 order by opened_at`, [kind])).rows;
/** The postings of a journal by account type, sorted: what each side of a booking is. */
const sides = async (key: string) => (await db.query<{ type: string; amount_minor: string }>(`select a.type::text, p.amount_minor::text from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where j.idempotency_key = $1 order by a.type::text`, [key])).rows;
/** What the transfers' journals leave in `suspense`: the amount still unbooked back. */
const suspenseNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');
const partnerNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'partner_settlement' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');

interface Pulled {
  transfer: Awaited<ReturnType<LoadService['begin']>>;
  key: string;
  vendorLoadId: string;
}

/** A load as `runLoad` leaves it when the vendor's answer has not been applied yet: pulled, linked, `submitted`. The vendor answer arrives later. */
async function pulled(svc: LoadService, partyId: string, o: { minor?: bigint; pm?: string; method?: 'card' | 'ach' } = {}): Promise<Pulled> {
  seq += 1;
  const key = `closed-load-${seq}-${partyId.slice(-6)}`;
  const input: LoadInput = { payerPartyId: partyId, memberPartyId: partyId, method: o.method ?? 'card', amount: money(o.minor ?? 5_000n, 'USD'), paymentMethodId: o.pm ?? 'pm_ok' };
  const begun = await svc.begin(input, key, NOW);
  const transfer = await svc.submit(begun, NOW);
  const vendor = await svc.pull(input, key);
  await svc.link(transfer, vendor);
  return { transfer, key, vendorLoadId: vendor.loadId };
}

const mainPii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), pii: mainPii, identity: new PostgresIdentityRepository(db, mainPii) }));
}, 60_000);
afterAll(async () => db.close());

/** A closed member's load refused with a refund the vendor answers `pending`: the refund transfer is `submitted` with its vendor ref. */
async function pendingRefund(phone: string, o: { minor?: bigint } = {}) {
  const partyId = await register(phone);
  const p = await pulled(app.services.loads, partyId, { pm: 'pm_slowrefund', ...(o.minor ? { minor: o.minor } : {}) });
  expect((await app.services.closure.close(partyId, NOW)).state).toBe('closed');
  await app.services.loads.applyVendorLoad(p.vendorLoadId, NOW);
  const rt = (await app.services.transfers.byKey(closedRefundKey(p.transfer.id)))!;
  expect(rt.state).toBe('submitted');
  const refundId = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).rows[0]!.external_id;
  const deps = { db, ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, provider: app.services.loads.closedRefundDeps.provider };
  return { partyId, ...p, rt, refundId, deps };
}
const later = (ms: number) => new Date(NOW.getTime() + ms);
const refundCases = async (loadId: string) => (await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${loadId}`);

describe('TST-WAL-005: a pending refund of a closed member\'s load is followed to the end', () => {
  it('pending, then succeeded: the refund transfer settles with the release journal once, suspense nets zero, the load stays failed MEMBER_CLOSED, no refund-failed case', async () => {
    const m = await pendingRefund('+12125550801');
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(-5_000n);
    // Still pending on the first read: nothing changes.
    const same = await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), later(11 * 60_000));
    expect(same.state).toBe('submitted');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(0);

    host.simulators.funding.settleRefund(m.refundId, 'succeeded');
    const at = later(12 * 60_000);
    const done = await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), at);
    expect(done).toMatchObject({ state: 'settled', journalId: expect.any(String) });
    expect(await sides(settleKey(closedRefundKey(m.transfer.id)))).toEqual([{ type: 'partner_settlement', amount_minor: '-5000' }, { type: 'suspense', amount_minor: '5000' }]);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id, m.rt.id)).toBe(0n);
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await refundCases(m.transfer.id)).toHaveLength(0);
    expect((await usd(m.partyId)).available.minor).toBe(0n);

    // A repeat (a second sweep, a rerun) finds it settled: no second journal, no second transition.
    const again = await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), at);
    expect(again.state).toBe('settled');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
    expect((await app.services.transfers.history(m.rt.id)).filter((e) => e.to === 'settled')).toHaveLength(1);
    expect((await pendingClosedRefunds(db, app.services.transfers, later(HOUR), 10 * 60_000, 50, m.deps.provider)).map((t) => t.id)).not.toContain(m.rt.id);
  });

  it('pending, then failed: the refund transfer fails with the vendor code, one refund-failed case, the amount stays in suspense, and it is not read again', async () => {
    const m = await pendingRefund('+12125550802', { minor: 7_000n });
    host.simulators.funding.settleRefund(m.refundId, 'failed');
    const vendor = await host.simulators.funding.getRefund(m.refundId);
    const failed = await applyClosedRefund(m.deps, m.rt, vendor, later(12 * 60_000));
    expect(failed).toMatchObject({ state: 'failed', failureCode: 'REFUND_REFUSED' });
    const cs = await refundCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'high', payload: { loadTransferId: m.transfer.id, refundTransferId: m.rt.id, failureCode: 'REFUND_REFUSED' } });
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(-7_000n);
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(0);
    expect((await pendingClosedRefunds(db, app.services.transfers, later(HOUR), 10 * 60_000, 50, m.deps.provider)).map((t) => t.id)).not.toContain(m.rt.id);
    // A replay with the same answer changes nothing.
    expect((await applyClosedRefund(m.deps, m.rt, vendor, later(13 * 60_000))).state).toBe('failed');
    expect(await refundCases(m.transfer.id)).toHaveLength(1);
    expect((await app.services.transfers.history(m.rt.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
  });

  it('two polls at once settle once: one journal, one transition, and a failed answer that loses the race changes nothing', async () => {
    const m = await pendingRefund('+12125550803');
    host.simulators.funding.settleRefund(m.refundId, 'succeeded');
    const ok = await host.simulators.funding.getRefund(m.refundId);
    const results = await Promise.all([applyClosedRefund(m.deps, m.rt, ok, later(12 * 60_000)), applyClosedRefund(m.deps, m.rt, ok, later(12 * 60_000))]);
    expect(results.map((r) => r.state)).toEqual(['settled', 'settled']);
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
    expect((await app.services.transfers.history(m.rt.id)).filter((e) => e.to === 'settled')).toHaveLength(1);
    // A contradicting `failed` answer after the settlement is refused by the lock: still settled, no case.
    const late = await applyClosedRefund(m.deps, m.rt, { ...ok, status: 'failed', failureCode: 'REFUND_REFUSED' }, later(13 * 60_000));
    expect(late.state).toBe('settled');
    expect(await refundCases(m.transfer.id)).toHaveLength(0);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
  });

  it('a crash after the release journal and before the settlement: the next poll finds the journal by its key and settles, once', async () => {
    const m = await pendingRefund('+12125550804');
    host.simulators.funding.settleRefund(m.refundId, 'succeeded');
    const ok = await host.simulators.funding.getRefund(m.refundId);
    const realApply = app.services.transfers.apply.bind(app.services.transfers);
    const apply = vi.spyOn(app.services.transfers, 'apply').mockRejectedValueOnce(new Error('crash before settle')).mockImplementation(realApply);
    await expect(applyClosedRefund(m.deps, m.rt, ok, later(12 * 60_000))).rejects.toThrow('crash before settle');
    apply.mockRestore();
    expect((await app.services.transfers.get(m.rt.id))!.state).toBe('submitted');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
    expect((await applyClosedRefund(m.deps, m.rt, ok, later(13 * 60_000))).state).toBe('settled');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
  });

  it('selection: the closed-load refund with a ref, older than the cutoff; never a closure refund, one without a ref, or one younger', async () => {
    const m = await pendingRefund('+12125550805');
    const ids = async (at: Date, olderThanMs = 10 * 60_000, limit = 50) => (await pendingClosedRefunds(db, app.services.transfers, at, olderThanMs, limit, m.deps.provider)).map((t) => t.id);
    expect(await ids(later(9 * 60_000))).not.toContain(m.rt.id);
    expect(await ids(later(10 * 60_000))).toContain(m.rt.id);
    expect(await ids(later(HOUR), 10 * 60_000, 1)).toHaveLength(1);
    // The closure's own refund: same kind, a `closure:` key, a vendor ref, `submitted`.
    const other = await register('+12125550806');
    const closure = await app.services.transfers.create({ idempotencyKey: `closure:${other}:1`, kind: 'refund', fromPartyId: other, amount: money(1_000n, 'USD') }, NOW);
    await app.services.transfers.apply(closure.id, 'submit', NOW);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('refund', $1, $2, $3)`, [closure.id, m.deps.provider, `re_closure_${other.slice(-6)}`]);
    // A closed-load refund whose vendor call never answered: no ref, the load's rerun owns it.
    const noRef = await app.services.transfers.create({ idempotencyKey: `closed-load:${other}`, kind: 'refund', fromPartyId: other, amount: money(1_000n, 'USD') }, NOW);
    await app.services.transfers.apply(noRef.id, 'submit', NOW);
    const picked = await ids(later(HOUR));
    expect(picked).toContain(m.rt.id);
    expect(picked).not.toContain(closure.id);
    expect(picked).not.toContain(noRef.id);
    // Oldest first.
    const all = await pendingClosedRefunds(db, app.services.transfers, later(HOUR), 10 * 60_000, 50, m.deps.provider);
    expect(all.map((t) => t.createdAt)).toEqual([...all.map((t) => t.createdAt)].sort());
  });

  it('REFUND_UNCONFIRMED: none at 23 hours, one at 24 hours from the refund transfer\'s creation, and a decision on it is not reopened every cycle', async () => {
    const m = await pendingRefund('+12125550807');
    expect(await openUnconfirmedRefundCase(m.deps, m.rt, later(23 * HOUR))).toBe(false);
    expect(await refundCases(m.transfer.id)).toHaveLength(0);
    expect(REFUND_UNCONFIRMED_AFTER_MS).toBe(24 * HOUR);
    expect(await openUnconfirmedRefundCase(m.deps, m.rt, later(24 * HOUR))).toBe(true);
    expect(await openUnconfirmedRefundCase(m.deps, m.rt, later(24 * HOUR + 60_000))).toBe(false);
    const cs = await refundCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'high', payload: { loadTransferId: m.transfer.id, refundTransferId: m.rt.id, failureCode: 'REFUND_UNCONFIRMED' } });
    expect((await app.services.transfers.get(m.rt.id))!.state).toBe('submitted');
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-member-closed-refund:${m.transfer.id}`]);
    expect(await openUnconfirmedRefundCase(m.deps, m.rt, later(25 * HOUR))).toBe(false);
    expect((await refundCases(m.transfer.id))[0]!.status).toBe('resolved');
  });
  it('a crash while the refund-failed case is written rolls the failure back with it: still submitted, no case, and the next poll ends with the failure and exactly one case', async () => {
    const m = await pendingRefund('+12125550808');
    host.simulators.funding.settleRefund(m.refundId, 'failed');
    const vendor = await host.simulators.funding.getRefund(m.refundId);
    // The same database, except that the insert of the case throws: the case is written inside the transition's transaction.
    const breaking: Database = Object.assign(Object.create(db) as Database, {
      transaction: <T>(fn: (tx: SqlClient) => Promise<T>) => db.transaction((tx) => fn(Object.assign(Object.create(tx) as SqlClient, {
        query: (sql: string, args?: unknown[]) => (sql.includes('insert into ops.case') ? Promise.reject(new Error('crash writing the case')) : tx.query(sql, args)),
      }))),
    });
    const crashing = { ...m.deps, transfers: new TransferService(breaking, app.services.transfers.market) };
    await expect(applyClosedRefund(crashing, m.rt, vendor, later(12 * 60_000))).rejects.toThrow('crash writing the case');
    expect((await app.services.transfers.get(m.rt.id))!.state).toBe('submitted');
    expect((await app.services.transfers.history(m.rt.id)).filter((e) => e.to === 'failed')).toHaveLength(0);
    expect(await refundCases(m.transfer.id)).toHaveLength(0);
    expect((await pendingClosedRefunds(db, app.services.transfers, later(HOUR), 10 * 60_000, 50, m.deps.provider)).map((t) => t.id)).toContain(m.rt.id);

    expect((await applyClosedRefund(m.deps, m.rt, vendor, later(13 * 60_000))).state).toBe('failed');
    expect(await refundCases(m.transfer.id)).toHaveLength(1);
    expect((await app.services.transfers.history(m.rt.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
  });

  it('a refund that was unconfirmed and is then refused: the open case now carries the vendor\'s code (the old one kept as `was`), still one case', async () => {
    const m = await pendingRefund('+12125550809');
    expect(await openUnconfirmedRefundCase(m.deps, m.rt, later(24 * HOUR))).toBe(true);
    expect((await refundCases(m.transfer.id))[0]!.payload).toMatchObject({ failureCode: 'REFUND_UNCONFIRMED' });
    host.simulators.funding.settleRefund(m.refundId, 'failed');
    expect((await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), later(25 * HOUR))).state).toBe('failed');
    const cs = await refundCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', payload: { loadTransferId: m.transfer.id, refundTransferId: m.rt.id, failureCode: 'REFUND_REFUSED', was: 'REFUND_UNCONFIRMED' } });
  });

  // T-2013 (REQ-LED-001): the money of a refused load leaves suspense by its refund or by a correction of its booking, never by both.
  it.each(['under way', 'made', 'refused'] as const)('a correction of the suspense booking when the refund is %s: only a refund that was refused leaves it to finance, and the money leaves suspense once', async (how) => {
    const m = await pendingRefund({ 'under way': '+12125550821', made: '+12125550822', refused: '+12125550823' }[how]);
    const booking = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [closedKey(m.key)])).rows[0]!.id;
    const corrections = new LedgerCorrections(db, app.services.approvals, app.services.ledger, app.services.audit);
    const finance = () => ({ partyId: uuidv7(), role: 'finance' });
    const propose = (n: number) => corrections.propose({ journalId: booking, reason: 'returned by hand', idempotencyKey: `t2013-${how}-${n}` }, finance(), NOW);
    const refusal = (words: string) => ({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(`A refund of this load ${words} (${m.rt.id})`) as unknown });
    await expect(propose(1)).rejects.toMatchObject(refusal('is under way'));
    const end = async (status: 'succeeded' | 'failed') => {
      host.simulators.funding.settleRefund(m.refundId, status);
      return (await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), later(12 * 60_000))).state;
    };
    if (how === 'refused') {
      expect(await end('failed')).toBe('failed');
      const { id } = await propose(2);
      await corrections.approve(id, finance(), NOW);
      expect((await corrections.approve(id, finance(), NOW)).reversal).toBeDefined();
    } else {
      expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(-5_000n);
      expect(await end('succeeded')).toBe('settled');
      if (how === 'made') await expect(propose(2)).rejects.toMatchObject(refusal('was made'));
    }
    expect(await count('select count(*)::int as n from ledger.journal where reverses_id = $1', [booking])).toBe(how === 'refused' ? 1 : 0);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id, m.rt.id)).toBe(0n);
  });

  it('U1 stale settled: the sweep read `submitted` and still holds it; the refund settles meanwhile; the 24-hour case is then not opened (decided under the lock), suspense nets zero', async () => {
    const m = await pendingRefund('+12125550811');
    const stale = m.rt; // the `submitted` Transfer the sweep read before the other side acted
    const at = later(24 * HOUR + 60_000);
    host.simulators.funding.settleRefund(m.refundId, 'succeeded');
    expect((await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), at)).state).toBe('settled');
    expect(await openUnconfirmedRefundCase(m.deps, stale, at)).toBe(false);
    expect(await refundCases(m.transfer.id)).toHaveLength(0);
    expect((await app.services.transfers.get(m.rt.id))!.state).toBe('settled');
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
  });

  it('U2 stale failed (pin): the refusal committed first; the stale 24-hour call opens nothing, one case with the vendor\'s code and no `was`, the amount still in suspense', async () => {
    const m = await pendingRefund('+12125550812', { minor: 6_000n });
    const stale = m.rt;
    const at = later(24 * HOUR + 60_000);
    host.simulators.funding.settleRefund(m.refundId, 'failed');
    expect((await applyClosedRefund(m.deps, m.rt, await host.simulators.funding.getRefund(m.refundId), at)).state).toBe('failed');
    expect(await openUnconfirmedRefundCase(m.deps, stale, at)).toBe(false);
    const cs = await refundCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ failureCode: 'REFUND_REFUSED' });
    expect(cs[0]!.payload).not.toHaveProperty('was');
    expect((await app.services.transfers.get(m.rt.id))!.state).toBe('failed');
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(-6_000n);
  });

  it('S3 stale() untouched (pin): a load_check row for a refund transfer never makes stale() return it', async () => {
    const m = await pendingRefund('+12125550813');
    await db.query(`insert into ops.load_check (transfer_id, last_asked_at) values ($1, $2) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at`, [m.rt.id, NOW]);
    const stale = await app.services.loads.stale(later(48 * HOUR), 10 * 60_000, 1000);
    expect(stale.map((t) => t.id)).not.toContain(m.rt.id);
    expect(stale.every((t) => t.kind !== 'refund')).toBe(true);
    // A held load's 6-hour recheck answers as before: a closed member's ACH load the vendor holds (`on_hold`) is asked again only HELD_RECHECK_MS after its marker.
    const partyId = await register('+12125550817');
    const held = await pulled(app.services.loads, partyId, { method: 'ach', pm: 'pm_bank', minor: 4_000n });
    await app.services.closure.close(partyId, NOW);
    expect((await app.services.loads.applyVendorLoad(held.vendorLoadId, NOW))!.state).toBe('submitted');
    const staleIds = async (at: Date) => (await app.services.loads.stale(at, 60_000, 1000)).map((t) => t.id);
    expect(await staleIds(later(HOUR))).not.toContain(held.transfer.id);
    expect(await staleIds(later(6 * HOUR - 1))).not.toContain(held.transfer.id);
    expect(await staleIds(later(6 * HOUR))).toContain(held.transfer.id);
  });

  it('order: the refund never read comes first, then the one read longest ago; a read never moves the marker backwards', async () => {
    const m1 = await pendingRefund('+12125550814');
    const m2 = await pendingRefund('+12125550815');
    const m3 = await pendingRefund('+12125550816');
    const sel = async () => (await pendingClosedRefunds(db, app.services.transfers, later(2 * HOUR), 10 * 60_000, 1000, m1.deps.provider)).map((t) => t.id).filter((id) => [m1.rt.id, m2.rt.id, m3.rt.id].includes(id));
    await markRefundRead(db, m1.rt.id, later(60 * 60_000));
    await markRefundRead(db, m2.rt.id, later(30 * 60_000));
    expect(await sel()).toEqual([m3.rt.id, m2.rt.id, m1.rt.id]);
    await markRefundRead(db, m1.rt.id, later(10 * 60_000));
    expect(await sel()).toEqual([m3.rt.id, m2.rt.id, m1.rt.id]);
  });

  it('starvation: with 50 escalated refunds older than the newest, the newest is still selected within the limit of 50', async () => {
    const party = await register('+12125550810');
    const make = async (i: number, escalated: boolean) => {
      const loadId = uuidv7(later(i * 1_000));
      const t = await app.services.transfers.create({ idempotencyKey: `closed-load:${loadId}`, kind: 'refund', fromPartyId: party, amount: money(100n, 'USD') }, later(i * 1_000));
      await app.services.transfers.apply(t.id, 'submit', later(i * 1_000));
      await linkRef(db, { entityType: 'refund', entityId: t.id, provider: app.services.loads.closedRefundDeps.provider, externalId: `re_starve_${i}_${party.slice(-6)}` });
      if (escalated) await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_member_closed_refund_failed', $2, 'high', $3, $4, $5)`, [uuidv7(NOW), `load-member-closed-refund:${loadId}`, i % 2 ? 'open' : 'resolved', { failureCode: 'REFUND_UNCONFIRMED' }, NOW]);
      return t.id;
    };
    const old: string[] = [];
    for (let i = 1; i <= 50; i += 1) old.push(await make(i, true));
    const newest = await make(51, false);
    const got = (await pendingClosedRefunds(db, app.services.transfers, later(2 * HOUR), 10 * 60_000, 50, app.services.loads.closedRefundDeps.provider)).map((t) => t.id);
    expect(got).toHaveLength(50);
    expect(got).toContain(newest);
    // Everything not escalated comes before the first escalated refund.
    const firstEscalated = got.findIndex((id) => old.includes(id));
    expect(got.indexOf(newest)).toBeLessThan(firstEscalated);
    // A refund of another funding provider is never selected.
    expect(await pendingClosedRefunds(db, app.services.transfers, later(2 * HOUR), 10 * 60_000, 50, 'another-provider')).toEqual([]);
  });
});
