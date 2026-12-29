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

describe('signOut ends one device (T-1742, REQ-AUTH-007)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => db.close());

  const kinds: [string, () => IdentityRepository][] = [
    ['in memory', () => new InMemoryIdentityRepository()],
    ['Postgres (PGlite)', () => new PostgresIdentityRepository(db, pii)],
  ];
  const refused = { code: 'UNAUTHENTICATED' };
  const PUSH = 'ExponentPushToken[one]';

  for (const [name, make] of kinds) {
    describe(name, () => {
      async function stack() {
        const clock = fixedClock() as AdvanceableClock;
        const repo = make();
        const partyId = randomUUID();
        // Install ids are of this test alone: the PGlite database is shared by the block.
        const [phone, tablet] = [`phone-${partyId}`, `tablet-${partyId}`];
        await member(repo, partyId);
        const svc = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
        const signIn = (deviceId = phone, who = partyId) => svc.issue({ partyId: who, deviceId });
        const addDevice = async (deviceId: string, pushToken?: string, who = partyId) => {
          const at = clock.now().toISOString();
          await repo.upsertDevice({ partyId: who, deviceId, firstSeenAt: at, lastSeenAt: at, ...(pushToken ? { pushToken } : {}) });
        };
        const pushOf = async (deviceId: string, who = partyId) => (await repo.listDevices(who)).find((d) => d.deviceId === deviceId)?.pushToken;
        const reasons = async (who = partyId) => (await repo.listSessions(who)).map((x) => x.revokedReason ?? 'live').sort();
        return { clock, repo, svc, partyId, phone, tablet, signIn, addDevice, pushOf, reasons };
      }

      it('a current token ends the session, its access token and its refresh family, with the reason signed_out', async () => {
        const s = await stack();
        const pair = await s.signIn();
        await expect(s.svc.signOut(pair.refreshToken)).resolves.toBeUndefined();
        await expect(s.svc.verifyAccess(pair.accessToken)).rejects.toMatchObject(refused);
        await expect(s.svc.refresh(pair.refreshToken, s.phone)).rejects.toMatchObject(refused);
        expect(await s.reasons()).toEqual(['signed_out']);
      });

      it('an already rotated token of a live family ends it the same way, the newest token included', async () => {
        const s = await stack();
        const first = await s.signIn();
        const second = await s.svc.refresh(first.refreshToken, s.phone);
        await expect(s.svc.signOut(first.refreshToken)).resolves.toBeUndefined();
        await expect(s.svc.verifyAccess(second.accessToken)).rejects.toMatchObject(refused);
        await expect(s.svc.refresh(second.refreshToken, s.phone)).rejects.toMatchObject(refused);
        expect(await s.reasons()).toEqual(['signed_out']);
      });

      it('two sessions on one device both end; another device of the member stays signed in and keeps its push token', async () => {
        const s = await stack();
        const [a, b, other] = [await s.signIn(), await s.signIn(), await s.signIn(s.tablet)];
        await s.addDevice(s.phone, PUSH);
        await s.addDevice(s.tablet, 'ExponentPushToken[tablet]');
        await s.svc.signOut(a.refreshToken);
        await expect(s.svc.verifyAccess(b.accessToken)).rejects.toMatchObject(refused);
        await expect(s.svc.verifyAccess(other.accessToken)).resolves.toMatchObject({ deviceId: s.tablet });
        expect(await s.reasons()).toEqual(['live', 'signed_out', 'signed_out']);
        expect([await s.pushOf(s.phone), await s.pushOf(s.tablet)]).toEqual([undefined, 'ExponentPushToken[tablet]']);
      });

      it('two members on one device id: the caller alone is signed out, and the other keeps the push token', async () => {
        const s = await stack();
        const other = randomUUID();
        await member(s.repo, other);
        const [mine, theirs] = [await s.signIn(), await s.signIn(s.phone, other)];
        await s.addDevice(s.phone, PUSH);
        await s.addDevice(s.phone, PUSH, other);
        await s.svc.signOut(mine.refreshToken);
        await expect(s.svc.verifyAccess(theirs.accessToken)).resolves.toMatchObject({ partyId: other });
        expect([await s.reasons(), await s.reasons(other)]).toEqual([['signed_out'], ['live']]);
        expect([await s.pushOf(s.phone), await s.pushOf(s.phone, other)]).toEqual([undefined, PUSH]);
      });

      it('the sign-out clears the push token without reading it (T-2242, TST-AUTH-007, TST-NOT-001)', async () => {
        const s = await stack();
        const pair = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        const read = s.repo.listDevices;
        s.repo.listDevices = async () => Promise.reject(new Error('a token was read'));
        await s.svc.signOut(pair.refreshToken);
        s.repo.listDevices = read;
        expect(await s.pushOf(s.phone)).toBeUndefined();
        expect(await s.reasons()).toEqual(['signed_out']);
      });

      it('a device with no row, and one with no push token, sign out without an error', async () => {
        const s = await stack();
        await expect(s.svc.signOut((await s.signIn()).refreshToken)).resolves.toBeUndefined();
        await s.addDevice(s.phone);
        await expect(s.svc.signOut((await s.signIn()).refreshToken)).resolves.toBeUndefined();
        expect(await s.reasons()).toEqual(['signed_out', 'signed_out']);
      });

      it('any token of an ended family leaves a newer session of the device, and its push token, alone', async () => {
        const s = await stack();
        const first = await s.signIn();
        const second = await s.svc.refresh(first.refreshToken, s.phone);
        await s.svc.signOut(second.refreshToken);
        const newer = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        for (const old of [first.refreshToken, second.refreshToken]) await expect(s.svc.signOut(old)).resolves.toBeUndefined();
        await expect(s.svc.verifyAccess(newer.accessToken)).resolves.toMatchObject({ deviceId: s.phone });
        expect(await s.reasons()).toEqual(['live', 'signed_out']);
        expect(await s.pushOf(s.phone)).toBe(PUSH);
      });

      it('a family that ended after the sign-out looked it up counts as ended: the session begun since stays', async () => {
        const s = await stack();
        const pair = await s.signIn();
        const read = s.repo.findSessionByRefreshHash;
        let newer: { accessToken: string } | undefined;
        s.repo.findSessionByRefreshHash = async (hash) => {
          const found = await read.call(s.repo, hash);
          s.repo.findSessionByRefreshHash = read;
          await s.svc.signOut(pair.refreshToken);
          newer = await s.signIn();
          return found;
        };
        await s.svc.signOut(pair.refreshToken);
        await expect(s.svc.verifyAccess(newer!.accessToken)).resolves.toMatchObject({ deviceId: s.phone });
        expect(await s.reasons()).toEqual(['live', 'signed_out']);
      });

      it('a family past its 30 days has ended: its own session is closed as expired and a newer one of the device stays', async () => {
        const s = await stack();
        const old = await s.signIn();
        s.clock.advance(30 * 24 * 3_600_000);
        const newer = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        await expect(s.svc.signOut(old.refreshToken)).resolves.toBeUndefined();
        await expect(s.svc.verifyAccess(newer.accessToken)).resolves.toMatchObject({ deviceId: s.phone });
        expect(await s.reasons()).toEqual(['expired', 'live']);
        expect(await s.pushOf(s.phone)).toBe(PUSH);
      });

      it('an unknown token and a second call change nothing and do not throw', async () => {
        const s = await stack();
        const pair = await s.signIn();
        await expect(s.svc.signOut(`rt_${randomBytes(32).toString('base64url')}`)).resolves.toBeUndefined();
        expect(await s.reasons()).toEqual(['live']);
        await s.svc.signOut(pair.refreshToken);
        const after = await s.repo.listSessions(s.partyId);
        s.clock.advance(1_000);
        await expect(s.svc.signOut(pair.refreshToken)).resolves.toBeUndefined();
        expect(await s.repo.listSessions(s.partyId)).toEqual(after);
      });

      it('is one transaction: when the push token cannot be cleared the sessions stay as they were', async () => {
        const s = await stack();
        const pair = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        s.repo.dropPushToken = async () => Promise.reject(new Error('store down'));
        await expect(s.svc.signOut(pair.refreshToken)).rejects.toThrow('store down');
        expect(await s.reasons()).toEqual(['live']);
      });

      it('a session with no account behind it is ended too', async () => {
        const s = await stack();
        const [partyId, token] = [randomUUID(), `rt_${randomUUID()}`];
        await s.repo.createSession({ sessionId: randomUUID(), partyId, deviceId: s.phone, roles: ['member'], currentRefreshHash: sha256Url(token), rotatedHashes: [], createdAt: s.clock.now().toISOString(), refreshExpiresAt: new Date(s.clock.now().getTime() + 60_000).toISOString() });
        await s.svc.signOut(token);
        expect(await s.reasons(partyId)).toEqual(['signed_out']);
      });

      // T-2151: a device's push token ends with the last live session on that device (TST-AUTH-007, TST-AUTH-008, TST-NOT-001).
      const TABLET = 'ExponentPushToken[tablet]';
      type Stack = Awaited<ReturnType<typeof stack>>;
      /** Each way a refresh ends its session: what it does to a fresh sign-in, the refresh that is refused, its answer and the reason kept. */
      const ENDINGS = {
        'with a used token': { reason: 'refresh_token_reuse', message: 'Refresh token reuse detected; device signed out', prepare: async (s: Stack, token: string) => (await s.svc.refresh(token, s.phone), () => s.svc.refresh(token, s.phone)) },
        'from another device': { reason: 'device_mismatch', message: 'Refresh token presented from another device; device signed out', prepare: async (s: Stack, token: string) => () => s.svc.refresh(token, s.tablet) },
        'after its expiry': { reason: 'expired', message: 'Refresh token expired', prepare: async (s: Stack, token: string) => (s.clock.advance(30 * 24 * 3_600_000), () => s.svc.refresh(token, s.phone)) },
        'on a closed account': { reason: 'account_closed', message: 'Session ended', prepare: async (s: Stack, token: string) => (await s.repo.setUserStatus(s.partyId, 'closed'), () => s.svc.refresh(token, s.phone)) },
      };

      it.each(Object.entries(ENDINGS))('a refresh %s clears the push token of its device, keeps another device\'s and answers as before', async (_name, ending) => {
        const s = await stack();
        const pair = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        await s.addDevice(s.tablet, TABLET);
        const refresh = await ending.prepare(s, pair.refreshToken);
        await expect(refresh()).rejects.toMatchObject({ ...refused, message: ending.message });
        expect(await s.reasons()).toEqual([ending.reason]);
        expect([await s.pushOf(s.phone), await s.pushOf(s.tablet)]).toEqual([undefined, TABLET]);
      });

      it.each(Object.entries(ENDINGS).filter(([name]) => name !== 'on a closed account'))('a refresh %s keeps the push token while a second session is live on the device', async (_name, ending) => {
        const s = await stack();
        const pair = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        const refresh = await ending.prepare(s, pair.refreshToken);
        const second = await s.signIn();
        await expect(refresh()).rejects.toMatchObject(refused);
        await expect(s.svc.verifyAccess(second.accessToken)).resolves.toMatchObject({ deviceId: s.phone });
        expect(await s.pushOf(s.phone)).toBe(PUSH);
      });

      it('a session ended after the refresh read it is still looked at: the token of a device with nothing live is cleared', async () => {
        const s = await stack();
        const first = await s.signIn();
        await s.svc.refresh(first.refreshToken, s.phone);
        await s.addDevice(s.phone, PUSH);
        const read = s.repo.findSessionByRefreshHash;
        s.repo.findSessionByRefreshHash = async (hash) => {
          const found = await read.call(s.repo, hash);
          await s.repo.revokeSession(found!.session.sessionId, 'revoked', s.clock.now().toISOString());
          return found;
        };
        await expect(s.svc.refresh(first.refreshToken, s.phone)).rejects.toMatchObject(refused);
        s.repo.findSessionByRefreshHash = read;
        expect(await s.reasons()).toEqual(['revoked']);
        expect(await s.pushOf(s.phone)).toBeUndefined();
      });

      it('signing out a family past its 30 days clears the push token when nothing else is live on the device', async () => {
        const s = await stack();
        const old = await s.signIn();
        await s.addDevice(s.phone, PUSH);
        s.clock.advance(30 * 24 * 3_600_000);
        await s.svc.signOut(old.refreshToken);
        expect(await s.reasons()).toEqual(['expired']);
        expect(await s.pushOf(s.phone)).toBeUndefined();
      });

      it('ending every session clears the push token of each of those devices', async () => {
        const s = await stack();
        for (const deviceId of [s.phone, s.phone, s.tablet]) await s.signIn(deviceId);
        await s.addDevice(s.phone, PUSH);
        await s.addDevice(s.tablet, TABLET);
        expect(await s.svc.revokeAll(s.partyId, 'idp_unlink')).toBe(3);
        expect([await s.pushOf(s.phone), await s.pushOf(s.tablet)]).toEqual([undefined, undefined]);
        expect(await s.svc.revokeAll(s.partyId, 'idp_unlink')).toBe(0);
      });

      it.each(['otp_recovery', 'idp_unlink', 'idp_deprovision', 'account_closed'])('ending every session clears the push token whatever the reason: %s (T-2242, TST-AUTH-007)', async (reason) => {
        const s = await stack();
        await s.signIn();
        await s.addDevice(s.phone, PUSH);
        expect(await s.svc.revokeAll(s.partyId, reason)).toBe(1);
        expect(await s.reasons()).toEqual([reason]);
        expect(await s.pushOf(s.phone)).toBeUndefined();
      });

      it('the call of a recovery ends the sessions alone and leaves the tokens to the recovery, which tells the devices it cleared', async () => {
        const s = await stack();
        await s.signIn();
        await s.addDevice(s.phone, PUSH);
        expect(await s.svc.revokeSessionsOnly(s.partyId, 'otp_recovery')).toBe(1);
        expect(await s.reasons()).toEqual(['otp_recovery']);
        expect(await s.pushOf(s.phone)).toBe(PUSH);
      });
    });
  }
});
