// T-0313 on real Postgres (REQ-BIL-002, REQ-BIL-003): the race PGlite cannot show. Several requests for one member under different keys
// run on separate connections; the partial unique index lets exactly one request in, before the vendor is asked (T-2025). It runs
// only when TEST_PG_URL names a migrated Postgres 16 (the desktop checker does this, see handoff/desktop/T-0313-one-membership-per-member.md).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingError, type BillingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { OpsCases } from '../admin/cases.ts';
import { AuditService } from '../audit/service.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { sha256Url } from '../crypto/hash.ts';
import { FunderInvites } from './funder-invites.ts';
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
  afterEach(() => vi.restoreAllMocks());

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

  it.each(['cancel', 'accept'] as const)('a funder\'s cancel and the member\'s accept at the same time, the %s holding the invite first: the other waits and is refused', async (holder) => {
    const invites = new FunderInvites({ db, plans: new PlanService(db), memberships, flags: { isOn: async () => true } } as never);
    const [id, member, funder] = [uuidv7(), uuidv7(), uuidv7()];
    const token = `pg-invite-${id}`;
    await db.query(
      `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at)
       values ($1, $2, $3, 'Member', 'phone', '+15555550100', $4, 1, $5, 'open', $6, $7, $7)`,
      [id, `pg-inv-${id}`, funder, code, sha256Url(token), new Date(NOW.getTime() + 86_400_000), NOW],
    );
    await memberships.ensureCustomer(funder, 'f@example.com');
    const accept = () => invites.accept(token, member, NOW);
    const cancel = () => invites.cancel(funder, id, NOW);
    let other: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const startOther = async (run: () => Promise<unknown>): Promise<void> => {
      other = Promise.allSettled([run()]);
      await new Promise((r) => setTimeout(r, 300));
    };
    // The holder starts the other side while its own transaction is open, after it has taken the invite.
    if (holder === 'cancel') {
      const real = memberships.hasUnfinished.bind(memberships);
      vi.spyOn(memberships, 'hasUnfinished').mockImplementationOnce(async (...args) => {
        await startOther(accept);
        return real(...args);
      });
    } else {
      const locking = invites as unknown as { lockOpen(tx: unknown, i: string): Promise<void> };
      const real = locking.lockOpen.bind(invites);
      vi.spyOn(locking, 'lockOpen').mockImplementationOnce(async (tx, i) => {
        await real(tx, i);
        await startOther(cancel);
      });
    }
    await (holder === 'cancel' ? cancel() : accept());
    expect((await other!)[0]).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    const invite = (await db.query<{ status: string }>('select status from billing.funder_invite where id = $1', [id])).rows[0]!.status;
    expect(invite).toBe(holder === 'cancel' ? 'cancelled' : 'accepted');
    expect(await rowsOf(member)).toMatchObject(holder === 'cancel' ? [] : [{ status: 'active' }]);
    expect(await rowsOf(member)).toHaveLength(holder === 'cancel' ? 0 : 1);
  });

  it('a delayed second accept holding the invite while the request is being finished: both get the one membership', async () => {
    const invites = new FunderInvites({ db, plans: new PlanService(db), memberships, flags: { isOn: async () => true } } as never);
    const [id, member, funder] = [uuidv7(), uuidv7(), uuidv7()];
    const token = `pg-invite-${id}`;
    await db.query(
      `insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at)
       values ($1, $2, $3, 'Member', 'phone', '+15555550100', $4, 1, $5, 'open', $6, $7, $7)`,
      [id, `pg-inv-${id}`, funder, code, sha256Url(token), new Date(NOW.getTime() + 86_400_000), NOW],
    );
    await memberships.ensureCustomer(funder, 'f@example.com');
    const accept = () => invites.accept(token, member, NOW);
    let finisher: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const looking = memberships as unknown as { isLostKey(k: string): Promise<boolean> };
    const locking = invites as unknown as { lockOpen(tx: unknown, i: string): Promise<void> };
    const look = looking.isLostKey.bind(memberships);
    const lock = locking.lockOpen.bind(invites);
    // The second accept has seen no request yet; the first then records one and its answer is lost.
    vi.spyOn(looking, 'isLostKey').mockImplementationOnce(async (k) => {
      const real = billing.createSubscription.bind(billing);
      vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
        await real(input, key);
        throw new BillingError('PROVIDER_UNAVAILABLE', 'no answer');
      });
      await expect(accept()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      // Once the second holds the invite, a third call finishes the request.
      vi.spyOn(locking, 'lockOpen').mockImplementationOnce(async (tx, i) => {
        await lock(tx, i);
        finisher = Promise.allSettled([accept()]);
        await new Promise((r) => setTimeout(r, 300));
      });
      return look(k);
    });
    const second = await Promise.allSettled([accept()]);
    // A rejection shows its reason: neither side may be ended by the other's locks.
    expect([second[0]!, (await finisher!)[0]!].map((r) => (r.status === 'rejected' ? String(r.reason) : r.status))).toEqual(['fulfilled', 'fulfilled']);
    expect(await rowsOf(member)).toMatchObject([{ status: 'active' }]);
    expect((await db.query<{ status: string }>('select status from billing.funder_invite where id = $1', [id])).rows[0]!.status).toBe('accepted');
  });

  // T-2162: finance's resolution of an unanswered request against a call sent within the key's time and answered late.
  describe('a resolution against a late finish (T-2162)', () => {
    const HOUR = 3_600_000;
    const FINANCE = { subject: 'finance-pg', partyId: uuidv7(), role: 'finance', roles: ['finance'] };
    async function stale() {
      const [member, funder] = [uuidv7(), uuidv7()];
      const key = `pg-stale-${member}`;
      const make = (now: Date) => memberships.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: code }, now);
      vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'no answer'));
      await expect(make(NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      vi.restoreAllMocks();
      await expect(make(new Date(NOW.getTime() + 23 * HOUR))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      const id = (await rowsOf(member))[0]!.id;
      const caseId = (await db.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [`membership-unfinished:${id}`])).rows[0]!.id;
      const customerId = (await memberships.customerOf(funder))!;
      const live = async () => (await billing.subscriptionsByKey(customerId, key)).keyed.filter((s) => s.status !== 'cancelled').map((s) => s.subscriptionId);
      const resolve = (audit = new AuditService(db)) => new OpsCases(db, audit, undefined, memberships).decide(caseId, 'resolved', 'Checked', FINANCE, new Date(NOW.getTime() + 24 * HOUR));
      const late = () => make(new Date(NOW.getTime() + 23 * HOUR - 1));
      return { member, id, caseId, live, resolve, late };
    }
    /** Holds the next vendor call until `release`: `sent` says whether the vendor has made the subscription before that. */
    function hold(sent: boolean) {
      const real = billing.createSubscription.bind(billing);
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const waiting = new Promise<void>((r) => (reached = r));
      vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
        const early = sent ? await real(input, key) : undefined;
        reached();
        await gate;
        return early ?? real(input, key);
      });
      return { release, waiting };
    }

    it('the late call commits while the resolution that ends the request holds its row: none, and no live subscription', async () => {
      const t = await stale();
      const h = hold(false);
      const late = Promise.allSettled([t.late()]);
      await h.waiting;
      const audit = new AuditService(db);
      const record = audit.record.bind(audit);
      vi.spyOn(audit, 'record').mockImplementationOnce(async (...args) => {
        // The request's row is updated and not yet committed: the late call reaches it and waits.
        h.release();
        await new Promise((r) => setTimeout(r, 300));
        return record(...args);
      });
      await t.resolve(audit);
      expect((await late)[0]).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
      expect(await rowsOf(t.member)).toMatchObject([{ status: 'cancelled', external_id: null }]);
      expect(await t.live()).toEqual([]);
    });

    it('the resolution reads the subscription of a call not yet committed: one membership, linked once', async () => {
      const t = await stale();
      const h = hold(true);
      const late = Promise.allSettled([t.late()]);
      await h.waiting;
      await t.resolve();
      h.release();
      expect((await late)[0]).toMatchObject({ status: 'fulfilled', value: { id: t.id, status: 'active' } });
      const rows = await rowsOf(t.member);
      expect(rows).toMatchObject([{ status: 'active' }]);
      expect(await t.live()).toEqual([rows[0]!.external_id]);
    });

    it('both at once: one membership with the one live subscription, or none with none', async () => {
      for (let round = 0; round < 6; round++) {
        const t = await stale();
        const [late, resolved] = await Promise.allSettled([t.late(), t.resolve()]);
        expect(resolved.status).toBe('fulfilled');
        const rows = await rowsOf(t.member);
        expect(rows).toHaveLength(1);
        if (rows[0]!.status === 'active') {
          expect(await t.live()).toEqual([rows[0]!.external_id]);
          expect(late.status).toBe('fulfilled');
        } else {
          expect(rows[0]).toMatchObject({ status: 'cancelled', external_id: null });
          expect(await t.live()).toEqual([]);
          expect(late.status).toBe('rejected');
        }
      }
    });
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
