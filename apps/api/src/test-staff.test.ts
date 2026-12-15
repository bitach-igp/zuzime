// T-1493 (TST-AUTH-009 (a) to (c)): the test staff helper makes real staff rows and a token the verifier accepts. (d) was a local run
// with the verifier's implied `admin` removed; T-1494 removed it for good (staff-token.test.ts).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeJwt, exportJWK, generateKeyPair } from 'jose';
import { Secret } from '@zuz/domain';
import { AuthSimulator, fixedClock } from '@zuz/ports';
import { StaffAuthService } from './admin/staff-auth.ts';
import { StaffRepository } from './admin/staff-repository.ts';
import { StaffTokenVerifier } from './admin/staff-token.ts';
import { staffStepUpKey } from './admin/staff-step-up.ts';
import { AuditService } from './audit/service.ts';
import { PostgresIdentityRepository } from './auth/pg-repository.ts';
import { CeremonyRateLimiter } from './auth/rate-limit.ts';
import { createPiiCipher } from './crypto/pii.ts';
import { createTestDatabase, type TestDatabase } from './test-db.ts';
import { staffFor } from './test-staff.ts';

const NOW = new Date('2026-12-14T09:00:00Z');
let db: TestDatabase;
let key: CryptoKey;
let verifier: StaffTokenVerifier;
let service: StaffAuthService;
const opts = () => ({ key, now: NOW });
const rows = async <R,>(text: string, p: unknown[] = []) => (await db.query<R>(text, p)).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  const clock = fixedClock(NOW.toISOString());
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  verifier = new StaffTokenVerifier({ jwks: [{ ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }], clock, repo: new StaffRepository(db, pii) });
  const limiter = new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
  service = new StaffAuthService({ repo: new StaffRepository(db, pii), port: new AuthSimulator(clock), audit: new AuditService(db), clock, limiter });
}, 60_000);
afterAll(async () => db.close());

describe('staffFor (T-1493)', () => {
  it('(a) makes an active account with exactly the named roles, one passkey, and a session resolveSession accepts', async () => {
    const s = await staffFor(db, 'a', ['finance'], opts());
    expect((await rows<{ status: string }>(`select status from identity.staff_account where id = $1`, [s.staffId]))[0]!.status).toBe('active');
    expect((await rows<{ role: string }>(`select role from identity.staff_role where staff_id = $1 and revoked_at is null`, [s.staffId])).map((r) => r.role)).toEqual(['finance']);
    expect(await rows(`select 1 from identity.staff_passkey where staff_id = $1 and revoked_at is null`, [s.staffId])).toHaveLength(1);
    expect(await service.resolveSession(s.sessionSecret, NOW)).toMatchObject({ sessionId: s.sessionId, staffId: s.staffId, roles: ['finance'] });
  });

  it('(a) roles are exactly those named: several, and none', async () => {
    const two = await staffFor(db, 'two', ['support', 'ops'], opts());
    const none = await staffFor(db, 'none', [], opts());
    expect((await service.resolveSession(two.sessionSecret, NOW)).roles).toEqual(['ops', 'support']);
    expect((await service.resolveSession(none.sessionSecret, NOW)).roles).toEqual([]);
    expect(decodeJwt(await two.token()).roles).toEqual(['support', 'ops']);
    expect(decodeJwt(await none.token()).roles).toEqual([]);
  });

  it('(b) the same label is the same account; two labels are two accounts with two e-mail indexes; other roles under a label throw', async () => {
    const first = await staffFor(db, 'a', ['finance'], opts());
    const again = await staffFor(db, 'a', ['finance'], opts());
    expect(again.staffId).toBe(first.staffId);
    expect(again.sessionId).toBe(first.sessionId);
    expect(await rows(`select 1 from identity.staff_account where id = $1`, [first.staffId])).toHaveLength(1);
    expect(await rows(`select 1 from identity.staff_session where staff_id = $1`, [first.staffId])).toHaveLength(1);
    const b = await staffFor(db, 'b', ['finance'], opts());
    expect(b.staffId).not.toBe(again.staffId);
    const idx = await rows<{ email_index: Uint8Array }>(`select email_index from identity.staff_account where id in ($1, $2)`, [again.staffId, b.staffId]);
    expect(new Set(idx.map((r) => Buffer.from(r.email_index).toString('hex'))).size).toBe(2);
    await expect(staffFor(db, 'a', ['ops'], opts())).rejects.toThrow(/already has roles/);
  });

  it('(b) another key, kid or ttl under a cached label throws instead of serving the first settings', async () => {
    await staffFor(db, 'k', ['ops'], opts());
    const other = (await generateKeyPair('ES256')).privateKey;
    await expect(staffFor(db, 'k', ['ops'], { key: other, now: NOW })).rejects.toThrow(/another key, kid or ttlSeconds/);
    await expect(staffFor(db, 'k', ['ops'], { ...opts(), kid: 'admin-2' })).rejects.toThrow(/another key, kid or ttlSeconds/);
    await expect(staffFor(db, 'k', ['ops'], { ...opts(), ttlSeconds: 3600 })).rejects.toThrow(/another key, kid or ttlSeconds/);
    await expect(staffFor(db, 'k', ['ops'], { ...opts(), kid: 'admin-1', ttlSeconds: 300 })).resolves.toBeDefined();
  });

  it('(c) the token verifies; sub is the staff id and sid is the live session', async () => {
    const s = await staffFor(db, 'c', ['compliance'], opts());
    const token = await s.token();
    const claims = decodeJwt(token);
    expect(claims.sub).toBe(s.staffId);
    expect(claims['sid']).toBe(s.sessionId);
    expect(claims['roles']).toEqual(['compliance']);
    const principal = await verifier.verify(token);
    expect(principal).toMatchObject({ kind: 'staff', partyId: s.staffId, subject: s.staffId, sid: s.sessionId, sessionId: staffStepUpKey(s.sessionId) });
    expect(principal.roles).toContain('compliance');
    expect(await rows<{ id: string }>(`select id from identity.staff_session where id = $1 and staff_id = $2 and revoked_at is null`, [s.sessionId, s.staffId])).toHaveLength(1);
    expect((await service.resolveSession(s.sessionSecret, NOW)).sessionId).toBe(claims['sid']);
  });

  it('a token issued at another time carries that time', async () => {
    const s = await staffFor(db, 'late', ['ops'], opts());
    const later = new Date(NOW.getTime() + 3600_000);
    expect(decodeJwt(await s.token(later)).iat).toBe(Math.floor(later.getTime() / 1000));
  });
});
