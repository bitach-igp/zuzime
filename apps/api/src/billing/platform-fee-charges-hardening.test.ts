// T-1533 (ADR-019 decision 5, owner decision F8): hardening of the fee charge (T-1527, T-1530 carry-overs). PGlite with the real migrations, the real
// FeeAuthorizationService and the PlatformChargeSimulator behind a small wrapper port that can run a hook after the inner call or rewrite its answer.
// Evidence: the simulator's `calls` and `writes`, ops.external_ref, ops.workflow_marker and the platform_fee_charge_unconfirmed cases.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7, type Money } from '@zuz/domain';
import { PlatformChargeSimulator, fixedClock, type AdvanceableClock } from '@zuz/ports';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FEE_FLAG, FeeAuthorizationService, type FeeAccountHolder } from './fee-authorization.ts';
import { PlatformFeeCharges, type FeeChargeOutcome } from './platform-fee-charges.ts';

const NOW = new Date('2026-12-15T09:00:00Z'); // version 2 (fee 500 USD) is in force from 2026-12-14
const HOUR = 3_600_000;
const IP = '203.0.113.7';
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.query(
    `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
     values (2, 'Monthly fee', 'דמי חודש', 'Wording', 'נוסח', 500, 'USD', $1, false, '2026-12-14T00:00:00Z', '2026-12-13T12:00:00Z')`,
    ['b'.repeat(64)],
  );
}, 180_000);
afterAll(async () => {
  await db.close();
});

class OnFlags implements FeatureFlags {
  isOn(): boolean {
    return true;
  }
  keys(): readonly string[] {
    return [FEE_FLAG];
  }
}

type Answer = Awaited<ReturnType<PlatformChargeSimulator['collectPlatformCharge']>>;
type Input = Parameters<PlatformChargeSimulator['collectPlatformCharge']>[0];

