// T-1524 (ADR-019 decision 5, owner decision F8): FeeAuthorizationService grants, revokes and reads the live fee authorization, and
// requireLiveFeeAuthorization answers CONSENT_REQUIRED without one. PGlite with the real migrations; ids S1 to S15 are the card's.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { FEE_FLAG, FeeAuthorizationService, requireLiveFeeAuthorization, type FeeAccountHolder } from './fee-authorization.ts';

const NOW = new Date('2026-12-13T09:00:00Z');
const LATER = new Date('2026-12-15T09:00:00Z');
const IP = '203.0.113.7';
const HASH2 = 'b'.repeat(64);
let db: TestDatabase; // version 1 only
let db2: TestDatabase; // version 2 (not a placeholder) in force from 2026-12-14
const flagsOn = () => new StaticFlags(undefined, { [FEE_FLAG]: true });
const flagsOff = () => new StaticFlags(undefined, { [FEE_FLAG]: false });
const svcFor = (d: TestDatabase, o: { appEnv?: string; off?: boolean; at?: Date } = {}) =>
  new FeeAuthorizationService({ db: d, flags: o.off ? flagsOff() : flagsOn(), appEnv: o.appEnv ?? 'test', clock: () => o.at ?? NOW });

async function seed(d: TestDatabase, status = 'active', party?: string) {
  const institutionId = uuidv7();
  const enrolmentId = uuidv7();
  const partyId = party ?? uuidv7();
  await d.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institutionId]);
  await d.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, $4)`, [enrolmentId, institutionId, partyId, status]);
  return { institutionId, enrolmentId, partyId };
}
const input = async (svc: FeeAuthorizationService, s: { enrolmentId: string; partyId: string }, o: Record<string, unknown> = {}) => {
  const a = await svc.agreementInForce(NOW);
  return { enrolmentId: s.enrolmentId, partyId: s.partyId, agreementVersion: a.version, agreementHash: a.hash, ip: IP as string | undefined, deviceId: 'device-1', locale: 'en' as const, idempotencyKey: `key-${uuidv7()}`, ...o };
};
const count = async (d: TestDatabase, table = 'fee_authorization') => Number((await d.query<{ n: string }>(`select count(*) as n from billing.${table}`)).rows[0]!.n);
const code = (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => (e instanceof DomainError ? e.code : String(e)));

beforeAll(async () => {
  db = await createTestDatabase();
  db2 = await createTestDatabase();
  await db2.query(
    `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
     values (2, 'Monthly fee', 'דמי חודש', 'Real wording', 'נוסח אמיתי', 500, 'USD', $1, false, '2026-12-14T00:00:00Z', '2026-12-13T12:00:00Z')`,
    [HASH2],
  );
}, 120_000);
afterAll(async () => {
  await db.close();
  await db2.close();
});

describe('FeeAuthorizationService (T-1524)', () => {
  it('S1 flag off: grant is FEATURE_OFF and writes no row', async () => {
    const s = await seed(db);
    const svc = svcFor(db, { off: true });
    const before = await count(db);
    expect(await code(svc.grant(await input(svc, s), NOW))).toBe('FEATURE_OFF');
    expect(await count(db)).toBe(before);
  });

  it('S2 not prod: a grant on the placeholder succeeds, records everything and is live', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const r = await svc.grant(await input(svc, s), NOW);
    expect(r.replayed).toBe(false);
    expect(r.authorization).toMatchObject({ agreementVersion: 1, signerPartyId: s.partyId, signerRole: 'member', institutionId: s.institutionId, holder: { kind: 'member_enrolment', enrolmentId: s.enrolmentId } });
    expect(r.authorization.fee).toEqual({ minor: 0n, currency: 'USD' });
    const row = (await db.query<{ ip: string; dev: string; locale: string; v: number; hash: string }>(`select host(ip) as ip, device_id as dev, locale, agreement_version as v, agreement_hash as hash from billing.fee_authorization where id = $1`, [r.authorization.id])).rows[0]!;
    expect(row).toMatchObject({ ip: IP, dev: 'device-1', locale: 'en', v: 1, hash: r.authorization.agreementHash });
    expect((await svc.live({ kind: 'member_enrolment', enrolmentId: s.enrolmentId }, NOW))?.id).toBe(r.authorization.id);
  });

  it('S3 prod: the placeholder cannot be granted, and a directly inserted grant on it is not live', async () => {
    const s = await seed(db);
    const svc = svcFor(db, { appEnv: 'prod' });
    const before = await count(db);
    expect(await code(svc.grant(await input(svc, s), NOW))).toBe('FEATURE_OFF');
    expect(await count(db)).toBe(before);
    const a = await svc.agreementInForce(NOW);
    await db.asRole('club_app', (c) =>
      c.query(
        `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
         values ($1, 'member_enrolment', $2, $3, $4, 'member', 1, $5, 0, 'USD', '203.0.113.7', 'd', 'en', 'direct-key-1', $6)`,
        [uuidv7(), s.institutionId, s.enrolmentId, s.partyId, a.hash, NOW],
      ),
    );
    const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId: s.enrolmentId };
    expect(await svc.live(holder, NOW)).toBeUndefined();
    expect(await code(requireLiveFeeAuthorization(svc, holder, NOW))).toBe('CONSENT_REQUIRED');
    expect(await svcFor(db).live(holder, NOW)).toBeDefined(); // the same row is live outside prod
  });

  it('S4 prod with a non-placeholder version 2 in force: grant succeeds and is live', async () => {
    const s = await seed(db2);
    const svc = svcFor(db2, { appEnv: 'prod' });
    const a = await svc.agreementInForce(LATER);
    expect(a).toMatchObject({ version: 2, placeholder: false, fee: { minor: 500n, currency: 'USD' } });
    const r = await svc.grant({ ...(await input(svc, s)), agreementVersion: 2, agreementHash: HASH2 }, LATER);
    expect(r.authorization.fee).toEqual({ minor: 500n, currency: 'USD' });
    expect((await svc.live({ kind: 'member_enrolment', enrolmentId: s.enrolmentId }, LATER))?.id).toBe(r.authorization.id);
  });

  it('S5 a wrong hash or an older version: VALIDATION_FAILED naming the version in force, no row', async () => {
    const s = await seed(db2);
    const svc = svcFor(db2);
    const before = await count(db2);
    for (const bad of [{ agreementHash: 'c'.repeat(64) }, { agreementVersion: 1 }]) {
      const err = await svc.grant({ ...(await input(svc, s)), agreementVersion: 2, agreementHash: HASH2, ...bad }, LATER).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(err)).toContain('2');
      expect((err as DomainError & { extra?: unknown }).extra ?? (err as unknown as Record<string, unknown>)).toMatchObject({ agreementVersion: 2 });
    }
    expect(await count(db2)).toBe(before);
  });

  it('S6 another party, an unknown id and an invited enrolment: NOT_FOUND, no row', async () => {
    const s = await seed(db);
    const invited = await seed(db, 'invited');
    const svc = svcFor(db);
    const before = await count(db);
    expect(await code(svc.grant(await input(svc, s, { partyId: uuidv7() }), NOW))).toBe('NOT_FOUND');
    expect(await code(svc.grant(await input(svc, s, { enrolmentId: uuidv7() }), NOW))).toBe('NOT_FOUND');
    expect(await code(svc.grant(await input(svc, invited), NOW))).toBe('NOT_FOUND');
    expect(await count(db)).toBe(before);
  });

  it('S7 no IP: VALIDATION_FAILED, no row', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const before = await count(db);
    expect(await code(svc.grant(await input(svc, s, { ip: undefined }), NOW))).toBe('VALIDATION_FAILED');
    expect(await count(db)).toBe(before);
  });

  it('S8 the same key and body twice: one row, replayed; the same key with another enrolment: IDEMPOTENCY_CONFLICT', async () => {
    const s = await seed(db);
    const other = await seed(db, 'active', s.partyId); // the same member's second enrolment
    const svc = svcFor(db);
    const i = await input(svc, s);
    const first = await svc.grant(i, NOW);
    const second = await svc.grant(i, NOW);
    expect(second.replayed).toBe(true);
    expect(second.authorization.id).toBe(first.authorization.id);
    expect((await db.query(`select 1 from billing.fee_authorization where enrolment_id = $1`, [s.enrolmentId])).rows).toHaveLength(1);
    expect(await code(svc.grant({ ...i, enrolmentId: other.enrolmentId }, NOW))).toBe('IDEMPOTENCY_CONFLICT');
    expect(await code(svc.grant({ ...i, agreementHash: 'd'.repeat(64) }, NOW))).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('S9 a second grant under a new key on the same version while live: no new row, the live one returned', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const first = await svc.grant(await input(svc, s), NOW);
    const second = await svc.grant(await input(svc, s), NOW);
    expect(second).toMatchObject({ replayed: true });
    expect(second.authorization.id).toBe(first.authorization.id);
    expect((await db.query(`select 1 from billing.fee_authorization where enrolment_id = $1`, [s.enrolmentId])).rows).toHaveLength(1);
  });

  it('S10 version 2 published: the v1 grant is not live; a v2 grant supersedes it, leaving one non-revoked grant', async () => {
    const s = await seed(db2);
    const svc = svcFor(db2);
    const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId: s.enrolmentId };
    const v1 = await svc.grant(await input(svc, s), NOW);
    expect((await svc.live(holder, NOW))?.id).toBe(v1.authorization.id);
    expect(await svc.live(holder, LATER)).toBeUndefined();
    const v2 = await svc.grant({ ...(await input(svc, s)), agreementVersion: 2, agreementHash: HASH2 }, LATER);
    expect(v2.authorization.id).not.toBe(v1.authorization.id);
    const revs = (await db2.query<{ authorization_id: string; reason: string; revoked_by_party_id: string; revoked_at: Date; idempotency_key: string | null; ip: string }>(
      `select authorization_id, reason, revoked_by_party_id, revoked_at, idempotency_key, host(ip) as ip from billing.fee_authorization_revocation where authorization_id = $1`,
      [v1.authorization.id],
    )).rows;
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({ reason: 'superseded', revoked_by_party_id: s.partyId, idempotency_key: null, ip: IP });
    expect(new Date(revs[0]!.revoked_at).toISOString()).toBe(LATER.toISOString());
    const open = await db2.query(`select a.id from billing.fee_authorization a where a.enrolment_id = $1 and not exists (select 1 from billing.fee_authorization_revocation r where r.authorization_id = a.id)`, [s.enrolmentId]);
    expect(open.rows).toHaveLength(1);
    expect((await svc.live(holder, LATER))?.id).toBe(v2.authorization.id);
  });

  it('S11 revoke: one row with reason and IP, not live, CONSENT_REQUIRED, replay by key, new key NOT_FOUND, re-consent works', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const holder: FeeAccountHolder = { kind: 'member_enrolment', enrolmentId: s.enrolmentId };
    const g = await svc.grant(await input(svc, s), NOW);
    const key = `revoke-${uuidv7()}`;
    const rev = { enrolmentId: s.enrolmentId, partyId: s.partyId, ip: IP, reason: 'member' as const, idempotencyKey: key };
    const r1 = await svc.revoke(rev, NOW);
    expect(r1.replayed).toBe(false);
    expect(r1.authorization).toMatchObject({ id: g.authorization.id, revokedAt: NOW.toISOString(), revocationReason: 'member' });
    const rows = (await db.query<{ reason: string; ip: string }>(`select reason, host(ip) as ip from billing.fee_authorization_revocation where authorization_id = $1`, [g.authorization.id])).rows;
    expect(rows).toEqual([{ reason: 'member', ip: IP }]);
    expect(await svc.live(holder, NOW)).toBeUndefined();
    const err = await requireLiveFeeAuthorization(svc, holder, NOW).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('CONSENT_REQUIRED');
    expect(JSON.stringify(err)).not.toContain(s.partyId);
    expect((err as unknown as { extra?: unknown; consent?: unknown }).extra ?? err).toMatchObject({ consent: 'fee_authorization' });
    const r2 = await svc.revoke(rev, NOW);
    expect(r2.replayed).toBe(true);
    expect(r2.authorization.id).toBe(g.authorization.id);
    expect(await code(svc.revoke({ ...rev, idempotencyKey: `revoke-${uuidv7()}` }, NOW))).toBe('NOT_FOUND');
    expect(await code(svc.revoke({ ...rev, enrolmentId: (await seed(db, 'active', s.partyId)).enrolmentId }, NOW))).toBe('IDEMPOTENCY_CONFLICT');
    const again = await svc.grant(await input(svc, s), NOW);
    expect(again.authorization.id).not.toBe(g.authorization.id);
    expect((await svc.live(holder, NOW))?.id).toBe(again.authorization.id);
  });

  it('S12 revoke works with the flag off', async () => {
    const s = await seed(db);
    await svcFor(db).grant(await input(svcFor(db), s), NOW);
    const off = svcFor(db, { off: true });
    const r = await off.revoke({ enrolmentId: s.enrolmentId, partyId: s.partyId, ip: IP, reason: 'member' }, NOW);
    expect(r.authorization.revokedAt).toBe(NOW.toISOString());
  });

  it('S13 insert-only: no fee_authorization row changes across supersede and revoke', async () => {
    const s = await seed(db2);
    const svc = svcFor(db2);
    const snap = async () => (await db2.query(`select * from billing.fee_authorization where enrolment_id = $1 order by id`, [s.enrolmentId])).rows;
    const v1 = await svc.grant(await input(svc, s), NOW);
    const before = await snap();
    await svc.grant({ ...(await input(svc, s)), agreementVersion: 2, agreementHash: HASH2 }, LATER);
    await svc.revoke({ enrolmentId: s.enrolmentId, partyId: s.partyId, ip: IP, reason: 'member' }, LATER);
    const after = await snap();
    expect(after).toHaveLength(2);
    expect(after.find((r) => (r as { id: string }).id === v1.authorization.id)).toEqual(before[0]);
  });

  it('S14 two grants started together under different keys leave exactly one non-revoked grant', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const [a, b] = await Promise.all([svc.grant(await input(svc, s), NOW), svc.grant(await input(svc, s), NOW)]);
    expect(a.authorization.id).toBe(b.authorization.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect((await db.query(`select 1 from billing.fee_authorization where enrolment_id = $1`, [s.enrolmentId])).rows).toHaveLength(1);
  });

  it('S15 holders: live reads only its own kind; requireLiveFeeAuthorization accepts either', async () => {
    const s = await seed(db);
    const svc = svcFor(db);
    const g = await svc.grant(await input(svc, s), NOW);
    const inst: FeeAccountHolder = { kind: 'institution', institutionId: s.institutionId };
    expect(await svc.live(inst, NOW)).toBeUndefined();
    const a = await svc.agreementInForce(NOW);
    const signer = uuidv7();
    const id = uuidv7();
    await db.asRole('club_app', (c) =>
      c.query(
        `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
         values ($1, 'institution', $2, null, $3, 'institution_signatory', 1, $4, 0, 'USD', '203.0.113.9', 'd', 'en', 'inst-key-0001', $5)`,
        [id, s.institutionId, signer, a.hash, NOW],
      ),
    );
    const live = await svc.live(inst, NOW);
    expect(live).toMatchObject({ id, signerRole: 'institution_signatory', holder: { kind: 'institution', institutionId: s.institutionId } });
    expect((await requireLiveFeeAuthorization(svc, inst, NOW)).id).toBe(id);
    expect((await requireLiveFeeAuthorization(svc, { kind: 'member_enrolment', enrolmentId: s.enrolmentId }, NOW)).id).toBe(g.authorization.id);
  });
});
