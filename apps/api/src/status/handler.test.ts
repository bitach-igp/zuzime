// GET /status (T-0911, CLUB-39) over the HTTP dispatcher and PGlite: public, one state per money
// capability from the flags and the provider bindings, and the incident an admin attached to a
// two-person kill-switch flip. No secrets and no provider names in the body.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { PORTS } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { serviceStatus } from './handler.ts';
import { readFileSync } from 'node:fs';

/** The header the deploy smoke check `api-tag` reads (`VERSION_HEADER`, tools/smoke/checks.mjs), read from there so the two cannot drift. */
const VERSION_HEADER = /export const VERSION_HEADER = '([^']+)'/.exec(readFileSync(new URL('../../../../tools/smoke/checks.mjs', import.meta.url), 'utf8'))?.[1] ?? 'missing';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let privateKey: CryptoKey;
let now = new Date('2026-11-01T09:00:00Z');
/** The clock moves past a session's 30 idle minutes, so the same person signs in again at `now` (T-1494 checks the session on every request). */
const staffToken = async (sub: string) => {
  const s = await staffFor(db, sub, ['admin'], { key: privateKey, now });
  await s.signIn(now);
  return s.token(now);
};
const call = async (method: string, url: string, body?: unknown, token?: string) => dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, token ? { authorization: `Bearer ${token}` } : {}, now), rawBody: body === undefined ? '' : JSON.stringify(body), now });
const status = () => call('GET', '/v1/status');

/** Two distinct admins flip a flag; the proposal may carry an incident. */
async function flip(key: string, to: boolean, incident?: unknown) {
  const proposed = await call('POST', `/v1/admin/flags/${key}/flips`, { to, reason: `test ${key} ${to}`, ...(incident ? { incident } : {}) }, await staffToken('admin-1'));
  if (proposed.status !== 201) return proposed;
  return call('POST', `/v1/admin/flag-flips/${(proposed.body as { id: string }).id}/approve`, undefined, await staffToken('admin-2'));
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], appEnv: 'test', clock: () => now });
}, 60_000);
afterAll(async () => db.close());

describe('GET /status (T-0911)', () => {
  it('needs no bearer and answers each money capability off while its flag is off, ok once a flip turns it on', async () => {
    const first = await status();
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ capabilities: { wallet: 'off', card: 'off', p2p: 'off', fx: 'off', payouts: 'off' }, features: { 'growth.referral': false } });
    expect((await flip('p2p.enabled', true)).status).toBe(200);
    expect((await status()).body).toMatchObject({ capabilities: { p2p: 'ok', wallet: 'off' } });
  });

  it('a kill switch with an incident is degraded with the incident copy; switching back on clears it', async () => {
    expect((await flip('wallet.enabled', true)).status).toBe(200);
    expect((await status()).body).toMatchObject({ capabilities: { wallet: 'ok' } });
    now = new Date('2026-11-01T10:30:00Z');
    const incident = { title: 'Card top-ups are delayed', body: 'Your money is safe. Top-ups will land as soon as our partner is back. https://not-a-link.example stays text.' };
    expect((await flip('wallet.enabled', false, incident)).status).toBe(200);
    const r = await status();
    expect(r.body).toEqual({ capabilities: { wallet: 'degraded', card: 'off', p2p: 'ok', fx: 'off', payouts: 'off' }, features: { 'growth.referral': false }, incident: { ...incident, since: now.toISOString() } });

    // No provider, binding mode or vendor name reaches the public body.
    const text = JSON.stringify(r.body).toLowerCase();
    const vendors = [...new Set(PORTS.flatMap((p) => p.vendors))].filter((v) => !incident.body.toLowerCase().includes(v));
    for (const name of [...vendors, 'simulator', 'sandbox', 'live']) expect(text).not.toContain(`"${name}"`);
    for (const name of vendors) expect(text.replace(incident.body.toLowerCase(), '')).not.toContain(name);

    // Back on the same day: one admin's proposal changes nothing; the second admin's approval does.
    now = new Date('2026-11-01T12:00:00Z');
    const proposed = await call('POST', '/v1/admin/flags/wallet.enabled/flips', { to: true, reason: 'partner back' }, await staffToken('admin-1'));
    expect(proposed.body).toMatchObject({ status: 'awaiting_second_approval' });
    expect((await status()).body).toMatchObject({ capabilities: { wallet: 'degraded' } });
    expect((await call('POST', `/v1/admin/flag-flips/${(proposed.body as { id: string }).id}/approve`, undefined, await staffToken('admin-2'))).status).toBe(200);
    expect(await status().then((x) => x.body)).toEqual({ capabilities: { wallet: 'ok', card: 'off', p2p: 'ok', fx: 'off', payouts: 'off' }, features: { 'growth.referral': false } });
  });

  it('an incident goes only with switching off, short and plain', async () => {
    const admin = await staffToken('admin-1');
    expect((await call('POST', '/v1/admin/flags/fx.enabled/flips', { to: true, reason: 'launch', incident: { title: 'x', body: 'y' } }, admin)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await call('POST', '/v1/admin/flags/p2p.enabled/flips', { to: false, reason: 'outage', incident: { title: 'x'.repeat(81), body: 'y' } }, admin)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await call('POST', '/v1/admin/flags/p2p.enabled/flips', { to: false, reason: 'outage', incident: { title: 'Paused', body: 'Spoof ‮evil' } }, admin)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await call('POST', '/v1/admin/flags/p2p.enabled/flips', { to: false, reason: 'outage', incident: { title: 'Paused' } }, admin)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('a capability whose flag is on but whose provider is not bound for the market is off; flags with no incident store have no incident', async () => {
    const flags = new StaticFlags(undefined, { 'fx.enabled': true, 'p2p.enabled': true });
    const registry = { bindingFor: (capability: string) => (capability === 'fx' ? undefined : host.registry.bindingFor(capability, 'IL')) };
    expect(await serviceStatus({ flags, registry, market: 'IL' })).toEqual({ capabilities: { wallet: 'off', card: 'off', p2p: 'ok', fx: 'off', payouts: 'off' }, features: { 'growth.referral': false } });
  });
});

describe('GET /status reports the image tag it runs (T-0095)', () => {
  it('with IMAGE_TAG configured, answers it in x-zuz-version, the header the smoke suite reads; the body is unchanged', async () => {
    const tagged = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, imageTag: 'sha-0123456789ab' });
    const r = await dispatch(tagged, { method: 'GET', url: '/v1/status', headers: {}, rawBody: '', now });
    expect(r.status).toBe(200);
    expect(VERSION_HEADER).toBe('x-zuz-version');
    expect(r.headers?.[VERSION_HEADER]).toBe('sha-0123456789ab');
    expect(r.body).toEqual((await status()).body);
  });

  it('without it, sends no version header', async () => {
    const r = await status();
    expect(r.status).toBe(200);
    expect(Object.keys(r.headers ?? {}).map((h) => h.toLowerCase())).not.toContain(VERSION_HEADER);
  });
});

