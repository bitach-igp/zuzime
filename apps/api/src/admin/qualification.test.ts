// Staff review of a recipient's qualification (T-1103): a member asks for a review, compliance staff decide, every decision is audited and
// append-only, the member reads only a status and a reason category. The evidence list ships empty (owner decision T-1112), so the tests
// inject a list of their own and prove the empty list refuses every decision. It gates no money. Fixture data only.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { QUALIFICATION_BASES, QUALIFICATION_REASONS, QualificationService } from './qualification.ts';
import { RecipientProfileService } from '../identity/recipient-profile.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { Secret } from '@zuz/domain';
import { randomBytes } from 'node:crypto';
import { EVIDENCE_FLAG } from '../identity/evidence.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let appEmpty: App;
let appOff: App;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
const T0 = new Date('2026-11-29T09:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const BASES = ['test_basis_a', 'test_basis_b'];
const NOTE = 'Letter is blurry, the Golani stamp cannot be read';
const REF = 'ref_a1b2c3d4';
const tokens: Record<string, string> = {};
const offTokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const who = ['noa', 'ben', 'cal', 'dov', 'eli', 'fay', 'gil', 'hod', 'ivy', 'jon', 'kai', 'lia', 'max', 'rex'] as const;
let staffCompliance: string;
let staffSupport: string;

const staffToken = (sub: string, roles: string[], now = T0) =>
  staffFor(db, sub, roles, { key: keys.privateKey, now }).then((x) => x.token(now));
const member = (w: string, method: string, url: string, body?: unknown, now: Date = T0, target: App = app) =>
  dispatch(target, { method, url: `/v1${url}`, headers: w ? { authorization: `Bearer ${(target === appOff ? offTokens : tokens)[w]}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const staff = async (token: string | undefined, method: string, url: string, body?: unknown, now: Date = T0, target: App = app) =>
  dispatch(target, { method, url: `/v1${url}`, headers: await stepUpHeaders(target.services.identity, token ? { authorization: `Bearer ${token}` } : {}, now), rawBody: body === undefined ? '' : JSON.stringify(body), now });
const queue = (qs = '', token = staffCompliance, target: App = app) => staff(token, 'GET', `/admin/qualifications${qs}`, undefined, T0, target);
// T-1237: a decision names the revision it decides. These tests decide whatever is pending now, so the helper reads the member's latest history
// revision and adds it unless the body already says one (the stale-revision tests do).
const named = async (w: string, body: unknown): Promise<unknown> =>
  typeof body === 'object' && body !== null && !('revision' in body) ? { revision: Number((await db.query<{ r: number }>('select max(revision) as r from identity.qualification_history where party_id = $1', [ids[w]])).rows[0]?.r ?? 1), ...body } : body;
const decide = async (w: string, body: unknown, now: Date = T0, token = staffCompliance, target: App = app) => staff(token, 'POST', `/admin/qualifications/${ids[w]}/decisions`, await named(w, body), now, target);
const profile = (w: string) => member(w, 'PATCH', '/me/recipient-profile', { category: 'yeshiva_student', program: 'Mir', israelConnection: 'I study in <b>Jerusalem</b>' });
const ask = async (w: string, now: Date = T0) => {
  expect((await profile(w)).status).toBe(200);
  return member(w, 'POST', '/me/qualification/request', undefined, now);
};
const verifiedBody = { status: 'verified', basis: 'test_basis_a', evidenceRef: REF };
const rows = async (sql: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
const hist = (w: string) => rows('select revision, status, reason_code, reviewer_party_id, basis, evidence_ref, note from identity.qualification_history where party_id = $1 order by revision', [ids[w]]);
const cur = (w: string) => rows('select * from identity.qualification where party_id = $1', [ids[w]]);
const auditRows = () => rows(`select * from audit.entry where action = 'qualification.decide' order by seq`);

beforeAll(async () => {
  db = await createTestDatabase();
  keys = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  staffCompliance = await staffToken('carol', ['compliance']);
  staffSupport = await staffToken('sam', ['support']);
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const base = { db, pii, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, staffJwks: [jwk] };
  const on = { 'phase1.qualification': true, 'phase1.recipientProfile': true };
  app = createApp({ ...base, flags: new StaticFlags(undefined, on), qualificationBases: BASES });
  appEmpty = createApp({ ...base, flags: new StaticFlags(undefined, on) });
  appOff = createApp({ ...base, flags: new StaticFlags(undefined, { 'phase1.recipientProfile': true }), qualificationBases: BASES });
  for (const w of who) {
    ids[w] = uuidv7(T0);
    tokens[w] = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, ids[w]!), deviceId: `phone-${w}`, roles: ['member'] })).accessToken;
    offTokens[w] = (await appOff.services.tokens.issue({ partyId: await signedUp(appOff.services.identity, ids[w]!), deviceId: `phone-${w}`, roles: ['member'] })).accessToken;
  }
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

describe('T-1103: the evidence list ships empty until the owner decides (T-1112)', () => {
  it('the shipped list is empty, so an app built without an injected list refuses every decision with a clear error and writes nothing', async () => {
    expect(QUALIFICATION_BASES).toEqual([]);
    await ask('noa');
    for (const body of [verifiedBody, { status: 'rejected', reasonCode: 'not_eligible', note: 'no' }, { status: 'needs_more', reasonCode: 'evidence_missing', note: 'more' }, { status: 'verified' }, {}]) {
      const r = await decide('noa', body, T0, staffCompliance, appEmpty);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'basis' });
      expect(JSON.stringify(r.body)).toMatch(/No evidence kinds are approved yet/);
    }
    expect((await cur('noa'))[0]).toMatchObject({ status: 'pending' });
    expect(await hist('noa')).toHaveLength(1);
    expect(await auditRows()).toHaveLength(0);
  });

  it('a member can still ask while the list is empty, and the queue still lists them', async () => {
    expect((await queue('', staffCompliance, appEmpty)).status).toBe(200);
    expect(((await queue('', staffCompliance, appEmpty)).body as { items: { partyId: string }[] }).items.map((i) => i.partyId)).toContain(ids.noa);
  });
});

describe('T-1103: a member asks for a review and reads only their own standing', () => {
  it('is 401 without a bearer; a staff token is not a member', async () => {
    expect((await member('', 'GET', '/me/qualification')).status).toBe(401);
    expect((await member('', 'POST', '/me/qualification/request')).status).toBe(401);
    expect((await staff(staffCompliance, 'GET', '/me/qualification')).status).toBeGreaterThanOrEqual(401);
  });

  it('reads null for everything before asking, and a read stores nothing', async () => {
    const r = await member('ben', 'GET', '/me/qualification');
    expect(r).toMatchObject({ status: 200, body: { status: null, reasonCategory: null, updatedAt: null } });
    expect(await cur('ben')).toEqual([]);
  });

  it('refuses a request when there is no recipient profile (VALIDATION_FAILED, field profile) and writes nothing', async () => {
    const r = await member('cal', 'POST', '/me/qualification/request');
    expect(r).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'profile' } });
    expect(await cur('cal')).toEqual([]);
    expect(await hist('cal')).toEqual([]);
  });

  it('a request makes one pending record and one history row; asking again changes nothing, keeps the time and adds no row', async () => {
    const first = await ask('dov', at(1));
    expect(first).toMatchObject({ status: 200, body: { status: 'pending', reasonCategory: null, updatedAt: at(1).toISOString() } });
    const again = await member('dov', 'POST', '/me/qualification/request', undefined, at(5));
    expect(again.body).toEqual(first.body);
    expect(await hist('dov')).toHaveLength(1);
    expect((await member('dov', 'GET', '/me/qualification')).body).toEqual(first.body);
  });

  it('one member never sees or moves another member\'s standing', async () => {
    await ask('eli');
    expect((await member('fay', 'GET', '/me/qualification')).body).toMatchObject({ status: null });
    expect(await cur('fay')).toEqual([]);
  });
});

describe('T-1103: who may decide, and in what order the checks run', () => {
  it('401 without a token, 403 for a member, 403 for staff without the compliance role (every staff token carries admin, which is not enough)', async () => {
    await ask('gil');
    expect((await queue('', '')).status).toBe(401);
    expect((await decide('gil', verifiedBody, T0, '')).status).toBe(401);
    expect((await staff(tokens.gil, 'GET', '/admin/qualifications')).status).toBeGreaterThanOrEqual(401);
    expect((await decide('gil', verifiedBody, T0, tokens.gil)).status).toBeGreaterThanOrEqual(401);
    expect((await queue('', staffSupport)).status).toBe(403);
    expect((await decide('gil', verifiedBody, T0, staffSupport)).status).toBe(403);
    expect((await decide('gil', verifiedBody, T0, await staffToken('admin-only', []))).status).toBe(403);
    expect((await cur('gil'))[0]).toMatchObject({ status: 'pending' });
    expect(await auditRows()).toEqual([]);
  });

  it('the flag is checked after the token: off answers FEATURE_OFF 404 on all four operations, and writes nothing', async () => {
    expect((await member('gil', 'GET', '/me/qualification', undefined, T0, appOff)).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await member('gil', 'POST', '/me/qualification/request', undefined, T0, appOff)).status).toBe(404);
    expect((await queue('', staffCompliance, appOff)).status).toBe(404);
    expect((await decide('gil', verifiedBody, T0, staffCompliance, appOff)).status).toBe(404);
    expect((await queue('', staffSupport, appOff)).status).toBe(403);
    expect((await member('', 'GET', '/me/qualification', undefined, T0, appOff)).status).toBe(401);
    expect((await cur('gil'))[0]).toMatchObject({ status: 'pending' });
  });
});

describe('T-1103: deciding', () => {
  it('verified records basis and evidenceRef, the reviewer, one history row and one audit entry with ids and status only', async () => {
    await ask('hod');
    const r = await decide('hod', verifiedBody, at(10));
    expect(r).toMatchObject({ status: 200, body: { partyId: ids.hod, status: 'verified', reasonCategory: null, decidedAt: at(10).toISOString(), revision: 2 } });
    expect((await cur('hod'))[0]).toMatchObject({ status: 'verified', basis: 'test_basis_a', evidence_ref: REF });
    const h = await hist('hod');
    expect(h.map((x) => [x.revision, x.status])).toEqual([[1, 'pending'], [2, 'verified']]);
    expect(h[1]!.reviewer_party_id).toBeTruthy();
    const a = (await auditRows()).filter((e) => e.subject === ids.hod);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_role: 'compliance', action: 'qualification.decide', subject: ids.hod });
    expect(a[0]!.actor_id).toBe(h[1]!.reviewer_party_id);
    expect(a[0]!.payload).toEqual({ status: 'verified', historyId: expect.any(String), revision: 2, decidedRevision: 1 });
    expect(JSON.stringify(a[0])).not.toContain(REF);
    expect(JSON.stringify(a[0])).not.toContain('test_basis_a');
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('rejected and needs_more record a reason category and a sealed note; the audit entry carries neither the note nor the reference', async () => {
    await ask('ivy');
    await ask('jon');
    expect((await decide('ivy', { status: 'rejected', reasonCode: 'not_eligible', note: NOTE, basis: 'test_basis_b' }, at(11))).status).toBe(200);
    expect((await decide('jon', { status: 'needs_more', reasonCode: 'evidence_unclear', note: NOTE, evidenceRef: REF }, at(12))).status).toBe(200);
    for (const w of ['ivy', 'jon']) {
      const row = (await hist(w))[1]!;
      expect(Buffer.from(row.note as Uint8Array).toString('utf8')).not.toContain('Golani');
      expect(Buffer.from(row.note as Uint8Array).toString('latin1')).not.toContain('blurry');
    }
    const all = JSON.stringify(await rows('select * from audit.entry'));
    expect(all).not.toContain('Golani');
    expect(all).not.toContain(REF);
    expect((await cur('ivy'))[0]).toMatchObject({ status: 'rejected', reason_code: 'not_eligible' });
  });

  it('requires the right fields for each status, each refusal VALIDATION_FAILED with a field and nothing written', async () => {
    await ask('kai');
    const cases: [unknown, string][] = [
      [{ status: 'verified', evidenceRef: REF }, 'basis'],
      [{ status: 'verified', basis: 'test_basis_a' }, 'evidenceRef'],
      [{ ...verifiedBody, reasonCode: 'other' }, 'reasonCode'],
      [{ ...verifiedBody, basis: 'idf_id' }, 'basis'],
      [{ status: 'rejected', reasonCode: 'other' }, 'note'],
      [{ status: 'rejected', reasonCode: 'other', note: '   ' }, 'note'],
      [{ status: 'needs_more', note: 'more please' }, 'reasonCode'],
      [{ status: 'needs_more', reasonCode: 'because', note: 'x' }, 'reasonCode'],
      [{ status: 'rejected', reasonCode: 'other', note: 'x'.repeat(501) }, 'note'],
      [{ status: 'rejected', reasonCode: 'other', note: 7 }, 'note'],
      [{ status: 'pending' }, 'status'],
      [{ status: 'approved' }, 'status'],
      [{ ...verifiedBody, reviewer: 'someone' }, 'reviewer'],
      [{ ...verifiedBody, evidenceRef: 'short' }, 'evidenceRef'],
      [{ ...verifiedBody, evidenceRef: 'x'.repeat(65) }, 'evidenceRef'],
      [{ ...verifiedBody, evidenceRef: 'has space here' }, 'evidenceRef'],
      [{ ...verifiedBody, evidenceRef: 'ref/../etc/passwd' }, 'evidenceRef'],
      [{ ...verifiedBody, evidenceRef: 123 }, 'evidenceRef'],
    ];
    for (const [body, field] of cases) {
      const r = await decide('kai', body);
      expect(r, JSON.stringify(body)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field } });
    }
    expect((await decide('kai', 'nope')).status).toBe(422);
    expect((await decide('kai', null)).status).toBe(422);
    expect((await cur('kai'))[0]).toMatchObject({ status: 'pending' });
    expect(await hist('kai')).toHaveLength(1);
  });

  it('a note of exactly 500 characters passes, 501 does not, and emoji count once; control and bidi characters are refused', async () => {
    await ask('lia');
    expect((await decide('lia', { status: 'needs_more', reasonCode: 'other', note: `${'a\n'.repeat(250)}`.slice(0, 500) }, at(1))).status).toBe(200);
    const w = 'lia';
    await member(w, 'POST', '/me/qualification/request', undefined, at(2));
    expect((await decide(w, { status: 'needs_more', reasonCode: 'other', note: '😀'.repeat(500) }, at(3))).status).toBe(200);
    await member(w, 'POST', '/me/qualification/request', undefined, at(4));
    expect((await decide(w, { status: 'needs_more', reasonCode: 'other', note: '😀'.repeat(501) }, at(5))).status).toBe(422);
    for (const ch of ['\u0000', '\u0007', '‮', '​', '﻿', ' ']) {
      expect((await decide(w, { status: 'needs_more', reasonCode: 'other', note: `a${ch}b` }, at(5))).status, JSON.stringify(ch)).toBe(422);
    }
  });

  it('refuses an evidenceRef that looks like a number: a run of 7 digits, more than 6 digits in all (hyphen-split IDs too), a card; a pointer with up to 6 digits passes', async () => {
    await ask('noa');
    for (const ref of ['1234567', 'id_123456789', 'ref-4580123412341234', 'abc1234567xyz', '0000000000', 'ref-123-45-6789', '12-34-56-78-ref', 'ab1.2cd3.45ef6.789', 'id_123456_7']) {
      expect((await decide('noa', { ...verifiedBody, evidenceRef: ref })).status, ref).toBe(422);
    }
    expect((await cur('noa'))[0]).toMatchObject({ status: 'pending' });
    expect((await decide('noa', { ...verifiedBody, evidenceRef: 'doc_1234.v2:a-9' }, at(1))).status).toBe(200);
  });

  it('only a pending request can be decided: a second decision is 409, an unknown member 404, a malformed id 404', async () => {
    expect((await decide('hod', verifiedBody, at(20))).status).toBe(409);
    expect((await decide('hod', { status: 'rejected', reasonCode: 'other', note: 'late' }, at(20))).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await staff(staffCompliance, 'POST', `/admin/qualifications/${uuidv7(T0)}/decisions`, { revision: 1, ...verifiedBody })).status).toBe(404);
    expect((await staff(staffCompliance, 'POST', '/admin/qualifications/not-a-uuid/decisions', { revision: 1, ...verifiedBody })).status).toBeGreaterThanOrEqual(404);
    expect((await hist('hod')).map((h) => h.status)).toEqual(['pending', 'verified']);
  });

  it('a reason category can be any of the closed list, and nothing else', () => {
    expect([...QUALIFICATION_REASONS]).toEqual(['evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other']);
  });
});

describe('T-1237: a decision names the request revision it decides', () => {
  const body = (revision: unknown, extra: object = verifiedBody) => ({ revision, ...extra });
  const post = (revision: unknown, extra: object | undefined, now: Date) => staff(staffCompliance, 'POST', `/admin/qualifications/${ids.rex}/decisions`, body(revision, extra), now);

  it('the queue shows the pending revision, and a reviewer who read revision 1 cannot decide the re-request at revision 3: 409, nothing written', async () => {
    await ask('rex', at(800));
    const read = (await queue('?limit=100')).body as { items: { partyId: string; revision: number }[] };
    expect(read.items.find((i) => i.partyId === ids.rex)).toMatchObject({ revision: 1 });
    expect(await post(1, { status: 'needs_more', reasonCode: 'evidence_unclear', note: 'clearer copy please' }, at(801))).toMatchObject({ status: 200, body: { revision: 2 } }); // reviewer A
    expect((await member('rex', 'POST', '/me/qualification/request', undefined, at(802))).body).toMatchObject({ status: 'pending' }); // revision 3
    const audits = (await auditRows()).length;
    const stale = await post(1, undefined, at(803)); // reviewer B, who read revision 1
    expect(stale).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect((await hist('rex')).map((h) => [h.revision, h.status])).toEqual([[1, 'pending'], [2, 'needs_more'], [3, 'pending']]);
    expect((await cur('rex'))[0]).toMatchObject({ status: 'pending', basis: null });
    expect(await auditRows()).toHaveLength(audits);
    expect((await queue('?limit=100')).body).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ partyId: ids.rex, revision: 3 })]) });
  });

  it('a revision from the future is refused too; the current one lands, and the audit entry records the revision decided', async () => {
    expect((await post(4, undefined, at(810))).status).toBe(409);
    expect(await post(3, undefined, at(811))).toMatchObject({ status: 200, body: { status: 'verified', revision: 4 } });
    const a = (await auditRows()).filter((e) => e.subject === ids.rex).at(-1)!;
    expect(a.payload).toMatchObject({ decidedRevision: 3, revision: 4 });
  });

  it('a decision with no revision, or one that is not a whole number from 1, is 422 on field revision', async () => {
    await ask('rex', at(820));
    for (const rev of [undefined, 0, -1, 1.5, '1', null]) {
      const r = await staff(staffCompliance, 'POST', `/admin/qualifications/${ids.rex}/decisions`, rev === undefined ? verifiedBody : body(rev), at(821));
      expect(r, JSON.stringify(rev)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'revision' } });
    }
  });
});

describe('T-1103: what the member reads', () => {
  it('a rejected member sees the status and the reason category and no other field', async () => {
    const r = await member('ivy', 'GET', '/me/qualification');
    expect(r.body).toEqual({ status: 'rejected', reasonCategory: 'not_eligible', updatedAt: at(11).toISOString() });
    const text = JSON.stringify(r.body);
    for (const bit of ['Golani', 'blurry', 'test_basis', REF, 'carol', 'reviewer']) expect(text).not.toContain(bit);
    expect(text).not.toContain((await hist('ivy'))[1]!.reviewer_party_id as string);
  });

  it('needs_more shows its category; asking again after supplying more goes back to pending with no category and a new revision', async () => {
    expect((await member('jon', 'GET', '/me/qualification')).body).toMatchObject({ status: 'needs_more', reasonCategory: 'evidence_unclear' });
    const r = await member('jon', 'POST', '/me/qualification/request', undefined, at(30));
    expect(r.body).toEqual({ status: 'pending', reasonCategory: null, updatedAt: at(30).toISOString() });
    expect((await hist('jon')).map((h) => [h.revision, h.status])).toEqual([[1, 'pending'], [2, 'needs_more'], [3, 'pending']]);
    expect((await cur('jon'))[0]).toMatchObject({ basis: null, evidence_ref: null, reviewer_party_id: null });
    expect((await decide('jon', { status: 'verified', basis: 'test_basis_b', evidenceRef: 'ref_second_ok' }, at(31))).body).toMatchObject({ revision: 4 });
  });

  it('verified and rejected cannot be reopened by the member: asking changes nothing', async () => {
    const before = (await member('ivy', 'GET', '/me/qualification')).body;
    expect((await member('ivy', 'POST', '/me/qualification/request', undefined, at(40))).body).toEqual(before);
    expect((await member('hod', 'POST', '/me/qualification/request', undefined, at(40))).body).toMatchObject({ status: 'verified' });
    expect(await hist('ivy')).toHaveLength(2);
  });
});

describe('T-1103: the pending queue', () => {
  const fresh = async (key: string) => {
    ids[key] = uuidv7(T0);
    tokens[key] = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, ids[key]), deviceId: `phone-${key}`, roles: ['member'] })).accessToken;
  };

  it('lists pending requests newest first with profile category, program and the Israel connection as plain text; decided ones drop out', async () => {
    for (const [i, k] of ['q1', 'q2', 'q3'].entries()) {
      await fresh(k);
      await ask(k, at(100 + i));
    }
    const r = await queue('?limit=100');
    const items = (r.body as { items: { partyId: string; requestedAt: string; category: string; program: string; israelConnection: string }[] }).items;
    const mine = items.filter((i) => [ids.q1, ids.q2, ids.q3].includes(i.partyId));
    expect(mine.map((i) => i.partyId)).toEqual([ids.q3, ids.q2, ids.q1]);
    expect(mine[0]).toEqual({ partyId: ids.q3, revision: 1, requestedAt: at(102).toISOString(), category: 'yeshiva_student', program: 'Mir', israelConnection: 'I study in <b>Jerusalem</b>' });
    const times = items.map((i) => Date.parse(i.requestedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(items.map((i) => i.partyId)).not.toContain(ids.hod);
    expect(Object.keys(items[0]!).sort()).toEqual(['category', 'israelConnection', 'partyId', 'program', 'requestedAt', 'revision']);
  });

  it('pages by cursor without repeating or skipping, including requests made in the same instant', async () => {
    const keys = ['t1', 't2', 't3', 't4', 't5'];
    for (const k of keys) {
      await fresh(k);
      await ask(k, at(500));
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages++) {
      const r = await queue(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      const b = r.body as { items: { partyId: string }[]; nextCursor?: string };
      expect(b.items.length).toBeLessThanOrEqual(2);
      seen.push(...b.items.map((i) => i.partyId));
      cursor = b.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    for (const k of keys) expect(seen).toContain(ids[k]);
    const tied = seen.filter((p) => keys.map((k) => ids[k]).includes(p));
    expect(tied).toEqual([...tied].sort().reverse());
  });

  it('refuses a bad cursor and a bad limit with VALIDATION_FAILED, naming nothing the caller sent', async () => {
    expect((await queue('?cursor=zzz')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await queue(`?cursor=${Buffer.from('{"at":"x","party":"y"}').toString('base64url')}`)).status).toBe(422);
    expect((await queue('?limit=0')).status).toBe(422);
    expect((await queue('?limit=101')).status).toBe(422);
    expect((await queue('?limit=abc')).status).toBe(422);
  });
});

describe('T-1103: append-only, locked, and not logged', () => {
  it('club_app can read and add to the history and cannot update, delete or truncate it', async () => {
    for (const sql of ['update identity.qualification_history set status = $1', 'delete from identity.qualification_history', 'truncate identity.qualification_history']) {
      await expect(db.asRole('club_app', (c) => c.query(sql.includes('$1') ? sql.replace('$1', "'verified'") : sql))).rejects.toThrow(/permission denied/);
    }
    for (const sql of ['delete from identity.qualification', 'truncate identity.qualification']) await expect(db.asRole('club_app', (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query('select count(*) from identity.qualification_history'))).resolves.toBeTruthy();
  });

  it('club_app can update only the columns the service writes: not party_id; and requested_at may not pass updated_at', async () => {
    const p = uuidv7(T0);
    await db.query(`insert into identity.qualification (party_id, status, requested_at, updated_at) values ($1, 'pending', $2, $2)`, [p, T0]);
    await expect(db.asRole('club_app', (c) => c.query(`update identity.qualification set party_id = $1 where party_id = $2`, [uuidv7(T0), p]))).rejects.toThrow(/permission denied/);
    await expect(db.asRole('club_app', (c) => c.query(`update identity.qualification set updated_at = $2 where party_id = $1`, [p, new Date(T0.getTime() - 1000)]))).rejects.toThrow(/check/);
    await expect(db.asRole('club_app', (c) => c.query(`update identity.qualification set updated_at = $2 where party_id = $1`, [p, at(1)]))).resolves.toBeTruthy();
  });

  it('the database refuses a duplicate or sub-1 revision, a decided row with no reviewer, a rejected row with no reason or note, and a numeric evidence pointer', async () => {
    const p = uuidv7(T0);
    const ins = (cols: string, vals: string, params: unknown[] = []) => db.query(`insert into identity.qualification_history (id, party_id, ${cols}, recorded_at) values ($1, $2, ${vals}, now())`, [uuidv7(T0), p, ...params]);
    await ins('revision, status', '1, $3', ['pending']);
    await expect(ins('revision, status', '1, $3', ['pending'])).rejects.toThrow();
    await expect(ins('revision, status', '0, $3', ['pending'])).rejects.toThrow();
    await expect(ins('revision, status', '2, $3', ['approved'])).rejects.toThrow();
    await expect(ins('revision, status', '2, $3', ['verified'])).rejects.toThrow();
    await expect(ins('revision, status, reviewer_party_id', '2, $3, $4', ['rejected', uuidv7(T0)])).rejects.toThrow();
    await expect(ins('revision, status, reviewer_party_id, reason_code', '2, $3, $4, $5', ['rejected', uuidv7(T0), 'other'])).rejects.toThrow();
    await expect(ins('revision, status, reviewer_party_id, basis, evidence_ref', '2, $3, $4, $5, $6', ['verified', uuidv7(T0), 'x', '1234567890'])).rejects.toThrow();
    await expect(ins('revision, status, reviewer_party_id, basis, evidence_ref', '2, $3, $4, $5, $6', ['verified', uuidv7(T0), 'x', 'has space ok'])).rejects.toThrow();
    await expect(ins('revision, status, reviewer_party_id, basis, evidence_ref', '2, $3, $4, $5, $6', ['verified', uuidv7(T0), 'x', 'ref-123-45-6789'])).rejects.toThrow();
    await ins('revision, status, reviewer_party_id, basis, evidence_ref', '2, $3, $4, $5, $6', ['verified', uuidv7(T0), 'x', 'ref_ok_12345']);
  });

  it('writes take the member lock before reading, as a held advisory lock, for both a request and a decision', async () => {
    const seen: { sql: string; held?: number }[] = [];
    const spy: typeof db = {
      ...db,
      query: db.query.bind(db),
      transaction: (fn) => db.transaction((tx) => fn({ ...tx, query: (async (text: string, params?: readonly unknown[]) => {
        const res = await tx.query(text, params);
        const entry: { sql: string; held?: number } = { sql: text };
        if (text.includes('pg_advisory_xact_lock')) entry.held = Number((await tx.query<{ n: string }>(`select count(*) as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted`)).rows[0]!.n);
        seen.push(entry);
        return res;
      }) as typeof tx.query })),
    };
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const flags = new StaticFlags();
    const svc = new QualificationService({ db: spy, pii, flags, audit: app.services.audit, profiles: new RecipientProfileService({ db, pii, flags }), bases: BASES });
    const p = uuidv7(T0);
    await db.query(`insert into identity.recipient_profile (party_id, category, updated_at) values ($1, 'other', now())`, [p]);
    await svc.request(p, at(1));
    const lockAt = seen.findIndex((e) => e.sql.includes('pg_advisory_xact_lock'));
    expect(lockAt).toBe(0);
    expect(seen[lockAt]!.held).toBe(1);
    expect(seen.findIndex((e) => e.sql.includes('from identity.qualification where'))).toBeGreaterThan(lockAt);
    seen.length = 0;
    await svc.decide(p, { revision: 1, ...verifiedBody }, { partyId: uuidv7(T0), role: 'compliance' }, at(2));
    expect(seen.findIndex((e) => e.sql.includes('hashtextextended(\'qualification:\''))).toBe(0);
    expect(seen.findIndex((e) => e.sql.includes('update identity.qualification '))).toBeGreaterThan(0);
  });

  it('two decisions for one member at once: exactly one wins, the other is 409, one history row and one audit entry', async () => {
    await ask('q1');
    const [a, b] = await Promise.all([decide('q1', verifiedBody, at(200)), decide('q1', { status: 'rejected', reasonCode: 'other', note: 'late' }, at(201))]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await hist('q1')).map((h) => h.revision)).toEqual([1, 2]);
    expect((await auditRows()).filter((e) => e.subject === ids.q1)).toHaveLength(1);
  });

  it('a failing audit write rolls the decision back', async () => {
    const p = uuidv7(T0);
    await db.query(`insert into identity.qualification (party_id, status, requested_at, updated_at) values ($1, 'pending', $2, $2)`, [p, T0]);
    await db.query(`insert into identity.qualification_history (id, party_id, revision, status, recorded_at) values ($1, $2, 1, 'pending', $3)`, [uuidv7(T0), p, T0]);
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const flags = new StaticFlags();
    const failing = { record: async () => { throw new Error('audit down'); } } as unknown as typeof app.services.audit;
    const svc = new QualificationService({ db, pii, flags, audit: failing, profiles: new RecipientProfileService({ db, pii, flags }), bases: BASES });
    await expect(svc.decide(p, { revision: 1, ...verifiedBody }, { partyId: uuidv7(T0), role: 'compliance' }, at(1))).rejects.toThrow('audit down');
    expect((await db.query<{ status: string }>('select status from identity.qualification where party_id = $1', [p])).rows[0]!.status).toBe('pending');
    expect((await db.query('select 1 from identity.qualification_history where party_id = $1', [p])).rows).toHaveLength(1); // only the pending row
  });

  it('logs nothing: not the note, the reference, the Israel connection, in the console, stdout, stderr or an error body', async () => {
    const out: string[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => (out.push(String(c)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => (out.push(String(c)), true));
    const w = 'jon';
    await ask('fay', at(600));
    const bodies = [
      await decide('fay', { status: 'rejected', reasonCode: 'other', note: 'SECRETNOTE\u0000' }, at(601)),
      await decide('fay', { ...verifiedBody, evidenceRef: 'SECRETREF1234567' }, at(602)),
      await decide('fay', { status: 'needs_more', reasonCode: 'other', note: 'SECRETNOTE'.padEnd(600, 'q') }, at(603)),
      await decide('fay', { status: 'needs_more', reasonCode: 'other', note: 'SECRETNOTE' }, at(604)),
      await decide('fay', { status: 'needs_more', reasonCode: 'other', note: 'SECRETNOTE' }, at(605)),
      await queue(),
      await member(w, 'GET', '/me/qualification'),
    ];
    const text = out.join('\n') + JSON.stringify(bodies.filter((b) => b.status !== 200).map((b) => b.body));
    for (const bit of ['SECRETNOTE', 'SECRETREF', 'Jerusalem']) expect(text).not.toContain(bit);
  });
});

// T-1218: a verified decision names an uploaded evidence document (owner decision O5). Fixture bytes only.
describe('T-1218: a verified decision names an uploaded evidence document', () => {
  let appEv: App;
  const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);
  const DOC_RE = /^doc_[a-z]{26}$/;
  const ev: Record<string, { id: string; token: string }> = {};
  const send = async (target: App, token: string | undefined, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    dispatch(target, { method, url: `/v1${url}`, headers: await stepUpHeaders(target.services.identity, { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, T0), rawBody: body === undefined ? '' : JSON.stringify(body), now: T0 });
  const evMember = async (w: string): Promise<{ id: string; token: string }> => {
    const id = uuidv7(T0);
    await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [id, randomBytes(32), randomBytes(16), T0]);
    const token = (await appEv.services.tokens.issue({ partyId: await signedUp(appEv.services.identity, id), deviceId: `phone-${w}`, roles: ['member'] })).accessToken;
    ev[w] = { id, token };
    expect((await send(appEv, token, 'PATCH', '/me/recipient-profile', { category: 'yeshiva_student', program: 'Mir', israelConnection: 'x' })).status).toBe(200);
    expect((await send(appEv, token, 'POST', '/me/qualification/request')).status).toBe(200);
    return ev[w]!;
  };
  const upload = async (w: string): Promise<string> => {
    const r = await send(appEv, ev[w]!.token, 'POST', '/me/qualification/evidence', { contentType: 'image/png', base64: png().toString('base64') }, { 'idempotency-key': `ev-${randomBytes(8).toString('hex')}` });
    expect(r.status).toBe(201);
    return (r.body as { documentId: string }).documentId;
  };
  const decideEv = async (w: string, body: unknown) =>
    send(appEv, staffCompliance, 'POST', `/admin/qualifications/${ev[w]!.id}/decisions`, { revision: Number((await rows('select max(revision) as r from identity.qualification_history where party_id = $1', [ev[w]!.id]))[0]!.r), ...(body as object) });
  const state = async (w: string) => ({
    cur: (await rows('select status, evidence_ref, evidence_document_id from identity.qualification where party_id = $1', [ev[w]!.id]))[0],
    hist: await rows('select revision, status, evidence_ref, evidence_document_id from identity.qualification_history where party_id = $1 order by revision', [ev[w]!.id]),
  });

  it('setup: an app with the evidence flag on', async () => {
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
    appEv = createApp({
      db, pii, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0, staffJwks: [jwk],
      flags: new StaticFlags(undefined, { 'phase1.qualification': true, 'phase1.recipientProfile': true, [EVIDENCE_FLAG]: true }), qualificationBases: BASES, documentKek: new Secret(randomBytes(32).toString('base64')),
    });
    expect(appEv).toBeDefined();
  }, 60_000);

  it("a verified decision with the member's own current document is recorded in the row, the history and the audit entry (an id, never content)", async () => {
    const m = await evMember('ada');
    const doc = await upload('ada');
    expect(doc).toMatch(DOC_RE);
    const r = await decideEv('ada', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: doc });
    expect(r.status).toBe(200);
    const st = await state('ada');
    expect(st.cur).toMatchObject({ status: 'verified', evidence_ref: null, evidence_document_id: doc });
    expect(st.hist.map((h) => [h.status, h.evidence_document_id])).toEqual([['pending', null], ['verified', doc]]);
    const a = (await auditRows()).filter((x) => x.subject === m.id);
    expect(a).toHaveLength(1);
    expect(a[0]!.payload).toMatchObject({ status: 'verified', evidenceDocumentId: doc });
  });

  it('evidenceRef is optional beside it and, when sent, still passes the pointer screen', async () => {
    await evMember('bo');
    const doc = await upload('bo');
    const bad = await decideEv('bo', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: doc, evidenceRef: 'ID123456789012' });
    expect(bad).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceRef' } });
    expect((await state('bo')).cur).toMatchObject({ status: 'pending' });
    expect((await decideEv('bo', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: doc, evidenceRef: REF })).status).toBe(200);
    expect((await state('bo')).cur).toMatchObject({ evidence_ref: REF, evidence_document_id: doc });
  });

  it('a verified decision needs a document: evidenceRef alone, or none, answers 422 field evidenceDocumentId and writes nothing', async () => {
    await evMember('cy');
    for (const body of [verifiedBody, { status: 'verified', basis: 'test_basis_a' }]) {
      expect(await decideEv('cy', body)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    }
    const st = await state('cy');
    expect(st.cur).toMatchObject({ status: 'pending' });
    expect(st.hist).toHaveLength(1);
  });

  it("another member's document, an unknown id and a malformed id answer 422 field evidenceDocumentId and write nothing", async () => {
    await evMember('dee');
    await evMember('eve');
    const theirs = await upload('eve');
    const before = (await auditRows()).length;
    for (const id of [theirs, `doc_${'z'.repeat(26)}`, 'not-a-document', 42]) {
      expect(await decideEv('dee', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: id })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    }
    const st = await state('dee');
    expect(st.cur).toMatchObject({ status: 'pending', evidence_document_id: null });
    expect(st.hist).toHaveLength(1);
    expect((await auditRows()).length).toBe(before);
  });

  it('a document from an earlier revision answers 422; one uploaded at the current pending revision is accepted', async () => {
    await evMember('fin');
    const old = await upload('fin');
    expect((await decideEv('fin', { status: 'needs_more', reasonCode: 'evidence_missing', note: 'more please' })).status).toBe(200);
    expect((await send(appEv, ev.fin!.token, 'POST', '/me/qualification/request')).status).toBe(200);
    expect(await decideEv('fin', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: old })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    expect((await state('fin')).cur).toMatchObject({ status: 'pending', evidence_document_id: null });
    const fresh = await upload('fin');
    expect((await decideEv('fin', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: fresh })).status).toBe(200);
    expect((await state('fin')).cur).toMatchObject({ status: 'verified', evidence_document_id: fresh });
  });

  it('rejected and needs_more never carry a document id', async () => {
    await evMember('gus');
    const doc = await upload('gus');
    for (const status of ['rejected', 'needs_more']) {
      expect(await decideEv('gus', { status, reasonCode: 'other', note: 'no', evidenceDocumentId: doc })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    }
    expect((await state('gus')).cur).toMatchObject({ status: 'pending' });
  });

  it('with the evidence flag off, T-1103 is unchanged: evidenceRef is required and a body with evidenceDocumentId is refused', async () => {
    await ask('max', at(700));
    const doc = `doc_${'a'.repeat(26)}`;
    expect(await decide('max', { ...verifiedBody, evidenceDocumentId: doc })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    expect(await decide('max', { status: 'verified', basis: 'test_basis_a', evidenceDocumentId: doc })).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'evidenceDocumentId' } });
    expect(await decide('max', { status: 'verified', basis: 'test_basis_a' })).toMatchObject({ status: 422, body: { field: 'evidenceRef' } });
    expect((await cur('max'))[0]).toMatchObject({ status: 'pending', evidence_document_id: null });
    expect((await decide('max', verifiedBody, at(701))).status).toBe(200);
    expect((await cur('max'))[0]).toMatchObject({ status: 'verified', evidence_ref: REF, evidence_document_id: null });
  });
});
