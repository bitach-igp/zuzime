// T-1523 (ADR-019 decision 5, owner decision F8): the insert-only fee authorization record, on PGlite as `club_app` where a grant matters.
// A1 tables and seed, A2 hash rule, A3 grant and revoke, A4 no update or delete, A5 revocations, A6 checks, A7 keys, A7b holder shape, A7c platform fee charge.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { SqlClient } from '../db.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

const AT = '2026-12-13T09:00:00Z';
type Grant = Partial<{
  id: string; holder_kind: string; institution_id: string; enrolment_id: string | null; signer_party_id: string; signer_role: string;
  agreement_version: number; monthly_fee_minor: bigint; locale: string; idempotency_key: string;
}>;
const grantSql = `insert into billing.fee_authorization
  (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'USD', '203.0.113.7', 'device-1', $10, $11, $12)`;
const grant = (c: SqlClient, g: Grant = {}) => {
  const id = g.id ?? uuidv7();
  return c
    .query(grantSql, [
      id, g.holder_kind ?? 'member_enrolment', g.institution_id ?? uuidv7(), g.enrolment_id === undefined ? uuidv7() : g.enrolment_id,
      g.signer_party_id ?? uuidv7(), g.signer_role ?? 'member', g.agreement_version ?? 1, 'a'.repeat(64), g.monthly_fee_minor ?? 0n,
      g.locale ?? 'en', g.idempotency_key ?? `key-${id}`, AT,
    ])
    .then(() => id);
};
const revoke = (c: SqlClient, authId: string, by: string, key: string | null, reason = 'member') =>
  c.query(
    `insert into billing.fee_authorization_revocation (id, authorization_id, revoked_by_party_id, reason, ip, idempotency_key, revoked_at) values ($1, $2, $3, $4, null, $5, $6)`,
    [uuidv7(), authId, by, reason, key, AT],
  );
const charge = (c: SqlClient, authId: string, key: string, amount = 500) =>
  c.query(
    `insert into billing.platform_fee_charge (id, idempotency_key, authorization_id, amount_minor, currency, description, attempted_at) values ($1, $2, $3, $4, 'USD', 'Monthly fee', $5)`,
    [uuidv7(), key, authId, amount, AT],
  );
const asApp = <T,>(fn: (c: SqlClient) => Promise<T>) => db.asRole('club_app', fn);
const denied = (fn: (c: SqlClient) => Promise<unknown>) => expect(asApp(fn)).rejects.toThrow(/permission denied/);

