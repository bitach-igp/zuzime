// T-1527 (ADR-019 decision 5, owner decisions F8 and O2): the charge gate. PGlite with the real migrations, the real FeeAuthorizationService and the
// PlatformChargeSimulator. Every refusal is proved with the simulator's `writes === 0`. Ids G1 to G12 and G14 are the card's (G13, a repeated key, is replaced by the status replay of T-1530); G15 and G16 are the review additions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, PlatformChargeSimulator, platformChargeKey, type AdvanceableClock, fixedClock } from '@zuz/ports';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { FEE_FLAG, FeeAuthorizationService, type FeeAccountHolder } from './fee-authorization.ts';
import { PlatformFeeCharges } from './platform-fee-charges.ts';
import type { SqlClient } from '../db.ts';

const NOW = new Date('2026-12-15T09:00:00Z'); // version 2 (fee 500 USD, not a placeholder) is in force from 2026-12-14
const HASH2 = 'b'.repeat(64);
const HASH3 = 'c'.repeat(64);
const IP = '203.0.113.7';
const PROVIDER = 'sim';
let db: TestDatabase; // version 2 in force
let dbV1: TestDatabase; // only the placeholder version 1 (fee 0)
let dbV3: TestDatabase; // version 2, then version 3 from 2026-12-20
let dbBad: TestDatabase; // a placeholder version 2 with a non-zero fee (a bad seed)

const addVersion = (d: TestDatabase, v: number, hash: string, placeholder: boolean, effective: string) =>
  d.query(
    `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
     values ($1, 'Monthly fee', 'דמי חודש', 'Wording', 'נוסח', 500, 'USD', $2, $3, $4, '2026-12-13T12:00:00Z')`,
    [v, hash, placeholder, effective],
  );

beforeAll(async () => {
  [db, dbV1, dbV3, dbBad] = await Promise.all([createTestDatabase(), createTestDatabase(), createTestDatabase(), createTestDatabase()]);
  await addVersion(db, 2, HASH2, false, '2026-12-14T00:00:00Z');
  await addVersion(dbV3, 2, HASH2, false, '2026-12-14T00:00:00Z');
  await addVersion(dbV3, 3, HASH3, false, '2026-12-20T00:00:00Z');
  await addVersion(dbBad, 2, HASH2, true, '2026-12-14T00:00:00Z');
}, 180_000);
afterAll(async () => {
  await Promise.all([db.close(), dbV1.close(), dbV3.close(), dbBad.close()]);
});

interface Opts {
  d?: TestDatabase;
  flagOn?: boolean;
  appEnv?: string;
  port?: unknown;
  accountRefOf?: (h: FeeAccountHolder) => Promise<string | undefined>;
  wrapDb?: (d: TestDatabase) => TestDatabase;
}
function setup(o: Opts = {}) {
  const d = o.d ?? db;
  const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
  const sim = new PlatformChargeSimulator({ clock });
  const flags = new StaticFlags(undefined, { [FEE_FLAG]: o.flagOn ?? true });
  const authorizations = new FeeAuthorizationService({ db: d, flags, appEnv: o.appEnv ?? 'test', clock: () => clock.now() });
  const refs = new Map<string, string>();
  const charges = new PlatformFeeCharges({
    db: o.wrapDb ? o.wrapDb(d) : d,
    flags,
    authorizations,
    port: 'port' in o ? o.port : sim,
    provider: `${PROVIDER}-${uuidv7()}`, // a provider per setup: every simulator numbers its charges from chg_000001 and the (provider, external id) link is unique (T-1533 no longer ignores a link that does not insert)
    accountRefOf: o.accountRefOf ?? (async (h) => (h.kind === 'member_enrolment' ? refs.get(h.enrolmentId) : undefined)),
    clock: () => clock.now(),
  });
  return { d, sim, authorizations, charges, refs, clock };
}

