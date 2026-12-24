// CrowdedMemberAccounts over the database key ledger (T-2044, REQ-INS-022): `PostgresVendorKeyLedger` on PGlite keeps the first write of a
// key, so the account id learnt after the party was bound must be read back from an entry of its own. FakeCrowded only; names are made up.
import { CrowdedClient, CrowdedMemberAccounts, FakeCrowded } from '@zuz/adapters';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresVendorKeyLedger } from './crowded-keys.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

describe('CrowdedMemberAccounts over the database key ledger (T-2044)', () => {
  it('a new process answers the same account and sends no create', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapterId = fake.seedChapter();
    const ledger = new PostgresVendorKeyLedger(db, 'member-keys');
    const adapter = () => new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId, hmacKey: MAC_KEY, ledger });
    const input = { partyId: 'p-1', firstName: 'Sarah', lastName: 'Cohen', email: 'sarah.cohen@example.test', mobile: '+14155550123' };
    const first = await adapter().ensureAccount(input, 'ensure-key-0001');
    expect(first).toMatchObject({ status: 'open' });
    const before = fake.calls.length;
    expect(await adapter().ensureAccount(input, 'ensure-key-0002')).toEqual(first);
    expect(fake.calls.slice(before).filter((c) => c.method !== 'GET')).toEqual([]);
    expect((await ledger.get('member:account:p-1'))?.result).toEqual(expect.any(String));
  });

  it('two processes asking for two parties with one mobile at once: one account, and DUPLICATE_MOBILE for the other (T-2050)', async () => {
    const fake = new FakeCrowded({ token: TOKEN });
    const chapterId = fake.seedChapter();
    const ensure = (n: number) =>
      new CrowdedMemberAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), chapterId, hmacKey: MAC_KEY, ledger: new PostgresVendorKeyLedger(db, 'member-mobile') }).ensureAccount(
        { partyId: `p-${n}`, firstName: 'Sarah', lastName: 'Cohen', email: `p${n}@example.test`, mobile: '+14155550123' },
        `ensure-key-000${n}`,
      );
    const got = await Promise.allSettled([ensure(1), ensure(2)]);
    expect(got.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(got.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'DUPLICATE_MOBILE' } });
    expect([fake.count('contacts'), fake.count('accounts')]).toEqual([1, 1]);
  });
});
