// T-2052 (REQ-INS-022, REQ-PAY-001): staff release a mobile held for a party or an enrolment (`POST /admin/mobile-releases`), over
// dispatch(app) on PGlite with the simulators bound through the registry, and once over the real per-diem adapter and FakeCrowded.
// All names and numbers are made up; nothing here calls Crowded.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, FundingAccountError, MemberAccountError, MemberAccountSimulator, fixedClock, type ReleaseMobileResult } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import type { Database } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { makeRequest } from '../test-http.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { decideKyb } from '../test-institution.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { OPEN_SETTLE_MS, PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_ATTEMPT, PERDIEM_OPEN_OUTCOME, PERDIEM_OWNER_REF } from '../wallet/member-accounts.ts';
import { mobileReleaseHandlers } from './mobile-release.ts';

const NOW = new Date('2026-12-15T09:00:00Z');
const PROVIDER = 'simulator';
const MOBILE = '+972541234567';
/** The part of the number no record, answer or log line may hold, however the number is written. */
const DIGITS = '1234567';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

/** What the bound ports answer to `releaseMobile`, and what they were asked. */
let answer: () => Promise<ReleaseMobileResult>;
const asked: { port: 'party' | 'enrolment'; input: unknown }[] = [];
const releaser = (port: 'party' | 'enrolment') => async (input: unknown) => {
  asked.push({ port, input });
  return answer();
};

let db: TestDatabase;
let app: App;
/** No `releaseMobile` on either binding. */
let bare: App;
/** No `member-account` binding at all. */
let unbound: App;
let admin: TestStaff;
let ops: TestStaff;
let finance: TestStaff;
let INST: string;
let NO_HOME: string;

