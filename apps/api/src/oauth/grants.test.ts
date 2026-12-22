// TST-AGT-008 (T-1865): ending a party's grants revokes every active one once; other rows stay as they are.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { endGrantsFor } from './grants.ts';

const CLIENT = 'https://assistant.example/oauth/client.json';
const EARLIER = new Date('2026-12-01T09:00:00Z');
const NOW = new Date('2026-12-09T09:00:00Z');
let db: TestDatabase;

const grant = async (partyId: string, status: 'active' | 'revoked' = 'active') => {
  const id = uuidv7();
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, $2, $3, $4, $5, $6, $7)`, [id, CLIENT, partyId, ['balances:read'], status, EARLIER, status === 'revoked' ? EARLIER : null]);
  return id;
};
const read = async (id: string) => {
  const r = (await db.query<{ status: string; revoked_at: string | Date | null }>('select status, revoked_at from agent.grant where id = $1', [id])).rows[0]!;
  return { status: r.status, revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at).toISOString() };
};

beforeAll(async () => {
  db = await createTestDatabase();
  await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now())`, [CLIENT]);
}, 60_000);
afterAll(async () => db.close());

describe('TST-AGT-008: endGrantsFor (T-1865)', () => {
  it('revokes the party\'s active grants once; another party\'s and an already revoked one are unchanged; a second call answers 0', async () => {
    const party = uuidv7();
    const other = uuidv7();
    const mine = [await grant(party), await grant(party)];
    const old = await grant(party, 'revoked');
    const theirs = await grant(other);
    expect(await endGrantsFor(db, party, NOW)).toBe(2);
    for (const id of mine) expect(await read(id)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
    expect(await read(old)).toEqual({ status: 'revoked', revokedAt: EARLIER.toISOString() });
    expect(await read(theirs)).toEqual({ status: 'active', revokedAt: null });
    expect(await endGrantsFor(db, party, new Date(NOW.getTime() + 60_000))).toBe(0);
    expect(await read(mine[0]!)).toEqual({ status: 'revoked', revokedAt: NOW.toISOString() });
  });
});
