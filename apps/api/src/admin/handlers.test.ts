// /admin/* end to end over the HTTP dispatcher and PGlite (T-0906, ADR-013).
// TST-ADM-002: a flag flip needs two distinct admins and is audited; TST-ADM-001: the audit chain
// is readable and verifiable through the API. Member tokens are refused on every admin route.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { gatesFor } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { loadRegistry, StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { testPii } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-01T09:00:00Z');
const staffToken = (sub: string, roles: string[] = ['ops']) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (method: string, url: string, body?: unknown, token?: string) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, token ? { authorization: `Bearer ${token}` } : {}, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], appEnv: 'test', clock: () => NOW });
}, 60_000);
afterAll(async () => db.close());

describe('/admin/* access', () => {
  it('401s without a token and serves a staff token', async () => {
    expect((await call('GET', '/v1/admin/flags')).status).toBe(401);
    const r = await call('GET', '/v1/admin/bindings', undefined, await staffToken('zvi'));
    expect(r.status).toBe(200);
    const items = (r.body as { items: { capability: string; provider?: string; mode?: string; market: string }[] }).items;
    expect(items).toHaveLength(22);
    expect(items.find((b) => b.capability === 'billing')).toMatchObject({ provider: 'simulator', mode: 'sim', market: 'IL' });
  });

  it('a staff token on a member route is FORBIDDEN, never a 500', async () => {
    const me = await call('GET', '/v1/accounts', undefined, await staffToken('zvi'));
    expect(me.status).toBe(403);
    expect((me.body as { code: string }).code).toBe('FORBIDDEN');
  });
});

describe('stored flags beside injected evaluation flags (T-0919)', () => {
  it('lists the stored flags, not the in-memory ones, when the app evaluates with StaticFlags (the demo process)', async () => {
    const allOn = new StaticFlags(undefined, Object.fromEntries(loadRegistry().map((f) => [f.key, true])));
    const pair = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-2', alg: 'ES256', use: 'sig' };
    const demo = createApp({ db, registry: new SimulatorHost().registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW, flags: allOn });
    const token = await staffFor(db, 'ada', ['admin'], { key: pair.privateKey, now: NOW, kid: 'admin-2' }).then((x) => x.token(NOW));
    const r = await dispatch(demo, { method: 'GET', url: '/v1/admin/flags', headers: { authorization: `Bearer ${token}` }, rawBody: '', now: NOW });
    expect(r.status).toBe(200);
    expect((r.body as { items: { key: string; value: boolean }[] }).items.find((f) => f.key === 'wallet.enabled')).toMatchObject({ value: false });
    expect(await demo.services.flags.isOn('wallet.enabled')).toBe(true);
  });
});

