// TST-AUTH-007: 10-minute access tokens, rotating 30-day refresh tokens bound to a device, and
// family revocation when a rotated refresh token is replayed.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, Secret } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { createPiiCipher } from '../crypto/pii.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository, type IdentityRepository } from './repository.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

const member = (repo: IdentityRepository, partyId: string, status: 'active' | 'closed' = 'active') =>
  repo.createUser({ partyId, phone: `+97250${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`, status, roles: ['member'], createdAt: '2026-10-19T08:00:00.000Z' });

async function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  await member(repo, 'p1');
  const svc = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  return { clock, repo, svc };
}

describe('TokenService (REQ-AUTH-007)', () => {
  it('issues a verifiable 10-minute access token and a refresh token bound to the device', async () => {
    const { svc, clock } = await setup();
    const pair = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    expect(Date.parse(pair.accessExpiresAt) - clock.now().getTime()).toBe(10 * 60_000);
    const principal = await svc.verifyAccess(pair.accessToken);
    expect(principal).toMatchObject({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    clock.advance(10 * 60_000 + 1);
    await expect(svc.verifyAccess(pair.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('refresh rotates: the old token stops working, the new one works, same session family', async () => {
    const { svc } = await setup();
    const first = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    const second = await svc.refresh(first.refreshToken, 'dev-a');
    expect(second.refreshToken).not.toBe(first.refreshToken);
    const p1 = await svc.verifyAccess(first.accessToken);
    const p2 = await svc.verifyAccess(second.accessToken);
    expect(p2.sessionId).toBe(p1.sessionId);
    const third = await svc.refresh(second.refreshToken, 'dev-a');
    expect(third.refreshToken).not.toBe(second.refreshToken);
  });

  it('replaying a rotated refresh token revokes the whole device family (REQ-AUTH-007)', async () => {
    const { svc } = await setup();
    const first = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    const second = await svc.refresh(first.refreshToken, 'dev-a');
    await expect(svc.refresh(first.refreshToken, 'dev-a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    // The legitimate holder of the newest token is locked out too: the family is gone.
    await expect(svc.refresh(second.refreshToken, 'dev-a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(svc.verifyAccess(second.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a refresh token presented from another device is refused and revokes the family', async () => {
    const { svc } = await setup();
    const pair = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    await expect(svc.refresh(pair.refreshToken, 'dev-b')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(svc.refresh(pair.refreshToken, 'dev-a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('refresh tokens expire after 30 days', async () => {
    const { svc, clock } = await setup();
    const pair = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    clock.advance(30 * 24 * 3_600_000 + 1);
    await expect(svc.refresh(pair.refreshToken, 'dev-a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('revoking a device family ends every session of that device, not the user\'s other devices', async () => {
    const { svc } = await setup();
    const a = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    const b = await svc.issue({ partyId: 'p1', deviceId: 'dev-b', roles: ['member'] });
    await svc.revokeDevice('p1', 'dev-a');
    await expect(svc.verifyAccess(a.accessToken)).rejects.toBeInstanceOf(DomainError);
    await expect(svc.verifyAccess(b.accessToken)).resolves.toMatchObject({ deviceId: 'dev-b' });
  });

  it('tokens for a different audience or issuer are rejected', async () => {
    const { svc } = await setup();
    const theirs = new InMemoryIdentityRepository();
    await member(theirs, 'p1');
    const other = new TokenService(theirs, await generateSigningKey(), { issuer: 'https://evil.example', audience: 'https://api.zuz.example' });
    const pair = await other.issue({ partyId: 'p1', deviceId: 'd', roles: ['member'] });
    await expect(svc.verifyAccess(pair.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('carries the recovery hold onto access tokens issued during it (REQ-AUTH-003)', async () => {
    const { svc, repo, clock } = await setup();
    await repo.setRestriction('p1', new Date(clock.now().getTime() + 24 * 3_600_000).toISOString(), 'otp_recovery');
    const pair = await svc.issue({ partyId: 'p1', deviceId: 'dev-a', roles: ['member'] });
    expect(pair.restrictedUntil).toBeTruthy();
    expect((await svc.verifyAccess(pair.accessToken)).restrictedUntil).toBe(pair.restrictedUntil);
  });
});

describe('TokenService writes a session against the account as it is (T-1889, REQ-AUTH-007)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => db.close());

  const kinds: [string, () => IdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  const refused = { code: 'UNAUTHENTICATED' };

  for (const [name, make] of kinds) {
    describe(name, () => {
      async function stack() {
        const clock = fixedClock() as AdvanceableClock;
        const repo = make();
        const partyId = randomUUID();
        await member(repo, partyId);
        const svc = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
        const input = { partyId, deviceId: 'dev-a', roles: ['member'] };
        return { clock, repo, svc, partyId, input };
      }
      const sessions = async (repo: IdentityRepository, partyId: string) => (await repo.listSessions(partyId)).map((x) => x.revokedReason ?? 'live');

      it('issue on a closed account or for an unknown party answers 401 and writes no session', async () => {
        const s = await stack();
        await s.repo.setUserStatus(s.partyId, 'closed');
        await expect(s.svc.issue(s.input)).rejects.toMatchObject(refused);
        expect(await sessions(s.repo, s.partyId)).toEqual([]);
        const unknown = randomUUID();
        await expect(s.svc.issue({ ...s.input, partyId: unknown })).rejects.toMatchObject(refused);
        expect(await sessions(s.repo, unknown)).toEqual([]);
      });

      it('a confirm that refuses leaves no session; one that passes runs on the transaction and the session is written', async () => {
        const s = await stack();
        await expect(s.svc.issue(s.input, async () => Promise.reject(new DomainError('UNAUTHENTICATED', 'no')))).rejects.toMatchObject(refused);
        expect(await sessions(s.repo, s.partyId)).toEqual([]);
        await s.svc.issue(s.input, async (tx) => expect((await tx.findUser(s.partyId))?.status).toBe('active'));
        expect(await sessions(s.repo, s.partyId)).toEqual(['live']);
      });

      const rolesOf = async (svc: TokenService, accessToken: string) => (await svc.verifyAccess(accessToken)).roles;

      it('a session has the roles the account holds when it is written, not the ones the caller read earlier', async () => {
        const s = await stack();
        await s.repo.setUserRoles(s.partyId, ['member', 'org_admin']);
        const read = (await s.repo.findUser(s.partyId))!.roles;
        expect(await rolesOf(s.svc, (await s.svc.issue({ partyId: s.partyId, deviceId: 'dev-a' })).accessToken)).toEqual(['member', 'org_admin']);
        await s.repo.setUserRoles(s.partyId, ['member']);
        for (const input of [{ partyId: s.partyId, deviceId: 'dev-a', roles: read }, { partyId: s.partyId, deviceId: 'dev-a' }]) {
          const pair = await s.svc.issue(input);
          expect(await rolesOf(s.svc, pair.accessToken)).toEqual(['member']);
          expect(await rolesOf(s.svc, (await s.svc.refresh(pair.refreshToken, 'dev-a')).accessToken)).toEqual(['member']);
        }
        // One creation instant for all three, so the list order says nothing: compare them as a set with counts.
        expect((await s.repo.listSessions(s.partyId)).map((x) => x.roles.join()).sort()).toEqual(['member', 'member', 'member,org_admin']);
      });

      it('a caller that names fewer roles than the account holds gets those alone', async () => {
        const s = await stack();
        await s.repo.setUserRoles(s.partyId, ['member', 'org_admin']);
        expect(await rolesOf(s.svc, (await s.svc.issue({ partyId: s.partyId, deviceId: 'dev-a', roles: ['member'] })).accessToken)).toEqual(['member']);
      });

      it('refresh on a closed account revokes the session and answers 401', async () => {
        const s = await stack();
        const pair = await s.svc.issue(s.input);
        await s.repo.setUserStatus(s.partyId, 'closed');
        await expect(s.svc.refresh(pair.refreshToken, 'dev-a')).rejects.toMatchObject(refused);
        expect(await sessions(s.repo, s.partyId)).toEqual(['account_closed']);
      });

      it('refresh of a session of an unknown party revokes it and answers 401', async () => {
        const s = await stack();
        const partyId = randomUUID();
        const token = `rt_${partyId}`;
        await s.repo.createSession({ sessionId: randomUUID(), partyId, deviceId: 'dev-a', roles: ['member'], currentRefreshHash: sha256Url(token), rotatedHashes: [], createdAt: s.clock.now().toISOString(), refreshExpiresAt: new Date(s.clock.now().getTime() + 60_000).toISOString() });
        await expect(s.svc.refresh(token, 'dev-a')).rejects.toMatchObject(refused);
        expect(await sessions(s.repo, partyId)).toEqual(['account_closed']);
      });

      it('two refreshes with one token give one pair', async () => {
        const s = await stack();
        const pair = await s.svc.issue(s.input);
        const out = await Promise.allSettled([s.svc.refresh(pair.refreshToken, 'dev-a'), s.svc.refresh(pair.refreshToken, 'dev-a')]);
        expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: refused });
        expect(await sessions(s.repo, s.partyId)).toEqual(['live']);
      });

      it('a session revoked after the refresh read it gives no pair and stays as it was revoked', async () => {
        const s = await stack();
        const pair = await s.svc.issue(s.input);
        const read = s.repo.findSessionByRefreshHash.bind(s.repo);
        s.repo.findSessionByRefreshHash = async (hash) => {
          const found = await read(hash);
          await s.repo.revokeSession(found!.session.sessionId, 'otp_recovery', s.clock.now().toISOString());
          return found;
        };
        await expect(s.svc.refresh(pair.refreshToken, 'dev-a')).rejects.toMatchObject(refused);
        const [after] = await s.repo.listSessions(s.partyId);
        expect(after).toMatchObject({ revokedReason: 'otp_recovery', currentRefreshHash: sha256Url(pair.refreshToken), rotatedHashes: [] });
      });

      it('refresh carries the hold the account has when it rotates', async () => {
        const s = await stack();
        const pair = await s.svc.issue(s.input);
        const until = new Date(s.clock.now().getTime() + 24 * 3_600_000).toISOString();
        await s.repo.setRestriction(s.partyId, until, 'otp_recovery');
        expect((await s.svc.refresh(pair.refreshToken, 'dev-a')).restrictedUntil).toBe(until);
      });
    });
  }
});
