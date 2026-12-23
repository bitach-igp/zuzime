// T-0066 (no REQ row): behind legal.consentRequired, money-moving routes answer 422 CONSENT_REQUIRED for a member with an
// unaccepted required document (first acceptance or a material change), naming the documents without their text; accepting
// clears it; a non-material version never blocks; cancels are never gated; the flag off changes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { ROUTES } from '../routes.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CONSENT_GATED_OPERATIONS, withConsentGate } from './gate.ts';
import { LegalService } from './service.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let emptyDb: TestDatabase;
let on: App;
let off: App;
let noDocs: App;
let legal: LegalService;
const t0 = new Date('2026-11-10T09:00:00Z');
const counsel = uuidv7(t0);
const members: Record<string, { id: string; token: string; offToken: string; noDocsToken: string }> = {};

const en = (s: string) => ({ en: s, he: `${s} (he)` });
const publish = (body: string, material: boolean) =>
  legal.publish({ docKey: 'terms', title: en('Terms'), body: en(body), material, ...(material ? { changeSummary: en('what changed') } : {}), publishedBy: counsel, effectiveAt: new Date(t0.getTime() - 60_000) });
const post = (app: App, token: string, url: string, body: unknown) =>
  dispatch(app, { method: 'POST', url: `/v1${url}`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'consent-gate-key-1' }, rawBody: JSON.stringify(body), now: t0 });
// A money call that is never valid on its own: all that matters is whether the consent gate stops it first.
const send = (who: string) => post(on, members[who]!.token, '/transfers', {});
const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;

beforeAll(async () => {
  db = await createTestDatabase();
  emptyDb = await createTestDatabase();
  const base = { market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => t0 };
  const flags = (v: boolean) => new StaticFlags(undefined, { 'legal.consentRequired': v });
  on = createApp({ ...base, db, registry: new SimulatorHost().registry, flags: flags(true) });
  off = createApp({ ...base, db, registry: new SimulatorHost().registry, flags: flags(false) });
  noDocs = createApp({ ...base, db: emptyDb, registry: new SimulatorHost().registry, flags: flags(true) });
  legal = new LegalService(db);
  for (const k of ['ava', 'ben', 'cy']) {
    const id = uuidv7(t0);
    const issue = async (app: App) => (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, id), deviceId: `phone-${k}`, roles: ['member'] })).accessToken;
    members[k] = { id, token: await issue(on), offToken: await issue(off), noDocsToken: await issue(noDocs) };
  }
}, 60_000);
afterAll(async () => {
  await db.close();
  await emptyDb.close();
});

describe('the operation list', () => {
  it('names only real operations, and never a cancel, reject, decline or close', () => {
    const real = new Set(ROUTES.map((r) => r.operationId));
    for (const id of CONSENT_GATED_OPERATIONS) expect(real.has(id), id).toBe(true);
    for (const id of CONSENT_GATED_OPERATIONS) expect(id).not.toMatch(/^(cancel|reject|decline|close)/);
    expect(new Set(CONSENT_GATED_OPERATIONS).size).toBe(CONSENT_GATED_OPERATIONS.length);
  });
});