async function ready() {
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  const sim = new PlatformChargeSimulator({ clock });
  const flags = new OnFlags();
  const authorizations = new FeeAuthorizationService({ db, flags, appEnv: 'test', clock: () => clock.now() });
  const provider = `sim-${uuidv7()}`;
  const hooks: { after?: (a: Answer) => Promise<void>; rewrite?: (a: Answer) => Answer; fail?: unknown } = {};
  const race = { hide: false };
  let portCalls = 0;
  const port = {
    collectPlatformCharge: async (inp: Input) => {
      portCalls += 1;
      if (hooks.fail !== undefined) throw hooks.fail;
      const a = await sim.collectPlatformCharge(inp);
      if (hooks.after) await hooks.after(a);
      return hooks.rewrite ? hooks.rewrite(a) : a;
    },
  };
  // a Database that, once, shows no row for the attempt lookup `charge` starts with (the first-call race: the winner inserts after the loser's read)
  const racing: Database = {
    query: async (text, params) => {
      if (race.hide && text.includes('where c.idempotency_key')) {
        race.hide = false;
        return { rows: [], rowCount: 0 };
      }
      return db.query(text, params);
    },
    transaction: (fn) => db.transaction(fn),
  };
  const refs = new Map<string, string>();
  const charges = new PlatformFeeCharges({
    db: racing,
    flags,
    authorizations,
    port,
    provider,
    accountRefOf: async (h) => (h.kind === 'member_enrolment' ? refs.get(h.enrolmentId) : undefined),
    clock: () => clock.now(),
  });
  const institutionId = uuidv7();
  const enrolmentId = uuidv7();
  const partyId = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institutionId]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, 'active')`, [enrolmentId, institutionId, partyId]);
  const ref = `d:sim:${uuidv7()}`;
  refs.set(enrolmentId, ref);
  sim.seedAccount(ref, money(10_000n, 'USD'));
  const a = await authorizations.agreementInForce(NOW);
  await authorizations.grant({ enrolmentId, partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP, deviceId: 'dev-1', locale: 'en', idempotencyKey: `grant-${uuidv7()}` }, NOW);
  const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId };
  return {
    sim, hooks, race, provider, ref, clock, portCalls: () => portCalls,
    charge: (k: string, desc = 'Zuz monthly fee') => charges.charge({ holder, idempotencyKey: k, description: desc }, clock.now()),
  };
}

const key = () => `monthly-fee:${uuidv7()}:2026-12`;
const attemptId = async (k: string) => (await db.query<{ id: string }>(`select id from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows[0]!.id;
const cases = async (id: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`platform-fee-charge:${id}`])).rows;
const markers = async (id: string) => (await db.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'platform_fee_charge_final' and subject_id = $1`, [id])).rows;
const chargeLinks = async (id: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'platform_fee_charge' and entity_id = $1`, [id])).rows;
const link = (provider: string, entityId: string, externalId: string) =>
  db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('platform_fee_charge', $1, $2, $3)`, [entityId, provider, externalId]);
const caught = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);
const chargeRef = (o: FeeChargeOutcome) => ('chargeRef' in o ? o.chargeRef : undefined);

describe('PlatformFeeCharges.charge hardening (T-1533)', () => {
  it('PH1 the same ref linked first by a concurrent replay is fine', async () => {
    const t = await ready();
    const k = key();
    t.hooks.after = async (a) => {
      await link(t.provider, await attemptId(k), a.chargeRef);
    };
    const out = await t.charge(k);
    expect(out).toMatchObject({ status: 'pending', replayed: false });
    const id = await attemptId(k);
    expect(await chargeLinks(id)).toHaveLength(1);
    expect(await markers(id)).toHaveLength(0);
    expect(await cases(id)).toHaveLength(0);
  });

  it('PH2 another ref already linked to the attempt is a final charge_ref_mismatch', async () => {
    const t = await ready();
    const k = key();
    t.hooks.after = async () => {
      await link(t.provider, await attemptId(k), 'chg_other_ref');
    };
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'charge_ref_mismatch' });
    const id = await attemptId(k);
    expect(await markers(id)).toHaveLength(1);
    expect(await cases(id)).toHaveLength(1);
    const calls = t.portCalls();
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'charge_ref_mismatch' });
    expect(t.portCalls()).toBe(calls);
  });

  it('PH3 the answered ref linked to another attempt leaves this one without a link: charge_ref_mismatch', async () => {
    const t = await ready();
    const k = key();
    t.hooks.after = async (a) => {
      await link(t.provider, uuidv7(), a.chargeRef);
    };
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'charge_ref_mismatch' });
    const id = await attemptId(k);
    expect(await chargeLinks(id)).toHaveLength(0);
    expect(await cases(id)).toHaveLength(1);
  });

  it('PH4 a vendor amount other than the authorized fee is a final amount_mismatch, the ref stays linked', async () => {
    for (const wrong of [money(499n, 'USD'), money(500n, 'ILS')] as Money[]) {
      const t = await ready();
      const k = key();
      t.hooks.rewrite = (a) => ({ ...a, amount: wrong });
      expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'amount_mismatch' });
      const id = await attemptId(k);
      expect(await chargeLinks(id)).toHaveLength(1);
      const cs = await cases(id);
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ reason: 'amount_mismatch', answeredAmount: { minor: wrong.minor.toString(), currency: wrong.currency } });
      expect(JSON.stringify(cs[0]!.payload)).not.toContain(t.ref);
      const calls = t.portCalls();
      expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'amount_mismatch' });
      expect(t.portCalls()).toBe(calls);
    }
  });

  it('PH5 a replay answering another amount is a final amount_mismatch', async () => {
    const t = await ready();
    const k = key();
    expect(await t.charge(k)).toMatchObject({ status: 'pending', replayed: false });
    t.hooks.rewrite = (a) => ({ ...a, amount: money(501n, 'USD') });
    t.clock.advance(HOUR);
    expect(await t.charge(k)).toEqual({ status: 'unconfirmed', reason: 'amount_mismatch' });
    expect(await cases(await attemptId(k))).toHaveLength(1);
  });

  it('PH6 a raw port error is PROVIDER_UNAVAILABLE with no vendor text, new charge and replay', async () => {
    const t = await ready();
    const k = key();
    for (const raw of [new Error('crowded 502: account 4417-ACCT body {"x":1}'), new TypeError('crowded 4417-ACCT body undefined')]) {
      t.hooks.fail = raw;
      const k2 = key();
      const e = await caught(t.charge(k2));
      expect(e).toBeInstanceOf(DomainError);
      expect((e as DomainError).code).toBe('PROVIDER_UNAVAILABLE');
      expect((e as DomainError).message).toBe('The payment provider is unavailable');
      const wire = JSON.stringify((e as DomainError).toProblem('trace-1'));
      for (const bad of ['crowded', '4417', 'body']) {
        expect((e as DomainError).message).not.toContain(bad);
        expect(wire).not.toContain(bad);
      }
      const id = await attemptId(k2);
      expect((await db.query(`select 1 from ops.external_ref where entity_type = 'platform_fee_charge_source' and entity_id = $1`, [id])).rowCount).toBe(1);
      expect(await chargeLinks(id)).toHaveLength(0);
      expect(await markers(id)).toHaveLength(0);
    }
    t.hooks.fail = undefined;
    expect(await t.charge(k)).toMatchObject({ status: 'pending', replayed: false });
    t.hooks.fail = new Error('crowded 502: account 4417-ACCT body {}');
    const e = await caught(t.charge(k));
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe('PROVIDER_UNAVAILABLE');
    expect(JSON.stringify((e as DomainError).toProblem('trace-1'))).not.toMatch(/crowded|4417|body/);
  });

  it('PH7 the first-call race answers as a replay', async () => {
    const t = await ready();
    const k = key();
    const first = await t.charge(k);
    t.race.hide = true;
    const loser = await t.charge(k);
    expect(loser).toMatchObject({ status: 'pending', replayed: true, chargeRef: chargeRef(first) });
    expect(t.sim.writes).toBe(1);
    expect(await cases(await attemptId(k))).toHaveLength(0);
  });

  it('PH8 the same race with another description is IDEMPOTENCY_CONFLICT with no call', async () => {
    const t = await ready();
    const k = key();
    await t.charge(k);
    const calls = t.portCalls();
    t.race.hide = true;
    const e = await caught(t.charge(k, 'Another description'));
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(t.portCalls()).toBe(calls);
    const id = await attemptId(k);
    expect(await markers(id)).toHaveLength(0);
    expect(await cases(id)).toHaveLength(0);
  });
});
