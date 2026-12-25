// T-0694 (REQ-AUTH-004, REQ-AUTH-005): a member's Apple or Google link and the sealed Apple refresh token.
// Runs on the real schema (PGlite) with both repositories: the token is read raw to prove it is not in clear, the
// link and token rows are one transaction, and nothing is logged or put in an error.
import { randomBytes, randomUUID } from 'node:crypto';
import { DomainError, Secret } from '@zuz/domain';
import { FederatedIdPError, type FederatedIdPPort } from '@zuz/ports';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPiiCipher, PiiSealError } from '../crypto/pii.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository, type IdentityRepository } from './repository.ts';
import { SocialTokenRevoker } from './social.ts';
import { FEDERATED_TOKEN_COLUMN, SOCIAL_FLOW_TOKEN_COLUMN, SocialLinks } from './social-links.ts';

let db: TestDatabase;
const key = () => new Secret(randomBytes(32).toString('base64'));
const pii = createPiiCipher({ dataKey: key(), indexKey: key() });
const NOW = new Date('2026-11-10T09:00:00Z');
const TOKEN = 'r.apple-refresh-token-0123456789abcdef';

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.close();
});
afterEach(() => vi.restoreAllMocks());

async function newMember(repo: IdentityRepository): Promise<string> {
  const partyId = randomUUID();
  await repo.createUser({ partyId, phone: `+97254${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  return partyId;
}
const conflict = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

for (const [name, make] of [
  ['in memory', () => new InMemoryIdentityRepository()],
  ['Postgres', () => new PostgresIdentityRepository(db, pii)],
] as const) {
  describe(`SocialLinks (${name})`, () => {
    const setup = () => {
      const identity = make();
      return { identity, links: new SocialLinks({ identity, pii, clock: { now: () => NOW } }) };
    };

    it('links Apple with the token sealed, and hands the token back to the revoker only', async () => {
      const { identity, links } = setup();
      const m = await newMember(identity);
      await links.link(m, 'apple', { subject: `apple-${m}`, refreshToken: TOKEN });
      expect(await identity.findFederatedSubject(m, 'apple')).toBe(`apple-${m}`);
      const sealed = await identity.findFederatedToken(m, 'apple');
      expect(Buffer.from(sealed!).includes(Buffer.from(TOKEN))).toBe(false);
      expect(await links.takeForRevoke(m, 'apple')).toBe(TOKEN);
      // Reading does not erase; erasing keeps the link.
      expect(await links.takeForRevoke(m, 'apple')).toBe(TOKEN);
      expect(await links.eraseToken(m, 'apple')).toBe(true);
      expect(await links.eraseToken(m, 'apple')).toBe(false);
      expect(await links.takeForRevoke(m, 'apple')).toBeUndefined();
      expect(await identity.findFederatedSubject(m, 'apple')).toBe(`apple-${m}`);
    });

    it('keeps no token for Google, or for an Apple link made without one', async () => {
      const { identity, links } = setup();
      const m = await newMember(identity);
      await links.link(m, 'google', { subject: `g-${m}`, refreshToken: TOKEN });
      expect(await identity.findFederatedSubject(m, 'google')).toBe(`g-${m}`);
      expect(await links.takeForRevoke(m, 'google')).toBeUndefined();
      const n = await newMember(identity);
      await links.link(n, 'apple', { subject: `a-${n}` });
      expect(await links.takeForRevoke(n, 'apple')).toBeUndefined();
    });

    it('refuses a second link for the member and provider, and a subject another member holds, with 409', async () => {
      const { identity, links } = setup();
      const [a, b] = [await newMember(identity), await newMember(identity)];
      await links.link(a, 'apple', { subject: `s-${a}`, refreshToken: TOKEN });
      await conflict(links.link(a, 'apple', { subject: `other-${a}`, refreshToken: 'second-token-value' }));
      await conflict(links.link(b, 'apple', { subject: `s-${a}`, refreshToken: 'third-token-value' }));
      expect(await identity.findFederatedSubject(a, 'apple')).toBe(`s-${a}`);
      expect(await links.takeForRevoke(a, 'apple')).toBe(TOKEN);
      expect(await identity.findFederatedSubject(b, 'apple')).toBeUndefined();
      expect(await links.takeForRevoke(b, 'apple')).toBeUndefined();
      // One member may hold both providers.
      await links.link(a, 'google', { subject: `g-${a}` });
    });

    it('rejects bad input and an unknown member, creating nothing', async () => {
      const { identity, links } = setup();
      const m = await newMember(identity);
      await expect(links.link(m, 'apple', { subject: '' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(links.link(m, 'apple', { subject: 's', refreshToken: '' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(links.link(m, 'facebook' as 'apple', { subject: 's' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(links.link(randomUUID(), 'apple', { subject: 's' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await identity.findFederatedSubject(m, 'apple')).toBeUndefined();
    });

    it('T-1914: lists the providers of a member and unlinks one, with its token', async () => {
      const { identity, links } = setup();
      const m = await newMember(identity);
      await links.link(m, 'google', { subject: `g-${m}` });
      await links.link(m, 'apple', { subject: `a-${m}`, refreshToken: TOKEN });
      expect(await links.list(m)).toEqual(['apple', 'google']);
      expect(await links.unlink(m, 'apple')).toBe(true);
      expect(await links.unlink(m, 'apple')).toBe(false);
      expect(await links.takeForRevoke(m, 'apple')).toBeUndefined();
      expect(await links.list(m)).toEqual(['google']);
      await expect(links.unlink(m, 'facebook' as 'apple')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });

    it("T-1914: a flow's sealed token opens only in its own column", () => {
      const { links } = setup();
      const sealed = links.sealFlowToken(TOKEN);
      expect(Buffer.from(sealed).toString('latin1')).not.toContain(TOKEN);
      expect(links.openFlowToken(sealed)).toBe(TOKEN);
      expect(pii.open(sealed, SOCIAL_FLOW_TOKEN_COLUMN)).toBe(TOKEN);
      expect(() => pii.open(sealed, FEDERATED_TOKEN_COLUMN)).toThrow(PiiSealError);
      expect(() => links.openFlowToken(pii.seal(TOKEN, FEDERATED_TOKEN_COLUMN))).toThrow(PiiSealError);
    });

    it('never logs the token and never puts it or the subject in an error', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
      const { identity, links } = setup();
      const [a, b] = [await newMember(identity), await newMember(identity)];
      await links.link(a, 'apple', { subject: `secret-subject-${a}`, refreshToken: TOKEN });
      await links.takeForRevoke(a, 'apple');
      const errors: unknown[] = [];
      try {
        links.openFlowToken(pii.seal(TOKEN, FEDERATED_TOKEN_COLUMN));
      } catch (e) {
        expect((e as Error).message).not.toContain(TOKEN);
      }
      for (const p of [links.link(a, 'apple', { subject: 'x-subject-1', refreshToken: TOKEN }), links.link(b, 'apple', { subject: `secret-subject-${a}`, refreshToken: TOKEN })]) {
        await p.catch((e: unknown) => errors.push(e));
      }
      expect(errors).toHaveLength(2);
      for (const e of errors) {
        expect(e).toBeInstanceOf(DomainError);
        expect(JSON.stringify(e) + (e as Error).message).not.toContain(TOKEN);
        expect((e as Error).message).not.toContain('secret-subject');
      }
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    });
  });
}

// T-2169 (REQ-AUTH-005): a revocation that got no answer is tried twice more in the call, then by the worker after 10 minutes, 1 hour and
// 6 hours. The sealed token is kept until the first success, a definite refusal or the last try.
for (const [name, make] of [
  ['in memory', () => new InMemoryIdentityRepository()],
  ['Postgres', () => new PostgresIdentityRepository(db, pii)],
] as const) {
  describe(`revoking a removed link (${name}, TST-AUTH-005)`, () => {
    const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    /** The worker's times after a call at NOW that got no answer. */
    const TRIES = [10, 10 + 60, 10 + 60 + 360];
    async function setup(answers: (n: number) => 'ok' | 'silent' | 'refused') {
      const identity = make();
      const links = new SocialLinks({ identity, pii, clock: { now: () => NOW } });
      const asked: { token: string; key: string }[] = [];
      let whileAsked: (() => Promise<void>) | undefined;
      const port = {
        revoke: async (_p: string, token: string, key: string) => {
          asked.push({ token, key });
          await whileAsked?.();
          const answer = answers(asked.length);
          if (answer === 'silent') throw new FederatedIdPError('PROVIDER_UNAVAILABLE', `down ${token}`);
          if (answer === 'refused') throw new FederatedIdPError('INVALID_CODE', `refused ${token}`);
          return { revoked: true as const, auditRef: 'a' };
        },
      } as unknown as FederatedIdPPort;
      const revoker = new SocialTokenRevoker({ db, links, port: () => port });
      const m = await newMember(identity);
      await links.link(m, 'apple', { subject: `a-${m}`, refreshToken: TOKEN });
      const sealed = (await identity.findFederatedToken(m, 'apple'))!;
      /** The link ends, as a removal ends it, after the call to the provider. */
      const remove = async () => {
        await revoker.revokeLinked(m, sealed, NOW);
        await links.unlink(m, 'apple');
      };
      const cases = async () => (await db.query<{ status: string; payload: unknown }>(`select status, payload from ops.case where payload->>'partyId' = $1 order by opened_at, id`, [m])).rows;
      /** Whether the sealed token still waits: a take far ahead finds it (and is undone, so it counts no try). */
      const waiting = async () => {
        let found = false;
        await identity
          .withTransaction(async (tx) => {
            found = (await tx.takeDueRevocations(after(100_000).toISOString(), 1000)).some((r) => r.partyId === m);
            throw new Error('undo');
          })
          .catch(() => undefined);
        return found;
      };
      const sweep = async (minutes: number) => revoker.sweep(after(minutes));
      /** Runs inside each provider call. */
      const during = (act: () => Promise<void>) => void (whileAsked = act);
      return { identity, links, revoker, asked, m, sealed, remove, cases, waiting, sweep, during };
    }
    // Rows of one test never reach the next one's sweep.
    afterEach(async () => {
      await db.query('delete from identity.social_revocation');
    });

    it('success on the second try: one link, one key, nothing kept and no case', async () => {
      const x = await setup((n) => (n === 1 ? 'silent' : 'ok'));
      await x.remove();
      expect(x.asked).toHaveLength(2);
      expect(new Set(x.asked.map((a) => a.key)).size).toBe(1);
      expect(await x.waiting()).toBe(false);
      expect(await x.cases()).toEqual([]);
    });

    it('success on the last try: three in the call, then the worker after 10 minutes, 1 hour and 6 hours, and no case', async () => {
      const x = await setup((n) => (n < 6 ? 'silent' : 'ok'));
      await x.remove();
      expect(x.asked).toHaveLength(3);
      for (const [i, at] of TRIES.entries()) {
        expect(await x.sweep(at - 1)).toMatchObject({ retried: 0 });
        expect(x.asked).toHaveLength(3 + i);
        expect(await x.cases()).toEqual([]);
        expect(await x.sweep(at)).toMatchObject(i < 2 ? { retried: 1, waiting: 1, cases: 0 } : { retried: 1, revoked: 1, cases: 0 });
        expect(x.asked).toHaveLength(4 + i);
      }
      expect(new Set(x.asked.map((a) => a.token))).toEqual(new Set([TOKEN]));
      expect(new Set(x.asked.map((a) => a.key)).size).toBe(1);
      expect(await x.waiting()).toBe(false);
      expect(await x.cases()).toEqual([]);
    });

    it('no answer at all: one case, which says when it was last tried, and no token is kept', async () => {
      const x = await setup(() => 'silent');
      await x.remove();
      for (const at of TRIES) await x.sweep(at);
      expect(x.asked).toHaveLength(6);
      expect(await x.cases()).toEqual([{ status: 'open', payload: { partyId: x.m, provider: 'apple', failure: 'PROVIDER_UNAVAILABLE', lastTriedAt: after(TRIES[2]!).toISOString() } }]);
      expect(await x.waiting()).toBe(false);
      expect(await x.sweep(100_000)).toMatchObject({ retried: 0, cases: 0 });
      expect(x.asked).toHaveLength(6);
    });

    it('a definite refusal is asked once: one case, and no token is kept', async () => {
      const x = await setup(() => 'refused');
      await x.remove();
      expect(x.asked).toHaveLength(1);
      expect(await x.cases()).toEqual([{ status: 'open', payload: { partyId: x.m, provider: 'apple', failure: 'INVALID_CODE', lastTriedAt: NOW.toISOString() } }]);
      expect(await x.waiting()).toBe(false);
      expect(JSON.stringify(await x.cases())).not.toContain(TOKEN);
    });

    it('a definite refusal on a later try ends the tries', async () => {
      const x = await setup((n) => (n <= 3 ? 'silent' : 'refused'));
      await x.remove();
      expect(await x.sweep(TRIES[0]!)).toMatchObject({ retried: 1, cases: 1 });
      expect(await x.waiting()).toBe(false);
      expect((await x.cases()).map((c) => c.status)).toEqual(['open']);
    });

    it('a case that cannot be written leaves the token for another try', async () => {
      const x = await setup(() => 'silent');
      await x.remove();
      for (const at of TRIES.slice(0, 2)) await x.sweep(at);
      const query = db.query.bind(db);
      const broken = vi.spyOn(db, 'query').mockImplementation((t, p) => (t.includes('insert into ops.case') ? Promise.reject(new Error('connection lost')) : query(t, p)));
      expect(await x.sweep(TRIES[2]!)).toMatchObject({ errors: 1, cases: 0 });
      broken.mockRestore();
      expect(await x.waiting()).toBe(true);
      expect(await x.sweep(100_000)).toMatchObject({ cases: 1, errors: 0 });
      expect(await x.cases()).toHaveLength(1);
      expect(await x.waiting()).toBe(false);
    });

    it('a token that no row holds is kept before the provider is asked', async () => {
      const seen: boolean[] = [];
      const x = await setup(() => 'ok');
      x.during(async () => void seen.push(await x.waiting()));
      await x.revoker.revokeFlow({ partyId: x.m, refreshTokenSealed: x.links.sealFlowToken('r.a-flow-token') }, NOW);
      expect(seen).toEqual([true]);
      expect(await x.waiting()).toBe(false);
    });

    it('a token that could not be kept before the call is kept after it', async () => {
      const x = await setup(() => 'silent');
      vi.spyOn(x.links, 'keepRevocation').mockRejectedValueOnce(new Error('connection lost'));
      await x.revoker.revokeEnded(x.m, x.sealed, NOW);
      expect(await x.waiting()).toBe(true);
    });

    it('the person links again meanwhile: the new link and its token are untouched', async () => {
      const x = await setup((n) => (n < 5 ? 'silent' : 'ok'));
      await x.remove();
      await x.links.link(x.m, 'apple', { subject: `a-${x.m}`, refreshToken: 'r.the-new-token' });
      const fresh = await x.identity.findFederatedToken(x.m, 'apple');
      await x.sweep(TRIES[0]!);
      expect(await x.sweep(TRIES[1]!)).toMatchObject({ revoked: 1 });
      expect(new Set(x.asked.map((a) => a.token))).toEqual(new Set([TOKEN]));
      expect(await x.identity.findFederatedSubject(x.m, 'apple')).toBe(`a-${x.m}`);
      expect(await x.identity.findFederatedToken(x.m, 'apple')).toEqual(fresh);
    });
  });
}

describe('SocialLinks on Postgres at rest', () => {
  const repo = () => new PostgresIdentityRepository(db, pii);

  it('stores the token only as an AES-GCM blob that opens for its own column and no other', async () => {
    const identity = repo();
    const links = new SocialLinks({ identity, pii, clock: { now: () => NOW } });
    const m = await newMember(identity);
    await links.link(m, 'apple', { subject: `s-${m}`, refreshToken: TOKEN });
    const raw = (await db.query<{ refresh_token_sealed: Uint8Array }>(`select refresh_token_sealed from identity.federated_token where party_id = $1`, [m])).rows[0]!.refresh_token_sealed;
    expect(Buffer.from(raw).toString('latin1')).not.toContain(TOKEN);
    expect(Buffer.from(raw).toString('base64')).not.toContain(Buffer.from(TOKEN).toString('base64'));
    expect(pii.open(raw, FEDERATED_TOKEN_COLUMN)).toBe(TOKEN);
    expect(() => pii.open(raw, 'identity.device.push_token')).toThrow(PiiSealError);
    // The whole row, as text, carries no plaintext either.
    expect(JSON.stringify((await db.query(`select * from identity.federated_token where party_id = $1`, [m])).rows)).not.toContain(TOKEN);
  });

  it('writes the link and the token in one transaction: a failed token insert leaves no link', async () => {
    const identity = repo();
    const links = new SocialLinks({ identity, pii, clock: { now: () => NOW } });
    const m = await newMember(identity);
    // An orphan token row for the same key makes the second insert fail after the link insert succeeded.
    await db.query(`insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ($1, 'apple', $2, $3)`, [m, Buffer.from([9]), NOW.toISOString()]);
    await expect(links.link(m, 'apple', { subject: `s-${m}`, refreshToken: TOKEN })).rejects.toThrow();
    expect((await db.query(`select 1 from ops.external_ref where entity_id = $1`, [m])).rowCount).toBe(0);
  });

  it('sign-in finds a linked member through the row link() wrote (T-0691 shape)', async () => {
    const identity = repo();
    const links = new SocialLinks({ identity, pii, clock: { now: () => NOW } });
    const m = await newMember(identity);
    await links.link(m, 'google', { subject: `sub-${m}` });
    const row = (await db.query(`select entity_type, entity_id, provider, external_id from ops.external_ref where provider = 'google' and external_id = $1`, [`sub-${m}`])).rows[0];
    expect(row).toEqual({ entity_type: 'member', entity_id: m, provider: 'google', external_id: `sub-${m}` });
  });
});

describe('social flow rows on Postgres at rest (T-1914)', () => {
  it('keeps no state, code or verifier in clear', async () => {
    const repo = new PostgresIdentityRepository(db, pii);
    const flowId = randomUUID();
    const now = NOW.toISOString();
    await repo.saveSocialFlow({ flowId, state: 'state-in-clear-0001', mode: 'sign_in', provider: 'google', deviceId: 'd', challenge: 'c'.repeat(43), nonce: 'n-1' }, now);
    await repo.takeSocialState('state-in-clear-0001', now);
    await repo.saveSocialCode(flowId, { code: 'code-in-clear-0001', subject: 'sub-1' }, now);
    await repo.takeSocialCode({ code: 'code-in-clear-0001', verifier: 'verifier-in-clear-0001', deviceId: 'd', mode: 'sign_in' }, now);
    const row = JSON.stringify((await db.query(`select * from identity.social_flow where id = $1`, [flowId])).rows);
    expect(row).toContain(flowId);
    for (const clear of ['state-in-clear-0001', 'code-in-clear-0001', 'verifier-in-clear-0001']) expect(row).not.toContain(clear);
  });
});