describe('legal.consentRequired', () => {
  it('both operations that make a card for a member are gated (T-1777)', () => {
    expect(CONSENT_GATED_OPERATIONS).toEqual(expect.arrayContaining(['orderPhysicalCard', 'replaceVirtualCard']));
  });

  it('flag on with no document published: not blocked', async () => {
    expect(code(await post(noDocs, members['ava']!.noDocsToken, '/transfers', {}))).not.toBe('CONSENT_REQUIRED');
  });

  it('flag off: a money call is not stopped by consent even with a document pending', async () => {
    await publish('terms v1', true);
    expect(code(await post(off, members['ava']!.offToken, '/transfers', {}))).not.toBe('CONSENT_REQUIRED');
  });

  it('flag on and an unaccepted material document: 422 naming the document, with no body text', async () => {
    const r = await send('ava');
    expect(r.status).toBe(422);
    expect(code(r)).toBe('CONSENT_REQUIRED');
    expect((r.body as { documents: unknown[] }).documents).toEqual([{ docKey: 'terms', version: 1, title: en('Terms'), reason: 'first' }]);
    expect(JSON.stringify(r.body)).not.toContain('terms v1');
  });

  it('answers before the step-up check (no x-step-up header was sent)', async () => {
    expect(code(await send('ben'))).toBe('CONSENT_REQUIRED');
  });

  it('after accepting, the same call is no longer CONSENT_REQUIRED', async () => {
    const acc = await post(on, members['ava']!.token, '/me/consents', { documents: [{ docKey: 'terms', version: 1 }], locale: 'en' });
    expect(acc.status).toBe(201);
    expect(code(await send('ava'))).not.toBe('CONSENT_REQUIRED');
  });

  it('a non-material new version does not block', async () => {
    await publish('terms v2 typo fix', false);
    expect(code(await send('ava'))).not.toBe('CONSENT_REQUIRED');
  });

  it('a new material version blocks again with reason material_change', async () => {
    await publish('terms v3 changed', true);
    const r = await send('ava');
    expect(code(r)).toBe('CONSENT_REQUIRED');
    expect((r.body as { documents: { version: number; reason: string }[] }).documents.map((d) => `${d.version}:${d.reason}`)).toEqual(['3:material_change']);
  });

  it.each([...CONSENT_GATED_OPERATIONS])('%s answers CONSENT_REQUIRED through the router while a document is pending', async (id) => {
    const route = ROUTES.find((r) => r.operationId === id)!;
    const url = route.path.replace(/\{[^}]+\}/g, '00000000-0000-7000-8000-000000000000');
    const r = await dispatch(on, { method: route.method, url: `/v1${url}`, headers: { authorization: `Bearer ${members['ben']!.token}`, 'idempotency-key': 'consent-gate-key-1' }, rawBody: '{}', now: t0 });
    expect(code(r), `${route.method} ${url}`).toBe('CONSENT_REQUIRED');
    expect(r.status).toBe(422);
  });

  it('a balance read is not gated', async () => {
    const r = await dispatch(on, { method: 'GET', url: '/v1/accounts', headers: { authorization: `Bearer ${members['ben']!.token}` }, rawBody: '', now: t0 });
    expect(code(r)).not.toBe('CONSENT_REQUIRED');
  });

  it('a staff principal and a call with no principal pass through the wrapper', async () => {
    const table: Record<string, (req: never) => Promise<{ status: number }>> = { x: async () => ({ status: 200 }) };
    withConsentGate(table as never, ['x'], { flags: { isOn: () => true, keys: () => [] }, pending: async () => [{ docKey: 'terms' } as never] });
    const base = { method: 'POST', url: '/x', params: {}, query: {}, headers: {}, body: {}, traceId: 't', now: t0 };
    expect((await table['x']!({ ...base, principal: { kind: 'staff', partyId: 'p', roles: ['admin'], sessionId: 's', deviceId: 'd' } } as never)).status).toBe(200);
    expect((await table['x']!(base as never)).status).toBe(200);
    expect((await table['x']!({ ...base, principal: { kind: 'member', partyId: 'p', roles: ['member'], sessionId: 's', deviceId: 'd' } } as never)).status).toBe(422);
  });

  it('never gates a cancel or a read: a member can always stop a movement', async () => {
    const r = await post(on, members['cy']!.token, '/transfers/00000000-0000-7000-8000-000000000000/cancel', {});
    expect(code(r)).not.toBe('CONSENT_REQUIRED');
    // T-1735: a per-diem send is gated at its start only; cancelling one and settling a lost answer never are.
    expect(CONSENT_GATED_OPERATIONS).toContain('createPerDiemSend');
    for (const url of ['/per-diem/00000000-0000-7000-8000-000000000000/sends/00000000-0000-7000-8000-000000000000/cancel', '/per-diem-sends/close']) {
      const c = await post(on, members['cy']!.token, url, {});
      expect(ROUTES.some((route) => `/v1${route.path}`.replace(/\{[^}]+\}/g, '00000000-0000-7000-8000-000000000000') === `/v1${url}`), url).toBe(true);
      expect(code(c), url).not.toBe('CONSENT_REQUIRED');
    }
    const g = await dispatch(on, { method: 'GET', url: '/v1/me/consents', headers: { authorization: `Bearer ${members['cy']!.token}` }, rawBody: '', now: t0 });
    expect(g.status).toBe(200);
  });
});
