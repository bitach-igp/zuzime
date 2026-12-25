// TST-WAL-005, TST-ADM-001, TST-AUTH-005 (T-1350): the closure sweep finishes what a closure left owed. Each test builds a fresh database, so the
// sweep sees only its own members. The injected clock moves; the database's never does.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { SocialTokenRevoker } from '../auth/social.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CLOSED_AUDIT_MARKER, CLOSED_ERASE_MARKER, CLOSED_GRANTS_MARKER, CLOSED_MARKER, CLOSED_REVOKE_MARKER } from './closure-audit.ts';
import { BACKFILL_SUBJECT, CLOSED_BACKFILL_MARKER, mendClosures, type MendCursor, type MendDeps } from './closure-mend.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const SESSIONS = 'account_closed_sessions';
const STAFF = 'account_closed_staff';
const KINDS = [CLOSED_MARKER, SESSIONS, STAFF, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER, CLOSED_REVOKE_MARKER, CLOSED_ERASE_MARKER] as const;
/** A run's report with the given counts and every other count zero. */
const report = (counts: Record<string, number> = {}) => ({ marked: 0, sessionsEnded: 0, staffEnded: 0, audited: 0, grantsEnded: 0, revoked: 0, erased: 0, errors: 0, ...counts });

let db: TestDatabase;
let app: App;
let seq = 0;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const build = (flags: Record<string, boolean>, host: SimulatorHost): App =>
  createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii) });

beforeEach(async () => {
  db = await createTestDatabase();
  signing = signing ?? (await generateSigningKey());
  app = build({ 'wallet.enabled': true, 'phase1.accountErasure': true }, new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock));
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
});

type Member = { partyId: string; access: string; stepUp: string };
async function member(): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone: `+1212555${String(7000 + seq++)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp };
}
const closeReq = (m: Member) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
const markers = async (partyId: string) => {
  const out: string[] = [];
  for (const k of KINDS) if ((await getMarker(db, k, partyId)) !== undefined) out.push(k);
  return out;
};
const rows = async (partyId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [partyId])).rows[0]!.n;
const payloadOf = async (partyId: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from audit.entry where action = 'account.closed' and subject = $1`, [partyId])).rows[0]!.payload;
const realRevoker = () => new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => app.services.closure as never });
const deps = (over: Partial<MendDeps> = {}): MendDeps => ({ db, audit: app.services.audit, identity: app.services.identity, tokens: app.services.tokens, approvals: app.services.approvals, revoker: { revokeForClosure: async () => undefined }, erasure: app.services.erasure, flags: app.services.flags, ...over });
const markBackfilled = () => putMarker(db, { kind: CLOSED_BACKFILL_MARKER, subjectId: BACKFILL_SUBJECT, value: NOW.toISOString() });
/** A closure as the old code left it: closed, no markers; with or without its audit row. */
async function oldClosure(withRow: boolean): Promise<string> {
  const m = await member();
  if (withRow) await app.services.audit.record({ actorId: m.partyId, actorRole: 'member', action: 'account.closed', subject: m.partyId, reason: 'member closed the account (REQ-WAL-005)', payload: { refunds: [] } }, NOW);
  await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
  return m.partyId;
}
/** Fails the next `account.closed` audit write, once. */
function failAuditOnce(): void {
  const original = app.services.audit.record.bind(app.services.audit);
  let failed = false;
  vi.spyOn(app.services.audit, 'record').mockImplementation(async (input, now, d) => {
    if (input.action === 'account.closed' && !failed) {
      failed = true;
      throw new Error('audit unavailable');
    }
    return original(input, now, d);
  });
}