describe('flag flips through the API (TST-ADM-002) and the audit chain (TST-ADM-001)', () => {
  it('lists flags with registry defaults, proposes a flip, needs a second distinct admin, then applies and audits it', async () => {
    const a = await staffToken('ops-1', ['admin']);
    const b = await staffToken('ops-2', ['admin']);
    const list = await call('GET', '/v1/admin/flags', undefined, a);
    expect(list.status).toBe(200);
    const flags = (list.body as { items: { key: string; value: boolean; money: boolean }[] }).items;
    expect(flags.find((f) => f.key === 'esim.airalo')).toMatchObject({ value: false, money: false });
    expect(flags.find((f) => f.key === 'wallet.enabled')).toMatchObject({ value: false, money: true });

    const bad = await call('POST', '/v1/admin/flags/esim.airalo/flips', { to: true }, a);
    expect(bad.status).toBe(422);
    const proposed = await call('POST', '/v1/admin/flags/esim.airalo/flips', { to: true, reason: 'Airalo sandbox certified' }, a);
    expect(proposed.status).toBe(201);
    const req = proposed.body as { id: string; status: string; approvals: number };
    expect(req).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    // Not flipped yet, and the pending flip shows on the list.
    const mid = (await call('GET', '/v1/admin/flags', undefined, b)).body as { items: { key: string; value: boolean; pendingFlip?: { id: string } }[] };
    expect(mid.items.find((f) => f.key === 'esim.airalo')).toMatchObject({ value: false, pendingFlip: { id: req.id } });
    // The proposer cannot be the second approver where two people are needed (this app states `test`, where one may: T-2322, below).
    const stated = app.services.approvals.appEnv;
    Object.assign(app.services.approvals, { appEnv: 'prod' });
    const same = await call('POST', `/v1/admin/flag-flips/${req.id}/approve`, undefined, a);
    Object.assign(app.services.approvals, { appEnv: stated });
    expect(same).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT' } });
    const second = await call('POST', `/v1/admin/flag-flips/${req.id}/approve`, undefined, b);
    expect(second.status).toBe(200);
    expect((second.body as { status: string }).status).toBe('approved');
    const after = (await call('GET', '/v1/admin/flags', undefined, a)).body as { items: { key: string; value: boolean; changedAt?: string }[] };
    expect(after.items.find((f) => f.key === 'esim.airalo')).toMatchObject({ value: true });
    const audit = await call('GET', '/v1/admin/audit?subject=esim.airalo', undefined, a);
    expect(audit.status).toBe(200);
    const entries = (audit.body as { items: { action: string; actorId: string; hash: string; prevHash: string }[] }).items;
    expect(entries[0]).toMatchObject({ action: 'flag.flip', actorId: staffOf(db, 'ops-2').staffId });
    const verify = await call('POST', '/v1/admin/audit/verify', undefined, a);
    expect(verify.body).toMatchObject({ ok: true });
    const unknown = await call('POST', '/v1/admin/flags/not.a.flag/flips', { to: true, reason: 'x' }, a);
    expect(unknown.status).toBe(404);
  });

  it('where one person may, the proposer approves their own flip, still only with a fresh step-up, and the chain says who (T-2322)', async () => {
    const a = await staffToken('ops-1', ['admin']);
    const { id } = (await call('POST', '/v1/admin/flags/esim.airalo/flips', { to: false, reason: 'T-2322' }, a)).body as { id: string };
    const url = `/v1/admin/flag-flips/${id}/approve`;
    const bare = await dispatch(app, { method: 'POST', url, headers: { authorization: `Bearer ${a}` }, rawBody: '', now: NOW });
    expect(bare).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await call('POST', url, undefined, a)).toMatchObject({ status: 200, body: { status: 'approved', approvals: 1 } });
    const audit = (await call('GET', '/v1/admin/audit?subject=esim.airalo', undefined, a)).body as { items: unknown[] };
    expect(audit.items[0]).toMatchObject({ action: 'flag.flip', actorId: staffOf(db, 'ops-1').staffId, payload: { approvalId: id, approvedOwnProposal: true } });
  });
});

