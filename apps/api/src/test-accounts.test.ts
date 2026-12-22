// T-1890 (REQ-AUTH-003, test fixtures): `signedUp`, the account row a hand-made party needs before a session is issued to it.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '@zuz/domain';
import { PostgresIdentityRepository } from './auth/pg-repository.ts';
import { InMemoryIdentityRepository } from './auth/repository.ts';
import { createPiiCipher } from './crypto/pii.ts';
import { signedUp } from './test-accounts.ts';
import { createTestDatabase, type TestDatabase } from './test-db.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => db.close());

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const row = async (id: string) => (await db.query<{ status: string; roles: string[]; phone_index: Uint8Array }>('select status, roles, phone_index from identity.user_account where party_id = $1', [id])).rows;

describe('T-1890 signedUp', () => {
  it('writes an active row with the roles named and a phone index of its own, and answers the party id', async () => {
    const repo = new PostgresIdentityRepository(db, pii);
    const [a, b] = [randomUUID(), randomUUID()];
    expect(await signedUp(repo, a)).toBe(a);
    await signedUp(repo, b, ['member', 'org_staff']);
    const [x, y] = [(await row(a))[0]!, (await row(b))[0]!];
    expect([x.status, x.roles, y.status, y.roles]).toEqual(['active', ['member'], 'active', ['member', 'org_staff']]);
    expect(Buffer.from(x.phone_index).equals(Buffer.from(y.phone_index))).toBe(false);
  });

  it('a second call changes nothing, and a closed account stays closed', async () => {
    for (const repo of [new InMemoryIdentityRepository(), new PostgresIdentityRepository(db, pii)]) {
      const id = randomUUID();
      await signedUp(repo, id);
      const first = await repo.findUser(id);
      await signedUp(repo, id, ['member', 'org_admin']);
      expect(await repo.findUser(id)).toEqual(first);
      await repo.setUserStatus(id, 'closed');
      await signedUp(repo, id);
      expect((await repo.findUser(id))?.status).toBe('closed');
    }
  });
});