describe('GET /status answers growth.referral before sign-in (T-1716)', () => {
  const features = async (token?: string) => ((await call('GET', '/v1/status', undefined, token)).body as { features?: unknown }).features;

  it('answers the flag value alone under `features`: false while the flag is off, true after a flip, with no other key', async () => {
    expect(await features()).toEqual({ 'growth.referral': false });
    expect((await flip('growth.referral', true)).status).toBe(200);
    expect(await features()).toEqual({ 'growth.referral': true });
    expect(Object.keys((await status()).body as object).sort()).toEqual(['capabilities', 'features']);
    expect((await flip('growth.referral', false)).status).toBe(200);
    expect(await features()).toEqual({ 'growth.referral': false });
  });

  it('needs no bearer, and a bearer changes nothing in the answer', async () => {
    const anonymous = await status();
    expect(anonymous.status).toBe(200);
    const withBearer = await call('GET', '/v1/status', undefined, await staffToken('admin-1'));
    expect(withBearer.body).toEqual(anonymous.body);
    expect(await features('not-a-valid-token')).toEqual({ 'growth.referral': false });
  });

  it('lists exactly one flag, by an explicit allowlist: any other flag that is on never appears', async () => {
    const flags = new StaticFlags(undefined, { 'growth.referral': true, 'card.virtual': true, 'p2p.enabled': true });
    const body = await serviceStatus({ flags, registry: host.registry, market: 'IL' });
    expect(body.features).toEqual({ 'growth.referral': true });
    expect(Object.keys(body.features)).toEqual(['growth.referral']);
  });

  it('the contract names `features` with the one boolean as required, and nothing else', () => {
    const yaml = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    const block = /\n {4}ServiceStatus:\n([\s\S]*?)\n {4}AgentTokenResponse:/.exec(yaml)?.[1] ?? '';
    expect(block).toMatch(/required: \[capabilities, features\]/);
    expect(block).toMatch(/features:\n\s+type: object\n(?:\s+description: [^\n]*\n)?\s+required: \["growth\.referral"\]\n\s+additionalProperties: false\n\s+properties:\n\s+"growth\.referral": \{ type: boolean \}/);
  });
});