describe('TST-WAL-005, TST-ADM-001: the sweep finishes a closure whose audit write failed', () => {
  it('after 6 minutes one run writes one recovered account.closed row, revokes once and erases; a second run does nothing; the chain verifies', async () => {
    await markBackfilled();
    const m = await member();
    failAuditOnce();
    expect((await closeReq(m)).status).toBeGreaterThanOrEqual(500);
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, SESSIONS, STAFF]);
    vi.restoreAllMocks();
    const revoke = vi.fn(async () => undefined);
    const d = deps({ revoker: { revokeForClosure: revoke } });
    expect(await mendClosures(d, later(6), 50)).toEqual(report({ audited: 1, grantsEnded: 1, revoked: 1, erased: 1 }));
    expect(await rows(m.partyId)).toBe(1);
    expect(await payloadOf(m.partyId)).toMatchObject({ recovered: true });
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await mendClosures(d, later(7), 50)).toEqual(report());
    expect(await rows(m.partyId)).toBe(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('with the injected clock only 4 minutes on, the run takes nothing; the age is the marker value, not created_at', async () => {
    await markBackfilled();
    const m = await member();
    failAuditOnce();
    await closeReq(m);
    vi.restoreAllMocks();
    expect(await mendClosures(deps(), later(4), 50)).toEqual(report());
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, SESSIONS, STAFF]);
    // exactly 5 minutes is not "more than 5 minutes"
    expect((await mendClosures(deps(), later(5), 50)).audited).toBe(0);
    expect((await mendClosures(deps(), later(5.01), 50)).audited).toBe(1);
  });

  it('a revoke that failed after the audit row was written: the run revokes and marks it and writes no second row', async () => {
    await markBackfilled();
    const m = await member();
    vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure').mockRejectedValueOnce(new Error('connection lost'));
    expect((await closeReq(m)).status).toBeGreaterThanOrEqual(500);
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, SESSIONS, STAFF, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER]);
    const revoke = vi.fn(async () => undefined);
    expect(await mendClosures(deps({ revoker: { revokeForClosure: revoke } }), later(6), 50)).toEqual(report({ revoked: 1, erased: 1 }));
    expect(await rows(m.partyId)).toBe(1);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('the real revoker path is the one T-1346 uses (an Apple-linked member is revoked through the sweep too)', async () => {
    await markBackfilled();
    const m = await member();
    failAuditOnce();
    await closeReq(m);
    vi.restoreAllMocks();
    const spy = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure').mockResolvedValue(undefined);
    await mendClosures(deps({ revoker: realRevoker() }), later(6), 50);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toBe(m.partyId);
  });
});

describe('TST-AGT-008: the sweep ends a closed member\'s grants (T-1865)', () => {
  const CLIENT = 'https://assistant.example/oauth/client.json';
  const grant = async (partyId: string) => {
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now()) on conflict do nothing`, [CLIENT]);
    await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', $5)`, [uuidv7(), CLIENT, partyId, ['balances:read'], NOW]);
  };
  const statuses = async (partyId: string) => (await db.query<{ status: string }>('select status from agent.grant where party_id = $1', [partyId])).rows.map((r) => r.status);

  it('a grants step that fails leaves the audit marker and no grants marker, and a later run finishes it once', async () => {
    await markBackfilled();
    const m = await member();
    await grant(m.partyId);
    let armed = true;
    const flaky: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) => db.transaction((tx) => fn({ query: (t, p) => (armed && /update agent\.grant/.test(t) ? Promise.reject(new Error('connection lost')) : tx.query(t, p)) })),
    };
    failAuditOnce();
    await closeReq(m);
    vi.restoreAllMocks();
    expect(await mendClosures(deps({ db: flaky }), later(6), 50)).toEqual(report({ audited: 1, errors: 1 }));
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, SESSIONS, STAFF, CLOSED_AUDIT_MARKER]);
    expect(await statuses(m.partyId)).toEqual(['active']);
    armed = false;
    expect(await mendClosures(deps({ db: flaky }), later(7), 50)).toEqual(report({ grantsEnded: 1, revoked: 1, erased: 1 }));
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(await statuses(m.partyId)).toEqual(['revoked']);
  });

  it('a member closed with every other marker present is picked up once and never selected again', async () => {
    await markBackfilled();
    const m = await member();
    await grant(m.partyId);
    for (const kind of [CLOSED_MARKER, SESSIONS, STAFF, CLOSED_AUDIT_MARKER, CLOSED_REVOKE_MARKER, CLOSED_ERASE_MARKER]) await putMarker(db, { kind, subjectId: m.partyId, value: NOW.toISOString() });
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    const cursor: MendCursor = { after: undefined };
    expect(await mendClosures(deps(), later(6), 1, cursor)).toEqual(report({ grantsEnded: 1 }));
    expect(await statuses(m.partyId)).toEqual(['revoked']);
    cursor.after = undefined;
    expect(await mendClosures(deps(), later(7), 1, cursor)).toEqual(report());
    expect(cursor.after).toBeUndefined();
  });
});

