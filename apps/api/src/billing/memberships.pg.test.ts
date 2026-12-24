// T-0313 on real Postgres (REQ-BIL-002, REQ-BIL-003): the race PGlite cannot show. Several requests for one member under different keys
// run on separate connections; the partial unique index lets exactly one request in, before the vendor is asked (T-2025). It runs
// only when TEST_PG_URL names a migrated Postgres 16 (the desktop checker does this, see handoff/desktop/T-0313-one-membership-per-member.md).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import type { BillingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { MembershipService } from './memberships.ts';
import { PlanService } from './plans.ts';

const url = process.env['TEST_PG_URL'];
const run = url ? describe : describe.skip;
const NOW = new Date('2026-11-10T09:00:00Z');

run('one open membership per member on real Postgres', () => {
  let db: PgDatabase;
  let memberships: MembershipService;
  let billing: BillingPort;
  const code = `pg-club-${uuidv7().slice(-8)}`;

  beforeAll(async () => {
    db = createPgDatabase(url!, { max: 10 });
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    billing = host.registry.resolve<BillingPort>('billing', 'US');
    const plans = new PlanService(db);
    memberships = new MembershipService(db, plans, billing);
    await plans.ensurePlan(code, 'PG club');
    await plans.createVersion({ planCode: code, price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  });
  afterAll(async () => db.close());

  const rowsOf = async (member: string) =>
    (await db.query<{ id: string; status: string; external_id: string | null }>(
      `select m.id, m.status, x.external_id from billing.membership m left join ops.external_ref x on x.entity_type = 'membership' and x.entity_id = m.id and x.provider = 'stripe' where m.member_party_id = $1`,
      [member],
    )).rows;

  it('two calls with one key at the same time are one membership, one subscription and identical parameters', async () => {
    for (let round = 0; round < 5; round++) {
      const [member, funder] = [uuidv7(), uuidv7()];
      const make = () => memberships.create({ idempotencyKey: `pg-twice-${member}`, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: code }, NOW);
      const created = vi.spyOn(billing, 'createSubscription');
      const [a, b] = await Promise.all([make(), make()]);
      expect(b).toEqual(a);
      expect(a.status).toBe('active');
      expect(await rowsOf(member)).toHaveLength(1);
      for (const c of created.mock.calls) expect(c).toEqual(created.mock.calls[0]);
      const made = new Set((await Promise.all(created.mock.results.map((r) => r.value))).map((s) => s.subscriptionId));
      expect([...made]).toEqual([(await rowsOf(member))[0]!.external_id]);
      created.mockRestore();
    }
  });

  it('two keys for one member at the same time: one membership, and the vendor is asked for one subscription', async () => {
    for (let round = 0; round < 5; round++) {
      const [member, funder] = [uuidv7(), uuidv7()];
      const created = vi.spyOn(billing, 'createSubscription');
      const results = await Promise.allSettled([1, 2].map((n) => memberships.create({ idempotencyKey: `pg-keys-${member}-${n}`, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: code }, NOW)));
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(created).toHaveBeenCalledTimes(1);
      expect(await rowsOf(member)).toMatchObject([{ status: 'active' }]);
      created.mockRestore();
    }
  });

  it('five simultaneous creates for one member under different keys leave exactly one membership and ask the vendor for one subscription', async () => {
    const member = uuidv7();
    const funder = uuidv7();
    const created = vi.spyOn(billing, 'createSubscription');
    const cancel = vi.spyOn(billing, 'cancel');
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((n) => memberships.create({ idempotencyKey: `pg-race-${member}-${n}`, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: code }, NOW)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await db.query(`select 1 from billing.membership where member_party_id = $1`, [member])).rows).toHaveLength(1);
    // The request is on record before the vendor is asked, so only the one the index let in asks.
    expect(created).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(await rowsOf(member)).toMatchObject([{ status: 'active', external_id: (await created.mock.results[0]!.value).subscriptionId }]);
    created.mockRestore();
    cancel.mockRestore();
  });
});
