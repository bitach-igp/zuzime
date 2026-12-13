// T-1530 (ADR-019 decision 5, owner decision F8): the status replay of a key already attempted. PGlite with the real migrations, the real
// FeeAuthorizationService and the PlatformChargeSimulator (default 48 h key retention) on the test clock. The simulator's `calls` log and
// `writes` counter are the evidence of what reached the vendor.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { PlatformChargeError, PlatformChargeSimulator, platformChargeKey, type AdvanceableClock, fixedClock } from '@zuz/ports';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FEE_FLAG, FeeAuthorizationService, type FeeAccountHolder } from './fee-authorization.ts';
import { PlatformFeeCharges, REPLAY_WINDOW_MS, type FeeChargeOutcome } from './platform-fee-charges.ts';

const NOW = new Date('2026-12-15T09:00:00Z'); // version 2 (fee 500 USD, not a placeholder) is in force from 2026-12-14
const HOUR = 3_600_000;
const IP = '203.0.113.7';
let db: TestDatabase; // version 2 in force
let dbV3: TestDatabase; // version 2, then version 3 from 2026-12-15T12:00Z (three hours after NOW)

const addVersion = (d: TestDatabase, v: number, hash: string, effective: string) =>
  d.query(
    `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
     values ($1, 'Monthly fee', 'דמי חודש', 'Wording', 'נוסח', 500, 'USD', $2, false, $3, '2026-12-13T12:00:00Z')`,
    [v, hash, effective],
  );

beforeAll(async () => {
  [db, dbV3] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  await addVersion(db, 2, 'b'.repeat(64), '2026-12-14T00:00:00Z');
  await addVersion(dbV3, 2, 'b'.repeat(64), '2026-12-14T00:00:00Z');
  await addVersion(dbV3, 3, 'c'.repeat(64), '2026-12-15T12:00:00Z');
}, 180_000);
afterAll(async () => {
  await Promise.all([db.close(), dbV3.close()]);
});

class SwitchFlags implements FeatureFlags {
  on = true;
  isOn(): boolean {
    return this.on;
  }
  keys(): readonly string[] {
    return [FEE_FLAG];
  }
}