describe('TST-AUTH-005: the erasure flag is decided per party', () => {
  it('flag off: audit and revoke are marked, nobody is erased, no error; flag on: the next lap erases and marks', async () => {
    await markBackfilled();
    const m = await member();
    failAuditOnce();
    await closeReq(m);
    vi.restoreAllMocks();
    const off = new StaticFlags(undefined, { 'wallet.enabled': true });
    expect(await mendClosures(deps({ flags: off }), later(6), 50)).toEqual(report({ audited: 1, grantsEnded: 1, revoked: 1 }));
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, SESSIONS, STAFF, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER, CLOSED_REVOKE_MARKER]);
    expect(await mendClosures(deps({ flags: off }), later(7), 50)).toEqual(report());
    expect(await mendClosures(deps(), later(8), 50)).toEqual(report({ erased: 1 }));
    expect(await markers(m.partyId)).toEqual([...KINDS]);
  });

  it('on for anyone but off for one party: that party is skipped with no error and does not hold back the others', async () => {
    await markBackfilled();
    const a = await member();
    const b = await member();
    for (const m of [a, b]) {
      await putMarker(db, { kind: CLOSED_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: SESSIONS, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: STAFF, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: CLOSED_AUDIT_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: CLOSED_GRANTS_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: CLOSED_REVOKE_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    }
    const [skipped, erased] = [a.partyId, b.partyId].sort().map((id) => id);
    const perParty: FeatureFlags = { isOn: (_k, ctx) => (ctx?.partyId === undefined ? true : ctx.partyId !== skipped), keys: () => [] };
    const cursor: MendCursor = { after: undefined };
    const d = deps({ flags: perParty });
    // limit 1: the first run meets the skipped party, passes it by the cursor, and the second run reaches the other member
    expect(await mendClosures(d, later(6), 1, cursor)).toEqual(report());
    expect(cursor.after).toBe(skipped);
    expect(await mendClosures(d, later(6), 1, cursor)).toEqual(report({ erased: 1 }));
    expect(await markers(skipped!)).not.toContain(CLOSED_ERASE_MARKER);
    expect(await markers(erased!)).toContain(CLOSED_ERASE_MARKER);
  });
});

