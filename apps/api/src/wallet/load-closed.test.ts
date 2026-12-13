// No load settles into a closed member's purse (T-1351, REQ-WAL-005, REQ-WAL-002, REQ-WAL-012). TST-WAL-005, TST-WAL-002: a load created before the
// closure and settled after it posts no `load` journal. What the vendor took is booked partner_settlement to `suspense` on the load
// (`{workflowId}:closed`), refunded through a tracked `refund` transfer (`closed-load:{id}`) whose confirmation books it back, and the load ends
// `failed` MEMBER_CLOSED. A possible vendor credit fails the load with no refund; an ACH the vendor still holds waits, rechecked every 6 hours.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, Secret } from '@zuz/domain';
import { FundingError, FundingSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { HELD_RECHECK_MS, LoadService, applyVendorState, holdKey, settleKey, type LoadInput } from './loads.ts';
import { closedKey, closedRefundKey, MemberClosedError } from './load-closed.ts';
import { MEMBER_CLOSED, noneClosed } from './member-closed.ts';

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

const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/funding', headers: w.headers, rawBody: w.rawBody, now: NOW });
const count = async (sql: string, args: unknown[]) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const journals = (key: string) => count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key]);
const usd = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'USD')!;
const cases = async (kind: string) => (await db.query<{ status: string; severity: string; dedupe_key: string; payload: Record<string, unknown> }>(`select status, severity, dedupe_key, payload from ops.case where kind = $1 order by opened_at`, [kind])).rows;
/** The postings of a journal by account type, sorted: what each side of a booking is. */
const sides = async (key: string) => (await db.query<{ type: string; amount_minor: string }>(`select a.type::text, p.amount_minor::text from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where j.idempotency_key = $1 order by a.type::text`, [key])).rows;
/** What the transfers' journals leave in `suspense`: the amount still unbooked back. */
const suspenseNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');
const partnerNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'partner_settlement' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');
const balanceRows = (partyId: string) => count(`select count(*)::int as n from ops.account_balance b join ledger.account a on a.id = b.account_id where a.owner_party_id = $1`, [partyId]);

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
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), pii: mainPii, identity: new PostgresIdentityRepository(db, mainPii) });
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  vi.restoreAllMocks();
});

/** A member who closes (through the closure) while a card load for them is pulled and not yet applied. */
async function closedWithPulled(phone: string, o: { minor?: bigint; pm?: string } = {}) {
  const partyId = await register(phone);
  const p = await pulled(app.services.loads, partyId, o);
  expect((await app.services.closure.close(partyId, NOW)).state).toBe('closed');
  return { partyId, ...p };
}

