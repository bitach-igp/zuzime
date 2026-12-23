// T-1843 (REQ-NOT-001): a member reads and changes their notification preferences under their own bearer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { signedUp } from '../test-accounts.ts';
import { memberLanguage } from './language.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-10T09:00:00Z');
const PATH = '/v1/me/notification-preferences';
const DEFAULTS = { language: null, effectiveLanguage: 'en', optOut: [], timeZone: 'Asia/Jerusalem', quietHours: { start: '23:00', end: '07:00' }, alwaysOn: ['security', 'emergency'] };

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
  await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2), ('terms', 2, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2)`, [uuidv7(NOW), NOW]);
}, 60_000);
afterAll(async () => db.close());

const fresh = async (phone?: string) => {
  const id = uuidv7(NOW);
  if (phone) await app.services.identity.createUser({ partyId: id, phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  const token = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, id), deviceId: 'iphone-1', roles: ['member'] })).accessToken;
  const call = (method: string, body?: unknown, url = PATH) => dispatch(app, { method, url, headers: { authorization: `Bearer ${token}` }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
  return { id, get: () => call('GET'), patch: (body: unknown) => call('PATCH', body), call };
};
const row = async (id: string) => (await db.query<Record<string, unknown>>('select * from notify.preference where party_id = $1', [id])).rows[0];
const consent = (id: string, locale: string, at: Date, version = 1) => db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', $5, 'h', 'd1', null, $3, $4)`, [uuidv7(at), id, locale, at, version]);