describe('billing fee authorization (T-1523)', () => {
  it('A1 the four tables exist with the seed agreement version 1 (placeholder, fee 0 USD)', async () => {
    const cols = await db.query<{ table_name: string }>(
      `select distinct table_name from information_schema.columns where table_schema = 'billing' and table_name in ('fee_agreement_version','fee_authorization','fee_authorization_revocation','platform_fee_charge')`,
    );
    expect(cols.rows.map((r) => r.table_name).sort()).toEqual(['fee_agreement_version', 'fee_authorization', 'fee_authorization_revocation', 'platform_fee_charge']);
    const seed = await db.query<{ version: number; placeholder: boolean; monthly_fee_minor: bigint; currency: string }>(`select * from billing.fee_agreement_version`);
    expect(seed.rows).toHaveLength(1);
    expect(seed.rows[0]).toMatchObject({ version: 1, placeholder: true, currency: 'USD' });
    expect(BigInt(seed.rows[0]!.monthly_fee_minor)).toBe(0n);
  });

  it('A2 the seed hash is the sha256 of the documented rule', async () => {
    const r = await db.query<{ version: number; monthly_fee_minor: bigint; currency: string; body_en: string; body_he: string; hash: string }>(
      `select version, monthly_fee_minor, currency, body_en, body_he, hash from billing.fee_agreement_version where version = 1`,
    );
    const v = r.rows[0]!;
    expect(v.body_en.startsWith('[PLACEHOLDER: counsel supplies this wording; it cannot be accepted in production]')).toBe(true);
    const text = ['fee_agreement', String(v.version), String(v.monthly_fee_minor), v.currency, v.body_en, v.body_he].join('\n');
    expect(v.hash).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
  });

  it('A3 club_app inserts a grant and its revocation and reads both', async () => {
    const party = uuidv7();
    await asApp(async (c) => {
      const id = await grant(c, { signer_party_id: party });
      await revoke(c, id, party, 'revoke-key-1');
      expect((await c.query(`select id from billing.fee_authorization where id = $1`, [id])).rows).toHaveLength(1);
      expect((await c.query(`select id from billing.fee_authorization_revocation where authorization_id = $1`, [id])).rows).toHaveLength(1);
    });
  });

  it('A4 club_app cannot update or delete the record, nor write an agreement version', async () => {
    await denied((c) => c.query(`update billing.fee_authorization set ip = '127.0.0.1'`));
    await denied((c) => c.query(`delete from billing.fee_authorization`));
    await denied((c) => c.query(`update billing.fee_authorization_revocation set reason = 'staff'`));
    await denied((c) => c.query(`delete from billing.fee_authorization_revocation`));
    await denied((c) =>
      c.query(`insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at) values (2, 't', 't', 'b', 'b', 0, 'USD', '${'a'.repeat(64)}', false, now(), now())`),
    );
    await denied((c) => c.query(`update billing.fee_agreement_version set placeholder = false`));
  });

  it('A5 one revocation per authorization; null keys never collide; a key repeats only per party', async () => {
    const party = uuidv7();
    await asApp(async (c) => {
      const a = await grant(c, { signer_party_id: party });
      await revoke(c, a, party, 'five-key-aaa');
      await expect(revoke(c, a, party, 'five-key-bbb')).rejects.toThrow(/unique|duplicate/i);
      const b = await grant(c);
      const d = await grant(c);
      await revoke(c, b, party, null, 'superseded');
      await revoke(c, d, party, null, 'superseded');
      const e = await grant(c);
      await expect(revoke(c, e, party, 'five-key-aaa')).rejects.toThrow(/unique|duplicate/i);
    });
  });

  it('A6 a missing version, a negative fee, a bad locale and a short key are refused', async () => {
    await asApp(async (c) => {
      await expect(grant(c, { agreement_version: 99 })).rejects.toThrow(/foreign key/i);
      await expect(grant(c, { monthly_fee_minor: -1n })).rejects.toThrow(/check/i);
      await expect(grant(c, { locale: 'fr' })).rejects.toThrow(/check/i);
      await expect(grant(c, { idempotency_key: '1234567' })).rejects.toThrow(/check/i);
    });
  });

  it('A7 the same signer and key twice fails; another signer may reuse the key', async () => {
    const s = uuidv7();
    await asApp(async (c) => {
      await grant(c, { signer_party_id: s, idempotency_key: 'seven-key-1' });
      await expect(grant(c, { signer_party_id: s, idempotency_key: 'seven-key-1' })).rejects.toThrow(/unique|duplicate/i);
      await expect(grant(c, { signer_party_id: uuidv7(), idempotency_key: 'seven-key-1' })).resolves.toBeTruthy();
    });
  });

  it('A7b holder shape ties enrolment_id to holder_kind; the institution path is allowed', async () => {
    await asApp(async (c) => {
      await expect(grant(c, { holder_kind: 'member_enrolment', enrolment_id: null })).rejects.toThrow(/fee_authorization_holder/);
      await expect(grant(c, { holder_kind: 'institution', signer_role: 'institution_signatory', enrolment_id: uuidv7() })).rejects.toThrow(/fee_authorization_holder/);
      await expect(grant(c, { holder_kind: 'institution', signer_role: 'institution_signatory', enrolment_id: null })).resolves.toBeTruthy();
      await expect(grant(c, { holder_kind: 'chapter' })).rejects.toThrow(/check/i);
      await expect(grant(c, { signer_role: 'funder' })).rejects.toThrow(/check/i);
    });
  });

  it('A7c platform_fee_charge is insert-only, unique per key, and never zero', async () => {
    await asApp(async (c) => {
      const a = await grant(c);
      await charge(c, a, 'charge-key-1');
      await expect(charge(c, a, 'charge-key-1')).rejects.toThrow(/unique|duplicate/i);
      await expect(charge(c, a, 'charge-key-2', 0)).rejects.toThrow(/check/i);
    });
    await denied((c) => c.query(`update billing.platform_fee_charge set amount_minor = 1`));
    await denied((c) => c.query(`delete from billing.platform_fee_charge`));
  });
});