describe('TST-WAL-005, TST-WAL-002: a load that settles after the closure is refused and refunded', () => {
  it('the succeeded webhook after the closure: suspense journal, tracked refund, released from suspense, load failed MEMBER_CLOSED, one case', async () => {
    const m = await closedWithPulled('+12125550701');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    expect((await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'succeeded'))).status).toBe(200);

    expect(await journals(settleKey(m.key))).toBe(0);
    expect(await sides(closedKey(m.key))).toEqual([{ type: 'partner_settlement', amount_minor: '5000' }, { type: 'suspense', amount_minor: '-5000' }]);
    const load = (await app.services.transfers.get(m.transfer.id))!;
    expect(load).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    const journal = (await db.query<{ kind: string; transfer_id: string }>(`select kind, transfer_id from ledger.journal where idempotency_key = $1`, [closedKey(m.key)])).rows[0]!;
    expect(journal).toEqual({ kind: 'load_member_closed', transfer_id: m.transfer.id });

    const rkey = closedRefundKey(m.transfer.id);
    expect(rkey).toBe(`closed-load:${m.transfer.id}`);
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt).toMatchObject({ kind: 'refund', state: 'settled', fromPartyId: m.partyId, amount: money(5_000n, 'USD') });
    expect(await sides(settleKey(rkey))).toEqual([{ type: 'partner_settlement', amount_minor: '-5000' }, { type: 'suspense', amount_minor: '5000' }]);
    expect((await db.query<{ transfer_id: string; kind: string }>(`select transfer_id, kind from ledger.journal where idempotency_key = $1`, [settleKey(rkey)])).rows[0]).toEqual({ transfer_id: rt.id, kind: 'refund' });
    expect(rt.journalId).toBeTruthy();
    expect(await count(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).toBe(1);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund.mock.calls[0]![1]).toBe(rkey);

    const cs = (await cases('load_member_closed')).filter((c) => c.dedupe_key === `load-member-closed:${m.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'high', payload: { transferId: m.transfer.id, partyId: m.partyId, stage: 'refund', refundTransferId: rt.id } });
    // No amount in the payload: check keys and values, not the JSON text, which holds uuids that can contain '5000'.
    const payload = cs[0]!.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['partyId', 'refundTransferId', 'stage', 'transferId']);
    expect(Object.values(payload).filter((v) => v === 5000 || v === '5000')).toEqual([]);
    // The suspense journal is released by the refund's journal, not reversed.
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    expect((await usd(m.partyId)).available.minor).toBe(0n);
    expect(await count(`select count(*)::int as n from ledger.journal where transfer_id = $1`, [m.transfer.id])).toBe(1);

    // The webhook again: nothing moves a second time.
    expect((await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'succeeded'))).status).toBe(200);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await journals(settleKey(rkey))).toBe(1);
    expect((await cases('load_member_closed')).filter((c) => c.dedupe_key === `load-member-closed:${m.transfer.id}`)).toHaveLength(1);
  });

  it('the batch re-read (applyVendorLoad) gives the same result', async () => {
    const m = await closedWithPulled('+12125550702');
    const out = await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(out).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(settleKey(m.key))).toBe(0);
    expect(await journals(closedKey(m.key))).toBe(1);
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('settled');
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await journals(closedKey(m.key))).toBe(1);
  });

  it('the sweep (stale, then the vendor state) gives the same result, and a failed load is never swept again', async () => {
    const m = await closedWithPulled('+12125550703');
    const later = new Date(NOW.getTime() + HOUR);
    expect((await app.services.loads.stale(later, 60_000, 1000)).map((t) => t.id)).toContain(m.transfer.id);
    const vendor = await host.simulators.funding.getLoad(m.vendorLoadId);
    const run = await applyVendorState(app.services.loads, m.transfer, vendor, m.key, later);
    expect(run.transfer).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(settleKey(m.key))).toBe(0);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('settled');
    expect((await app.services.loads.stale(new Date(later.getTime() + 24 * HOUR), 60_000, 1000)).map((t) => t.id)).not.toContain(m.transfer.id);
  });

  it('a first top-up (the member has no balance row) is refused the same way', async () => {
    const m = await closedWithPulled('+12125550704');
    expect(await balanceRows(m.partyId)).toBe(0);
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await balanceRows(m.partyId)).toBe(0);
    expect(await journals(settleKey(m.key))).toBe(0);
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('settled');
  });

  it('the vendor refuses the refund: the refund and the load fail, a second case opens, the amount stays in suspense', async () => {
    const m = await closedWithPulled('+12125550705', { pm: 'pm_norefund' });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt).toMatchObject({ state: 'failed', failureCode: 'REFUND_REFUSED' });
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(-5_000n);
    const esc = (await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`);
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ status: 'open', severity: 'high', payload: { loadTransferId: m.transfer.id, refundTransferId: rt.id, failureCode: 'REFUND_REFUSED' } });
    expect((await cases('load_member_closed')).filter((c) => c.dedupe_key === `load-member-closed:${m.transfer.id}`)).toHaveLength(1);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
  });

  it('the vendor answers the refund pending: the refund stays submitted with its vendor id, the amount stays in suspense', async () => {
    const m = await closedWithPulled('+12125550706', { pm: 'pm_slowrefund' });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('submitted');
    expect(await count(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).toBe(1);
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(-5_000n);
    expect(await cases('load_member_closed_refund_failed').then((r) => r.filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`))).toHaveLength(0);
  });

  it('a refund outage leaves the load submitted with no refund vendor id; the next run calls once more with the same key and finishes', async () => {
    const m = await closedWithPulled('+12125550707');
    const real = host.simulators.funding.refund.bind(host.simulators.funding);
    const refund = vi.spyOn(host.simulators.funding, 'refund').mockRejectedValueOnce(new FundingError('PROVIDER_UNAVAILABLE', 'down')).mockImplementation(real);
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('submitted');
    expect(await count(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).toBe(0);
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('submitted');
    expect(await journals(closedKey(m.key))).toBe(1);
    // The sweep returns it again; the same key goes out.
    expect((await app.services.loads.stale(new Date(NOW.getTime() + HOUR), 60_000, 1000)).map((t) => t.id)).toContain(m.transfer.id);
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(refund.mock.calls.map((c) => c[1])).toEqual([closedRefundKey(m.transfer.id), closedRefundKey(m.transfer.id)]);
    expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('settled');
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
  });

  it('a crash after the vendor refunded and before our release journal: the rerun reads the refund, posts the journal once and does not refund again', async () => {
    const m = await closedWithPulled('+12125550708');
    const failLoad = vi.spyOn(LoadService.prototype, 'fail').mockRejectedValueOnce(new Error('crash'));
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow('crash');
    expect(failLoad).toHaveBeenCalledTimes(1);
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('submitted');
    failLoad.mockRestore();
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(refund).toHaveBeenCalledTimes(1);
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
  });
});

describe('TST-WAL-005: a refund that has started keeps the suspense booking', () => {
  /** The run crashes at the final `fail(MEMBER_CLOSED)`: the load stays `submitted` with its suspense journal and its refund transfer. */
  const crashAtFail = async (phone: string, pm: string) => {
    const m = await closedWithPulled(phone, { pm });
    const failLoad = vi.spyOn(LoadService.prototype, 'fail').mockRejectedValueOnce(new Error('crash'));
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow('crash');
    failLoad.mockRestore();
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('submitted');
    return m;
  };
  /** The run dies after the vendor ref is linked and before the release journal posts. */
  const crashBeforeRelease = async (phone: string) => {
    const m = await closedWithPulled(phone);
    const rkey = closedRefundKey(m.transfer.id);
    const realPost = app.services.ledger.post.bind(app.services.ledger);
    const post = vi.spyOn(app.services.ledger, 'post').mockImplementation(async (...a: Parameters<typeof realPost>) => {
      if (a[0].idempotencyKey === settleKey(rkey)) throw new Error('crash before release journal');
      return realPost(...a);
    });
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow('crash before release journal');
    post.mockRestore();
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt.state).toBe('submitted');
    expect(await count(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [rt.id])).toBe(1);
    return { ...m, rkey, rt };
  };

  it('a crash after the release journal, then a vendor return: no reversal of :closed, suspense nets 0, failed with the vendor code, a case', async () => {
    const m = await crashAtFail('+12125550731', 'pm_ok');
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('settled');
    expect(await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'))).toMatchObject({ status: 200 });
    const t = (await app.services.transfers.get(m.transfer.id))!;
    expect(t.state).toBe('failed');
    expect(t.failureCode).not.toBe(MEMBER_CLOSED);
    expect(t.failureCode).toBeTruthy();
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    const cs = (await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'critical', payload: { transferId: m.transfer.id, refundTransferId: rt.id, failureCode: t.failureCode, stage: 'before_refusal' } });
  });

  it('a pending refund, then a vendor return: :closed is not reversed, the load fails with the vendor code, a case', async () => {
    const m = await crashAtFail('+12125550732', 'pm_slowrefund');
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('submitted');
    await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'));
    const t = (await app.services.transfers.get(m.transfer.id))!;
    expect(t.state).toBe('failed');
    expect(t.failureCode).not.toBe(MEMBER_CLOSED);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(-5_000n);
    expect((await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`)).toHaveLength(1);
  });

  it('a failed refund, then a vendor return: the refund-failed case is opened, :closed is not reversed', async () => {
    const m = await crashAtFail('+12125550733', 'pm_norefund');
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('failed');
    await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'));
    expect((await app.services.transfers.get(m.transfer.id))!.failureCode).not.toBe(MEMBER_CLOSED);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(-5_000n);
    expect((await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`)).toHaveLength(1);
    expect((await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`)).toHaveLength(0);
    // The same webhook again: still exactly one case.
    await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'));
    expect((await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`)).toHaveLength(1);
    expect((await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`)).toHaveLength(0);
  });

  it('a vendor return between the suspense journal and the refund creation: the return reverses :closed, no refund is made, the money goes back once', async () => {
    const m = await closedWithPulled('+12125550736');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const realCreate = app.services.transfers.create.bind(app.services.transfers);
    let ran = false;
    vi.spyOn(app.services.transfers, 'create').mockImplementation(async (...a: Parameters<typeof realCreate>) => {
      if (!ran && a[0].idempotencyKey === closedRefundKey(m.transfer.id)) {
        ran = true;
        // Run B, a failed return, runs while run A holds only the suspense journal.
        expect(await journals(closedKey(m.key))).toBe(1);
        await app.services.loads.fail((await app.services.transfers.get(m.transfer.id))!, 'RETURNED', NOW);
      }
      return realCreate(...a);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(ran).toBe(true);
    expect(refund).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey(closedRefundKey(m.transfer.id))).toBeUndefined();
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id)).toBe(0n);
    expect((await usd(m.partyId)).available.minor).toBe(0n);
  });

  it('a vendor return that finishes before the suspense journal: nothing is posted, nothing is refunded', async () => {
    const m = await closedWithPulled('+12125550739');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const realPost = app.services.ledger.post.bind(app.services.ledger);
    let ran = false;
    vi.spyOn(app.services.ledger, 'post').mockImplementation(async (...a: Parameters<typeof realPost>) => {
      if (!ran && a[0].idempotencyKey === closedKey(m.key)) {
        ran = true;
        await app.services.loads.fail((await app.services.transfers.get(m.transfer.id))!, 'RETURNED', NOW);
      }
      return realPost(...a);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(ran).toBe(true);
    expect(await journals(closedKey(m.key))).toBe(0);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id)).toBe(0n);
    expect(refund).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey(closedRefundKey(m.transfer.id))).toBeUndefined();
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect((await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`)).toHaveLength(0);
  });

  it('a vendor return between its reversal of :closed and its fail: the refund is not created, the money goes back once', async () => {
    const m = await closedWithPulled('+12125550740');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const realCreate = app.services.transfers.create.bind(app.services.transfers);
    vi.spyOn(app.services.transfers, 'create').mockImplementation(async (...a: Parameters<typeof realCreate>) => {
      if (a[0].idempotencyKey === closedRefundKey(m.transfer.id)) {
        const j = (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [closedKey(m.key)])).rows[0]!;
        await app.services.ledger.reverse(j.id, `${closedKey(m.key)}:reversal`);
      }
      return realCreate(...a);
    });
    const out = await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(out!.state).toBe('submitted');
    expect(refund).not.toHaveBeenCalled();
    expect(await app.services.transfers.byKey(closedRefundKey(m.transfer.id))).toBeUndefined();
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id)).toBe(0n);
  });

  it('a return that read no refund but meets one at the reversal: :closed stays, the load fails, exactly one returned case', async () => {
    const m = await crashAtFail('+12125550741', 'pm_ok');
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    const realByKey = app.services.transfers.byKey.bind(app.services.transfers);
    vi.spyOn(app.services.transfers, 'byKey').mockImplementationOnce(async (k: string) => (k === closedRefundKey(m.transfer.id) ? undefined : realByKey(k)));
    const out = await app.services.loads.fail((await app.services.transfers.get(m.transfer.id))!, 'RETURNED', NOW);
    expect(out).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    expect((await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`)).toHaveLength(1);
  });

  it('a :closed booking posted between the return\'s reads and its fail: reversed exactly once, suspense and partner 0n, no case', async () => {
    const m = await closedWithPulled('+12125550742');
    const realApply = app.services.transfers.apply.bind(app.services.transfers);
    let ran = false;
    vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (...a: Parameters<typeof realApply>) => {
      if (!ran && a[0] === m.transfer.id && a[1] === 'fail') {
        ran = true;
        const { minor, currency } = m.transfer.amount;
        await app.services.ledger.post({
          idempotencyKey: closedKey(m.key), kind: 'load_member_closed', transferId: m.transfer.id, effectiveAt: NOW,
          postings: [
            { accountId: await app.services.accounts.systemAccount('partner_settlement', currency), currency, amountMinor: minor },
            { accountId: await app.services.accounts.systemAccount('suspense', currency), currency, amountMinor: -minor },
          ],
        });
      }
      return realApply(...a);
    });
    const out = await app.services.loads.fail((await app.services.transfers.get(m.transfer.id))!, 'RETURNED', NOW);
    expect(ran).toBe(true);
    expect(out).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id)).toBe(0n);
    expect((await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`)).toHaveLength(0);
    expect((await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${m.transfer.id}`)).toHaveLength(0);
  });

  it('a refusal whose load a return failed without reversing: the refusal reverses its own :closed once', async () => {
    const m = await closedWithPulled('+12125550743');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const realCreate = app.services.transfers.create.bind(app.services.transfers);
    vi.spyOn(app.services.transfers, 'create').mockImplementation(async (...a: Parameters<typeof realCreate>) => {
      if (a[0].idempotencyKey === closedRefundKey(m.transfer.id)) await app.services.transfers.apply(m.transfer.id, 'fail', NOW, { failureCode: 'RETURNED' });
      return realCreate(...a);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(refund).not.toHaveBeenCalled();
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id)).toBe(0n);
  });

  it('a refusal that loses its lock race on a load that is neither live nor failed opens a case, never silence', async () => {
    const m = await closedWithPulled('+12125550744');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const realCreate = app.services.transfers.create.bind(app.services.transfers);
    vi.spyOn(app.services.transfers, 'create').mockImplementation(async (...a: Parameters<typeof realCreate>) => {
      if (a[0].idempotencyKey === closedRefundKey(m.transfer.id)) await app.services.transfers.apply(m.transfer.id, 'settle', NOW);
      return realCreate(...a);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(refund).not.toHaveBeenCalled();
    const cs = (await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'high', payload: { loadTransferId: m.transfer.id, reason: 'load_moved', loadState: 'settled' } });
  });

  it('a getRefund answer that is not an outage opens the refund-failed case and does not leave the sweep retrying silently', async () => {
    const m = await crashBeforeRelease('+12125550738');
    vi.spyOn(host.simulators.funding, 'getRefund').mockRejectedValueOnce(new FundingError('UNKNOWN_REFUND', 'gone'));
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const cs = (await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'high', payload: { failureCode: 'UNKNOWN_REFUND' } });
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect((await app.services.transfers.byKey(m.rkey))!.state).toBe('submitted');
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(-5_000n);
  });

  it('a crash between the vendor ref and the release journal: the rerun reads the refund (getRefund), never refunds again, posts the journal once and settles', async () => {
    const m = await crashBeforeRelease('+12125550734');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const getRefund = vi.spyOn(host.simulators.funding, 'getRefund');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(getRefund).toHaveBeenCalledTimes(1);
    expect(refund).not.toHaveBeenCalled();
    expect((await app.services.transfers.byKey(m.rkey))!.state).toBe('settled');
    expect(await journals(settleKey(m.rkey))).toBe(1);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect((await app.services.transfers.get(m.transfer.id))!).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
  });

  it('an outage on getRefund is a DomainError PROVIDER_UNAVAILABLE, like the refund call, and the next run finishes', async () => {
    const m = await crashBeforeRelease('+12125550735');
    vi.spyOn(host.simulators.funding, 'getRefund').mockRejectedValueOnce(new FundingError('PROVIDER_UNAVAILABLE', 'down'));
    const out = app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    await expect(out).rejects.toBeInstanceOf(DomainError);
    await expect(out).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect((await app.services.transfers.byKey(m.rkey))!.state).toBe('settled');
    expect(await journals(settleKey(m.rkey))).toBe(1);
  });
});