describe('the backfill marks closures made before T-1346', () => {
  it('three closed users with no markers (two with an account.closed row), limit 2: 2 then 1 and the backfill marker; the rows are not doubled; a third run reads no user page', async () => {
    const withRow = [await oldClosure(true), await oldClosure(true)];
    const without = await oldClosure(false);
    const seen: string[] = [];
    const spyDb: Database = { query: (t, p) => (seen.push(t), db.query(t, p)), transaction: (fn) => db.transaction(fn) };
    const d = deps({ db: spyDb });
    expect(await mendClosures(d, NOW, 2)).toEqual(report({ marked: 2 }));
    expect(await getMarker(db, CLOSED_BACKFILL_MARKER, BACKFILL_SUBJECT)).toBeUndefined();
    expect(await mendClosures(d, NOW, 2)).toEqual(report({ marked: 1 }));
    expect(await getMarker(db, CLOSED_BACKFILL_MARKER, BACKFILL_SUBJECT)).toBe(NOW.toISOString());
    for (const id of [...withRow, without]) expect(await getMarker(db, CLOSED_MARKER, id)).toBe(NOW.toISOString());
    for (const id of withRow) expect(await getMarker(db, CLOSED_AUDIT_MARKER, id)).toBeDefined();
    expect(await getMarker(db, CLOSED_AUDIT_MARKER, without)).toBeUndefined();
    seen.length = 0;
    expect(await mendClosures(d, later(6), 50)).toEqual(report({ sessionsEnded: 3, staffEnded: 3, audited: 1, grantsEnded: 3, revoked: 3, erased: 3 }));
    expect(seen.some((t) => /identity\.user_account/.test(t))).toBe(false);
    for (const id of withRow) {
      expect(await rows(id)).toBe(1);
      expect(await payloadOf(id)).toEqual({ refunds: [] });
    }
    expect(await rows(without)).toBe(1);
    expect(await payloadOf(without)).toEqual({ refunds: [], recovered: true });
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('atomic: a page whose account_closed insert throws (after the audited inserts ran) leaves nothing; the next run marks the page whole', async () => {
    const ids = [await oldClosure(true), await oldClosure(true)];
    let armed = true;
    const flaky: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) => db.transaction((tx) => fn({ query: async (t, p) => { if (armed && /insert into ops\.workflow_marker/.test(t) && p?.[0] === CLOSED_MARKER) throw new Error('disk full'); return tx.query(t, p); } })),
    };
    await expect(mendClosures(deps({ db: flaky }), NOW, 50)).rejects.toThrow('disk full');
    for (const id of ids) expect(await markers(id)).toEqual([]);
    expect(await getMarker(db, CLOSED_BACKFILL_MARKER, BACKFILL_SUBJECT)).toBeUndefined();
    armed = false;
    expect(await mendClosures(deps({ db: flaky }), NOW, 50)).toMatchObject({ marked: 2, errors: 0 });
    for (const id of ids) expect(await markers(id)).toEqual([CLOSED_MARKER, CLOSED_AUDIT_MARKER]);
    await mendClosures(deps(), later(6), 50);
    for (const id of ids) expect(await rows(id)).toBe(1);
  });
});

describe('no stall, and the age cast', () => {
  it('limit 2, two members whose revoke always throws and a third owed a step: the third is mended within two runs; the failing two count once per lap', async () => {
    await markBackfilled();
    const ms = [await member(), await member(), await member()];
    for (const m of ms) {
      await putMarker(db, { kind: CLOSED_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await putMarker(db, { kind: CLOSED_AUDIT_MARKER, subjectId: m.partyId, value: NOW.toISOString() });
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    }
    const [f1, f2, ok] = ms.map((m) => m.partyId).sort() as [string, string, string];
    const revoke = vi.fn(async (id: string) => {
      if (id === f1 || id === f2) throw new Error('apple down');
    });
    const d = deps({ revoker: { revokeForClosure: revoke } });
    const cursor: MendCursor = { after: undefined };
    expect(await mendClosures(d, later(6), 2, cursor)).toMatchObject({ errors: 2 });
    expect(cursor.after).toBe(f2);
    expect(await mendClosures(d, later(6), 2, cursor)).toMatchObject({ revoked: 1, erased: 1, errors: 0 });
    expect(await markers(ok)).toContain(CLOSED_REVOKE_MARKER);
    expect(cursor.after).toBeUndefined();
    expect(await mendClosures(d, later(6), 2, cursor)).toMatchObject({ errors: 2 });
  });

  it('a marker whose value is not a time is never taken and counted; another kind with such a value is never cast', async () => {
    await markBackfilled();
    const m = await member();
    await putMarker(db, { kind: CLOSED_MARKER, subjectId: m.partyId, value: 'not-a-time' });
    await putMarker(db, { kind: 'credit_outcome', subjectId: uuidv7(), value: 'not-a-time' });
    expect(await mendClosures(deps(), later(60), 50)).toEqual(report({ errors: 1 }));
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER]);
  });
});