describe('the sign-offs of a flag\'s switch-on checklist (T-2294, TST-ADM-002)', () => {
  const FLAG = 'insurance.coverGenius';
  type Signoff = { gate: string; outcome: string; note: string; by: string; at: string };
  let seq = 0;
  const newKey = () => `gate-attempt-${++seq}`;
  const post = async (token: string | undefined, body: unknown, o: { flag?: string; key?: string; stepUp?: boolean } = {}) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), 'idempotency-key': o.key ?? newKey() };
    return dispatch(app, { method: 'POST', url: `/v1/admin/flags/${o.flag ?? FLAG}/gates`, headers: o.stepUp === false ? headers : await stepUpHeaders(app.services.identity, headers, NOW), rawBody: JSON.stringify(body), now: NOW });
  };
  const signoffs = async (token: string, flag = FLAG): Promise<Signoff[]> =>
    ((await call('GET', '/v1/admin/flags', undefined, token)).body as { items: { key: string; signoffs: Signoff[] }[] }).items.find((f) => f.key === flag)!.signoffs;
  const counts = async () => (await db.query(`select (select count(*)::int from ops.flag_gate_signoff) as signoffs, (select count(*)::int from audit.entry) as entries`)).rows[0];
  const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;
  const MET = { gate: 'security', outcome: 'met', note: 'CI run 4711' };

  it('takes an admin with a fresh step-up alone, and a refused call stores nothing', async () => {
    const before = await counts();
    for (const role of ['ops', 'finance', 'compliance', 'support']) expect([role, (await post(await staffToken(`gate-${role}`, [role]), MET)).status]).toEqual([role, 403]);
    expect((await post(undefined, MET)).status).toBe(401);
    const admin = await staffToken('gate-ada', ['admin']);
    const noStepUp = await post(admin, MET, { stepUp: false });
    expect([noStepUp.status, code(noStepUp)]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect((await post(admin, MET, { key: 'short' })).status).toBe(422);
    expect(await counts()).toEqual(before);
    expect(await signoffs(admin)).toEqual([]);
  });

  it('refuses an unknown flag with 404, and a gate, an outcome or a note outside the rule with 422', async () => {
    const admin = await staffToken('gate-ada', ['admin']);
    const before = await counts();
    expect((await post(admin, MET, { flag: 'not.a.flag' })).status).toBe(404);
    const bad: unknown[] = [
      null,
      { ...MET, gate: 'nope' },
      { ...MET, gate: 7 },
      { ...MET, gate: 'pentest' }, // a gate of money flags alone
      { ...MET, outcome: 'signed' },
      { ...MET, outcome: undefined },
      ...['tests', 'contract7', 'security', 'disclosures', 'runbook'].map((gate) => ({ ...MET, gate, outcome: 'not_applicable' })),
      { ...MET, note: undefined },
      { ...MET, note: '   ' },
      { ...MET, note: 'x'.repeat(501) },
      { ...MET, note: 'nul \u0000 byte' },
    ];
    for (const b of bad) expect([b, (await post(admin, b)).status]).toEqual([b, 422]);
    for (const gate of ['pentest', 'bankDisclosures']) expect((await post(admin, { ...MET, gate, outcome: 'not_applicable' }, { flag: 'wallet.enabled' })).status).toBe(422);
    expect(await counts()).toEqual(before);
  });

  it('stores a sign-off with its audit entry and lists it with the name of the person; the latest row of a gate is its state', async () => {
    const ada = await staffToken('gate-ada', ['admin']);
    const ben = await staffToken('gate-ben', ['admin']);
    const note = '<b>CI</b> run 4711';
    const first = await post(ada, { ...MET, note: ` ${note} ` });
    expect(first.status).toBe(201);
    const name = (await db.query<{ display_name: string }>('select display_name from identity.staff_account where id = $1', [staffOf(db, 'gate-ada').staffId])).rows[0]!.display_name;
    expect(first.body).toEqual({ gate: 'security', outcome: 'met', note, by: name, at: NOW.toISOString() });
    for (const gate of ['staff7', 'pilot14', 'analytics']) expect((await post(ada, { gate, outcome: 'not_applicable', note: 'no use to count' })).status).toBe(201);
    expect(await signoffs(ben)).toEqual(expect.arrayContaining([first.body]));
    expect(await signoffs(ben)).toHaveLength(4);
    expect(await signoffs(ben, 'wallet.enabled')).toEqual([]);

    const withdrawn = await post(ben, { gate: 'security', outcome: 'withdrawn', note: 'the run was of another commit' });
    expect(withdrawn.status).toBe(201);
    const now = await signoffs(ada);
    expect(now).toHaveLength(4);
    expect(now.find((s) => s.gate === 'security')).toEqual(withdrawn.body);
    expect(withdrawn.body).toMatchObject({ outcome: 'withdrawn' });

    const entries = (await call('GET', `/v1/admin/audit?subject=${FLAG}`, undefined, ada)).body as { items: { id: string; action: string; actorId: string; reason: string; payload: unknown }[] };
    expect(entries.items).toHaveLength(5);
    expect(entries.items[0]).toMatchObject({ action: 'flag.gate', actorId: staffOf(db, 'gate-ben').staffId, reason: 'the run was of another commit', payload: { gate: 'security', outcome: 'withdrawn' } });
    expect((await db.query('select signed_by from ops.flag_gate_signoff where audit_id = $1', [entries.items[0]!.id])).rows).toEqual([{ signed_by: staffOf(db, 'gate-ben').staffId }]);
    expect((await call('POST', '/v1/admin/audit/verify', undefined, ada)).body).toMatchObject({ ok: true });
  });

  it('a repeat with the same key adds nothing and answers the first row; another request or person under it is a conflict', async () => {
    const ada = await staffToken('gate-ada', ['admin']);
    const ben = await staffToken('gate-ben', ['admin']);
    const key = newKey();
    const body = { gate: 'runbook', outcome: 'met', note: 'dry run of 1 November' };
    const first = await post(ada, body, { key });
    const later = await post(ben, { ...body, outcome: 'withdrawn' });
    const before = await counts();
    const again = await post(ada, body, { key });
    expect([again.status, again.body]).toEqual([201, first.body]);
    for (const [token, b, flag] of [[ada, { ...body, note: 'other' }, FLAG], [ada, { ...body, gate: 'tests' }, FLAG], [ada, { ...body, outcome: 'withdrawn' }, FLAG], [ada, body, 'wallet.enabled'], [ben, body, FLAG]] as const) {
      const r = await post(token, b, { key, flag });
      expect([r.status, code(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    }
    expect(await counts()).toEqual(before);
    expect((await signoffs(ada)).find((s) => s.gate === 'runbook')).toEqual(later.body);
  });

  it('a change of the flag starts its checklist again, for that flag alone', async () => {
    const ada = await staffToken('gate-ada', ['admin']);
    const ben = await staffToken('gate-ben', ['admin']);
    const flip = async (to: boolean) => {
      const req = (await call('POST', `/v1/admin/flags/${FLAG}/flips`, { to, reason: 'cohort' }, ada)).body as { id: string };
      expect((await call('POST', `/v1/admin/flag-flips/${req.id}/approve`, undefined, ben)).status).toBe(200);
    };
    await post(ada, { ...MET, gate: 'tests' }, { flag: 'wallet.enabled' });
    expect((await signoffs(ada)).length).toBeGreaterThan(0);
    // Every step here has the same clock reading: what counts is decided by the order of the audit chain.
    await flip(true);
    expect(await signoffs(ada)).toEqual([]);
    expect((await signoffs(ada, 'wallet.enabled')).map((s) => s.gate)).toEqual(['tests']);
    await post(ada, MET);
    expect((await signoffs(ada)).map((s) => s.gate)).toEqual(['security']);
    await flip(false);
    expect(await signoffs(ada)).toEqual([]);
  });
});

describe('the switch-on checklist holds a flip through the API (T-2295, TST-ADM-002)', () => {
  const [FLAG, MONEY] = ['notify.whatsapp', 'card.virtual'];
  type Reply = { id: string; code: string; status: unknown; missingGates: string[] };
  let seq = 0;
  const keys = generateKeyPair('ES256');
  /** An app over the same database, with the options given. */
  async function appWith(o: Partial<Parameters<typeof createApp>[0]>) {
    const pair = await keys;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-3', alg: 'ES256', use: 'sig' };
    const own = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW, pii: testPii, ...o });
    return async (sub: string, url: string, body?: unknown) => {
      const token = await staffFor(db, sub, ['admin'], { key: pair.privateKey, now: NOW, kid: 'admin-3' }).then((x) => x.token(NOW));
      const r = await dispatch(own, { method: 'POST', url: `/v1/admin/${url}`, headers: await stepUpHeaders(own.services.identity, { authorization: `Bearer ${token}`, 'idempotency-key': `gate-hold-${++seq}` }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
      return { status: r.status, body: r.body as Reply };
    };
  }
  const on = { to: true, reason: 'launch' };
  const ids = (key: string) => gatesFor(key).map((g) => g.id);
  /** Evaluation flags given to the app: its console routes then read and change the stored ones through a service of their own. */
  const injected = () => ({ flags: new StaticFlags() });

  it.each([['production', () => ({ appEnv: 'prod' as const })], ['an environment that is not stated', () => ({})], ['production with evaluation flags given', () => ({ appEnv: 'prod' as const, ...injected() })], ['one not stated with evaluation flags given', injected]] as const)('in %s a refusal is 422 and names the gates in `missingGates`, at the proposal and at the approval', async (_, options) => {
    const held = await appWith(options());
    const open = await appWith({ appEnv: 'test' });
    for (const key of [FLAG, MONEY]) {
      const proposed = await held('hold-ada', `flags/${key}/flips`, on);
      expect([proposed.status, proposed.body.code, proposed.body.missingGates]).toEqual([422, 'VALIDATION_FAILED', ids(key)]);
      const { id } = (await open('hold-ada', `flags/${key}/flips`, on)).body;
      const approved = await held('hold-ben', `flag-flips/${id}/approve`);
      expect([approved.status, approved.body.code, approved.body.missingGates]).toEqual([422, 'VALIDATION_FAILED', ids(key)]);
    }
    expect(ids(MONEY)).toEqual([...ids(FLAG), 'pentest', 'bankDisclosures']);
  });

  it('`test` is taken as stated, also with evaluation flags given: the proposal is made with nothing signed', async () => {
    for (const o of [{}, injected()]) expect((await (await appWith({ appEnv: 'test', ...o }))('hold-ada', `flags/${FLAG}/flips`, on)).status).toBe(201);
  });

  it('in production two admins sign every gate and then switch the flag on', async () => {
    const held = await appWith({ appEnv: 'prod' });
    const key = 'compliance.riskTierChange';
    const all = ids(key);
    for (const [i, gate] of all.entries()) {
      expect((await held('hold-ada', `flags/${key}/flips`, on)).body.missingGates).toEqual(all.slice(i));
      expect((await held(i % 2 ? 'hold-ada' : 'hold-ben', `flags/${key}/gates`, { gate, outcome: 'met', note: 'CI run 4711' })).status).toBe(201);
    }
    const proposed = await held('hold-ada', `flags/${key}/flips`, on);
    expect(proposed.status).toBe(201);
    expect((await held('hold-ada', `flag-flips/${proposed.body.id}/approve`)).status).toBeGreaterThanOrEqual(400);
    const done = await held('hold-ben', `flag-flips/${proposed.body.id}/approve`);
    expect([done.status, done.body.status]).toEqual([200, 'approved']);
  });
});