async function enrolment(institutionId: string, status = 'active'): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, status) values ($1, $2, 'Noa Example', $3)`, [id, institutionId, status]);
  return id;
}

async function post(body: unknown, o: { to?: App; who?: TestStaff; stepUp?: boolean; token?: string } = {}) {
  const to = o.to ?? app;
  const who = o.who ?? ops;
  const headers: Record<string, string> = { authorization: `Bearer ${o.token ?? (await who.token(NOW))}` };
  if (o.stepUp !== false) headers['x-step-up'] = await who.stepUp(to.services.identity, NOW);
  return dispatch(to, { method: 'POST', url: '/v1/admin/mobile-releases', headers, rawBody: JSON.stringify(body), now: NOW });
}
const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;
const answerOf = (r: { status: number; body?: unknown }) => [r.status, code(r)];

interface Entry {
  actor_id: string;
  actor_role: string;
  action: string;
  subject: string;
  reason: string;
  payload: Record<string, unknown>;
}
const audit = async (subject: string): Promise<Entry[]> => (await db.query<Entry>('select actor_id, actor_role, action, subject, reason, payload from audit.entry where subject = $1 order by seq', [subject])).rows;
const wholeAudit = async () => JSON.stringify((await db.query('select * from audit.entry')).rows);

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const signingKey = await generateSigningKey();
  const build = (host: SimulatorHost) =>
    createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', staffJwks: [jwk], staffAuth: new AuthSimulator(fixedClock(NOW.toISOString())), pii, clock: () => NOW, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }) });
  const bind = (host: SimulatorHost, sim: MemberAccountSimulator) => {
    host.registry.register('member-account', PROVIDER, () => sim);
    host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  };

  const host = new SimulatorHost();
  bind(host, Object.assign(new MemberAccountSimulator(fixedClock(NOW.toISOString())), { releaseMobile: releaser('enrolment') }));
  Object.assign(host.registry.resolve<object>('funding', 'IL'), { releaseMobile: releaser('party') });
  app = build(host);

  const plain = new SimulatorHost();
  bind(plain, new MemberAccountSimulator(fixedClock(NOW.toISOString())));
  bare = build(plain);
  unbound = build(new SimulatorHost());

  const key = pair.privateKey;
  admin = await staffFor(db, 'ada', ['admin'], { key, now: NOW });
  ops = await staffFor(db, 'omer', ['ops'], { key, now: NOW });
  finance = await staffFor(db, 'fay', ['finance', 'support', 'compliance'], { key, now: NOW });

  INST = uuidv7(NOW);
  NO_HOME = uuidv7(NOW);
  for (const id of [INST, NO_HOME]) await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, INST, 'approved');
  await app.services.usBanking.link(INST, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: 'ent_ok Friends', ein: '12-3456789' } }, 'link-release-key-0001', '198.51.100.4', NOW);
  const ref = (await app.services.usBanking.account(INST))!.ref!;
  await app.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
}, 120_000);
afterAll(() => db.close());

beforeEach(() => {
  asked.length = 0;
  answer = async () => ({ released: true });
});

describe('POST /admin/mobile-releases (T-2052)', () => {
  it('A1 ops and admin release; other roles, a member and no step-up do not reach the port or the audit', async () => {
    const partyId = uuidv7(NOW);
    const body = { partyId, mobile: MOBILE, reason: 'refused open' };
    expect(answerOf(await post(body, { stepUp: false }))).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(answerOf(await post(body, { who: finance }))).toEqual([403, 'FORBIDDEN']);
    await app.services.identity.createUser({ partyId, phone: '+972501112233', status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
    const member = (await app.services.tokens.issue({ partyId, deviceId: 'web', roles: ['member'] })).accessToken;
    expect(answerOf(await post(body, { token: member, stepUp: false }))).toEqual([403, 'FORBIDDEN']);
    expect([asked.length, (await audit(partyId)).length]).toEqual([0, 0]);
    for (const who of [ops, admin]) expect((await post(body, { who })).status).toBe(200);
    expect(asked).toHaveLength(2);
  });

  it('A2 a party: the funding binding is asked, and the release is audited without the mobile', async () => {
    const partyId = uuidv7(NOW);
    const r = await post({ partyId, mobile: MOBILE, reason: '  the open was refused on 2026-12-14  ' });
    expect([r.status, r.body]).toEqual([200, { released: true }]);
    expect(asked).toEqual([{ port: 'party', input: { partyId, mobile: MOBILE } }]);
    const entry = { actor_id: ops.staffId, actor_role: 'ops', subject: partyId, reason: 'the open was refused on 2026-12-14', payload: { target: 'party' } };
    expect(await audit(partyId)).toEqual([{ ...entry, action: 'mobile.release_requested' }, { ...entry, action: 'mobile.released' }]);
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('A3 an enrolment, whatever its status: the per-diem binding is asked with the institution\'s home', async () => {
    const home = `h:${(await app.services.usBanking.account(INST))!.ref!}`;
    for (const status of ['active', 'removed']) {
      asked.length = 0;
      const enrolmentId = await enrolment(INST, status);
      const r = await post({ enrolmentId, mobile: MOBILE, reason: 'refused open' }, { who: admin });
      expect([r.status, r.body]).toEqual([200, { released: true }]);
      expect(asked).toEqual([{ port: 'enrolment', input: { subjectId: enrolmentId, homeRef: home, mobile: MOBILE } }]);
      expect((await audit(enrolmentId)).map((e) => [e.action, e.actor_role, e.payload])).toEqual([['mobile.release_requested', 'admin', { target: 'enrolment' }], ['mobile.released', 'admin', { target: 'enrolment' }]]);
    }
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('A4 a call that releases nothing says so, and records no release', async () => {
    const partyId = uuidv7(NOW);
    answer = async () => ({ released: false });
    const r = await post({ partyId, mobile: MOBILE, reason: 'refused open' });
    expect([r.status, r.body]).toEqual([200, { released: false }]);
    expect((await audit(partyId)).map((e) => [e.action, e.payload])).toEqual([['mobile.release_requested', { target: 'party' }], ['mobile.release_nothing_held', { target: 'party' }]]);
  });

  it('A5 each refusal has its status and fixed text; nothing of the port\'s words leaves the API', async () => {
    const partyId = uuidv7(NOW);
    const enrolmentId = await enrolment(INST);
    const cases: [Error, number, string | undefined][] = [
      [new FundingAccountError('DUPLICATE_MOBILE', `held ${MOBILE}`), 409, 'IDEMPOTENCY_CONFLICT'],
      [new MemberAccountError('DUPLICATE_MOBILE', `held ${MOBILE}`), 409, 'IDEMPOTENCY_CONFLICT'],
      [new FundingAccountError('PROVIDER_UNAVAILABLE', `down ${MOBILE}`), 503, 'PROVIDER_UNAVAILABLE'],
      [new MemberAccountError('PROVIDER_UNAVAILABLE', `down ${MOBILE}`), 503, 'PROVIDER_UNAVAILABLE'],
      [new MemberAccountError('VALIDATION_FAILED', `bad ${MOBILE}`), 422, 'VALIDATION_FAILED'],
      [new Error(`boom ${MOBILE}`), 500, 'INTERNAL'],
    ];
    const details = new Set<unknown>();
    for (const [error, status, problem] of cases) {
      answer = async () => Promise.reject(error);
      const r = await post(error instanceof FundingAccountError ? { partyId, mobile: MOBILE, reason: 'x' } : { enrolmentId, mobile: MOBILE, reason: 'x' });
      expect(answerOf(r), error.message).toEqual([status, problem]);
      expect(JSON.stringify(r.body)).not.toContain(DIGITS);
      if (status === 409) details.add((r.body as { detail: string }).detail);
      // A release write may have committed before the error: the answer does not say that nothing was released.
      if (status === 503) expect((r.body as { detail: string }).detail).toBe('The release could not be confirmed, so its outcome is unknown. Try again later.');
    }
    expect([...details]).toEqual(['The mobile is still in use at the provider and was not released']);
    expect([...(await audit(partyId)), ...(await audit(enrolmentId))].map((e) => e.action)).not.toContain('mobile.released');
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('A6 a bad body asks nobody and records nothing, and a reason may not carry a phone number', async () => {
    const partyId = uuidv7(NOW);
    const good = { partyId, mobile: MOBILE, reason: 'refused open' };
    const bad: unknown[] = [
      [],
      { ...good, partyId: undefined },
      { ...good, enrolmentId: uuidv7(NOW) },
      { ...good, partyId: 'not-an-id' },
      { ...good, mobile: '054-123-4567' },
      { ...good, mobile: 972541234567 },
      { ...good, reason: '  ' },
      { ...good, reason: 'x'.repeat(501) },
      { ...good, extra: true },
      ...[MOBILE, '054-123-4567', '(054) 123 4567', 'ends 1234567', 'call +1 415 555 0123 instead', '０５４１２３４５６７'].map((n) => ({ ...good, reason: `member gave ${n}` })),
    ];
    const before = await wholeAudit();
    for (const body of bad) {
      const r = await post(body);
      expect(answerOf(r), JSON.stringify(body)).toEqual([422, 'VALIDATION_FAILED']);
      expect(JSON.stringify(r.body)).not.toContain(DIGITS);
    }
    expect(asked).toEqual([]);
    expect(await wholeAudit()).toBe(before);
  });

  it('A12 digits of any script count, and a date with a time is not read as a phone number', async () => {
    const good = { partyId: uuidv7(NOW), mobile: MOBILE };
    const refused = ['٠٥٤٩٩٩٨٨٨٨', '۰۵۴۹۹۹۸۸۸۸', '०५४९९९८८८८', '١٢٣٤٥٦٧', '054\u2013999\u20138888', '054\u200f999\u200f8888', '054 999 2026-12-14 09:30', '2026-12-14 09:30 054 999 8888', '2026-12-14 09:30-054999', '99-99-2026 09:30', '2026-12-14 0549998888'];
    for (const n of refused) expect(answerOf(await post({ ...good, reason: `member gave ${n}` })), n).toEqual([422, 'VALIDATION_FAILED']);
    expect(asked).toEqual([]);
    const allowed = ['2026-12-14 09:30', '2026-12-14T09:30:15.123Z', '2026-12-14 09:30+02:00', '14/12/2026 9:30', '14.12.2026, 09:30', '2026-12-14 09:30 and 2026-12-15 10:00', '٢٠٢٦-١٢-١٤ ٠٩:٣٠'];
    for (const when of allowed) expect((await post({ ...good, reason: `refused on ${when}` })).status, when).toBe(200);
  });

  it('A13 an id in capitals is the same subject: the port and the audit get it lower-cased', async () => {
    const partyId = uuidv7(NOW);
    const enrolmentId = await enrolment(INST);
    for (const body of [{ partyId: partyId.toUpperCase() }, { enrolmentId: enrolmentId.toUpperCase() }]) expect((await post({ ...body, mobile: MOBILE, reason: 'x' })).status).toBe(200);
    expect(asked.map((a) => a.input)).toMatchObject([{ partyId }, { subjectId: enrolmentId }]);
    for (const id of [partyId, enrolmentId]) expect((await audit(id)).map((e) => e.action)).toEqual(['mobile.release_requested', 'mobile.released']);
  });

  it('A14 a release whose record was lost is not followed by a record that reads as nothing released', async () => {
    const partyId = uuidv7(NOW);
    const body = { partyId, mobile: MOBILE, reason: 'x' };
    const record = AuditService.prototype.record;
    const lost = vi.spyOn(AuditService.prototype, 'record').mockImplementation(async function (this: AuditService, input, now, to) {
      if (input.action === 'mobile.released') throw new Error('audit down');
      return record.call(this, input, now, to);
    });
    try {
      expect((await post(body)).status).toBe(500);
    } finally {
      lost.mockRestore();
    }
    answer = async () => ({ released: false });
    for (let i = 0; i < 2; i += 1) expect((await post(body)).body).toEqual({ released: false });
    expect((await audit(partyId)).map((e) => [e.action, e.payload['earlierOutcomeUnrecorded']])).toEqual([
      ['mobile.release_requested', undefined],
      ['mobile.release_requested', undefined],
      ['mobile.release_nothing_held', true],
      ['mobile.release_requested', undefined],
      ['mobile.release_nothing_held', undefined],
    ]);
  });

  it('A7 a binding with no release, and no per-diem binding, answer FEATURE_OFF and record nothing', async () => {
    const enrolmentId = await enrolment(INST);
    const partyId = uuidv7(NOW);
    for (const to of [bare, unbound]) {
      expect(answerOf(await post({ partyId, mobile: MOBILE, reason: 'x' }, { to }))).toEqual([404, 'FEATURE_OFF']);
      expect(answerOf(await post({ enrolmentId, mobile: MOBILE, reason: 'x' }, { to }))).toEqual([404, 'FEATURE_OFF']);
    }
    expect([...(await audit(partyId)), ...(await audit(enrolmentId))]).toEqual([]);
  });

  it('A8 an unknown enrolment is 404; an institution with no home is FEATURE_OFF', async () => {
    expect(answerOf(await post({ enrolmentId: uuidv7(NOW), mobile: MOBILE, reason: 'x' }))).toEqual([404, 'NOT_FOUND']);
    const enrolmentId = await enrolment(NO_HOME);
    expect(answerOf(await post({ enrolmentId, mobile: MOBILE, reason: 'x' }))).toEqual([404, 'FEATURE_OFF']);
    expect([asked.length, (await audit(enrolmentId)).length]).toEqual([0, 0]);
  });

  it('A9 the request is audited before the port is asked, so no release goes unrecorded', async () => {
    const partyId = uuidv7(NOW);
    let seen: string[] = [];
    answer = async () => {
      seen = (await audit(partyId)).map((e) => e.action);
      return { released: true };
    };
    await post({ partyId, mobile: MOBILE, reason: 'x' });
    expect(seen).toEqual(['mobile.release_requested']);
  });

  it('A10 nothing is logged with the mobile', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const out = [vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
    try {
      await post({ partyId: uuidv7(NOW), mobile: MOBILE, reason: 'x' });
      answer = async () => Promise.reject(new Error(`boom ${MOBILE}`));
      await post({ partyId: uuidv7(NOW), mobile: MOBILE, reason: 'x' });
      for (const s of [...spies, ...out]) expect(JSON.stringify(s.mock.calls.map((c) => c.map(String)))).not.toContain(DIGITS);
    } finally {
      for (const s of [...spies, ...out]) s.mockRestore();
    }
  });
});

describe('a release waits until an earlier open has settled (T-2069)', () => {
  /** An open attempt of the enrolment, written `ago` milliseconds before the request. */
  const attempt = (enrolmentId: string, seq: number, ago: number) =>
    db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, $3, 'attempt', $4)`, [PERDIEM_OPEN_ATTEMPT, enrolmentId, seq, new Date(NOW.getTime() - ago)]);
  const refused = (enrolmentId: string, seq: number) => putMarker(db, { kind: PERDIEM_OPEN_OUTCOME, subjectId: enrolmentId, seq, value: 'refused' });
  const release = (enrolmentId: string) => post({ enrolmentId, mobile: MOBILE, reason: 'refused open' });
  const actions = async (subject: string) => (await audit(subject)).map((e) => e.action);
  const reasonOf = (r: { body?: unknown }) => (r.body as { reason?: string }).reason;

  it('B1 an attempt with no outcome, a minute old: 409, the port is not asked, and the refusal is audited', async () => {
    const id = await enrolment(INST);
    await attempt(id, 1, 60_000);
    const r = await release(id);
    expect([...answerOf(r), reasonOf(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT', 'open_settling']);
    expect(asked).toEqual([]);
    expect(await actions(id)).toEqual(['mobile.release_requested', 'mobile.release_refused']);
    expect((await audit(id))[1]!.payload).toEqual({ target: 'enrolment', refusal: 'open_settling' });
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('B2 the wait ends when the attempt is as old as the settle time, not before', async () => {
    const id = await enrolment(INST);
    await attempt(id, 1, OPEN_SETTLE_MS - 1);
    expect((await release(id)).status).toBe(409);
    const settled = await enrolment(INST);
    await attempt(settled, 1, OPEN_SETTLE_MS);
    expect((await release(settled)).body).toEqual({ released: true });
    expect(asked).toHaveLength(1);
  });

  it('B3 a refused attempt is over: released at once', async () => {
    const id = await enrolment(INST);
    await attempt(id, 1, 1_000);
    await refused(id, 1);
    expect((await release(id)).body).toEqual({ released: true });
    expect(await actions(id)).toEqual(['mobile.release_requested', 'mobile.released']);
  });

  it('B4 stored refs do not end the wait for a recent attempt with no outcome', async () => {
    const id = await enrolment(INST);
    await attempt(id, 1, 60_000);
    for (const entityType of [PERDIEM_OWNER_REF, PERDIEM_ACCOUNT_REF]) await linkRef(db, { entityType, entityId: id, provider: PROVIDER, externalId: `${entityType}-${id}` });
    expect((await release(id)).status).toBe(409);
    expect(asked).toEqual([]);
  });

  it('B5 every attempt with no outcome counts, not only the latest one', async () => {
    const id = await enrolment(INST);
    await attempt(id, 1, 60_000);
    await attempt(id, 2, 30_000);
    await refused(id, 2);
    expect((await release(id)).status).toBe(409);
    expect(asked).toEqual([]);
  });

  it('B6 a refusal keeps the note that an earlier release has no recorded outcome', async () => {
    const id = await enrolment(INST);
    answer = async () => Promise.reject(new MemberAccountError('PROVIDER_UNAVAILABLE', 'down'));
    expect((await release(id)).status).toBe(503);
    await attempt(id, 1, 60_000);
    for (let i = 0; i < 2; i += 1) expect((await release(id)).status).toBe(409);
    await refused(id, 1);
    answer = async () => ({ released: false });
    expect((await release(id)).body).toEqual({ released: false });
    expect((await audit(id)).map((e) => [e.action, e.payload['earlierOutcomeUnrecorded']])).toEqual([
      ['mobile.release_requested', undefined],
      ['mobile.release_requested', undefined],
      ['mobile.release_refused', true],
      ['mobile.release_requested', undefined],
      ['mobile.release_refused', true],
      ['mobile.release_requested', undefined],
      ['mobile.release_nothing_held', true],
    ]);
  });
});

describe('a refused release has its refusal on record (T-2386)', () => {
  const subjects = async () => [
    { target: 'party', body: { partyId: uuidv7(NOW) }, PortError: FundingAccountError },
    { target: 'enrolment', body: { enrolmentId: await enrolment(INST) }, PortError: MemberAccountError },
  ];
  const idOf = (body: { partyId?: string; enrolmentId?: string }) => (body.partyId ?? body.enrolmentId)!;
  const release = (body: object) => post({ ...body, mobile: MOBILE, reason: 'refused open' });
  const fails = (error: Error) => (answer = async () => Promise.reject(error));
  const nothingHeld = () => (answer = async () => ({ released: false }));
  const marks = async (subject: string) => (await audit(subject)).map((e) => [e.action, e.payload['refusal'], e.payload['earlierOutcomeUnrecorded']]);
  const refusals = [
    ['DUPLICATE_MOBILE', 'mobile_in_use', 409],
    ['VALIDATION_FAILED', 'not_accepted', 422],
  ] as const;

  it('C1 each refusal of the port follows its request, and a later release that holds nothing has no mark', async () => {
    for (const [portCode, refusal, status] of refusals) {
      for (const { target, body, PortError } of await subjects()) {
        fails(new PortError(portCode, `held ${MOBILE}`));
        expect((await release(body)).status).toBe(status);
        const entry = { actor_id: ops.staffId, actor_role: 'ops', subject: idOf(body), reason: 'refused open' };
        expect(await audit(idOf(body))).toEqual([
          { ...entry, action: 'mobile.release_requested', payload: { target } },
          { ...entry, action: 'mobile.release_refused', payload: { target, refusal } },
        ]);
        nothingHeld();
        expect((await release(body)).body).toEqual({ released: false });
        expect((await audit(idOf(body))).at(-1)).toEqual({ ...entry, action: 'mobile.release_nothing_held', payload: { target } });
      }
    }
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('C2 a refusal carries forward that an earlier release has no known outcome', async () => {
    for (const [portCode, refusal] of refusals) {
      for (const { body, PortError } of await subjects()) {
        fails(new PortError('PROVIDER_UNAVAILABLE', `down ${MOBILE}`));
        await release(body);
        fails(new PortError(portCode, `held ${MOBILE}`));
        for (let i = 0; i < 2; i += 1) await release(body);
        nothingHeld();
        await release(body);
        expect(await marks(idOf(body))).toEqual([
          ['mobile.release_requested', undefined, undefined],
          ['mobile.release_requested', undefined, undefined],
          ['mobile.release_refused', refusal, true],
          ['mobile.release_requested', undefined, undefined],
          ['mobile.release_refused', refusal, true],
          ['mobile.release_requested', undefined, undefined],
          ['mobile.release_nothing_held', undefined, true],
        ]);
      }
    }
    expect(await wholeAudit()).not.toContain(DIGITS);
  });

  it('C3 a failure the port does not name records no refusal', async () => {
    for (const { body, PortError } of await subjects()) {
      const unnamed = [new Error(`boom ${MOBILE}`), new PortError('PROVIDER_UNAVAILABLE', `down ${MOBILE}`), new PortError('IDEMPOTENCY_CONFLICT', `odd ${MOBILE}`), Object.assign(new Error('not of the port'), { code: 'DUPLICATE_MOBILE' })];
      for (const error of unnamed) {
        fails(error);
        await release(body);
      }
      expect((await audit(idOf(body))).map((e) => e.action)).toEqual(unnamed.map(() => 'mobile.release_requested'));
      nothingHeld();
      await release(body);
      expect((await marks(idOf(body))).at(-1)).toEqual(['mobile.release_nothing_held', undefined, true]);
    }
  });

  it('C4 a refusal whose record failed leaves the release with no known outcome', async () => {
    const body = { partyId: uuidv7(NOW) };
    const record = AuditService.prototype.record;
    const lost = vi.spyOn(AuditService.prototype, 'record').mockImplementation(async function (this: AuditService, input, now, to) {
      if (input.action === 'mobile.release_refused') throw new Error('audit down');
      return record.call(this, input, now, to);
    });
    try {
      fails(new FundingAccountError('DUPLICATE_MOBILE', 'held'));
      expect((await release(body)).status).toBe(500);
    } finally {
      lost.mockRestore();
    }
    nothingHeld();
    await release(body);
    expect((await marks(body.partyId)).at(-1)).toEqual(['mobile.release_nothing_held', undefined, true]);
  });

  it('C5 a release refused while an open is in flight says so', async () => {
    const enrolmentId = await enrolment(INST);
    /** The enrolment's row is held by another transaction: PGlite is one connection, so the lock error is stood in for. */
    const held: Database = {
      query: (text, params) => db.query(text, params),
      transaction: (fn) => db.transaction((tx) => fn({ query: (text, params) => (text.includes('for update nowait') ? Promise.reject(Object.assign(new Error('held'), { code: '55P03' })) : tx.query(text, params)) })),
    };
    const handler = mobileReleaseHandlers({ db: held, audit: new AuditService(db), partyPort: undefined, enrolmentPort: { releaseMobile: releaser('enrolment') }, homeOf: async () => 'h:home' })['releaseAdminMobile']!;
    const call = handler(makeRequest({ method: 'POST', path: '/admin/mobile-releases', principal: { kind: 'staff', partyId: uuidv7(NOW), subject: uuidv7(NOW), roles: ['ops'], sessionId: 'staff:s', deviceId: 'admin-console' }, body: { enrolmentId, mobile: MOBILE, reason: 'x' }, now: NOW }));
    expect((await call).body).toMatchObject({ reason: 'open_in_progress' });
    expect(asked).toEqual([]);
    expect((await audit(enrolmentId)).map((e) => [e.action, e.payload])).toEqual([
      ['mobile.release_requested', { target: 'enrolment' }],
      ['mobile.release_refused', { target: 'enrolment', refusal: 'open_in_progress' }],
    ]);
  });
});

describe('over the per-diem adapter (T-2051)', () => {
  it('A11 the number bound to the enrolment is 409; a number a refused open left claimed is released once', async () => {
    const fake = new FakeCrowded({ token: 'crowded_test_token_not_a_secret' });
    const chapter = fake.seedChapter('Home');
    let refuse = true;
    const client = new CrowdedClient({
      baseUrl: 'https://sandbox.fake.invalid/api/v1',
      token: 'crowded_test_token_not_a_secret',
      fetch: (async (url: string, init?: RequestInit) => (refuse && init?.method === 'POST' && String(url).endsWith('/contacts') ? new Response('{"message":"no"}', { status: 422 }) : fake.fetch(url, init))) as typeof fetch,
    });
    const port = new CrowdedPerDiemAccounts({ client, hmacKey: 'test-only-mac-key-not-a-secret-0123456789' });
    const enrolmentId = await enrolment(INST);
    const owner = { firstName: 'Sarah', lastName: 'Cohen', email: 's@example.test' };
    const openWith = (mobile: string, key: string) => port.openAccount({ subjectId: enrolmentId, homeRef: `h:${chapter}`, owner: { ...owner, mobile } }, key);
    await expect(openWith('+14155550123', 'open-key-0001')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    refuse = false;
    await openWith('+14155550199', 'open-key-0002');

    const release = mobileReleaseHandlers({ db, audit: new AuditService(db), partyPort: undefined, enrolmentPort: port, homeOf: async () => `h:${chapter}` })['releaseAdminMobile']!;
    const call = (mobile: string, id = enrolmentId) => release(makeRequest({ method: 'POST', path: '/admin/mobile-releases', principal: { kind: 'staff', partyId: uuidv7(NOW), subject: uuidv7(NOW), roles: ['ops'], sessionId: 'staff:s', deviceId: 'admin-console' }, body: { enrolmentId: id, mobile, reason: 'x' }, now: NOW }));
    expect(answerOf(await call('+14155550199'))).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await call('+14155550123')).body).toEqual({ released: true });
    expect((await call('+14155550123')).body).toEqual({ released: false });

    // The adapter MACs the subject id as given: an id typed in capitals still reaches the claim of the enrolment.
    refuse = true;
    const other = await enrolment(INST);
    await expect(port.openAccount({ subjectId: other, homeRef: `h:${chapter}`, owner: { ...owner, mobile: '+14155550111' } }, 'open-key-0003')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await call('+14155550111', other.toUpperCase())).body).toEqual({ released: true });
    const subjects = await db.query<{ action: string }>('select action from audit.entry where subject = $1 order by seq', [other]);
    expect(subjects.rows.map((x) => x.action)).toEqual(['mobile.release_requested', 'mobile.released']);
  });
});