describe('TST-WAL-003, TST-WAL-005: an ACH the vendor still holds when the member has closed', () => {
  const ach = async (phone: string) => {
    const partyId = await register(phone);
    const p = await pulled(app.services.loads, partyId, { method: 'ach', pm: 'pm_bank', minor: 4_000n });
    await app.services.closure.close(partyId, NOW);
    return { partyId, ...p };
  };
  const staleIds = async (at: Date) => (await app.services.loads.stale(at, 60_000, 1000)).map((t) => t.id);

  it('on_hold: no hold journal, the suspense journal, the load stays submitted, one awaiting_vendor case, asked once per 6 hours; succeeded then refunds', async () => {
    const m = await ach('+12125550711');
    expect((await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW))!.state).toBe('submitted');
    expect(await journals(holdKey(m.key))).toBe(0);
    expect(await sides(closedKey(m.key))).toEqual([{ type: 'partner_settlement', amount_minor: '4000' }, { type: 'suspense', amount_minor: '-4000' }]);
    const cs = (await cases('load_member_closed')).filter((c) => c.dedupe_key === `load-member-closed:${m.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ transferId: m.transfer.id, partyId: m.partyId, stage: 'awaiting_vendor' });
    expect(await count(`select count(*)::int as n from ops.load_check where transfer_id = $1`, [m.transfer.id])).toBe(1);
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [closedRefundKey(m.transfer.id)])).toBe(0);
    expect((await usd(m.partyId)).holds.minor).toBe(0n);

    // Asked again every 6 hours, not every cycle; a repeat posts nothing new and opens no second case.
    expect(await staleIds(new Date(NOW.getTime() + HOUR))).not.toContain(m.transfer.id);
    expect(await staleIds(new Date(NOW.getTime() + HELD_RECHECK_MS - 1))).not.toContain(m.transfer.id);
    expect(await staleIds(new Date(NOW.getTime() + HELD_RECHECK_MS))).toContain(m.transfer.id);
    // Staff resolving the case changes nothing: the interval keys on our own records.
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`load-member-closed:${m.transfer.id}`]);
    expect(await staleIds(new Date(NOW.getTime() + HOUR))).not.toContain(m.transfer.id);
    expect(await staleIds(new Date(NOW.getTime() + HELD_RECHECK_MS))).toContain(m.transfer.id);
    const again = new Date(NOW.getTime() + HELD_RECHECK_MS);
    await app.services.loads.applyVendorLoad(m.vendorLoadId, again);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await staleIds(new Date(again.getTime() + HOUR))).not.toContain(m.transfer.id);

    // The bank releases the money: refunded, with no second suspense journal.
    host.simulators.funding.settle(m.vendorLoadId);
    const out = await app.services.loads.applyVendorLoad(m.vendorLoadId, again);
    expect(out).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(closedKey(m.key))).toBe(1);
    const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
    expect(rt.state).toBe('settled');
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
  });

  it('an ACH return during the hold: the suspense journal is reversed once and the load fails', async () => {
    const m = await ach('+12125550712');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'))).toMatchObject({ status: 200 });
    const t = (await app.services.transfers.get(m.transfer.id))!;
    expect(t.state).toBe('failed');
    expect(t.failureCode).not.toBe(MEMBER_CLOSED);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id)).toBe(0n);
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [closedRefundKey(m.transfer.id)])).toBe(0);
    await hook(host.simulators.funding.webhookFor(m.vendorLoadId, 'failed'));
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
  });
});

describe('TST-WAL-005: the journal guard (the closure commits between the vendor credit and the journal)', () => {
  it('a credit answered credited, then the member closes: no load journal, suspense journal, no refund, failed MEMBER_CLOSED, both cases, nothing reversed', async () => {
    const partyId = await register('+12125550721');
    const provider = 'simulator-closed-guard';
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()), { credit: true });
    const real = sim.creditWallet!.bind(sim);
    // The wrapper closes the member as the vendor answers: the bearer of the race the guard exists for.
    sim.creditWallet = async (input, key) => {
      const r = await real(input, key);
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
      return r;
    };
    const s = app.services;
    const svc = new LoadService({ db, port: sim, credit: sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, $3, $2)`, [partyId, `a:${partyId}`, provider]);
    const refund = vi.spyOn(sim, 'refund');
    const key = 'closed-guard-0001';
    const view = await svc.request(partyId, { memberPartyId: partyId, amount: { minor: '6000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, key, NOW);
    expect(view.state).toBe('failed');
    const t = (await s.transfers.byKey(key))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await journals(settleKey(key))).toBe(0);
    expect(await sides(closedKey(key))).toEqual([{ type: 'partner_settlement', amount_minor: '6000' }, { type: 'suspense', amount_minor: '-6000' }]);
    expect(refund).not.toHaveBeenCalled();
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [closedRefundKey(t.id)])).toBe(0);
    expect((await cases('load_member_closed')).find((c) => c.dedupe_key === `load-member-closed:${t.id}`)!.payload).toMatchObject({ stage: 'after_credit' });
    expect((await cases('load_returned_after_release')).find((c) => c.dedupe_key === `load-returned:${t.id}`)!.payload).toMatchObject({ stage: 'before_journal' });
    expect(await journals(`${closedKey(key)}:reversal`)).toBe(0);
    expect(await suspenseNet(t.id)).toBe(-6_000n);
    expect((await svc.stale(new Date(NOW.getTime() + 48 * HOUR), 60_000, 1000)).map((x) => x.id)).not.toContain(t.id);
  });

  it('the guard itself: a closed member is refused with MemberClosedError and nothing is written; an active member is posted', async () => {
    const partyId = await register('+12125550722');
    const wallet = await app.services.accounts.memberAccount(partyId, 'wallet', 'USD');
    const partner = await app.services.accounts.systemAccount('partner_settlement', 'USD');
    const post = (key: string) => app.services.ledger.post({ idempotencyKey: key, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10n }, { accountId: wallet, currency: 'USD', amountMinor: -10n }] }, async (tx) => {
      if (!(await noneClosed(tx, [partyId]))) throw new MemberClosedError();
    });
    await post('closed-guard-active-1');
    expect(await journals('closed-guard-active-1')).toBe(1);
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
    await expect(post('closed-guard-closed-1')).rejects.toBeInstanceOf(MemberClosedError);
    expect(await journals('closed-guard-closed-1')).toBe(0);
    expect(new MemberClosedError()).not.toHaveProperty('code');
  });
});