async function seedMember(d: TestDatabase, status = 'active') {
  const institutionId = uuidv7();
  const enrolmentId = uuidv7();
  const partyId = uuidv7();
  await d.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institutionId]);
  await d.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, $4)`, [enrolmentId, institutionId, partyId, status]);
  return { institutionId, enrolmentId, partyId, holder: { kind: 'member_enrolment', enrolmentId } as FeeAccountHolder };
}
/** A member with a funded account and a live grant on the version in force. */
async function ready(o: Opts = {}, balance = 10_000n, status = 'active') {
  const t = setup(o);
  const m = await seedMember(t.d, status === 'active' ? 'active' : 'verified');
  const ref = `d:sim:${uuidv7()}`;
  t.refs.set(m.enrolmentId, ref);
  t.sim.seedAccount(ref, money(balance, 'USD'));
  const a = await t.authorizations.agreementInForce(NOW);
  // the grant is made while the flag is on, whatever the charge step sees afterwards
  const granting = new FeeAuthorizationService({ db: t.d, flags: new StaticFlags(undefined, { [FEE_FLAG]: true }), appEnv: o.appEnv ?? 'test', clock: () => NOW });
  await granting.grant({ enrolmentId: m.enrolmentId, partyId: m.partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP, deviceId: 'dev-1', locale: 'en', idempotencyKey: `grant-${uuidv7()}` }, NOW);
  return { ...t, ...m, ref };
}
const key = () => `monthly-fee:${uuidv7()}:2026-12`;
const code = (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e instanceof DomainError ? e.code : String(e)));
const rows = async (d: TestDatabase, table = 'platform_fee_charge') => Number((await d.query<{ n: string }>(`select count(*) as n from billing.${table}`)).rows[0]!.n);
const refRows = async (d: TestDatabase, type: string) => (await d.query<{ entity_id: string; external_id: string }>(`select entity_id, external_id from ops.external_ref where entity_type = $1`, [type])).rows;
const input = (holder: FeeAccountHolder, k = key()) => ({ holder, idempotencyKey: k, description: 'Zuz monthly fee' });

describe('PlatformFeeCharges.charge (T-1527)', () => {
  it('G1 flag off with a live authorization and a funded account: FEATURE_OFF, no vendor write, no row', async () => {
    const t = await ready({ flagOn: false });
    const before = await rows(t.d);
    expect(await code(t.charges.charge(input(t.holder), NOW))).toBe('FEATURE_OFF');
    expect(t.sim.writes).toBe(0);
    expect(t.sim.calls).toHaveLength(0);
    expect(await rows(t.d)).toBe(before);
  });

  it('G2 fee 0 skips before the authorization is read, with or without an authorization', async () => {
    const t = setup({ d: dbV1 });
    const m = await seedMember(dbV1);
    t.refs.set(m.enrolmentId, 'd:sim:x');
    t.sim.seedAccount('d:sim:x', money(10_000n, 'USD'));
    const before = await rows(dbV1);
    expect(await t.charges.charge(input(m.holder), NOW)).toEqual({ status: 'skipped', reason: 'zero_fee' });
    // with a grant on the placeholder too
    const a = await t.authorizations.agreementInForce(NOW);
    await t.authorizations.grant({ enrolmentId: m.enrolmentId, partyId: m.partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP, deviceId: 'd', locale: 'en', idempotencyKey: `grant-${uuidv7()}` }, NOW);
    expect(await t.charges.charge(input(m.holder), NOW)).toEqual({ status: 'skipped', reason: 'zero_fee' });
    expect(t.sim.writes).toBe(0);
    expect(await rows(dbV1)).toBe(before);
    expect(await rows(dbV1, 'fee_authorization_revocation')).toBe(0);
  });

  it('G3 no authorization ever granted: CONSENT_REQUIRED naming fee_authorization, no vendor write', async () => {
    const t = setup();
    const m = await seedMember(db);
    t.refs.set(m.enrolmentId, 'd:sim:y');
    t.sim.seedAccount('d:sim:y', money(10_000n, 'USD'));
    const err = await t.charges.charge(input(m.holder), NOW).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('CONSENT_REQUIRED');
    expect((err as DomainError).extra).toMatchObject({ consent: 'fee_authorization' });
    expect(t.sim.writes).toBe(0);
  });

  it('G4 granted then revoked, a new key: CONSENT_REQUIRED, no vendor write', async () => {
    const t = await ready();
    await t.authorizations.revoke({ enrolmentId: t.enrolmentId, partyId: t.partyId, ip: IP, reason: 'member' }, NOW);
    expect(await code(t.charges.charge(input(t.holder), NOW))).toBe('CONSENT_REQUIRED');
    expect(t.sim.writes).toBe(0);
  });

  it('G5 granted on version 2, version 3 published, a new key: CONSENT_REQUIRED, no vendor write', async () => {
    const t = await ready({ d: dbV3 });
    t.clock.advance(6 * 24 * 3600 * 1000); // 2026-12-21: version 3 in force
    expect(await code(t.charges.charge(input(t.holder), t.clock.now()))).toBe('CONSENT_REQUIRED');
    expect(t.sim.writes).toBe(0);
  });

  it('G6 prod with a grant directly on a placeholder version with a non-zero fee: CONSENT_REQUIRED, no vendor write', async () => {
    const t = setup({ d: dbBad, appEnv: 'prod' });
    const m = await seedMember(dbBad);
    t.refs.set(m.enrolmentId, 'd:sim:z');
    t.sim.seedAccount('d:sim:z', money(10_000n, 'USD'));
    await dbBad.asRole('club_app', (c: SqlClient) =>
      c.query(
        `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
         values ($1, 'member_enrolment', $2, $3, $4, 'member', 2, $5, 500, 'USD', '203.0.113.7', 'd', 'en', 'direct-key-g6', $6)`,
        [uuidv7(), m.institutionId, m.enrolmentId, m.partyId, HASH2, NOW],
      ),
    );
    expect(await code(t.charges.charge(input(m.holder), NOW))).toBe('CONSENT_REQUIRED');
    expect(t.sim.writes).toBe(0);
  });

  it('G7 live authorization but the port is not a PlatformChargePort: FEATURE_OFF, no row', async () => {
    for (const port of [new MemberAccountSimulator(), undefined]) {
      const t = await ready({ port });
      const before = await rows(t.d);
      expect(await code(t.charges.charge(input(t.holder), NOW))).toBe('FEATURE_OFF');
      expect(await rows(t.d)).toBe(before);
    }
  });

  it('G8 a new charge: one call with 500 USD and the derived key, one attempt row, one source link, one charge link', async () => {
    const t = await ready();
    const k = key();
    const out = await t.charges.charge(input(t.holder, k), NOW);
    expect(out).toMatchObject({ status: 'pending', replayed: false, amount: { minor: 500n, currency: 'USD' } });
    if (out.status !== 'pending') throw new Error('unreachable');
    const live = await t.authorizations.live(t.holder, NOW);
    expect(out.authorizationId).toBe(live!.id);
    expect(t.sim.writes).toBe(1);
    expect(t.sim.calls).toHaveLength(1);
    expect(t.sim.calls[0]).toMatchObject({ sourceAccountRef: t.ref, amount: { minor: 500n, currency: 'USD' }, idempotencyKey: platformChargeKey(k) });
    expect(t.sim.calls[0]!.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const attempts = (await t.d.query<{ id: string; idempotency_key: string; authorization_id: string; amount_minor: string; currency: string }>(`select id, idempotency_key, authorization_id, amount_minor, currency from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ authorization_id: live!.id, currency: 'USD' });
    expect(BigInt(attempts[0]!.amount_minor)).toBe(500n);
    const src = (await refRows(t.d, 'platform_fee_charge_source')).filter((r) => r.entity_id === attempts[0]!.id);
    expect(src).toEqual([{ entity_id: attempts[0]!.id, external_id: `src:${attempts[0]!.id}:${t.ref}` }]);
    const link = (await refRows(t.d, 'platform_fee_charge')).filter((r) => r.entity_id === attempts[0]!.id);
    expect(link).toEqual([{ entity_id: attempts[0]!.id, external_id: out.chargeRef }]);
  });

  it('G9 grant, charge, revoke, charge under a NEW key: CONSENT_REQUIRED and writes still 1', async () => {
    const t = await ready();
    await t.charges.charge(input(t.holder), NOW);
    expect(t.sim.writes).toBe(1);
    await t.authorizations.revoke({ enrolmentId: t.enrolmentId, partyId: t.partyId, ip: IP, reason: 'member' }, NOW);
    expect(await code(t.charges.charge(input(t.holder), NOW))).toBe('CONSENT_REQUIRED');
    expect(t.sim.writes).toBe(1);
  });

  it('G10 insufficient balance: rejected INSUFFICIENT_FUNDS is returned, linked, and not retried', async () => {
    const t = await ready({}, 100n);
    const k = key();
    const out = await t.charges.charge(input(t.holder, k), NOW);
    expect(out).toMatchObject({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS', replayed: false });
    expect(t.sim.calls).toHaveLength(1);
    const id = (await t.d.query<{ id: string }>(`select id from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows[0]!.id;
    expect((await refRows(t.d, 'platform_fee_charge')).filter((r) => r.entity_id === id && out.status === 'rejected' && r.external_id === out.chargeRef)).toHaveLength(1);
  });

  it('G11 the outage fixture: PROVIDER_UNAVAILABLE as a DomainError; the attempt and its source exist, no charge link', async () => {
    const t = await ready();
    t.refs.set(t.enrolmentId, 'd:sim:outage');
    const k = key();
    expect(await code(t.charges.charge(input(t.holder, k), NOW))).toBe('PROVIDER_UNAVAILABLE');
    const a = (await t.d.query<{ id: string }>(`select id from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows;
    expect(a).toHaveLength(1);
    expect((await refRows(t.d, 'platform_fee_charge_source')).filter((r) => r.entity_id === a[0]!.id)).toHaveLength(1);
    expect((await refRows(t.d, 'platform_fee_charge')).filter((r) => r.entity_id === a[0]!.id)).toHaveLength(0);
  });

  it('G12 an institution holder with a live authorization and no account lookup: NOT_FOUND, no vendor write', async () => {
    const t = setup();
    const m = await seedMember(db);
    const a = await t.authorizations.agreementInForce(NOW);
    await db.asRole('club_app', (c: SqlClient) =>
      c.query(
        `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
         values ($1, 'institution', $2, null, $3, 'institution_signatory', $4, $5, 500, 'USD', '203.0.113.7', 'd', 'en', 'direct-key-g12', $6)`,
        [uuidv7(), m.institutionId, m.partyId, a.version, a.hash, NOW],
      ),
    );
    const holder: FeeAccountHolder = { kind: 'institution', institutionId: m.institutionId };
    expect(await code(t.charges.charge(input(holder), NOW))).toBe('NOT_FOUND');
    expect(t.sim.writes).toBe(0);
  });

  it('G15 (review) a failed source link rolls back the attempt and makes no vendor call', async () => {
    const wrapDb = (d: TestDatabase): TestDatabase => {
      const wrapTx = (tx: SqlClient): SqlClient => ({
        ...tx,
        query: (async (sql: string, params?: unknown[]) => {
          // a concurrent writer already holds this (provider, external_id): the real insert then does nothing
          if (/insert into ops\.external_ref/.test(sql) && params?.[0] === 'platform_fee_charge_source') await tx.query(sql, params);
          return tx.query(sql, params);
        }) as SqlClient['query'],
      });
      return { ...d, query: d.query.bind(d), transaction: (fn: (tx: SqlClient) => Promise<unknown>) => d.transaction((tx) => fn(wrapTx(tx))) } as unknown as TestDatabase;
    };
    const t = await ready({ wrapDb });
    const k = key();
    expect(await code(t.charges.charge(input(t.holder, k), NOW))).toBe('IDEMPOTENCY_CONFLICT');
    expect(t.sim.calls).toHaveLength(0);
    expect(t.sim.writes).toBe(0);
    expect((await t.d.query(`select 1 from billing.platform_fee_charge where idempotency_key = $1`, [k])).rows).toHaveLength(0);
    expect((await refRows(t.d, 'platform_fee_charge_source')).filter((r) => r.external_id.endsWith(`:${t.ref}`))).toHaveLength(0); // the whole transaction rolled back
  });

  it('G16 (review) an enrolment that is not active or verified is not charged even with a live grant: NOT_FOUND, no vendor write, no row', async () => {
    for (const status of ['removed', 'declined', 'invited']) {
      const t = await ready();
      await t.d.query(`update org.member set status = $1 where id = $2`, [status, t.enrolmentId]);
      const before = await rows(t.d);
      expect(await t.authorizations.live(t.holder, NOW)).toBeDefined(); // the grant is still live: the enrolment check is the protection
      expect(await code(t.charges.charge(input(t.holder), NOW))).toBe('NOT_FOUND');
      expect(t.sim.writes).toBe(0);
      expect(t.sim.calls).toHaveLength(0);
      expect(await rows(t.d)).toBe(before);
    }
    const t = await ready({}, 10_000n, 'verified');
    expect((await t.charges.charge(input(t.holder), NOW)).status).toBe('pending'); // verified is chargeable
  });
});
