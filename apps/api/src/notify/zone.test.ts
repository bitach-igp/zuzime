// T-2010 (REQ-NOT-001, TST-NOT-001): the time zone in force for a member: the one they chose, else the one of their phone's country.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { DEFAULT_PREFERENCES } from '@zuz/ports';
import { InMemoryIdentityRepository, type UserAccount } from '../auth/repository.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresPreferenceStore } from './preferences.ts';
import { MemberPreferences, zoneOfPhone } from './zone.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const US = '+12125550123';
const IL = '+972501234567';

let db: TestDatabase;
let store: PostgresPreferenceStore;
beforeAll(async () => {
  db = await createTestDatabase();
  store = new PostgresPreferenceStore(db);
}, 60_000);
afterAll(() => db.close());

/** A member with `phone`, and the reader over an account store that counts its reads. */
async function member(phone: string) {
  const identity = new InMemoryIdentityRepository();
  const id = uuidv7();
  await identity.createUser({ partyId: id, phone, status: 'active', roles: [], createdAt: NOW.toISOString() });
  const reads: string[] = [];
  const reader = new MemberPreferences(store, { findUser: (p) => (reads.push(p), identity.findUser(p)) });
  return { id, reads, reader, zone: async () => (await reader.get(id)).timeZone };
}
/** A row as the version before `time_zone_chosen` writes it. */
const earlierRow = (partyId: string, timeZone: string) => db.query(`insert into notify.preference (party_id, opt_out, time_zone) values ($1, '{marketing}', $2)`, [partyId, timeZone]);

describe('the zone of a member (T-2010)', () => {
  it.each([
    [IL, 'Asia/Jerusalem'],
    [US, 'America/New_York'],
    ['+442071234567', 'Asia/Jerusalem'],
    ['12125550123', 'Asia/Jerusalem'],
    ['', 'Asia/Jerusalem'],
    [undefined, 'Asia/Jerusalem'],
  ])('a phone %s gives %s', (phone, zone) => expect(zoneOfPhone(phone)).toBe(zone));

  it('a chosen zone wins over the phone, the default zone chosen by a member with a +1 number included', async () => {
    const m = await member(US);
    for (const timeZone of ['Asia/Jerusalem', 'Europe/London']) {
      await store.set(m.id, { timeZone }, NOW);
      expect(await m.zone()).toBe(timeZone);
    }
    expect(m.reads).toEqual([]);
  });

  it('a member with no row has the defaults, with the zone of the phone', async () => {
    const m = await member(US);
    expect(await m.reader.get(m.id)).toEqual({ ...DEFAULT_PREFERENCES, timeZone: 'America/New_York' });
    expect(m.reads).toEqual([m.id]);
  });

  it('a row with only a language follows the phone, and keeps the rest', async () => {
    const m = await member(US);
    await store.set(m.id, { language: 'he' }, NOW);
    expect(await m.reader.get(m.id)).toEqual({ ...DEFAULT_PREFERENCES, language: 'he', timeZone: 'America/New_York' });
  });

  it('an earlier row with the default zone follows the phone, and one with another zone stands', async () => {
    const [follows, stands] = [await member(US), await member(US)];
    await earlierRow(follows.id, 'Asia/Jerusalem');
    await earlierRow(stands.id, 'Europe/London');
    expect(await follows.reader.get(follows.id)).toMatchObject({ optOut: ['marketing'], timeZone: 'America/New_York' });
    expect(await stands.zone()).toBe('Europe/London');
    expect(stands.reads).toEqual([]);
    // Also once another field is saved.
    for (const m of [follows, stands]) await store.set(m.id, { language: 'en' }, NOW);
    expect([await follows.zone(), await stands.zone()]).toEqual(['America/New_York', 'Europe/London']);
  });

  it('a member who changes phones follows the new number', async () => {
    let account: UserAccount = { partyId: uuidv7(), phone: IL, status: 'active', roles: [], createdAt: NOW.toISOString() };
    const reader = new MemberPreferences(store, { findUser: async () => account });
    expect((await reader.get(account.partyId)).timeZone).toBe('Asia/Jerusalem');
    account = { ...account, phone: US };
    expect((await reader.get(account.partyId)).timeZone).toBe('America/New_York');
  });

  it('an unknown member and an empty phone get the fallback', async () => {
    const m = await member('');
    expect(await m.zone()).toBe('Asia/Jerusalem');
    expect((await m.reader.get(uuidv7())).timeZone).toBe('Asia/Jerusalem');
  });

  it('a read of the account that fails is an error, and none is made once a zone was chosen', async () => {
    const id = uuidv7();
    const reader = new MemberPreferences(store, { findUser: () => Promise.reject(new Error('down')) });
    await expect(reader.get(id)).rejects.toThrow('down');
    await store.set(id, { language: 'he' }, NOW);
    await expect(reader.get(id)).rejects.toThrow('down');
    await store.set(id, { timeZone: 'Asia/Jerusalem' }, NOW);
    expect((await reader.get(id)).timeZone).toBe('Asia/Jerusalem');
  });
});
