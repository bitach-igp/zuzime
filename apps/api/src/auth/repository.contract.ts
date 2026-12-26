// The IdentityRepository contract (T-0119): one suite, run against every implementation, so the
// in-memory repository the unit tests use and the Postgres one production uses cannot drift apart.
// Times are full ISO strings with milliseconds, as the auth services write them.
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { SqlClient } from '../db.ts';
import type { IdentityRepository, SessionFamily, SocialCodeClaim, SocialFlowInput, UserAccount } from './repository.ts';
import { sha256Url } from '../crypto/hash.ts';

const T0 = '2026-10-19T08:00:00.000Z';
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
let seq = 0;
/** A client that must never be used: the in-memory repository hands `withTransaction` no client, and a hit with `via` must not sweep. */
const NO_SQL: SqlClient = { query: async () => Promise.reject(new Error('NO_SQL was queried')) };
const phone = (): string => `+97250${String(1_000_000 + ++seq).slice(-7)}`;

export function identityRepositoryContract(name: string, make: () => Promise<IdentityRepository>): void {
  describe(`IdentityRepository contract: ${name}`, () => {
    it('creates a member and finds them by phone and by party id; status changes stick', async () => {
      const repo = await make();
      const p = phone();
      const user = { partyId: randomUUID(), phone: p, status: 'pending' as const, roles: ['member'], createdAt: T0 };
      await repo.createUser(user);
      expect(await repo.findUserByPhone(p)).toEqual(user);
      expect(await repo.findUser(user.partyId)).toEqual(user);
      expect(await repo.findUserByPhone(phone())).toBeUndefined();
      await repo.setUserStatus(user.partyId, 'restricted');
      expect((await repo.findUser(user.partyId))?.status).toBe('restricted');
      // T-0924: an admin grant or removal of an institution role replaces the account's roles.
      await repo.setUserRoles(user.partyId, ['member', 'org_finance']);
      expect((await repo.findUser(user.partyId))?.roles).toEqual(['member', 'org_finance']);
      await repo.setUserRoles(user.partyId, ['member']);
      expect((await repo.findUser(user.partyId))?.roles).toEqual(['member']);
    });

    // T-0775: findUsers is findUser for many ids, in one read.
    describe('findUsers', () => {
      const seed = async (repo: IdentityRepository, n: number) => {
        const users = [];
        for (let i = 0; i < n; i++) {
          const u = { partyId: randomUUID(), phone: phone(), status: i % 2 ? ('active' as const) : ('restricted' as const), roles: i % 3 ? ['member'] : ['member', 'org_staff'], createdAt: at(i) };
          users.push(await repo.createUser(u));
        }
        return users;
      };

      it('answers the same accounts as findUser, the sealed phone opened identically, keyed by party id', async () => {
        const repo = await make();
        const users = await seed(repo, 4);
        const found = await repo.findUsers(users.map((u) => u.partyId));
        expect(found.size).toBe(4);
        for (const u of users) {
          expect(found.get(u.partyId)).toEqual(u);
          expect(found.get(u.partyId)).toEqual(await repo.findUser(u.partyId));
        }
      });

      it('omits an unknown id, reads a repeated id once and keeps the order the ids were first asked', async () => {
        const repo = await make();
        const [a, b, c] = (await seed(repo, 3)) as [UserAccount, UserAccount, UserAccount];
        const unknown = randomUUID();
        const found = await repo.findUsers([c.partyId, unknown, a.partyId, c.partyId, b.partyId, a.partyId]);
        expect([...found.keys()]).toEqual([c.partyId, a.partyId, b.partyId]);
        expect(found.has(unknown)).toBe(false);
      });

      it('answers an empty map for an empty list or only unknown ids, and does not change what it read', async () => {
        const repo = await make();
        const [a] = (await seed(repo, 1)) as [UserAccount];
        expect((await repo.findUsers([])).size).toBe(0);
        expect((await repo.findUsers([randomUUID(), randomUUID()])).size).toBe(0);
        const before = await repo.findUser(a.partyId);
        await repo.findUsers([a.partyId]);
        expect(await repo.findUser(a.partyId)).toEqual(before);
      });

      it('sees a status or roles change the same way findUser does', async () => {
        const repo = await make();
        const [a, b] = (await seed(repo, 2)) as [UserAccount, UserAccount];
        await repo.setUserStatus(a.partyId, 'closed');
        await repo.setUserRoles(b.partyId, ['member', 'org_admin']);
        const found = await repo.findUsers([a.partyId, b.partyId]);
        expect(found.get(a.partyId)).toEqual(await repo.findUser(a.partyId));
        expect(found.get(b.partyId)).toEqual(await repo.findUser(b.partyId));
        expect(found.get(a.partyId)?.status).toBe('closed');
      });

      it('equals the one-by-one reads for any list of known, unknown and repeated ids (differential)', async () => {
        const repo = await make();
        const users = await seed(repo, 6);
        const pool = [...users.map((u) => u.partyId), randomUUID(), randomUUID()];
        await fc.assert(
          fc.asyncProperty(fc.array(fc.constantFrom(...pool), { maxLength: 30 }), async (ids) => {
            const old = new Map<string, NonNullable<Awaited<ReturnType<IdentityRepository['findUser']>>>>();
            for (const id of ids) {
              const u = await repo.findUser(id);
              if (u && !old.has(id)) old.set(id, u);
            }
            const found = await repo.findUsers(ids);
            expect([...found]).toEqual([...old]);
          }),
          { numRuns: 40 },
        );
      });
    });

    it('counts OTP starts per phone from a point in time', async () => {
      const repo = await make();
      const [a, b] = [phone(), phone()];
      for (const [p, m] of [[a, 0], [a, 5], [a, 10], [b, 6]] as const) await repo.recordOtpStart({ otpId: randomUUID(), phone: p, startedAt: at(m) });
      expect(await repo.countOtpStarts(a, at(5))).toBe(2);
      expect(await repo.countOtpStarts(a, at(0))).toBe(3);
      expect(await repo.countOtpStarts(b, at(0))).toBe(1);
      expect(await repo.countOtpStarts(phone(), at(0))).toBe(0);
    });

    it('T-1700: removes one recorded OTP start by the id its record returned, and nothing else; an unknown or repeated removal is a no-op', async () => {
      const repo = await make();
      const [a, b] = [phone(), phone()];
      const first = await repo.recordOtpStart({ otpId: randomUUID(), phone: a, startedAt: at(1) });
      const second = await repo.recordOtpStart({ otpId: randomUUID(), phone: a, startedAt: at(1) }); // same phone, same instant
      await repo.recordOtpStart({ otpId: randomUUID(), phone: b, startedAt: at(1) });
      expect(typeof first).toBe('string');
      expect(second).not.toBe(first);
      expect(await repo.countOtpStarts(a, at(0))).toBe(2);
      await repo.removeOtpStart(second);
      expect(await repo.countOtpStarts(a, at(0))).toBe(1);
      expect(await repo.countOtpStarts(b, at(0))).toBe(1);
      await repo.removeOtpStart(second);
      await repo.removeOtpStart('999999999');
      expect(await repo.countOtpStarts(a, at(0))).toBe(1);
      await repo.removeOtpStart(first);
      expect(await repo.countOtpStarts(a, at(0))).toBe(0);
      expect(await repo.countOtpStarts(b, at(0))).toBe(1);
    });

    it('T-1884: the locked read by phone answers what the plain read does, inside a transaction', async () => {
      const repo = await make();
      const user = { partyId: randomUUID(), phone: phone(), status: 'active' as const, roles: ['member'], createdAt: at(0) };
      await repo.createUser(user);
      expect(await repo.withTransaction((tx) => tx.lockUserByPhone(user.phone))).toEqual(user);
      expect(await repo.withTransaction((tx) => tx.lockUserByPhone(phone()))).toBeUndefined();
    });

    it('T-1889: shareUser answers what findUser does, inside a transaction, and nothing for an unknown party', async () => {
      const repo = await make();
      const user = { partyId: randomUUID(), phone: phone(), status: 'active' as const, roles: ['member'], createdAt: at(0) };
      await repo.createUser(user);
      expect(await repo.withTransaction((tx) => tx.shareUser(user.partyId))).toEqual(user);
      await repo.setUserStatus(user.partyId, 'closed');
      expect((await repo.withTransaction((tx) => tx.shareUser(user.partyId)))?.status).toBe('closed');
      expect(await repo.withTransaction((tx) => tx.shareUser(randomUUID()))).toBeUndefined();
    });

    it('T-1889: rotateSession changes a live session on its current hash only, and says whether it did', async () => {
      const repo = await make();
      const partyId = randomUUID();
      const s: SessionFamily = { sessionId: randomUUID(), partyId, deviceId: 'd1', roles: ['member'], currentRefreshHash: `r0-${partyId}`, rotatedHashes: [], createdAt: at(0), refreshExpiresAt: at(60) };
      await repo.createSession(s);
      expect(await repo.rotateSession(s.sessionId, `r1-${partyId}`, `r0-${partyId}`)).toBe(true);
      const rotated = { ...s, currentRefreshHash: `r1-${partyId}`, rotatedHashes: [`r0-${partyId}`] };
      expect(await repo.findSession(s.sessionId)).toEqual(rotated);
      // The hash already rotated out, and a hash the session never had.
      expect(await repo.rotateSession(s.sessionId, `r2-${partyId}`, `r0-${partyId}`)).toBe(false);
      expect(await repo.rotateSession(s.sessionId, `r2-${partyId}`, `never-${partyId}`)).toBe(false);
      expect(await repo.rotateSession(randomUUID(), `r2-${partyId}`, `r1-${partyId}`)).toBe(false);
      expect(await repo.findSession(s.sessionId)).toEqual(rotated);
      expect(await repo.findSessionByRefreshHash(`r2-${partyId}`)).toBeUndefined();
      await repo.revokeSession(s.sessionId, 'revoked', at(5));
      expect(await repo.rotateSession(s.sessionId, `r2-${partyId}`, `r1-${partyId}`)).toBe(false);
      expect(await repo.findSession(s.sessionId)).toEqual({ ...rotated, revokedAt: at(5), revokedReason: 'revoked' });
    });

    it('T-1884: reads an unspent OTP session without taking it, and nothing for a taken or unknown token', async () => {
      const repo = await make();
      const p = phone();
      const session = { token: `otp-read-${p}`, phone: p, purpose: 'recovery' as const, expiresAt: at(10) };
      await repo.saveOtpSession(session);
      expect(await repo.findOtpSession(`otp-read-${p}`)).toEqual(session);
      expect(await repo.findOtpSession(`otp-read-${p}`)).toEqual(session);
      expect(await repo.takeOtpSession(`otp-read-${p}`)).toEqual(session);
      expect(await repo.findOtpSession(`otp-read-${p}`)).toBeUndefined();
      expect(await repo.findOtpSession('never-issued')).toBeUndefined();
    });

    it('gives an OTP session out once and only once', async () => {
      const repo = await make();
      const p = phone();
      await repo.saveOtpSession({ token: 'otp-token-1', phone: p, purpose: 'recovery', expiresAt: at(10) });
      expect(await repo.takeOtpSession('otp-token-1')).toEqual({ token: 'otp-token-1', phone: p, purpose: 'recovery', expiresAt: at(10) });
      expect(await repo.takeOtpSession('otp-token-1')).toBeUndefined();
      expect(await repo.takeOtpSession('never-issued')).toBeUndefined();
    });

    it('stores passkeys, finds them, updates the counter and removes them all for a member', async () => {
      const repo = await make();
      const partyId = randomUUID();
      const key = (n: number) => ({ credentialId: `cred-${partyId}-${n}`, partyId, publicKey: `pk-${n}`, counter: 0, deviceId: `dev-${n}`, deviceName: `Zvi's iPhone ${n}`, createdAt: at(n) });
      await repo.addPasskey(key(1));
      await repo.addPasskey(key(2));
      expect(await repo.listPasskeys(partyId)).toEqual([key(1), key(2)]);
      await repo.updatePasskeyCounter(key(1).credentialId, 7, at(30));
      expect(await repo.findPasskey(key(1).credentialId)).toEqual({ ...key(1), counter: 7, lastUsedAt: at(30) });
      await repo.removePasskeys(partyId);
      expect(await repo.listPasskeys(partyId)).toEqual([]);
      expect(await repo.findPasskey(key(2).credentialId)).toBeUndefined();
    });

    describe('addPasskey inserts (T-2017, TST-AUTH-006)', () => {
      const taken = { name: 'DomainError', code: 'IDEMPOTENCY_CONFLICT', message: 'That passkey is already on your account' };
      const key = (partyId: string, n: number, credentialId = `cred-${randomUUID()}`) => ({ credentialId, partyId, publicKey: `pk-${n}`, counter: n, deviceId: `dev-${n}`, deviceName: `Phone ${n}`, createdAt: at(n) });

      it('refuses a credential id that is stored, for the same account and for another, and the first row reads as before', async () => {
        const repo = await make();
        const [partyId, other] = [randomUUID(), randomUUID()];
        const first = key(partyId, 1);
        await repo.addPasskey(first);
        await repo.updatePasskeyCounter(first.credentialId, 7, at(5));
        const stored = { ...first, counter: 7, lastUsedAt: at(5) };
        for (const owner of [partyId, other]) await expect(repo.addPasskey(key(owner, 2, first.credentialId))).rejects.toMatchObject(taken);
        expect(await repo.findPasskey(first.credentialId)).toEqual(stored);
        expect(await repo.listPasskeys(partyId)).toEqual([stored]);
        expect(await repo.listPasskeys(other)).toEqual([]);
      });

      it('a transaction that catches the refusal goes on and commits', async () => {
        const repo = await make();
        const partyId = randomUUID();
        const [first, second] = [key(partyId, 1), key(partyId, 2)];
        await repo.addPasskey(first);
        await repo.withTransaction(async (tx) => {
          await expect(tx.addPasskey(key(partyId, 3, first.credentialId))).rejects.toMatchObject(taken);
          await tx.addPasskey(second);
        });
        expect(await repo.listPasskeys(partyId)).toEqual([first, second]);
      });

      it('of two at the same moment one is stored and the other is refused', async () => {
        const repo = await make();
        const [a, b] = [key(randomUUID(), 1), key(randomUUID(), 2)];
        const pair = [a, { ...b, credentialId: a.credentialId }];
        const outs = await Promise.allSettled(pair.map((k) => repo.withTransaction((tx) => tx.addPasskey(k))));
        const lost = outs.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
        expect(lost.map((o) => o.reason)).toEqual([expect.objectContaining({ code: taken.code, message: taken.message })]);
        expect(await repo.findPasskey(a.credentialId)).toEqual(pair[outs.findIndex((o) => o.status === 'fulfilled')]);
      });

      it('a removed one can be stored again', async () => {
        const repo = await make();
        const first = key(randomUUID(), 1);
        await repo.addPasskey(first);
        await repo.removePasskeys(first.partyId);
        const again = key(randomUUID(), 2, first.credentialId);
        await repo.addPasskey(again);
        expect(await repo.findPasskey(first.credentialId)).toEqual(again);
      });
    });

    describe('removePasskey (T-1744, TST-AUTH-006)', () => {
      /** Passkeys of one member, each named by its last 6 characters. */
      const seedKeys = async (repo: IdentityRepository, ...ends: string[]) => {
        const partyId = randomUUID();
        const keys = ends.map((end, i) => ({ credentialId: `${randomUUID()}-${end}`, partyId, publicKey: `pk-${i}`, counter: 0, deviceId: `dev-${i}`, deviceName: `Phone ${i}`, createdAt: at(i) }));
        for (const k of keys) await repo.addPasskey(k);
        return { partyId, keys };
      };

      it('removes the one named, answers it, and leaves the rest and every other member as they were', async () => {
        const repo = await make();
        const mine = await seedKeys(repo, 'aaaaa1', 'aaaaa2', 'aaaaa3');
        const other = await seedKeys(repo, 'aaaaa2', 'bbbbb2');
        expect(await repo.removePasskey(mine.partyId, 'aaaaa2')).toEqual({ outcome: 'removed', passkey: mine.keys[1] });
        expect(await repo.listPasskeys(mine.partyId)).toEqual([mine.keys[0], mine.keys[2]]);
        expect(await repo.findPasskey(mine.keys[1]!.credentialId)).toBeUndefined();
        expect(await repo.updatePasskeyCounter(mine.keys[1]!.credentialId, 1, at(9))).toBe(false);
        expect(await repo.listPasskeys(other.partyId)).toEqual(other.keys);
      });

      it("finds nothing for an unknown, a removed or another member's hint, a full id or part of a hint, and removes nothing", async () => {
        const repo = await make();
        const mine = await seedKeys(repo, 'ccccc1', 'ccccc2', 'ccccc3');
        await seedKeys(repo, 'ddddd1', 'ddddd2');
        await repo.removePasskey(mine.partyId, 'ccccc3');
        for (const hint of ['zzzzzz', 'ccccc3', 'ddddd1', mine.keys[0]!.credentialId, 'cccc1', '']) expect(await repo.removePasskey(mine.partyId, hint), hint).toEqual({ outcome: 'not_found' });
        expect(await repo.removePasskey(randomUUID(), 'ccccc1')).toEqual({ outcome: 'not_found' });
        expect(await repo.listPasskeys(mine.partyId)).toEqual([mine.keys[0], mine.keys[1]]);
      });

      it('refuses the last one, and a hint that two share', async () => {
        const repo = await make();
        const one = await seedKeys(repo, 'eeeee1');
        expect(await repo.removePasskey(one.partyId, 'eeeee1')).toEqual({ outcome: 'last' });
        const twins = await seedKeys(repo, 'fffff1', 'fffff1', 'fffff2');
        expect(await repo.removePasskey(twins.partyId, 'fffff1')).toEqual({ outcome: 'ambiguous' });
        expect(await repo.listPasskeys(one.partyId)).toEqual(one.keys);
        expect(await repo.listPasskeys(twins.partyId)).toEqual(twins.keys);
      });

      it('two concurrent removals of two passkeys leave one', async () => {
        const repo = await make();
        const m = await seedKeys(repo, 'ggggg1', 'ggggg2');
        const outs = await Promise.all([repo.removePasskey(m.partyId, 'ggggg1'), repo.removePasskey(m.partyId, 'ggggg2')]);
        expect(outs.map((o) => o.outcome).sort()).toEqual(['last', 'removed']);
        expect(await repo.listPasskeys(m.partyId)).toHaveLength(1);
      });

      it('is undone with the transaction it ran in', async () => {
        const repo = await make();
        const m = await seedKeys(repo, 'hhhhh1', 'hhhhh2');
        const failure = new Error('later in the transaction');
        await expect(
          repo.withTransaction(async (tx) => {
            expect((await tx.removePasskey(m.partyId, 'hhhhh1')).outcome).toBe('removed');
            throw failure;
          }),
        ).rejects.toBe(failure);
        expect((await repo.listPasskeys(m.partyId)).map((p) => p.credentialId).sort()).toEqual(m.keys.map((k) => k.credentialId).sort());
      });
    });

    it("deleteOtherStepUps ends the member's step-ups but one session's, and nobody else's (T-1744, TST-AUTH-006)", async () => {
      const repo = await make();
      const [partyId, stranger] = [randomUUID(), randomUUID()];
      const stepUpOf = async (owner: string, revoked = false) => {
        const sessionId = randomUUID();
        await repo.createSession({ sessionId, partyId: owner, deviceId: 'dev', roles: ['member'], currentRefreshHash: randomUUID(), rotatedHashes: [], createdAt: T0, refreshExpiresAt: at(60), ...(revoked ? { revokedAt: at(1), revokedReason: 'signed_out' } : {}) });
        const r = { sessionId, tokenHash: `hash-${sessionId}`, expiresAt: at(5) };
        await repo.putStepUp(r, T0);
        return r;
      };
      const [mine, other, ended, theirs] = [await stepUpOf(partyId), await stepUpOf(partyId), await stepUpOf(partyId, true), await stepUpOf(stranger)];
      const found = async () => Promise.all([mine, other, ended, theirs].map((r) => repo.findStepUp(r.sessionId)));
      await expect(repo.withTransaction(async (tx) => (await tx.deleteOtherStepUps(partyId, mine.sessionId, at(5)), Promise.reject(new Error('undone'))))).rejects.toThrow('undone');
      expect(await found()).toEqual([mine, other, ended, theirs]);
      await repo.deleteOtherStepUps(partyId, mine.sessionId, at(5));
      expect(await found()).toEqual([mine, undefined, undefined, theirs]);
    });

    // T-1230: the counter write is a compare-and-set, so a cloned authenticator's second assertion loses.
    describe('updatePasskeyCounter compare-and-set (T-1230)', () => {
      const seedKey = async (repo: IdentityRepository, counter: number) => {
        const partyId = randomUUID();
        const k = { credentialId: `cred-${partyId}`, partyId, publicKey: 'pk', counter, deviceId: 'dev', deviceName: 'x', createdAt: at(0) };
        await repo.addPasskey(k);
        return k;
      };

      it('accepts a rising counter and stores it with lastUsedAt', async () => {
        const repo = await make();
        const k = await seedKey(repo, 5);
        expect(await repo.updatePasskeyCounter(k.credentialId, 6, at(1))).toBe(true);
        expect(await repo.findPasskey(k.credentialId)).toEqual({ ...k, counter: 6, lastUsedAt: at(1) });
      });

      it('refuses an equal or backwards counter and changes nothing', async () => {
        const repo = await make();
        const k = await seedKey(repo, 5);
        expect(await repo.updatePasskeyCounter(k.credentialId, 6, at(1))).toBe(true);
        expect(await repo.updatePasskeyCounter(k.credentialId, 6, at(2))).toBe(false);
        expect(await repo.updatePasskeyCounter(k.credentialId, 5, at(3))).toBe(false);
        expect(await repo.findPasskey(k.credentialId)).toEqual({ ...k, counter: 6, lastUsedAt: at(1) });
      });

      it('lets a synced passkey report 0 again and again, and refuses a drop from non-zero to 0', async () => {
        const repo = await make();
        const synced = await seedKey(repo, 0);
        expect(await repo.updatePasskeyCounter(synced.credentialId, 0, at(1))).toBe(true);
        expect(await repo.updatePasskeyCounter(synced.credentialId, 0, at(2))).toBe(true);
        expect(await repo.findPasskey(synced.credentialId)).toEqual({ ...synced, counter: 0, lastUsedAt: at(2) });
        const k = await seedKey(repo, 3);
        expect(await repo.updatePasskeyCounter(k.credentialId, 0, at(1))).toBe(false);
        expect(await repo.findPasskey(k.credentialId)).toEqual(k);
      });

      it('returns false for an unknown credential', async () => {
        const repo = await make();
        expect(await repo.updatePasskeyCounter(`never-${randomUUID()}`, 1, at(1))).toBe(false);
      });

      it('lets exactly one of two concurrent updates to the same counter win', async () => {
        const repo = await make();
        const k = await seedKey(repo, 5);
        const results = await Promise.all([repo.updatePasskeyCounter(k.credentialId, 6, at(1)), repo.updatePasskeyCounter(k.credentialId, 6, at(2))]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect((await repo.findPasskey(k.credentialId))?.counter).toBe(6);
      });

      it('never ends below the highest concurrent counter', async () => {
        for (let i = 0; i < 5; i++) {
          const repo = await make();
          const k = await seedKey(repo, 5);
          const [six, seven] = await Promise.all([repo.updatePasskeyCounter(k.credentialId, 6, at(1)), repo.updatePasskeyCounter(k.credentialId, 7, at(2))]);
          expect(seven).toBe(true);
          expect(typeof six).toBe('boolean');
          expect((await repo.findPasskey(k.credentialId))?.counter).toBe(7);
        }
      });
    });

    it('reports a device as new only the first time, and keeps its push token when a later visit has none', async () => {
      const repo = await make();
      const partyId = randomUUID();
      expect(await repo.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: at(0), lastSeenAt: at(0), pushToken: 'ExponentPushToken[abc]' })).toEqual({ isNew: true });
      expect(await repo.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: at(9), lastSeenAt: at(9) })).toEqual({ isNew: false });
      expect(await repo.upsertDevice({ partyId: randomUUID(), deviceId: 'd1', firstSeenAt: at(1), lastSeenAt: at(1) })).toEqual({ isNew: true });
      expect(await repo.listDevices(partyId)).toEqual([{ partyId, deviceId: 'd1', firstSeenAt: at(0), lastSeenAt: at(9), pushToken: 'ExponentPushToken[abc]' }]);
    });

    // T-1257: the push token of one device row; a token on a shared install id moves to the party who registered it.
    it('sets, replaces and clears a device push token, reporting whether the row exists, and leaves other devices alone', async () => {
      const repo = await make();
      const partyId = randomUUID();
      expect(await repo.setPushToken(partyId, 'd1', 'ExponentPushToken[x]')).toBe(false);
      expect(await repo.listDevices(partyId)).toEqual([]);
      await repo.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: at(0), lastSeenAt: at(0) });
      await repo.upsertDevice({ partyId, deviceId: 'd2', firstSeenAt: at(0), lastSeenAt: at(0), pushToken: 'ExponentPushToken[two]' });
      expect(await repo.setPushToken(partyId, 'd1', 'ExponentPushToken[one]')).toBe(true);
      expect(await repo.setPushToken(partyId, 'd1', 'ExponentPushToken[uno]')).toBe(true);
      expect((await repo.listDevices(partyId)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[uno]', 'ExponentPushToken[two]']);
      expect(await repo.setPushToken(partyId, 'd1', null)).toBe(true);
      expect(await repo.setPushToken(partyId, 'd1', null)).toBe(true);
      expect((await repo.listDevices(partyId)).map((d) => d.pushToken)).toEqual([undefined, 'ExponentPushToken[two]']);
    });

    it("clears every other party's token on the same device id, in the same transaction, and no other device id", async () => {
      const repo = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      const row = (partyId: string, deviceId: string, pushToken?: string) => ({ partyId, deviceId, firstSeenAt: at(0), lastSeenAt: at(0), ...(pushToken ? { pushToken } : {}) });
      await repo.upsertDevice(row(a, 'shared', 'ExponentPushToken[same]'));
      await repo.upsertDevice(row(a, 'mine', 'ExponentPushToken[mine]'));
      await repo.upsertDevice(row(b, 'shared'));
      expect(await repo.setPushToken(b, 'shared', 'ExponentPushToken[same]')).toBe(true);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[same]']);
      expect(new Map((await repo.listDevices(a)).map((d) => [d.deviceId, d.pushToken]))).toEqual(new Map([['mine', 'ExponentPushToken[mine]'], ['shared', undefined]]));
      // A refused write (no row for the caller) clears nothing.
      expect(await repo.setPushToken(randomUUID(), 'shared', 'ExponentPushToken[z]')).toBe(false);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[same]']);
    });

    // T-1646: the compare-and-clear the money-notice sweep uses on a token its push was refused with. Never `setPushToken(.., null)`, which clears by device.
    it('clearPushTokenIf clears a device token only when the row still holds that token, and says whether it did', async () => {
      const repo = await make();
      const partyId = randomUUID();
      await repo.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: at(0), lastSeenAt: at(3), pushToken: 'ExponentPushToken[one]' });
      await repo.upsertDevice({ partyId, deviceId: 'd2', firstSeenAt: at(0), lastSeenAt: at(4), pushToken: 'ExponentPushToken[two]' });
      // A mismatch (the device registered a newer token meanwhile) leaves the row alone.
      expect(await repo.clearPushTokenIf(partyId, 'd1', 'ExponentPushToken[old]')).toBe(false);
      expect((await repo.listDevices(partyId)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[one]', 'ExponentPushToken[two]']);
      // A match clears that row only, and keeps the rest of it.
      expect(await repo.clearPushTokenIf(partyId, 'd1', 'ExponentPushToken[one]')).toBe(true);
      expect(await repo.listDevices(partyId)).toEqual([
        { partyId, deviceId: 'd1', firstSeenAt: at(0), lastSeenAt: at(3) },
        { partyId, deviceId: 'd2', firstSeenAt: at(0), lastSeenAt: at(4), pushToken: 'ExponentPushToken[two]' },
      ]);
      // Cleared already: nothing to clear.
      expect(await repo.clearPushTokenIf(partyId, 'd1', 'ExponentPushToken[one]')).toBe(false);
    });

    it("clearPushTokenIf never touches another party's row on the same device id, and answers false for an unknown device", async () => {
      const repo = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      const row = (partyId: string) => ({ partyId, deviceId: 'shared', firstSeenAt: at(0), lastSeenAt: at(0), pushToken: 'ExponentPushToken[same]' });
      await repo.upsertDevice(row(a));
      await repo.upsertDevice(row(b));
      expect(await repo.clearPushTokenIf(a, 'shared', 'ExponentPushToken[same]')).toBe(true);
      expect((await repo.listDevices(a)).map((d) => d.pushToken)).toEqual([undefined]);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[same]']);
      expect(await repo.clearPushTokenIf(a, 'nope', 'ExponentPushToken[same]')).toBe(false);
      expect(await repo.clearPushTokenIf(randomUUID(), 'shared', 'ExponentPushToken[same]')).toBe(false);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[same]']);
    });

    it("dropPushToken clears the party's own row only, whatever it holds, and writes nothing for an unknown device", async () => {
      const repo = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      const row = (partyId: string) => ({ partyId, deviceId: 'shared', firstSeenAt: at(0), lastSeenAt: at(0), pushToken: 'ExponentPushToken[same]' });
      await repo.upsertDevice(row(a));
      await repo.upsertDevice(row(b));
      await repo.dropPushToken(a, 'shared');
      await repo.dropPushToken(a, 'nope');
      expect((await repo.listDevices(a)).map((d) => d.pushToken)).toEqual([undefined]);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[same]']);
    });

    it("takePushToken clears the party's own row and answers what it held, and leaves another person's row on the device id (T-2242, TST-AUTH-003, TST-NOT-001)", async () => {
      const repo = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      const row = (partyId: string, deviceId: string, pushToken?: string) => ({ partyId, deviceId, firstSeenAt: at(0), lastSeenAt: at(0), ...(pushToken ? { pushToken } : {}) });
      await repo.upsertDevice(row(a, 'shared', 'ExponentPushToken[mine]'));
      await repo.upsertDevice(row(a, 'bare'));
      await repo.upsertDevice(row(b, 'shared', 'ExponentPushToken[theirs]'));
      const undone = repo.withTransaction(async (tx) => {
        expect(await tx.takePushToken(a, 'shared')).toBe('ExponentPushToken[mine]');
        throw new Error('undone');
      });
      await expect(undone).rejects.toThrow('undone');
      expect(await repo.takePushToken(a, 'shared')).toBe('ExponentPushToken[mine]');
      expect(await repo.takePushToken(a, 'shared')).toBeUndefined();
      expect(await repo.takePushToken(a, 'bare')).toBeUndefined();
      expect(await repo.takePushToken(a, 'nope')).toBeUndefined();
      expect(await repo.takePushToken(randomUUID(), 'shared')).toBeUndefined();
      expect((await repo.listDevices(a)).map((d) => [d.deviceId, d.pushToken]).sort()).toEqual([['bare', undefined], ['shared', undefined]]);
      expect((await repo.listDevices(b)).map((d) => d.pushToken)).toEqual(['ExponentPushToken[theirs]']);
    });

    // T-2151: ending a session and clearing the push token of a device nothing is signed in on, as one step.
    describe('endSession (TST-AUTH-007, TST-NOT-001)', () => {
      const family = (partyId: string, deviceId: string, expiresAt = at(60 * 24 * 30)): SessionFamily => ({ sessionId: randomUUID(), partyId, deviceId, roles: ['member'], currentRefreshHash: randomUUID(), rotatedHashes: [], createdAt: at(0), refreshExpiresAt: expiresAt });
      async function world() {
        const repo = await make();
        const partyId = randomUUID();
        await repo.createUser({ partyId, phone: phone(), status: 'active', roles: ['member'], createdAt: T0 });
        const [d1, d2] = [`one-${partyId}`, `two-${partyId}`];
        const device = (deviceId: string, who = partyId) => repo.upsertDevice({ partyId: who, deviceId, firstSeenAt: at(0), lastSeenAt: at(0), pushToken: `ExponentPushToken[${deviceId}]` });
        await device(d1);
        await device(d2);
        const open = async (deviceId: string, who = partyId, expiresAt?: string) => {
          const s = family(who, deviceId, expiresAt);
          await repo.createSession(s);
          return s.sessionId;
        };
        const tokens = async (who = partyId) => (await repo.listDevices(who)).map((d) => d.pushToken ?? '').sort();
        const state = async (sessionId: string) => {
          const s = (await repo.findSession(sessionId))!;
          return [s.revokedReason, s.revokedAt];
        };
        return { repo, partyId, d1, d2, device, open, tokens, state };
      }
      const held = (...ids: string[]) => ids.map((d) => `ExponentPushToken[${d}]`).sort();

      it('keeps the token while another live session is on the device, and clears it with the last one', async () => {
        const w = await world();
        const [a, b] = [await w.open(w.d1), await w.open(w.d1)];
        await w.open(w.d2);
        await w.repo.endSession(a, 'refresh_token_reuse', at(5));
        expect(await w.state(a)).toEqual(['refresh_token_reuse', at(5)]);
        expect(await w.tokens()).toEqual(held(w.d1, w.d2));
        await w.repo.endSession(b, 'expired', at(6));
        expect(await w.state(b)).toEqual(['expired', at(6)]);
        expect(await w.tokens()).toEqual(['', ...held(w.d2)]);
      });

      it('a session past its own expiry is not a live one', async () => {
        const w = await world();
        const a = await w.open(w.d1);
        await w.open(w.d1, w.partyId, at(5));
        await w.repo.endSession(a, 'device_mismatch', at(5));
        expect(await w.tokens()).toEqual(['', ...held(w.d2)]);
      });

      it('repeated on an ended session it leaves the reason, clears a device with nothing live on it and keeps one signed in since', async () => {
        const w = await world();
        const a = await w.open(w.d1);
        await w.repo.revokeSession(a, 'earlier', at(1));
        await w.repo.endSession(a, 'later', at(5));
        expect(await w.state(a)).toEqual(['earlier', at(1)]);
        expect(await w.tokens()).toEqual(['', ...held(w.d2)]);
        await w.device(w.d1);
        await w.open(w.d1);
        await w.repo.endSession(a, 'later', at(6));
        expect(await w.tokens()).toEqual(held(w.d1, w.d2));
      });

      it("counts the same person's sessions only, and never touches another party's row on the device id", async () => {
        const w = await world();
        const other = randomUUID();
        await w.device(w.d1, other);
        await w.open(w.d1, other);
        await w.repo.endSession(await w.open(w.d1), 'refresh_token_reuse', at(5));
        expect(await w.tokens()).toEqual(['', ...held(w.d2)]);
        expect(await w.tokens(other)).toEqual(held(w.d1));
      });

      it('an unknown session changes nothing', async () => {
        const w = await world();
        const a = await w.open(w.d1);
        await expect(w.repo.endSession(randomUUID(), 'expired', at(5))).resolves.toBeUndefined();
        expect(await w.state(a)).toEqual([undefined, undefined]);
        expect(await w.tokens()).toEqual(held(w.d1, w.d2));
      });

      it('is one transaction: when the token cannot be cleared the session stays live', async () => {
        const w = await world();
        const a = await w.open(w.d1);
        const failing = Object.assign(Object.create(w.repo) as IdentityRepository, { dropPushToken: async () => Promise.reject(new Error('store down')) });
        await expect(failing.endSession(a, 'expired', at(5))).rejects.toThrow('store down');
        expect(await w.state(a)).toEqual([undefined, undefined]);
        expect(await w.tokens()).toEqual(held(w.d1, w.d2));
      });
    });

    it('rotates a refresh family, finds it by the current and by a rotated hash, and revokes it once', async () => {
      const repo = await make();
      const partyId = randomUUID();
      const s: SessionFamily = { sessionId: randomUUID(), partyId, deviceId: 'd1', roles: ['member'], currentRefreshHash: `h0-${partyId}`, rotatedHashes: [], createdAt: at(0), refreshExpiresAt: at(60 * 24 * 30) };
      await repo.createSession(s);
      await repo.rotateSession(s.sessionId, `h1-${partyId}`, `h0-${partyId}`);
      await repo.rotateSession(s.sessionId, `h2-${partyId}`, `h1-${partyId}`);
      const rotated = { ...s, currentRefreshHash: `h2-${partyId}`, rotatedHashes: [`h0-${partyId}`, `h1-${partyId}`] };
      expect(await repo.findSession(s.sessionId)).toEqual(rotated);
      expect(await repo.findSessionByRefreshHash(`h2-${partyId}`)).toEqual({ session: rotated, isCurrent: true });
      expect(await repo.findSessionByRefreshHash(`h0-${partyId}`)).toEqual({ session: rotated, isCurrent: false });
      expect(await repo.findSessionByRefreshHash('unknown')).toBeUndefined();

      await repo.revokeSession(s.sessionId, 'refresh_reuse', at(5));
      await repo.revokeSession(s.sessionId, 'later', at(6));
      expect(await repo.findSession(s.sessionId)).toEqual({ ...rotated, revokedAt: at(5), revokedReason: 'refresh_reuse' });

      const other: SessionFamily = { ...s, sessionId: randomUUID(), deviceId: 'd2', currentRefreshHash: `x0-${partyId}`, createdAt: at(1) };
      await repo.createSession(other);
      expect((await repo.listSessions(partyId)).map((x) => x.sessionId)).toEqual([s.sessionId, other.sessionId]);
    });

    it('sets and replaces a recovery restriction', async () => {
      const repo = await make();
      const partyId = randomUUID();
      expect(await repo.getRestriction(partyId)).toBeUndefined();
      await repo.setRestriction(partyId, at(60 * 24), 'otp_recovery');
      await repo.setRestriction(partyId, at(60 * 48), 'otp_recovery');
      expect(await repo.getRestriction(partyId)).toMatchObject({ partyId, until: at(60 * 48), reason: 'otp_recovery', createdAt: expect.any(String) });
    });

    // T-1229: the passkey ceremony rate bucket.
    describe('hitAuthRate', () => {
      const key = (): Uint8Array => randomBytes(32);

      it('is atomic: 50 concurrent hits for one key and window return each of 1 to 50 exactly once', async () => {
        const repo = await make();
        const k = key();
        const got = await Promise.all(Array.from({ length: 50 }, () => repo.hitAuthRate(k, at(0), at(-2))));
        expect([...got].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
      });

      it('another window or another key starts at 1', async () => {
        const repo = await make();
        const [a, b] = [key(), key()];
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(1);
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(2);
        expect(await repo.hitAuthRate(a, at(1), at(-1))).toBe(1);
        expect(await repo.hitAuthRate(b, at(0), at(-2))).toBe(1);
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(3);
      });

      it("a hit that opens a window deletes every key's rows older than staleBefore, and nothing newer", async () => {
        const repo = await make();
        const [a, b] = [key(), key()];
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(1);
        expect(await repo.hitAuthRate(b, at(0), at(-2))).toBe(1);
        expect(await repo.hitAuthRate(b, at(1), at(-1))).toBe(1);
        // A hit that does not open a window sweeps nothing, whatever staleBefore says.
        expect(await repo.hitAuthRate(a, at(0), at(5))).toBe(2);
        expect(await repo.hitAuthRate(b, at(0), at(5))).toBe(2);
        // Opening minute 2 with staleBefore = minute 1 drops minute 0 (both keys) and keeps minute 1.
        expect(await repo.hitAuthRate(key(), at(2), at(1))).toBe(1);
        expect(await repo.hitAuthRate(b, at(1), at(-1))).toBe(2);
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(1);
        expect(await repo.hitAuthRate(b, at(0), at(-2))).toBe(1);
      });

      // T-1412: a hit on a caller's transaction client.
      it('a hit with via that opens a window sweeps nothing', async () => {
        const repo = await make();
        const [a, b] = [key(), key()];
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(1);
        expect(await repo.withTransaction((tx, sql) => tx.hitAuthRate(b, at(2), at(1), sql ?? NO_SQL))).toBe(1);
        expect(await repo.hitAuthRate(a, at(0), at(-2))).toBe(2);
      });

      it('a hit through withTransaction that then throws leaves the bucket as it was', async () => {
        const repo = await make();
        const k = key();
        await expect(
          repo.withTransaction(async (tx, sql) => {
            expect(await tx.hitAuthRate(k, at(0), at(-2), sql ?? NO_SQL)).toBe(1);
            throw new Error('roll back');
          }),
        ).rejects.toThrow('roll back');
        expect(await repo.hitAuthRate(k, at(0), at(-2))).toBe(1);
      });

      it('hits with and without via, once committed, share one count', async () => {
        const repo = await make();
        const k = key();
        expect(await repo.hitAuthRate(k, at(0), at(-2))).toBe(1);
        expect(await repo.withTransaction((tx, sql) => tx.hitAuthRate(k, at(0), at(-2), sql ?? NO_SQL))).toBe(2);
        expect(await repo.hitAuthRate(k, at(0), at(-2))).toBe(3);
      });
    });

    // T-1238: one transaction for sign-up's writes. Everything through the bound repository commits together or not at all.
    describe('withTransaction', () => {
      const write = async (tx: IdentityRepository, partyId: string, p: string, token: string) => {
        expect(await tx.takeOtpSession(token)).toMatchObject({ phone: p });
        await tx.createUser({ partyId, phone: p, status: 'active', roles: ['member'], createdAt: T0 });
        await tx.addPasskey({ credentialId: `tx-${partyId}`, partyId, publicKey: 'pk', counter: 0, deviceId: 'd', deviceName: 'n', createdAt: T0 });
        expect(await tx.upsertDevice({ partyId, deviceId: 'd', firstSeenAt: T0, lastSeenAt: T0 })).toEqual({ isNew: true });
        // Reads through the bound repository see its own uncommitted writes.
        expect((await tx.findUserByPhone(p))?.partyId).toBe(partyId);
      };
      const state = async (repo: IdentityRepository, partyId: string, p: string) => ({
        user: (await repo.findUserByPhone(p))?.partyId,
        passkeys: (await repo.listPasskeys(partyId)).length,
        devices: (await repo.listDevices(partyId)).length,
      });

      it('commits every write when fn returns, and returns its value', async () => {
        const repo = await make();
        const [partyId, p, token] = [randomUUID(), phone(), `otps-${randomUUID()}`];
        await repo.saveOtpSession({ token, phone: p, purpose: 'register', expiresAt: at(10) });
        expect(await repo.withTransaction(async (tx) => (await write(tx, partyId, p, token), 'done'))).toBe('done');
        expect(await state(repo, partyId, p)).toEqual({ user: partyId, passkeys: 1, devices: 1 });
        expect(await repo.takeOtpSession(token)).toBeUndefined();
      });

      it('undoes every write, the OTP take included, when fn throws, and re-throws the same error', async () => {
        const repo = await make();
        const [partyId, p, token] = [randomUUID(), phone(), `otps-${randomUUID()}`];
        await repo.saveOtpSession({ token, phone: p, purpose: 'register', expiresAt: at(10) });
        const boom = new Error('after the device');
        await expect(repo.withTransaction(async (tx) => {
          await write(tx, partyId, p, token);
          throw boom;
        })).rejects.toBe(boom);
        expect(await state(repo, partyId, p)).toEqual({ user: undefined, passkeys: 0, devices: 0 });
        expect(await repo.takeOtpSession(token)).toMatchObject({ phone: p, purpose: 'register' });
      });

      it('leaves alone what was there before: an undone upsert keeps the prior device, an undone take keeps a spent session spent', async () => {
        const repo = await make();
        const [partyId, p, token] = [randomUUID(), phone(), `otps-${randomUUID()}`];
        await repo.createUser({ partyId, phone: p, status: 'active', roles: ['member'], createdAt: T0 });
        await repo.upsertDevice({ partyId, deviceId: 'd', firstSeenAt: T0, lastSeenAt: T0, pushToken: 'push-1' });
        await repo.saveOtpSession({ token, phone: p, purpose: 'register', expiresAt: at(10) });
        await repo.takeOtpSession(token);
        await expect(repo.withTransaction(async (tx) => {
          expect(await tx.takeOtpSession(token)).toBeUndefined();
          await tx.upsertDevice({ partyId, deviceId: 'd', firstSeenAt: at(5), lastSeenAt: at(5), pushToken: 'push-2' });
          await tx.setUserStatus(partyId, 'restricted');
          throw new Error('undo');
        })).rejects.toThrow('undo');
        expect(await repo.listDevices(partyId)).toEqual([{ partyId, deviceId: 'd', firstSeenAt: T0, lastSeenAt: T0, pushToken: 'push-1' }]);
        expect((await repo.findUser(partyId))?.status).toBe('active');
        expect(await repo.takeOtpSession(token)).toBeUndefined();
      });

      it("keeps the caller's overrides inside: a replaced method is the one the bound repository calls", async () => {
        const repo = await make();
        const p = phone();
        const overridden = Object.assign(Object.create(repo) as IdentityRepository, { findUserByPhone: async () => ({ partyId: 'stub', phone: p, status: 'active' as const, roles: [], createdAt: T0 }) });
        expect(await overridden.withTransaction(async (tx) => (await tx.findUserByPhone(p))?.partyId)).toBe('stub');
      });

      it('a nested transaction (createSession inside) commits with the outer one and is undone with it', async () => {
        const repo = await make();
        const partyId = randomUUID();
        const fam = (id: string): SessionFamily => ({ sessionId: id, partyId, deviceId: 'd', roles: ['member'], currentRefreshHash: `h-${id}`, rotatedHashes: [`r-${id}`], createdAt: T0, refreshExpiresAt: at(60) });
        const [kept, dropped] = [randomUUID(), randomUUID()];
        await repo.createUser({ partyId, phone: phone(), status: 'active', roles: ['member'], createdAt: T0 });
        await repo.withTransaction((tx) => tx.createSession(fam(kept)));
        await expect(repo.withTransaction(async (tx) => {
          await tx.createSession(fam(dropped));
          throw new Error('outer fails');
        })).rejects.toThrow('outer fails');
        expect((await repo.listSessions(partyId)).map((x) => x.sessionId)).toEqual([kept]);
      });
    });

    // T-1914: the one-time flow row of an Apple or Google sign-in.
    describe('social flow rows (T-1914, TST-AUTH-004)', () => {
      const sec = (s: number): string => new Date(Date.parse(T0) + s * 1000).toISOString();
      const VERIFIER = 'v'.repeat(43);
      const flow = (over: Partial<SocialFlowInput> = {}): SocialFlowInput => ({ flowId: randomUUID(), state: `state-${randomUUID()}`, mode: 'sign_in', provider: 'google', deviceId: 'd1', challenge: sha256Url(VERIFIER), nonce: `nonce-${randomUUID()}`, ...over });
      const linkFlow = () => flow({ mode: 'link', provider: 'apple', partyId: randomUUID(), sessionId: randomUUID() });
      const claim = (f: SocialFlowInput, code: string, over: Partial<SocialCodeClaim> = {}): SocialCodeClaim => ({ code, verifier: VERIFIER, deviceId: f.deviceId, mode: f.mode, ...(f.partyId ? { partyId: f.partyId } : {}), ...(f.sessionId ? { sessionId: f.sessionId } : {}), ...over });
      /** A flow whose state is taken and whose code was stored at second 5. */
      const coded = async (repo: IdentityRepository, f: SocialFlowInput = flow()) => {
        const code = `code-${randomUUID()}`;
        await repo.saveSocialFlow(f, sec(0));
        expect(await repo.takeSocialState(f.state, sec(1))).toBeDefined();
        expect(await repo.saveSocialCode(f.flowId, { code, subject: `sub-${f.flowId}` }, sec(5))).toBe(true);
        return { f, code };
      };

      it('gives a state out once, with what the callback needs, and it lasts 10 minutes', async () => {
        const repo = await make();
        const f = linkFlow();
        expect(await repo.saveSocialFlow(f, sec(0))).toBe(sec(600));
        const { state, ...stored } = f;
        expect(await repo.takeSocialState(state, sec(599))).toEqual({ ...stored, expiresAt: sec(600) });
        expect(await repo.takeSocialState(state, sec(599))).toBeUndefined();
        expect(await repo.takeSocialState('never-issued', sec(1))).toBeUndefined();
        const late = flow();
        await repo.saveSocialFlow(late, sec(0));
        expect(await repo.takeSocialState(late.state, sec(600))).toBeUndefined();
        // The refused try changed nothing: inside its time the state is still there.
        expect(await repo.takeSocialState(late.state, sec(599))).toMatchObject({ flowId: late.flowId });
      });

      it('takes one code per flow, and only after its state was taken', async () => {
        const repo = await make();
        const f = flow();
        await repo.saveSocialFlow(f, sec(0));
        const code = `code-${randomUUID()}`;
        expect(await repo.saveSocialCode(f.flowId, { code, subject: 's' }, sec(1))).toBe(false);
        expect(await repo.saveSocialCode(randomUUID(), { code, subject: 's' }, sec(1))).toBe(false);
        await repo.takeSocialState(f.state, sec(1));
        expect(await repo.saveSocialCode(f.flowId, { code, subject: 'first' }, sec(2))).toBe(true);
        expect(await repo.saveSocialCode(f.flowId, { code: `second-${code}`, subject: 'second' }, sec(2))).toBe(false);
        expect(await repo.takeSocialCode(claim(f, `second-${code}`), sec(3))).toBeUndefined();
        expect(await repo.takeSocialCode(claim(f, code), sec(3))).toEqual({ flowId: f.flowId, provider: 'google', subject: 'first' });
        expect(await repo.takeSocialCode(claim(f, code), sec(3))).toBeUndefined();
        expect(await repo.takeSocialState(f.state, sec(3))).toBeUndefined();
      });

      it('keeps a code for 60 seconds; an expired, unknown or wrong-mode one answers nothing and changes nothing', async () => {
        const repo = await make();
        const { f, code } = await coded(repo);
        expect(await repo.takeSocialCode(claim(f, code), sec(65))).toBeUndefined();
        expect(await repo.takeSocialCode(claim(f, 'never-issued'), sec(6))).toBeUndefined();
        for (let i = 0; i < 6; i++) expect(await repo.takeSocialCode(claim(f, code, { mode: 'link', partyId: randomUUID(), sessionId: randomUUID() }), sec(6))).toBeUndefined();
        for (let i = 0; i < 6; i++) expect(await repo.takeSocialCode(claim(f, code, { verifier: 'w'.repeat(43) }), sec(65))).toBeUndefined();
        expect(await repo.takeSocialCode(claim(f, code), sec(64))).toMatchObject({ flowId: f.flowId });
      });

      it('gives a code only to the device, and for a link the party and session, that started the flow', async () => {
        const repo = await make();
        const { f, code } = await coded(repo, linkFlow());
        for (const over of [{ deviceId: 'd2' }, { partyId: randomUUID() }, { sessionId: randomUUID() }, { mode: 'sign_in' as const }]) {
          for (let i = 0; i < 6; i++) expect(await repo.takeSocialCode(claim(f, code, over), sec(6))).toBeUndefined();
        }
        const { partyId: _p, sessionId: _s, ...bare } = claim(f, code);
        expect(await repo.takeSocialCode(bare, sec(6))).toBeUndefined();
        expect(await repo.takeSocialCode(claim(f, code), sec(6))).toMatchObject({ flowId: f.flowId });
        const signIn = await coded(repo);
        expect(await repo.takeSocialCode(claim(signIn.f, signIn.code, { partyId: randomUUID(), sessionId: randomUUID() }), sec(6))).toBeUndefined();
      });

      it('allows four wrong verifiers, and after five the code is dead', async () => {
        const repo = await make();
        const [four, five] = [await coded(repo), await coded(repo)];
        for (const [x, n] of [[four, 4], [five, 5]] as const) {
          for (let i = 0; i < n; i++) expect(await repo.takeSocialCode(claim(x.f, x.code, { verifier: 'w'.repeat(43) }), sec(6))).toBeUndefined();
        }
        expect(await repo.takeSocialCode(claim(four.f, four.code), sec(7))).toMatchObject({ flowId: four.f.flowId });
        expect(await repo.takeSocialCode(claim(five.f, five.code), sec(7))).toBeUndefined();
      });

      it('counts wrong verifiers that arrive together, and one of two right ones wins', async () => {
        const repo = await make();
        const x = await coded(repo);
        await Promise.all(Array.from({ length: 5 }, () => repo.takeSocialCode(claim(x.f, x.code, { verifier: 'w'.repeat(43) }), sec(6))));
        expect(await repo.takeSocialCode(claim(x.f, x.code), sec(6))).toBeUndefined();
        const y = await coded(repo);
        const got = await Promise.all([repo.takeSocialCode(claim(y.f, y.code), sec(6)), repo.takeSocialCode(claim(y.f, y.code), sec(6))]);
        expect(got.filter(Boolean)).toHaveLength(1);
      });

      it('keeps the sealed token of an Apple link only', async () => {
        const repo = await make();
        for (const [f, kept] of [[linkFlow(), true], [flow({ provider: 'apple' }), false], [{ ...linkFlow(), provider: 'google' as const }, false]] as const) {
          await repo.saveSocialFlow(f, sec(0));
          await repo.takeSocialState(f.state, sec(1));
          await repo.saveSocialCode(f.flowId, { code: `c-${f.flowId}`, subject: 's', refreshTokenSealed: Uint8Array.from([7, 8]) }, sec(5));
          const got = await repo.takeSocialCode(claim(f, `c-${f.flowId}`), sec(6));
          expect(got?.refreshTokenSealed && Array.from(got.refreshTokenSealed)).toEqual(kept ? [7, 8] : undefined);
        }
      });

      it('removes a flow that is dropped, and a new flow removes those more than an hour past their expiry', async () => {
        const repo = await make();
        const dropped = flow();
        await repo.saveSocialFlow(dropped, sec(0));
        await repo.dropSocialFlow(dropped.flowId);
        expect(await repo.takeSocialState(dropped.state, sec(1))).toBeUndefined();

        const [older, newer] = [flow(), flow()];
        await repo.saveSocialFlow(older, sec(0));
        await repo.saveSocialFlow(newer, sec(2));
        // Exactly an hour past the first one's expiry: it stays. A second later it goes, and the newer one stays.
        await repo.saveSocialFlow(flow(), sec(600 + 3600));
        expect(await repo.takeSocialState(older.state, sec(10))).toBeDefined();
        const [gone, kept] = [flow(), flow()];
        await repo.saveSocialFlow(gone, sec(10_000));
        await repo.saveSocialFlow(kept, sec(10_002));
        await repo.saveSocialFlow(flow(), sec(10_000 + 600 + 3601));
        // Asked at a time inside their life, so only the removal can explain an empty answer.
        expect(await repo.takeSocialState(gone.state, sec(10_003))).toBeUndefined();
        expect(await repo.takeSocialState(kept.state, sec(10_003))).toBeDefined();
      });
    });

    describe('the token of a link flow that ends without a link (T-1918, TST-AUTH-005)', () => {
      const sec = (s: number): string => new Date(Date.parse(T0) + s * 1000).toISOString();
      /** A link flow with its code stored at second 5, so the code expires at second 65; Apple holds the token `t`. */
      const coded = async (repo: IdentityRepository, t: number, provider: 'apple' | 'google' = 'apple', partyId: string = randomUUID()) => {
        const f = { flowId: randomUUID(), state: `state-${randomUUID()}`, mode: 'link' as const, provider, deviceId: 'd1', challenge: sha256Url('v'.repeat(43)), nonce: 'n', partyId, sessionId: randomUUID() };
        await repo.saveSocialFlow(f, sec(0));
        await repo.takeSocialState(f.state, sec(1));
        const code = `code-${f.flowId}`;
        await repo.saveSocialCode(f.flowId, { code, subject: 's', refreshTokenSealed: Uint8Array.from([t]) }, sec(5));
        const take = (now: string) => repo.takeSocialCode({ code, verifier: 'v'.repeat(43), deviceId: 'd1', mode: 'link', partyId, sessionId: f.sessionId }, now);
        return { partyId, take };
      };
      const plain = (tokens: readonly { partyId: string; refreshTokenSealed: Uint8Array }[]) => tokens.map((t) => [t.partyId, ...t.refreshTokenSealed]).sort();
      const all = async (repo: IdentityRepository, now: string) => plain(await repo.takeStaleFlowTokens(now, 1000));

      it("dropping a member's flows answers their tokens once, and nobody else's", async () => {
        const repo = await make();
        const mine = await coded(repo, 1);
        await coded(repo, 2, 'apple', mine.partyId);
        await coded(repo, 3, 'google', mine.partyId);
        const other = await coded(repo, 4);
        expect(plain(await repo.dropSocialFlows(mine.partyId))).toEqual([[mine.partyId, 1], [mine.partyId, 2]]);
        expect(await repo.dropSocialFlows(mine.partyId)).toEqual([]);
        expect(await other.take(sec(6))).toBeDefined();
      });

      it('a flow whose code expired gives its token to one caller, up to the limit; a live one and one with no token stay', async () => {
        const repo = await make();
        await all(repo, sec(1_000_000)); // what other tests left on a shared schema
        const [a, b, google] = [await coded(repo, 1), await coded(repo, 2), await coded(repo, 3, 'google')];
        expect(await all(repo, sec(64))).toEqual([]);
        const first = plain(await repo.takeStaleFlowTokens(sec(65), 1));
        expect(first).toHaveLength(1);
        expect([...first, ...(await all(repo, sec(65)))].sort()).toEqual([[a.partyId, 1], [b.partyId, 2]].sort());
        expect(await all(repo, sec(65))).toEqual([]);
        expect(await google.take(sec(6))).toBeDefined();
      });

      it('a new flow removes no old one that holds a token', async () => {
        const repo = await make();
        const old = await coded(repo, 9);
        await repo.saveSocialFlow({ flowId: randomUUID(), state: `state-${randomUUID()}`, mode: 'sign_in', provider: 'apple', deviceId: 'd1', challenge: 'c', nonce: 'n' }, sec(100_000));
        expect(await all(repo, sec(100_000))).toContainEqual([old.partyId, 9]);
      });
    });

    describe('a revocation that waits for a new try (T-2169, TST-AUTH-005)', () => {
      const sec = (s: number): string => new Date(Date.parse(T0) + s * 1000).toISOString();
      const item = (t: number, origin: 'closure' | 'link' | 'flow' = 'link') => ({ partyId: randomUUID(), refreshTokenSealed: Uint8Array.from([...randomBytes(16), t]), origin });
      const plain = (rows: readonly { partyId: string; refreshTokenSealed: Uint8Array; origin: string; tries: number }[]) => rows.map((r) => [r.partyId, r.origin, r.tries, ...r.refreshTokenSealed]).sort();
      const due = (repo: IdentityRepository, at: number, limit = 1000) => repo.takeDueRevocations(sec(at), limit);
      /** What other tests left on a shared schema. */
      const drain = async (repo: IdentityRepository) => {
        for (const r of await due(repo, 10_000_000)) await repo.dropRevocation(r.refreshTokenSealed);
      };

      it('is taken 10 minutes after it was kept, then an hour after that try, then six hours after the next', async () => {
        const repo = await make();
        await drain(repo);
        const a = item(1, 'closure');
        await repo.keepRevocation(a, sec(0));
        expect(await due(repo, 599)).toEqual([]);
        expect(plain(await due(repo, 600))).toEqual(plain([{ ...a, tries: 1 }]));
        expect(await due(repo, 600 + 3599)).toEqual([]);
        expect(plain(await due(repo, 600 + 3600))).toEqual(plain([{ ...a, tries: 2 }]));
        expect(await due(repo, 4200 + 21_599)).toEqual([]);
        expect(plain(await due(repo, 4200 + 21_600))).toEqual(plain([{ ...a, tries: 3 }]));
      });

      it('one that is kept already stays as it is, and a dropped one is gone', async () => {
        const repo = await make();
        await drain(repo);
        const [a, b] = [item(1, 'flow'), item(2)];
        await repo.keepRevocation(a, sec(0));
        await repo.keepRevocation(b, sec(0));
        await due(repo, 600);
        await repo.keepRevocation(a, sec(600));
        expect(await due(repo, 1200)).toEqual([]);
        expect(await repo.dropRevocation(a.refreshTokenSealed)).toBe(true);
        expect(await repo.dropRevocation(a.refreshTokenSealed)).toBe(false);
        expect(plain(await due(repo, 4200))).toEqual(plain([{ ...b, tries: 2 }]));
      });

      it('gives each to one of two workers at once, up to the limit', async () => {
        const repo = await make();
        await drain(repo);
        const kept = [item(1), item(2), item(3)];
        for (const k of kept) await repo.keepRevocation(k, sec(0));
        expect(await due(repo, 600, 0)).toEqual([]);
        const [x, y] = await Promise.all([due(repo, 600, 2), due(repo, 600, 2)]);
        const got = [...x, ...y, ...(await due(repo, 600))];
        expect(plain(got)).toEqual(plain(kept.map((k) => ({ ...k, tries: 1 }))));
        expect(x.length).toBeLessThanOrEqual(2);
      });

      it('is kept, or not, with the transaction that kept it', async () => {
        const repo = await make();
        await drain(repo);
        const a = item(1);
        await expect(repo.withTransaction(async (tx) => {
          await tx.keepRevocation(a, sec(0));
          throw new Error('roll back');
        })).rejects.toThrow('roll back');
        expect(await due(repo, 600)).toEqual([]);
      });

      it('two workers at once take each expired flow once', async () => {
        const repo = await make();
        await repo.takeStaleFlowTokens(sec(1_000_000), 1000);
        const partyIds = [randomUUID(), randomUUID(), randomUUID()];
        for (const partyId of partyIds) {
          const f = { flowId: randomUUID(), state: `state-${randomUUID()}`, mode: 'link' as const, provider: 'apple' as const, deviceId: 'd1', challenge: 'c', nonce: 'n', partyId, sessionId: randomUUID() };
          await repo.saveSocialFlow(f, sec(0));
          await repo.takeSocialState(f.state, sec(1));
          await repo.saveSocialCode(f.flowId, { code: `code-${f.flowId}`, subject: 's', refreshTokenSealed: Uint8Array.from([4]) }, sec(5));
        }
        const [x, y] = await Promise.all([repo.takeStaleFlowTokens(sec(65), 2), repo.takeStaleFlowTokens(sec(65), 2)]);
        const rest = await repo.takeStaleFlowTokens(sec(65), 1000);
        expect([...x, ...y, ...rest].map((t) => t.partyId).sort()).toEqual([...partyIds].sort());
      });
    });

    // T-1914: reading and ending a member's Apple and Google links.
    describe('the end of a link (TST-AUTH-013)', () => {
      const linked = async (repo: IdentityRepository, provider: 'apple' | 'google', token?: number[]) => {
        const partyId = randomUUID();
        const subject = `sub-${randomUUID()}`;
        expect(await repo.linkFederated({ partyId, provider, subject, ...(token ? { refreshTokenSealed: Uint8Array.from(token) } : {}), createdAt: T0 })).toBe('linked');
        return { partyId, subject };
      };

      it('reads the member of a subject and the providers of a member', async () => {
        const repo = await make();
        const a = await linked(repo, 'google');
        expect(await repo.findSocialLink('google', a.subject)).toBe(a.partyId);
        expect(await repo.findSocialLink('apple', a.subject)).toBeUndefined();
        expect(await repo.findSocialLink('google', 'nobody')).toBeUndefined();
        await repo.linkFederated({ partyId: a.partyId, provider: 'apple', subject: a.subject, createdAt: T0 });
        expect(await repo.listSocialLinks(a.partyId)).toEqual(['apple', 'google']);
        expect(await repo.listSocialLinks(randomUUID())).toEqual([]);
      });

      it("ends a link and its token together, and leaves the other provider's and every other member's", async () => {
        const repo = await make();
        const a = await linked(repo, 'apple', [1]);
        await repo.linkFederated({ partyId: a.partyId, provider: 'google', subject: a.subject, createdAt: T0 });
        const other = await linked(repo, 'apple', [2]);
        expect(await repo.endSocialLink(a.partyId, 'apple')).toBe(true);
        expect(await repo.endSocialLink(a.partyId, 'apple')).toBe(false);
        expect(await repo.findFederatedToken(a.partyId, 'apple')).toBeUndefined();
        expect(await repo.findSocialLink('apple', a.subject)).toBeUndefined();
        expect(await repo.listSocialLinks(a.partyId)).toEqual(['google']);
        expect(await repo.findSocialLink('apple', other.subject)).toBe(other.partyId);
        expect(Array.from((await repo.findFederatedToken(other.partyId, 'apple'))!)).toEqual([2]);
        // The subject is free for another member.
        const next = randomUUID();
        expect(await repo.linkFederated({ partyId: next, provider: 'apple', subject: a.subject, createdAt: T0 })).toBe('linked');
        expect(await repo.findSocialLink('apple', a.subject)).toBe(next);
      });

      it('with the token the caller read, ends that link and no other', async () => {
        const repo = await make();
        const a = await linked(repo, 'apple', [1, 2]);
        const read = (await repo.findFederatedToken(a.partyId, 'apple'))!;
        expect(await repo.endSocialLink(a.partyId, 'apple', Uint8Array.from([1, 3]))).toBe(false);
        expect(await repo.endSocialLink(a.partyId, 'apple', null)).toBe(false);
        expect(await repo.listSocialLinks(a.partyId)).toEqual(['apple']);
        expect(await repo.findFederatedToken(a.partyId, 'apple')).toBeDefined();
        expect(await repo.endSocialLink(a.partyId, 'apple', read)).toBe(true);
        const bare = await linked(repo, 'google');
        expect(await repo.endSocialLink(bare.partyId, 'google', read)).toBe(false);
        expect(await repo.endSocialLink(bare.partyId, 'google', null)).toBe(true);
        expect(await repo.endSocialLink(bare.partyId, 'google', null)).toBe(false);
      });

      it('a link, its read and its end inside a transaction that rolls back leave everything as it was', async () => {
        const repo = await make();
        const kept = await linked(repo, 'apple', [5]);
        const [partyId, subject] = [randomUUID(), `sub-${randomUUID()}`];
        await expect(repo.withTransaction(async (tx) => {
          expect(await tx.linkFederated({ partyId, provider: 'apple', subject, refreshTokenSealed: Uint8Array.from([9]), createdAt: T0 })).toBe('linked');
          expect(await tx.findSocialLink('apple', subject)).toBe(partyId);
          expect(await tx.endSocialLink(kept.partyId, 'apple')).toBe(true);
          expect(await tx.listSocialLinks(kept.partyId)).toEqual([]);
          throw new Error('roll back');
        })).rejects.toThrow('roll back');
        expect(await repo.findSocialLink('apple', subject)).toBeUndefined();
        expect(await repo.findFederatedToken(partyId, 'apple')).toBeUndefined();
        expect(await repo.findSocialLink('apple', kept.subject)).toBe(kept.partyId);
        expect(Array.from((await repo.findFederatedToken(kept.partyId, 'apple'))!)).toEqual([5]);
      });

      it('a conflict of linkFederated inside a transaction lets the caller go on', async () => {
        const repo = await make();
        const a = await linked(repo, 'apple', [5]);
        const b = randomUUID();
        await repo.withTransaction(async (tx) => {
          expect(await tx.linkFederated({ partyId: a.partyId, provider: 'apple', subject: 'x', createdAt: T0 })).toBe('member_already_linked');
          expect(await tx.linkFederated({ partyId: b, provider: 'apple', subject: a.subject, createdAt: T0 })).toBe('subject_taken');
          expect(Array.from((await tx.findFederatedToken(a.partyId, 'apple'))!)).toEqual([5]);
          expect(await tx.linkFederated({ partyId: b, provider: 'google', subject: a.subject, createdAt: T0 })).toBe('linked');
        });
        expect(await repo.listSocialLinks(b)).toEqual(['google']);
      });
    });

    it('links a member to an IdP subject, keeps one link per member and subject (T-0694)', async () => {
      const repo = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      const sub = `sub-${a}`;
      const sealed = Uint8Array.from([1, 2, 3, 4]);
      expect(await repo.findFederatedSubject(a, 'apple')).toBeUndefined();
      expect(await repo.linkFederated({ partyId: a, provider: 'apple', subject: sub, refreshTokenSealed: sealed, createdAt: T0 })).toBe('linked');
      expect(await repo.findFederatedSubject(a, 'apple')).toBe(sub);
      expect(Array.from((await repo.findFederatedToken(a, 'apple'))!)).toEqual([1, 2, 3, 4]);
      // Refused writes leave nothing behind: not a second link for the member, not a subject another member holds.
      expect(await repo.linkFederated({ partyId: a, provider: 'apple', subject: `other-${a}`, createdAt: T0 })).toBe('member_already_linked');
      expect(await repo.linkFederated({ partyId: b, provider: 'apple', subject: sub, refreshTokenSealed: sealed, createdAt: T0 })).toBe('subject_taken');
      expect(await repo.findFederatedSubject(b, 'apple')).toBeUndefined();
      expect(await repo.findFederatedToken(b, 'apple')).toBeUndefined();
      // The same subject string under the other provider is a different identity; Google keeps no token row.
      expect(await repo.linkFederated({ partyId: b, provider: 'google', subject: sub, createdAt: T0 })).toBe('linked');
      expect(await repo.findFederatedToken(b, 'google')).toBeUndefined();

      expect(await repo.deleteFederatedToken(a, 'apple')).toBe(true);
      expect(await repo.deleteFederatedToken(a, 'apple')).toBe(false);
      expect(await repo.findFederatedSubject(a, 'apple')).toBe(sub);
    });
  });
}