describe('notification preferences API (REQ-NOT-001)', () => {
  it('a new member reads the defaults and the effective language', async () => {
    const m = await fresh();
    const r = await m.get();
    expect(r.status).toBe(200);
    expect(r.body).toEqual(DEFAULTS);
    expect(await row(m.id)).toBeUndefined();
    await consent(m.id, 'he', NOW);
    expect((await m.get()).body).toEqual({ ...DEFAULTS, effectiveLanguage: 'he' });
  });

  it('each field alone is changed and the others kept', async () => {
    const m = await fresh();
    let expected = { ...DEFAULTS } as Record<string, unknown>;
    for (const [patch, extra] of [
      [{ language: 'he' }, { effectiveLanguage: 'he' }],
      [{ optOut: ['marketing', 'money', 'service', 'money'] }, { optOut: ['marketing', 'money', 'service'] }],
      [{ timeZone: 'America/New_York' }, {}],
      [{ quietHours: { start: '00:00', end: '23:59' } }, {}],
      [{ optOut: [] }, {}],
    ] as const) {
      expected = { ...expected, ...patch, ...extra };
      const r = await m.patch(patch);
      expect(r.status).toBe(200);
      expect(r.body).toEqual(expected);
      expect((await m.get()).body).toEqual(expected);
    }
  });

  it('null language falls back to the consent language in effectiveLanguage', async () => {
    const m = await fresh();
    await consent(m.id, 'he', NOW);
    expect((await m.patch({ language: 'en' })).body).toMatchObject({ language: 'en', effectiveLanguage: 'en' });
    expect((await m.patch({ language: null })).body).toMatchObject({ language: null, effectiveLanguage: 'he' });
    expect((await row(m.id))?.['language']).toBeNull();
    expect(await memberLanguage(db, m.id)).toBe('he');
  });

  it('a change of another setting never stores a language, so a consent change at once still counts', async () => {
    const m = await fresh();
    await consent(m.id, 'en', new Date(NOW.getTime() - 1000));
    await Promise.all([m.patch({ optOut: ['marketing'] }), consent(m.id, 'he', NOW, 2)]);
    expect((await m.get()).body).toMatchObject({ language: null, effectiveLanguage: 'he', optOut: ['marketing'] });
  });

  it('security and emergency are refused in optOut', async () => {
    const m = await fresh();
    for (const c of ['security', 'emergency']) {
      const r = await m.patch({ language: 'he', optOut: ['money', c] });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(await row(m.id)).toBeUndefined();
  });

  it('an unknown time zone, 24:00, 7:00, an unknown field and an empty body are VALIDATION_FAILED and change nothing', async () => {
    const m = await fresh();
    await m.patch({ timeZone: 'Europe/London' });
    const before = await row(m.id);
    const quiet = (start: unknown, end: unknown = '07:00') => ({ quietHours: { start, end } });
    const bad: unknown[] = [
      {}, undefined, null, [], 'x', { foo: 1 }, { channels: { money: ['sms'] } }, { language: 'he', foo: 1 }, { effectiveLanguage: 'he' },
      { language: 'fr' }, { language: 3 }, { optOut: null }, { optOut: 'money' }, { optOut: ['news'] }, { optOut: [1] },
      { timeZone: 'Mars/Olympus' }, { timeZone: '' }, { timeZone: null }, { timeZone: ['UTC'] }, { timeZone: '+03:00' }, { timeZone: '-0500' }, { timeZone: '+03' }, { timeZone: 'europe/london' }, { language: 'he', timeZone: 'Nowhere' },
      quiet('24:00'), quiet('7:00'), quiet('23:60'), quiet('23:00', '07:00 '), quiet(2300), { quietHours: null }, { quietHours: {} }, { quietHours: { start: '22:00' } }, { quietHours: { start: '22:00', end: '06:00', zone: 'x' } },
    ];
    for (const body of bad) {
      const r = await m.patch(body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 422]);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(await row(m.id)).toEqual(before);
  });

  it('equal times turn quiet hours off and read back as off', async () => {
    const m = await fresh();
    expect((await m.patch({ quietHours: { start: '09:00', end: '09:00' } })).body).toMatchObject({ quietHours: null });
    expect((await m.get()).body).toMatchObject({ quietHours: null });
    expect((await m.patch({ language: 'he' })).body).toMatchObject({ quietHours: null });
    expect((await m.get()).body).toMatchObject({ quietHours: null });
    expect((await m.patch({ quietHours: { start: '23:00', end: '07:00' } })).body).toMatchObject({ quietHours: { start: '23:00', end: '07:00' } });
  });

  it('stored channels survive a PATCH', async () => {
    const m = await fresh();
    await app.services.preferences.get(m.id);
    await db.query(`insert into notify.preference (party_id, channels) values ($1, '{"money":["sms"]}')`, [m.id]);
    for (const body of [{ language: 'he' }, { optOut: ['marketing'] }, { timeZone: 'UTC' }, { quietHours: { start: '22:00', end: '06:00' } }]) expect((await m.patch(body)).status).toBe(200);
    expect((await row(m.id))?.['channels']).toEqual({ money: ['sms'] });
  });

  it('two PATCHes of different fields both hold', async () => {
    const m = await fresh();
    await Promise.all([m.patch({ optOut: ['marketing'] }), m.patch({ timeZone: 'Europe/London' })]);
    await Promise.all([m.patch({ language: 'he' }), m.patch({ quietHours: { start: '22:00', end: '06:00' } })]);
    expect((await m.get()).body).toMatchObject({ language: 'he', optOut: ['marketing'], timeZone: 'Europe/London', quietHours: { start: '22:00', end: '06:00' } });
  });

  it("another member's row is never read or written", async () => {
    const a = await fresh();
    const b = await fresh();
    await a.patch({ language: 'he', optOut: ['money'] });
    const before = await row(a.id);
    expect((await b.get()).body).toEqual(DEFAULTS);
    await b.call('PATCH', { optOut: ['service'] }, `${PATH}?partyId=${a.id}`);
    expect((await b.patch({ partyId: a.id, optOut: [] })).status).toBe(422);
    expect(await row(a.id)).toEqual(before);
    expect((await b.get()).body).toMatchObject({ optOut: ['service'], language: null });
  });

  it("a member who chose no zone reads the zone of their phone's country, and a chosen one is answered as sent (T-2010)", async () => {
    const [us, il] = [await fresh('+12125552010'), await fresh('+972502010201')];
    expect((await us.get()).body).toEqual({ ...DEFAULTS, timeZone: 'America/New_York' });
    expect((await il.get()).body).toEqual(DEFAULTS);
    expect((await us.patch({ optOut: ['marketing'] })).body).toEqual({ ...DEFAULTS, optOut: ['marketing'], timeZone: 'America/New_York' });
    expect((await us.get()).body).toMatchObject({ timeZone: 'America/New_York' });
    for (const timeZone of ['Asia/Jerusalem', 'Europe/London']) {
      expect((await us.patch({ timeZone })).body).toMatchObject({ timeZone, optOut: ['marketing'] });
      expect((await us.get()).body).toMatchObject({ timeZone });
      expect((await us.patch({ language: 'he' })).body).toMatchObject({ timeZone });
    }
  });

  it('no bearer is 401', async () => {
    for (const method of ['GET', 'PATCH']) {
      expect((await dispatch(app, { method, url: PATH, headers: {}, rawBody: method === 'GET' ? '' : '{"language":"he"}', now: NOW })).status).toBe(401);
    }
  });
});