describe('E6: a closed member\'s page paid after expiry (T-1460)', () => {
  it('the late payment goes through refuseClosed: no :closed, settle or refund, the load stays failed PAGE_EXPIRED, one case; a hold read opens no second one', async () => {
    const partyId = await register('+12125550751');
    const p = await pulled(app.services.loads, partyId, { minor: 5_000n });
    const expiresAt = new Date(NOW.getTime() + HOUR).toISOString();
    const page = { loadId: p.vendorLoadId, method: 'card' as const, amount: money(5_000n, 'USD'), status: 'requires_action' as const, action: { type: 'payment_page' as const, url: 'https://pay.example/x', expiresAt } };
    const later = new Date(NOW.getTime() + 2 * HOUR);
    expect(await app.services.loads.expireLapsed(p.transfer, page, later)).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
    expect((await app.services.closure.close(partyId, NOW)).state).toBe('closed');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const out = await app.services.loads.settle(p.transfer, { ...page, status: 'succeeded' }, p.key, later);
    expect(out).toMatchObject({ state: 'failed', failureCode: 'PAGE_EXPIRED' });
    expect(await journals(closedKey(p.key))).toBe(0);
    expect(await journals(settleKey(p.key))).toBe(0);
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [closedRefundKey(p.transfer.id)])).toBe(0);
    expect(refund).not.toHaveBeenCalled();
    const cs = (await cases('load_paid_after_expiry')).filter((c) => c.dedupe_key === `load-paid-after-expiry:${p.transfer.id}`);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ vendorStatus: 'succeeded', failureCode: 'PAGE_EXPIRED' });
    await app.services.loads.hold(p.transfer, '2026-12-20T00:00:00.000Z', later);
    expect((await cases('load_paid_after_expiry')).filter((c) => c.dedupe_key === `load-paid-after-expiry:${p.transfer.id}`)).toHaveLength(1);
    expect(await journals(closedKey(p.key))).toBe(0);
  });
});

describe('source guards', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  it('loads.ts passes the guard to the three credit journals and refuses before the vendor credit', () => {
    const src = read('./loads.ts');
    expect((src.match(/closedGuard\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const settle = src.slice(src.indexOf('async settle('), src.indexOf('async hold('));
    expect(settle.indexOf('refuseClosed(')).toBeGreaterThan(-1);
    expect(settle.indexOf('refuseClosed(')).toBeLessThan(settle.indexOf('this.creditStep('));
    const release = src.slice(src.indexOf('async release('), src.indexOf('async fail('));
    expect(release.indexOf('refuseClosed(')).toBeLessThan(release.indexOf('this.creditStep('));
    const hold = src.slice(src.indexOf('async hold('), src.indexOf('async release('));
    expect(hold.indexOf('refuseClosed(')).toBeLessThan(hold.indexOf('this.d.ledger.post('));
  });
  it('closure.ts names the load guard in its lock-order comment', () => {
    const src = read('./closure.ts');
    expect(src).toMatch(/load credit journal takes the member's `identity\.user_account` `for share` \(its guard\), THEN the `ops\.account_balance` rows/);
  });
});
