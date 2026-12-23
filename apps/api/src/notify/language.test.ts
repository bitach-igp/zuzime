// T-1842 (REQ-NOT-001): one function answers the language of a member's notices: the stored
// preference, else the latest consent locale, else English.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { contactLanguage, LANGUAGE_READ_BOUND_MS, memberLanguage, memberLanguages, memberLanguagesWithin, memberLanguageWithin } from './language.ts';

const T0 = new Date('2026-10-01T08:00:00Z');
const T1 = new Date('2026-11-01T08:00:00Z');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  for (const [key, version] of [['terms', 1], ['privacy', 1]] as const) {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ($1, $2, 'T', 'T', 'b', 'b', 'h', true, $3, $4, $4)`, [key, version, uuidv7(T0), T0]);
  }
});
afterAll(() => db.close());

const consent = (partyId: string, docKey: 'terms' | 'privacy', locale: string, at: Date) =>
  db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, $3, 1, 'h', 'd1', null, $4, $5)`, [uuidv7(at), partyId, docKey, locale, at]);
const stored = (partyId: string, language: string | null) => db.query(`insert into notify.preference (party_id, language) values ($1, $2)`, [partyId, language]);

describe('memberLanguage (REQ-NOT-001)', () => {
  it('the stored language wins over the consent language', async () => {
    const [a, b] = [uuidv7(T0), uuidv7(T0)];
    await consent(a, 'terms', 'he', T0);
    await stored(a, 'en');
    await consent(b, 'terms', 'en', T0);
    await stored(b, 'he');
    expect(await memberLanguage(db, a)).toBe('en');
    expect(await memberLanguage(db, b)).toBe('he');
  });

  it('with none stored the latest consent answers, not the first', async () => {
    const [a, b] = [uuidv7(T0), uuidv7(T0)];
    await consent(a, 'terms', 'en', T0);
    await consent(a, 'privacy', 'he', T1);
    await consent(b, 'privacy', 'en', T1);
    await consent(b, 'terms', 'he', T0);
    await stored(a, null);
    expect(await memberLanguage(db, a)).toBe('he');
    expect(await memberLanguage(db, b)).toBe('en');
  });

  it('with neither it is English', async () => {
    const a = uuidv7(T0);
    await stored(a, null);
    expect(await memberLanguage(db, a)).toBe('en');
  });

  it('a member with no preference row at all works', async () => {
    const [a, b] = [uuidv7(T0), uuidv7(T0)];
    await consent(a, 'terms', 'he', T0);
    expect(await memberLanguage(db, a)).toBe('he');
    expect(await memberLanguage(db, b)).toBe('en');
  });

  it('an unknown consent locale falls to English', async () => {
    const [a, b] = [uuidv7(T0), uuidv7(T0)];
    // Rows of this shape are refused by the schema; the test lifts the checks to hand the reader one.
    await db.query('alter table legal.consent drop constraint consent_locale_check');
    await db.query('alter table notify.preference drop constraint preference_language_check');
    await consent(a, 'terms', 'he', T0);
    await consent(a, 'privacy', 'fr', T1);
    await consent(b, 'terms', 'he', T0);
    await stored(b, 'fr');
    expect(await memberLanguage(db, a)).toBe('en');
    expect(await memberLanguage(db, b)).toBe('he');
  });

  it('a batch answers the same as one by one, in one query', async () => {
    const [a, b, c, d] = [uuidv7(T0), uuidv7(T0), uuidv7(T0), uuidv7(T0)];
    await consent(a, 'terms', 'he', T0);
    await stored(b, 'he');
    await consent(c, 'terms', 'he', T0);
    await stored(c, 'en');
    const ids = [a, b, c, d];
    let queries = 0;
    const counting: Database = { transaction: (fn) => db.transaction(fn), query: (text, params) => ((queries += 1), db.query(text, params)) };
    const batch = await memberLanguages(counting, ids);
    expect(queries).toBe(1);
    expect([...batch]).toEqual([[a, 'he'], [b, 'he'], [c, 'en'], [d, 'en']]);
    for (const id of ids) expect(await memberLanguage(db, id)).toBe(batch.get(id));
    expect(await memberLanguages(db, [])).toEqual(new Map());
  });

  it('a failed read answers English', async () => {
    const broken: Database = { transaction: (fn) => db.transaction(fn), query: () => Promise.reject(new Error('connection lost')) };
    const a = uuidv7(T0);
    expect(await memberLanguage(broken, a)).toBe('en');
    expect([...(await memberLanguages(broken, [a]))]).toEqual([[a, 'en']]);
  });
});

// T-1846: a sender that must not wait reads within a bound.
describe('the bounded read (T-1846, REQ-NOT-001)', () => {
  it('answers the stored language when the read answers in time', async () => {
    const a = uuidv7(T0);
    await stored(a, 'he');
    expect(await memberLanguageWithin(db, a)).toBe('he');
    expect([...(await memberLanguagesWithin(db, [a]))]).toEqual([[a, 'he']]);
  });

  it('answers English at the bound when the read does not answer', async () => {
    const hung: Database = { transaction: (fn) => db.transaction(fn), query: () => new Promise<never>(() => undefined) };
    const a = uuidv7(T0);
    vi.useFakeTimers();
    try {
      let got: string | undefined;
      void memberLanguageWithin(hung, a).then((l) => (got = l));
      await vi.advanceTimersByTimeAsync(LANGUAGE_READ_BOUND_MS - 1);
      expect(got).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(got).toBe('en');
      expect(LANGUAGE_READ_BOUND_MS).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('contactLanguage (REQ-NOT-001)', () => {
  it('+972 is Hebrew, +1 is English, an email is English', () => {
    expect(contactLanguage('+972501234567')).toBe('he');
    expect(contactLanguage('+12125550100')).toBe('en');
    expect(contactLanguage('someone@example.co.il')).toBe('en');
    expect(contactLanguage('+972@example.com')).toBe('en');
  });
});
