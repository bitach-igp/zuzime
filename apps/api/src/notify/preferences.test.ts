// T-1842 (REQ-NOT-001): the notice language is kept on the member's notification preferences.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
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
    // The language changes between the save's read and its write.
    const interleaved: Database = {
      transaction: (fn) => db.transaction(fn),
      query: async (text, params) => {
        const r = await db.query<never>(text, params);
        if (text.startsWith('select')) await store.set(p, { language: 'he' }, NOW);
        return r;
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
});
