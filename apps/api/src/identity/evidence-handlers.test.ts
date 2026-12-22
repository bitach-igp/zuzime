// T-1217: evidence copies over HTTP: member upload, staff list, audited staff read, dark behind phase1.qualificationEvidence.
// PGlite, dispatch(app, ...), real member and staff tokens, the DocumentStore simulator. Fixture bytes only.
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { DocumentStoreError, DocumentStoreSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { SEAL_OVERHEAD } from '../crypto/blob.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { EVIDENCE_FLAG } from './evidence.ts';
import { MAX_EVIDENCE_BASE64 } from './evidence-handlers.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let appOff: App;
let sim: DocumentStoreSimulator;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let staffCompliance: string;
let staffSupport: string;
const T0 = new Date('2026-12-07T09:00:00Z');
const MIB = 1_048_576;

const pdf = (n = 200) => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(n)]);
const png = (n = 200) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(n)]);
const key = () => `evidence-key-${randomBytes(6).toString('hex')}`;
const rows = async (sql: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
const auditRows = (subject?: string) => rows(`select * from audit.entry where action = 'qualification.evidence.read' and ($1::text is null or subject = $1) order by seq`, [subject ?? null]);

const staffToken = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: keys.privateKey, now: T0 }).then((x) => x.token(T0));

async function member(status: 'pending' | 'verified' | null = 'pending'): Promise<{ id: string; token: string; offToken: string }> {
  const id = uuidv7(T0);
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [id, randomBytes(32), randomBytes(16), T0]);
  if (status !== null) {
    await db.query(
      `insert into identity.qualification (party_id, status, basis, evidence_ref, requested_at, decided_at, reviewer_party_id, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $5)`,
      [id, status, status === 'verified' ? 'test_basis_a' : null, status === 'verified' ? 'ref_a1b2c3d4' : null, T0, status === 'verified' ? T0 : null, status === 'verified' ? uuidv7(T0) : null],
    );
    await db.query(
      `insert into identity.qualification_history (id, party_id, revision, status, basis, evidence_ref, reviewer_party_id, recorded_at) values ($1, $2, 1, $3, $4, $5, $6, $7)`,
      [uuidv7(T0), id, status, status === 'verified' ? 'test_basis_a' : null, status === 'verified' ? 'ref_a1b2c3d4' : null, status === 'verified' ? uuidv7(T0) : null, T0],
    );
  }
  const token = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, id), deviceId: 'phone-1', roles: ['member'] })).accessToken;
  const offToken = (await appOff.services.tokens.issue({ partyId: await signedUp(appOff.services.identity, id), deviceId: 'phone-1', roles: ['member'] })).accessToken;
  return { id, token, offToken };
}