describe('TST-WAL-005, TST-INS-020: the sweep ends the sessions and the staff membership of a closed account (T-2121)', () => {
  const institution = async (): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [id]);
    return id;
  };
  /** A member who is finance staff, with the token role to match. */
  async function staffer(): Promise<Member> {
    const m = await member();
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [m.partyId, await institution()]);
    await app.services.identity.setUserRoles(m.partyId, ['member', 'org_finance']);
    return m;
  }
  const active = async (partyId: string) => (await db.query<{ active: boolean }>('select active from org.staff where party_id = $1', [partyId])).rows[0]!.active;
  const removals = async (partyId: string) => (await db.query(`select 1 from audit.entry where subject = $1 and action = 'institution.staff.remove'`, [partyId])).rows.length;
  const live = async (partyId: string) => (await app.services.identity.listSessions(partyId)).filter((s) => !s.revokedAt).length;
  const roles = async (partyId: string) => (await app.services.identity.findUser(partyId))!.roles;

  it.each([
    ['before the sessions end', () => vi.spyOn(app.services.tokens, 'revokeAll').mockRejectedValueOnce(new Error('connection lost')), [CLOSED_MARKER], { sessionsEnded: 1, staffEnded: 1 }],
    ['after the sessions, before the staff row ends', () => vi.spyOn(app.services.approvals, 'expire').mockRejectedValueOnce(new Error('connection lost')), [CLOSED_MARKER, SESSIONS], { staffEnded: 1 }],
    ['after the staff row, before the token role follows', () => vi.spyOn(app.services.identity, 'setUserRoles').mockRejectedValueOnce(new Error('connection lost')), [CLOSED_MARKER, SESSIONS], { staffEnded: 1 }],
    ['after both, at the audit row', () => failAuditOnce(), [CLOSED_MARKER, SESSIONS, STAFF], {}],
  ] as const)('a closure that stops %s is finished by the sweep, once', async (_at, stop, left, owed) => {
    await markBackfilled();
    const m = await staffer();
    // An open grant, so that ending the staff row has a grant to expire.
    const inst = (await db.query<{ institution_id: string }>('select institution_id from org.staff where party_id = $1', [m.partyId])).rows[0]!.institution_id;
    await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${inst}:${m.partyId}:admin:t2121`, scope: `institution:${inst}`, requestedBy: { partyId: uuidv7(NOW), role: 'org_admin' }, payload: { institutionId: inst, partyId: m.partyId, role: 'admin', reason: 'r' } }, NOW);
    stop();
    expect((await closeReq(m)).status).toBeGreaterThanOrEqual(500);
    expect(await markers(m.partyId)).toEqual([...left]);
    vi.restoreAllMocks();
    expect(await mendClosures(deps(), later(6), 50)).toMatchObject({ sessionsEnded: 0, staffEnded: 0, ...owed, errors: 0 });
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect([await active(m.partyId), await removals(m.partyId), await live(m.partyId), await roles(m.partyId)]).toEqual([false, 1, 0, ['member']]);
    expect(await mendClosures(deps(), later(7), 50)).toEqual(report());
    expect(await removals(m.partyId)).toBe(1);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it.each([
    ['both steps', [], { sessionsEnded: 1, staffEnded: 1 }],
    ['the sessions step alone', [STAFF], { sessionsEnded: 1 }],
    ['the staff step alone', [SESSIONS], { staffEnded: 1 }],
  ] as const)('an account closed earlier that owes %s is picked up, with every other marker present; a second run changes nothing', async (_owes, has, ended) => {
    await markBackfilled();
    const m = await staffer();
    for (const kind of [CLOSED_MARKER, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER, CLOSED_REVOKE_MARKER, CLOSED_ERASE_MARKER, ...has]) await putMarker(db, { kind, subjectId: m.partyId, value: '2026-01-05T00:00:00.000Z' });
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    expect([await active(m.partyId), await live(m.partyId) > 0]).toEqual([true, true]);
    expect(await mendClosures(deps(), later(6), 50)).toEqual(report(ended));
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    if (!('sessionsEnded' in ended)) return;
    expect((await app.services.identity.listSessions(m.partyId)).map((x) => x.revokedReason)).toContain('account_closed');
    await expect(app.services.tokens.verifyAccess(m.access)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await live(m.partyId)).toBe(0);
    if ('staffEnded' in ended) expect([await active(m.partyId), await removals(m.partyId), await roles(m.partyId)]).toEqual([false, 1, ['member']]);
    expect(await mendClosures(deps(), later(7), 50)).toEqual(report());
  });
});