async function ready(o: { d?: TestDatabase; keyRetentionMs?: number } = {}) {
  const d = o.d ?? db;
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  const sim = new PlatformChargeSimulator({ clock, ...(o.keyRetentionMs !== undefined ? { keyRetentionMs: o.keyRetentionMs } : {}) });
  const flags = new SwitchFlags();
  const authorizations = new FeeAuthorizationService({ db: d, flags, appEnv: 'test', clock: () => clock.now() });
  const provider = `sim-${uuidv7()}`;
  const refs = new Map<string, string>();
  let lookups = 0;
  let portCalls = 0;
  const state = { outage: false };
  const port = {
    collectPlatformCharge: (inp: Parameters<PlatformChargeSimulator['collectPlatformCharge']>[0]) => {
      portCalls += 1;
      if (state.outage) return Promise.reject(new PlatformChargeError('PROVIDER_UNAVAILABLE', 'Provider unavailable')); // the call never reaches the vendor
      return sim.collectPlatformCharge(inp);
    },
  };
  const charges = new PlatformFeeCharges({
    db: d,
    flags,
    authorizations,
    port,
    provider, // a provider per setup: every simulator numbers its charges from chg_000001 and the (provider, external id) link is unique
    accountRefOf: async (h) => {
      lookups += 1;
      return h.kind === 'member_enrolment' ? refs.get(h.enrolmentId) : undefined;
    },
    clock: () => clock.now(),
  });
  const institutionId = uuidv7();
  const enrolmentId = uuidv7();
  const partyId = uuidv7();
  await d.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institutionId]);
  await d.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, 'active')`, [enrolmentId, institutionId, partyId]);
  const ref = `d:sim:${uuidv7()}`;
  refs.set(enrolmentId, ref);
  sim.seedAccount(ref, money(10_000n, 'USD'));
  const a = await authorizations.agreementInForce(NOW);
  await authorizations.grant({ enrolmentId, partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP, deviceId: 'dev-1', locale: 'en', idempotencyKey: `grant-${uuidv7()}` }, NOW);
  const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId };
  return {
    d, sim, flags, state, authorizations, charges, refs, clock, ref, holder, enrolmentId, partyId, institutionId,
    lookups: () => lookups,
    portCalls: () => portCalls,
    charge: (k: string, desc = 'Zuz monthly fee', h: FeeAccountHolder = holder) => charges.charge({ holder: h, idempotencyKey: k, description: desc }, clock.now()),
    regrant: async () => {
      const a = await authorizations.agreementInForce(clock.now());
      await authorizations.grant({ enrolmentId, partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP, deviceId: 'dev-1', locale: 'en', idempotencyKey: `grant-${uuidv7()}` }, clock.now());
    },
    revoke: () => authorizations.revoke({ enrolmentId, partyId, ip: IP, reason: 'member' }, clock.now()),
  };
}

const key = () => `monthly-fee:${uuidv7()}:2026-12`;
const code = (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e instanceof DomainError ? e.code : String(e)));
const cases = async (d: TestDatabase, id: string) => (await d.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select kind, severity, payload from ops.case where dedupe_key = $1`, [`platform-fee-charge:${id}`])).rows;
const attemptId = async (d: TestDatabase, k: string) => (await d.query<{ id: string }>(`select id from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows[0]!.id;
const markers = async (d: TestDatabase, id: string) => (await d.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'platform_fee_charge_final' and subject_id = $1`, [id])).rows;
const chargeLinks = async (d: TestDatabase, id: string) => (await d.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'platform_fee_charge' and entity_id = $1`, [id])).rows;
const chargeRef = (o: FeeChargeOutcome) => ('chargeRef' in o ? o.chargeRef : undefined);

describe('PlatformFeeCharges.charge status replay (T-1530)', () => {
  it('REPLAY_WINDOW_MS is 24 hours', () => {
    expect(REPLAY_WINDOW_MS).toBe(24 * HOUR);
  });

  it('RP1 status after a revoke, inside the window and the retention', async () => {
    const t = await ready();
    const k = key();
    const first = await t.charge(k);
    expect(first).toMatchObject({ status: 'pending', replayed: false });
    expect(t.sim.writes).toBe(1);
    await t.revoke();
    t.clock.advance(HOUR);
    const again = await t.charge(k);
    expect(again).toMatchObject({ status: 'pending', replayed: true, chargeRef: chargeRef(first) });
    expect(t.sim.writes).toBe(1);
    t.sim.settle(chargeRef(first)!, 'sent');
    t.clock.advance(22 * HOUR); // 23 h in all
    expect(await t.charge(k)).toMatchObject({ status: 'sent', replayed: true, chargeRef: chargeRef(first), amount: { minor: 500n, currency: 'USD' } });
    expect(t.sim.writes).toBe(1);
    expect(t.lookups()).toBe(1); // only the first call looked the account up
  });

  it('RP2 status after the flag goes off, and after a schedule change', async () => {
    const t = await ready();
    const k = key();
    const first = await t.charge(k);
    t.flags.on = false;
    t.clock.advance(HOUR);
    expect(await t.charge(k)).toMatchObject({ status: 'pending', replayed: true, chargeRef: chargeRef(first) });
    t.sim.settle(chargeRef(first)!, 'rejected');
    expect(await t.charge(k)).toMatchObject({ status: 'rejected', reason: 'OTHER', replayed: true, chargeRef: chargeRef(first) });
    expect(t.sim.writes).toBe(1);

    const v = await ready({ d: dbV3 });
    const k2 = key();
    const f2 = await v.charge(k2);
    v.clock.advance(4 * HOUR); // version 3 is in force: the grant on version 2 is no longer live
    expect(await v.authorizations.live(v.holder, v.clock.now())).toBeUndefined();
    expect(await v.charge(k2)).toMatchObject({ status: 'pending', replayed: true, chargeRef: chargeRef(f2) });
    expect(v.sim.writes).toBe(1);
  });

  it('RP3 window expired: a final unconfirmed, no call, one case, the same answer later', async () => {
    const t = await ready();
    const k = key();
    await t.charge(k);
    const id = await attemptId(t.d, k);
    const calls = t.portCalls();
    t.clock.advance(REPLAY_WINDOW_MS);
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'window_expired' });
    expect(t.portCalls()).toBe(calls);
    expect(t.sim.calls).toHaveLength(1);
    expect(t.sim.writes).toBe(1);
    const cs = await cases(t.d, id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: 'platform_fee_charge_unconfirmed', severity: 'high', payload: { attemptId: id, reason: 'window_expired' } });
    expect(Object.keys(cs[0]!.payload).sort()).toEqual(['attemptId', 'authorizationId', 'reason']);
    expect((await markers(t.d, id)).map((m) => m.value)).toEqual(['window_expired']);
    t.clock.advance(6 * HOUR);
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'window_expired' });
    expect(t.portCalls()).toBe(calls);
    expect(await cases(t.d, id)).toHaveLength(1);
  });

  it('RP4 reissue: the replay goes to the recorded source account, never the holder current one', async () => {
    const t = await ready();
    const k = key();
    await t.charge(k);
    const b = `d:sim:${uuidv7()}`;
    t.sim.seedAccount(b, money(10_000n, 'USD'));
    t.refs.set(t.enrolmentId, b);
    const lookups = t.lookups();
    t.clock.advance(HOUR);
    expect(await t.charge(k)).toMatchObject({ status: 'pending', replayed: true });
    expect(t.sim.calls).toHaveLength(1);
    expect(t.sim.calls[0]!.sourceAccountRef).toBe(t.ref);
    expect(t.lookups()).toBe(lookups);
    expect(t.sim.balanceOf(b)).toEqual(money(10_000n, 'USD'));
    expect(t.sim.balanceOf(t.ref)).toEqual(money(9_500n, 'USD'));
  });

  it('RP5 charge id mismatch: a final unconfirmed, one case, no link for the new ref, no further call', async () => {
    const t = await ready({ keyRetentionMs: HOUR });
    const k = key();
    const first = await t.charge(k);
    const id = await attemptId(t.d, k);
    t.clock.advance(2 * HOUR); // inside our window, past the vendor's: the vendor treats the key as new
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'charge_ref_mismatch' });
    expect(t.sim.writes).toBe(2); // the double charge the window exists to prevent, caught and handed to staff
    expect(await chargeLinks(t.d, id)).toEqual([{ external_id: chargeRef(first) }]);
    const cs = await cases(t.d, id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: 'platform_fee_charge_unconfirmed', payload: { attemptId: id, reason: 'charge_ref_mismatch' } });
    expect((await markers(t.d, id)).map((m) => m.value)).toEqual(['charge_ref_mismatch']);
    const calls = t.portCalls();
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'charge_ref_mismatch' });
    expect(t.portCalls()).toBe(calls);
    expect(await cases(t.d, id)).toHaveLength(1);
  });

  it('RP6 unanswered attempt whose gates failed: a final unconfirmed, no call, one case', async () => {
    for (const how of ['revoked', 'flag off', 'regranted', 'member removed'] as const) {
      const t = await ready();
      t.state.outage = true;
      const k = key();
      expect(await code(t.charge(k))).toBe('PROVIDER_UNAVAILABLE'); // the attempt and its source exist, no charge link
      const id = await attemptId(t.d, k);
      t.state.outage = false;
      if (how === 'revoked') await t.revoke();
      else if (how === 'flag off') t.flags.on = false;
      else if (how === 'regranted') {
        // a new live authorization that is not the one the attempt was made under
        await t.revoke();
        await t.regrant();
        const live = await t.authorizations.live(t.holder, t.clock.now());
        const row = (await t.d.query<{ authorization_id: string }>(`select authorization_id from billing.platform_fee_charge where id = $1`, [id])).rows[0]!;
        expect(live).toBeDefined();
        expect(live!.id).not.toBe(row.authorization_id);
      } else {
        // a removed member cannot revoke: the grant stays live, the enrolment check is the protection
        await t.d.query(`update org.member set status = 'removed' where id = $1`, [t.enrolmentId]);
        expect(await t.authorizations.live(t.holder, t.clock.now())).toBeDefined();
      }
      const calls = t.portCalls();
      expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'gates_failed' });
      expect(t.portCalls()).toBe(calls);
      expect(t.sim.writes).toBe(0);
      const cs = (await t.d.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`platform-fee-charge:${id}`])).rows;
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ attemptId: id, reason: 'gates_failed' });
      expect((await markers(t.d, id)).map((m) => m.value)).toEqual(['gates_failed']);
      expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'gates_failed' });
      expect(t.portCalls()).toBe(calls);
    }
  });

  it('RP6b a replay with no port binding: FEATURE_OFF, not final (no marker, no case), no call', async () => {
    const t = await ready();
    const k = key();
    await t.charge(k);
    const id = await attemptId(t.d, k);
    const bare = new PlatformFeeCharges({ db: t.d, flags: t.flags, authorizations: t.authorizations, port: undefined, provider: 'sim', accountRefOf: async () => t.ref, clock: () => t.clock.now() });
    t.clock.advance(HOUR);
    expect(await code(bare.charge({ holder: t.holder, idempotencyKey: k, description: 'Zuz monthly fee' }, t.clock.now()))).toBe('FEATURE_OFF');
    expect(t.sim.writes).toBe(1);
    expect(await markers(t.d, id)).toHaveLength(0);
    expect(await cases(t.d, id)).toHaveLength(0);
  });

  it('RP7 unanswered attempt whose gates pass: one call to the stored ref, linked, then a read', async () => {
    const t = await ready();
    t.state.outage = true;
    const k = key();
    expect(await code(t.charge(k))).toBe('PROVIDER_UNAVAILABLE');
    const id = await attemptId(t.d, k);
    t.state.outage = false;
    const other = `d:sim:${uuidv7()}`;
    t.sim.seedAccount(other, money(10_000n, 'USD'));
    t.refs.set(t.enrolmentId, other); // the stored source is still the first account
    const out = await t.charge(k);
    expect(out).toMatchObject({ status: 'pending', replayed: true });
    expect(t.sim.writes).toBe(1);
    expect(t.sim.calls[0]).toMatchObject({ sourceAccountRef: t.ref, idempotencyKey: platformChargeKey(k) });
    expect((await chargeLinks(t.d, id)).map((r) => r.external_id)).toEqual([chargeRef(out)]);
    expect(await t.charge(k)).toMatchObject({ status: 'pending', replayed: true, chargeRef: chargeRef(out) });
    expect(t.sim.writes).toBe(1);
  });

  it('RP8 a key reused for another enrolment or another description: IDEMPOTENCY_CONFLICT, no call, no case, no marker', async () => {
    const t = await ready();
    const k = key();
    await t.charge(k);
    const id = await attemptId(t.d, k);
    const other = await ready();
    const calls = t.portCalls();
    expect(await code(t.charge(k, 'Another description'))).toBe('IDEMPOTENCY_CONFLICT');
    expect(await code(t.charges.charge({ holder: other.holder, idempotencyKey: k, description: 'Zuz monthly fee' }, t.clock.now()))).toBe('IDEMPOTENCY_CONFLICT');
    expect(t.portCalls()).toBe(calls);
    expect(t.sim.writes).toBe(1);
    expect(await markers(t.d, id)).toHaveLength(0);
    expect((await t.d.query(`select 1 from ops.case where dedupe_key = $1`, [`platform-fee-charge:${id}`])).rows).toHaveLength(0);
  });
});
