// T-1842 (REQ-NOT-001): the notice language is kept on the member's notification preferences.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import type { Preferences } from '@zuz/ports';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresPreferenceStore } from './preferences.ts';

const NOW = new Date('2026-11-01T10:00:00Z');

let db: TestDatabase;
let store: PostgresPreferenceStore;
beforeAll(async () => {
  db = await createTestDatabase();
  store = new PostgresPreferenceStore(db);
});
afterAll(() => db.close());

describe('PostgresPreferenceStore language (REQ-NOT-001)', () => {
  it('language round-trips', async () => {
    const p = uuidv7(NOW);
    expect((await store.set(p, { language: 'he' }, NOW)).language).toBe('he');
    expect((await store.get(p))?.language).toBe('he');
    await store.set(p, { language: 'en' }, NOW);
    expect((await store.get(p))?.language).toBe('en');
  });

  it('setting quiet hours keeps the language', async () => {
    const p = uuidv7(NOW);
    await store.set(p, { language: 'he' }, NOW);
    const r = await store.set(p, { quietHours: { start: '22:00', end: '06:00' } }, NOW);
    expect(r.language).toBe('he');
    expect(await store.get(p)).toMatchObject({ language: 'he', quietHours: { start: '22:00', end: '06:00' } });
  });

  it('a language stored while another setting is being saved is kept', async () => {
    const p = uuidv7(NOW);
    await store.set(p, { language: 'en' }, NOW);
    // The language changes just before the save writes.
    const interleaved: Database = {
      transaction: (fn) => db.transaction(fn),
      query: async (text, params) => {
        if (text.startsWith('insert')) await store.set(p, { language: 'he' }, NOW);
        return db.query<never>(text, params);
      },
    };
    await new PostgresPreferenceStore(interleaved).set(p, { optOut: ['marketing'] }, NOW);
    expect(await store.get(p)).toMatchObject({ language: 'he', optOut: ['marketing'] });
  });

  it('null clears it', async () => {
    const p = uuidv7(NOW);
    await store.set(p, { language: 'he' }, NOW);
    expect((await store.set(p, { language: null }, NOW)).language).toBeUndefined();
    expect((await store.get(p))?.language).toBeUndefined();
    expect((await db.query<{ language: string | null }>('select language from notify.preference where party_id = $1', [p])).rows[0]?.language).toBeNull();
  });

  it('the database refuses fr', async () => {
    const p = uuidv7(NOW);
    await expect(store.set(p, { language: 'fr' as never }, NOW)).rejects.toThrow(/preference_language_check/);
    expect(await store.get(p)).toBeUndefined();
  });

  it('security and emergency still cannot be opted out of', async () => {
    const p = uuidv7(NOW);
    for (const c of ['security', 'emergency']) {
      await expect(store.set(p, { language: 'he', optOut: [c as never] }, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(db.query(`insert into notify.preference (party_id, opt_out, language) values ($1, $2, 'he')`, [uuidv7(NOW), [c]])).rejects.toThrow(/check/i);
    }
    expect(await store.get(p)).toBeUndefined();
  });

  it('a save of one field keeps a field stored by another save at the same moment', async () => {
    const saves: { partyId: string; first: Partial<Preferences>; second: Partial<Preferences> }[] = [
      { partyId: uuidv7(NOW), first: { optOut: ['marketing'] }, second: { timeZone: 'Europe/London' } },
      { partyId: uuidv7(NOW), first: { timeZone: 'Europe/London' }, second: { quietHours: { start: '22:00', end: '06:00' } } },
      { partyId: uuidv7(NOW), first: { quietHours: { start: '22:00', end: '06:00' } }, second: { optOut: ['marketing'] } },
    ];
    for (const { partyId, first, second } of saves) {
      await store.set(partyId, { language: 'en' }, NOW);
      // The second save lands just before the first one writes.
      const interleaved: Database = {
        transaction: (fn) => db.transaction(fn),
        query: async (text, params) => {
          if (text.startsWith('insert')) await store.set(partyId, second, NOW);
          return db.query<never>(text, params);
        },
      };
      const r = await new PostgresPreferenceStore(interleaved).set(partyId, first, NOW);
      expect(r).toMatchObject({ ...first, ...second, language: 'en' });
      expect(await store.get(partyId)).toEqual(r);
    }
  });

  it('a time zone the database does not list is refused', async () => {
    const p = uuidv7(NOW);
    for (const timeZone of ['+03:00', 'europe/london', 'Mars/Olympus']) await expect(store.set(p, { timeZone }, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await store.get(p)).toBeUndefined();
  });

  it('a zone only the database lists is refused', async () => {
    const p = uuidv7(NOW);
    expect((await db.query(`select 1 from pg_timezone_names where name = 'Factory'`)).rows).toHaveLength(1);
    await expect(store.set(p, { timeZone: 'Factory' }, NOW)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('equal quiet times read as no quiet hours and stay so through a later save', async () => {
    const p = uuidv7(NOW);
    expect((await store.set(p, { quietHours: { start: '08:00', end: '08:00' } }, NOW)).quietHours).toBeUndefined();
    await store.set(p, { optOut: ['money'] }, NOW);
    expect((await store.get(p))?.quietHours).toBeUndefined();
  });
});

describe('whether a time zone was chosen (T-2010, REQ-NOT-001)', () => {
  it.each<[string, Partial<Preferences>]>([
    ['a language', { language: 'he' }],
    ['quiet hours', { quietHours: { start: '22:00', end: '06:00' } }],
    ['an opt-out', { optOut: ['marketing'] }],
  ])('a save of %s leaves the zone not chosen, on a first save and on a later one', async (_what, patch) => {
    const p = uuidv7(NOW);
    for (let i = 0; i < 2; i += 1) {
      expect(await store.set(p, patch, NOW)).toMatchObject({ timeZone: 'Asia/Jerusalem', timeZoneChosen: false });
      expect((await store.get(p))?.timeZoneChosen).toBe(false);
    }
  });

  it.each(['Asia/Jerusalem', 'America/New_York'])('a save of %s makes it chosen, and a later save of another field keeps it', async (timeZone) => {
    const [first, later] = [uuidv7(NOW), uuidv7(NOW)];
    await store.set(later, { language: 'en' }, NOW);
    for (const p of [first, later]) {
      expect(await store.set(p, { timeZone }, NOW)).toMatchObject({ timeZone, timeZoneChosen: true });
      for (const patch of [{ language: 'he' }, { optOut: ['marketing'] }, { quietHours: { start: '22:00', end: '06:00' } }] satisfies Partial<Preferences>[]) {
        expect(await store.set(p, patch, NOW)).toMatchObject({ timeZone, timeZoneChosen: true });
      }
      expect((await db.query('select time_zone, time_zone_chosen from notify.preference where party_id = $1', [p])).rows).toEqual([{ time_zone: timeZone, time_zone_chosen: true }]);
    }
  });

  it('two saves at once of a zone and of a language keep both', async () => {
    for (const [first, second] of [[{ timeZone: 'Asia/Jerusalem' }, { language: 'he' }], [{ language: 'he' }, { timeZone: 'Asia/Jerusalem' }]] satisfies Partial<Preferences>[][]) {
      const p = uuidv7(NOW);
      // The second save lands just before the first one writes.
      const interleaved: Database = {
        transaction: (fn) => db.transaction(fn),
        query: async (text, params) => {
          if (text.startsWith('insert')) await store.set(p, second!, NOW);
          return db.query<never>(text, params);
        },
      };
      await new PostgresPreferenceStore(interleaved).set(p, first!, NOW);
      expect(await store.get(p)).toMatchObject({ language: 'he', timeZone: 'Asia/Jerusalem', timeZoneChosen: true });
    }
  });
});