const send = async (target: App, token: string | undefined, method: string, url: string, body?: unknown, headers: Record<string, string> = {}, now = T0) =>
  dispatch(target, { method, url: `/v1${url}`, headers: await stepUpHeaders(target.services.identity, { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, now), rawBody: body === undefined ? '' : JSON.stringify(body), now });
const upload = (token: string | undefined, body: unknown, k: string | null = key(), target: App = app) => send(target, token, 'POST', '/me/qualification/evidence', body, k === null ? {} : { 'idempotency-key': k });
const envelope = (bytes: Buffer, contentType = 'application/pdf') => ({ contentType, base64: bytes.toString('base64') });
const list = (token: string | undefined, id: string, target: App = app) => send(target, token, 'GET', `/admin/qualifications/${id}/evidence`);
const read = (token: string | undefined, id: string, doc: string, target: App = app) => send(target, token, 'GET', `/admin/qualifications/${id}/evidence/${doc}`);
const problem = (r: { body?: unknown }) => r.body as { code: string; field?: string };

beforeAll(async () => {
  db = await createTestDatabase();
  keys = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  staffCompliance = await staffToken('carol', ['compliance']);
  staffSupport = await staffToken('sam', ['support']);
  const base = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, staffJwks: [jwk] };
  sim = new DocumentStoreSimulator({ now: () => T0, maxBytes: MIB + SEAL_OVERHEAD });
  const kek = () => new Secret(randomBytes(32).toString('base64'));
  app = createApp({ ...base, flags: new StaticFlags(undefined, { [EVIDENCE_FLAG]: true, 'phase1.qualification': true }), documentStore: sim, documentKek: kek() });
  appOff = createApp({ ...base, flags: new StaticFlags(undefined, { 'phase1.qualification': true }), documentStore: sim, documentKek: kek() });
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => sim.clear());
afterEach(() => vi.restoreAllMocks());

describe('T-1217: member upload', () => {
  it('answers 201 with metadata only and never echoes the bytes', async () => {
    const m = await member();
    const plain = pdf();
    const r = await upload(m.token, envelope(plain));
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ documentId: expect.stringMatching(/^doc_[a-z]{26}$/), contentType: 'application/pdf', size: plain.length, revision: 1, uploadedAt: T0.toISOString() });
    expect(JSON.stringify(r.body)).not.toContain(plain.toString('base64').slice(0, 40));
    expect(await rows('select 1 from identity.qualification_evidence where party_id = $1', [m.id])).toHaveLength(1);
    expect(sim.size()).toBe(1);
  });

  it('the same key and document replays the first answer; another document under it is 409', async () => {
    const m = await member();
    const k = key();
    const plain = pdf();
    const a = await upload(m.token, envelope(plain), k);
    const b = await upload(m.token, envelope(plain), k);
    expect(b.body).toEqual(a.body);
    expect(sim.size()).toBe(1);
    const c = await upload(m.token, envelope(pdf(300)), k);
    expect(c.status).toBe(409);
    expect(problem(c).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('same key, same member, type and size but different bytes replays the first metadata and stores nothing new', async () => {
    const m = await member();
    const k = key();
    const first = pdf(200);
    const other = pdf(200);
    expect(other.length).toBe(first.length);
    expect(other.equals(first)).toBe(false);
    const a = await upload(m.token, envelope(first), k);
    const b = await upload(m.token, envelope(other), k);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((b.body as { documentId: string }).documentId).toBe((a.body as { documentId: string }).documentId);
    expect(await rows('select 1 from identity.qualification_evidence where party_id = $1', [m.id])).toHaveLength(1);
    expect(sim.size()).toBe(1);
  });

  it('needs a bearer: no token 401, a staff token 403', async () => {
    expect((await upload(undefined, envelope(pdf()))).status).toBe(401);
    expect((await upload(staffCompliance, envelope(pdf()))).status).toBe(403);
  });

  it('flag off is 404 FEATURE_OFF before the body or the key is read', async () => {
    const m = await member();
    for (const [body, k] of [[envelope(pdf()), key()], [{ nonsense: true }, null], [envelope(pdf()), 'short']] as const) {
      const r = await upload(m.offToken, body, k, appOff);
      expect(r.status).toBe(404);
      expect(problem(r).code).toBe('FEATURE_OFF');
    }
    expect(sim.size()).toBe(0);
  });

  it('a missing or short Idempotency-Key is 422', async () => {
    const m = await member();
    for (const k of [null, 'short', 'x'.repeat(129)]) {
      const r = await upload(m.token, envelope(pdf()), k);
      expect(r.status).toBe(422);
      expect(problem(r).code).toBe('VALIDATION_FAILED');
    }
    expect(sim.size()).toBe(0);
  });

  it('a non-base64 body or bad padding is 422 field: base64', async () => {
    const m = await member();
    const good = pdf().toString('base64');
    for (const b of ['not base64!', good.slice(0, -1), `${good}=`, good.replace(/\+|\//g, '-'), '', ' ' + good, `${good}\n`, 5, null]) {
      const r = await upload(m.token, { contentType: 'application/pdf', base64: b });
      expect(r.status).toBe(422);
      expect(problem(r)).toMatchObject({ code: 'VALIDATION_FAILED', field: 'base64' });
    }
    const over = await upload(m.token, { contentType: 'application/pdf', base64: 'A'.repeat(MAX_EVIDENCE_BASE64 + 4) });
    expect(problem(over)).toMatchObject({ code: 'VALIDATION_FAILED', field: 'base64' });
    expect(sim.size()).toBe(0);
  });

  it('maps T-1216 refusals: wrong type 422, over 1 MiB 422, closed review 409, sixth copy 422, store outage 503', async () => {
    const m = await member();
    const badType = await upload(m.token, envelope(png(), 'application/pdf'));
    expect(problem(badType)).toMatchObject({ code: 'VALIDATION_FAILED', field: 'contentType' });
    expect(problem(await upload(m.token, { contentType: 'text/html', base64: pdf().toString('base64') }))).toMatchObject({ code: 'VALIDATION_FAILED', field: 'contentType' });
    const over = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MIB - 4, 7)]);
    expect(problem(await upload(m.token, envelope(over)))).toMatchObject({ code: 'VALIDATION_FAILED', field: 'bytes' });
    const exact = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MIB - 5, 7)]);
    expect((await upload(m.token, envelope(exact))).status).toBe(201);

    const done = await member('verified');
    const closed = await upload(done.token, envelope(pdf()));
    expect(closed.status).toBe(409);
    expect(problem(closed).code).toBe('IDEMPOTENCY_CONFLICT');

    for (let i = 0; i < 4; i++) expect((await upload(m.token, envelope(pdf()))).status).toBe(201);
    const sixth = await upload(m.token, envelope(pdf()));
    expect(sixth.status).toBe(422);
    expect(problem(sixth).code).toBe('LIMIT_EXCEEDED');

    const n = await member();
    vi.spyOn(sim, 'put').mockRejectedValueOnce(new DocumentStoreError('PROVIDER_UNAVAILABLE', 'down'));
    const out = await upload(n.token, envelope(pdf()));
    expect(out.status).toBe(503);
    expect(problem(out).code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('refuses unknown fields and a non-object body with 422', async () => {
    const m = await member();
    expect((await upload(m.token, { ...envelope(pdf()), extra: 1 })).status).toBe(422);
    expect((await upload(m.token, [envelope(pdf())])).status).toBe(422);
    expect((await upload(m.token, undefined)).status).toBe(422);
  });

  it('has no member read-back route and leaves GET /me/qualification unchanged', async () => {
    const m = await member();
    const up = await upload(m.token, envelope(pdf()));
    const doc = (up.body as { documentId: string }).documentId;
    expect((await send(app, m.token, 'GET', `/me/qualification/evidence/${doc}`)).status).toBe(404);
    expect((await send(app, m.token, 'GET', '/me/qualification/evidence')).status).toBe(404);
    const me = await send(app, m.token, 'GET', '/me/qualification');
    expect(Object.keys(me.body as object).sort()).toEqual(['reasonCategory', 'status', 'updatedAt']);
  });
});

describe('T-1217: staff list and audited read', () => {
  it('lists metadata only, newest first, with no audit entry and no bytes', async () => {
    const m = await member();
    const a = await upload(m.token, envelope(pdf()));
    const b = await upload(m.token, envelope(png(), 'image/png'));
    void a;
    void b;
    const r = await list(staffCompliance, m.id);
    expect(r.status).toBe(200);
    const items = (r.body as { items: Record<string, unknown>[] }).items;
    expect(items).toHaveLength(2);
    for (const it of items) expect(Object.keys(it).sort()).toEqual(['contentType', 'documentId', 'revision', 'size', 'uploadedAt']);
    expect(await auditRows(m.id)).toHaveLength(0);
    const empty = await member();
    expect((await list(staffCompliance, empty.id)).body).toEqual({ items: [] });
  });

  it('reads the exact bytes in a base64 envelope with no-store and one audit entry of ids only', async () => {
    const m = await member();
    const plain = pdf(500);
    const up = (await upload(m.token, envelope(plain))).body as { documentId: string; size: number };
    const r = await read(staffCompliance, m.id, up.documentId);
    expect(r.status).toBe(200);
    expect(r.headers?.['cache-control']).toBe('no-store');
    expect(r.body).toEqual({ documentId: up.documentId, contentType: 'application/pdf', size: plain.length, base64: plain.toString('base64') });
    const a = await auditRows(m.id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ action: 'qualification.evidence.read', subject: m.id });
    expect(JSON.stringify(a[0])).not.toContain(plain.toString('base64').slice(0, 24));
    await read(staffCompliance, m.id, up.documentId);
    expect(await auditRows(m.id)).toHaveLength(2);
  });

  it('no token is 401 and another role 403, before the flag, on both operations', async () => {
    const m = await member();
    const doc = 'doc_' + 'a'.repeat(26);
    for (const target of [app, appOff]) {
      expect((await list(undefined, m.id, target)).status).toBe(401);
      expect((await read(undefined, m.id, doc, target)).status).toBe(401);
      expect((await list(staffSupport, m.id, target)).status).toBe(403);
      expect((await read(staffSupport, m.id, doc, target)).status).toBe(403);
    }
    expect((await list(m.token, m.id)).status).toBe(403);
    expect((await read(m.token, m.id, doc)).status).toBe(403);
  });

  it('flag off is 404 FEATURE_OFF on list and read, even for an unknown member, and writes no audit entry', async () => {
    const m = await member();
    const up = (await upload(m.token, envelope(pdf()))).body as { documentId: string };
    for (const r of [await list(staffCompliance, m.id, appOff), await list(staffCompliance, uuidv7(T0), appOff), await read(staffCompliance, m.id, up.documentId, appOff), await read(staffCompliance, 'nope', 'nope', appOff)]) {
      expect(r.status).toBe(404);
      expect(problem(r).code).toBe('FEATURE_OFF');
    }
    expect(await auditRows(m.id)).toHaveLength(0);
  });

  it('an unknown member, another member\'s document, an unknown or malformed id is 404 NOT_FOUND with no audit entry', async () => {
    const a = await member();
    const b = await member();
    const doc = ((await upload(a.token, envelope(pdf()))).body as { documentId: string }).documentId;
    const cases = [
      await list(staffCompliance, uuidv7(T0)),
      await list(staffCompliance, 'not-a-uuid'),
      await read(staffCompliance, b.id, doc),
      await read(staffCompliance, uuidv7(T0), doc),
      await read(staffCompliance, a.id, 'doc_' + 'z'.repeat(26)),
      await read(staffCompliance, a.id, 'doc_short'),
    ];
    for (const r of cases) {
      expect(r.status).toBe(404);
      expect(problem(r).code).toBe('NOT_FOUND');
    }
    expect((await auditRows(a.id)).length + (await auditRows(b.id)).length).toBe(0);
  });

  it('a failed audit write answers 500 with no bytes', async () => {
    const m = await member();
    const plain = pdf();
    const doc = ((await upload(m.token, envelope(plain))).body as { documentId: string }).documentId;
    vi.spyOn(app.services.audit, 'record').mockRejectedValue(new Error('audit down'));
    const get = vi.spyOn(sim, 'get');
    const r = await read(staffCompliance, m.id, doc);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain(plain.toString('base64').slice(0, 24));
    expect(get).not.toHaveBeenCalled();
  });
});
