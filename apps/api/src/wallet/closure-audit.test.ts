// TST-WAL-005, TST-ADM-001 (T-1346): each step a closure owes after its commit is recorded once. The closure writes an `account_closed` marker
// in its locked transaction; the `account.closed` row is written under `account_closed_audited` in the audit's own transaction; the Apple revoke
// and the erasure write their own markers when they return. A crash after the commit leaves exactly the missing markers, and a retry writes them.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { SocialTokenRevoker } from '../auth/social.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CLOSED_AUDIT_MARKER, CLOSED_ERASE_MARKER, CLOSED_GRANTS_MARKER, CLOSED_MARKER, CLOSED_REVOKE_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, recordClosedOnce } from './closure-audit.ts';
import { runLoad } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { Bank, Recorder } from './test-closure-recorder.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const PROVIDER = 'simulator';
const HOME = 'h:chap1';
const KINDS = [CLOSED_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER, CLOSED_REVOKE_MARKER, CLOSED_ERASE_MARKER] as const;

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App; // erasure flag on
let appOff: App; // erasure flag off
let recorded: App;
let rec: Recorder;
let institutionId: string;
let seq = 0;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

function build(flags: Record<string, boolean>, extra: object = {}): App {
  return createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii), ...extra });
}

async function register(a: App, phone: string): Promise<{ partyId: string; access: string; stepUp: string }> {
  const s = a.services;
  const started = await s.otp.start({ phone, locale: 'en' });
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
type Member = Awaited<ReturnType<typeof register>>;
const member = (a: App = app) => register(a, `+1212555${String(6000 + seq++)}`);
const closeReq = (a: App, m: Member) => dispatch(a, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });

const markers = async (partyId: string) => {
  const out: string[] = [];
  for (const k of KINDS) if ((await getMarker(db, k, partyId)) !== undefined) out.push(k);
  return out;
};
const rows = async (partyId: string) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [partyId])).rows[0]!.n;
const status = async (partyId: string) => (await db.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1`, [partyId])).rows[0]!.status;

/** One enrolment whose per-diem account is CLOSED at the simulated bank, so the gate's `account` read is the last thing before the transaction. */
async function perDiem(m: Member): Promise<void> {
  const enrolmentId = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, institutionId, m.partyId]);
  seq += 1;
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: HOME, owner: { firstName: 'Noa', lastName: 'Example', email: `aud${seq}@example.test`, mobile: `+97250128${String(1000 + seq)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  bank.setStatus(opened.accountRef, 'closed');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
}

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = build({ 'wallet.enabled': true, 'phase1.accountErasure': true });
  appOff = build({ 'wallet.enabled': true });
  rec = new Recorder(db);
  recorded = build({ 'wallet.enabled': true, 'phase1.accountErasure': true }, { db: rec.db, identity: new PostgresIdentityRepository(rec.db, pii) });
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  vi.restoreAllMocks();
  rec.reset();
});

describe('TST-WAL-005, TST-ADM-001: every closure step is recorded once', () => {
  it('a normal closure (erasure on) writes one account.closed row and the seven markers; a second close() on the service writes nothing more', async () => {
    const m = await member();
    const revoke = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure');
    expect((await closeReq(app, m)).body).toMatchObject({ state: 'closed' });
    expect(await rows(m.partyId)).toBe(1);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(revoke).toHaveBeenCalledTimes(1);
    await expect(app.services.closure.close(m.partyId, NOW)).resolves.toMatchObject({ state: 'closed' });
    expect(await rows(m.partyId)).toBe(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('with the erasure flag off: six markers and no account_closed_erased; once the flag is on, close() erases and writes it', async () => {
    const m = await member(appOff);
    expect((await closeReq(appOff, m)).body).toMatchObject({ state: 'closed' });
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER, CLOSED_REVOKE_MARKER]);
    await app.services.closure.close(m.partyId, NOW);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(await rows(m.partyId)).toBe(1);
  });

  it('the audit write fails once after the commit: closed, only account_closed, no revoke; close() on the service then writes one row and the other markers', async () => {
    const m = await member();
    const revoke = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure');
    const original = app.services.audit.record.bind(app.services.audit);
    let failed = false;
    vi.spyOn(app.services.audit, 'record').mockImplementation(async (input, now, d) => {
      if (input.action === 'account.closed' && !failed) {
        failed = true;
        throw new Error('audit unavailable');
      }
      return original(input, now, d);
    });
    expect((await closeReq(app, m)).status).toBeGreaterThanOrEqual(500);
    expect(await status(m.partyId)).toBe('closed');
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER]);
    expect(await rows(m.partyId)).toBe(0);
    expect(revoke).toHaveBeenCalledTimes(0);
    await app.services.closure.close(m.partyId, NOW);
    expect(await rows(m.partyId)).toBe(1);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('the revoke throws once: audited but not revoked; the next call revokes and writes the marker', async () => {
    const m = await member();
    vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure').mockRejectedValueOnce(new Error('connection lost'));
    expect((await closeReq(app, m)).status).toBeGreaterThanOrEqual(500);
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, CLOSED_AUDIT_MARKER, CLOSED_GRANTS_MARKER]);
    await app.services.closure.close(m.partyId, NOW);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(await rows(m.partyId)).toBe(1);
  });

  it('the grants step fails once after the commit: the audit marker and no grants marker, no revoke; the next call writes the rest (T-1865)', async () => {
    const m = await member();
    const revoke = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure');
    const original = db.transaction.bind(db);
    let failed = false;
    vi.spyOn(db, 'transaction').mockImplementation(((fn) =>
      original((tx) =>
        fn({
          query: async <R,>(text: string, params?: readonly unknown[]) => {
            if (/update agent\.grant/.test(text) && !failed) {
              failed = true;
              throw new Error('connection lost');
            }
            return tx.query<R>(text, params);
          },
        }),
      )) as typeof db.transaction);
    expect((await closeReq(app, m)).status).toBeGreaterThanOrEqual(500);
    expect(await markers(m.partyId)).toEqual([CLOSED_MARKER, CLOSED_SESSIONS_MARKER, CLOSED_STAFF_MARKER, CLOSED_AUDIT_MARKER]);
    expect(revoke).toHaveBeenCalledTimes(0);
    await app.services.closure.close(m.partyId, NOW);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
    expect(await rows(m.partyId)).toBe(1);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('recordClosedOnce twice for one member: one row, the second returns false', async () => {
    const m = await member();
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    const a = { partyId: m.partyId, refunds: [] as string[], recovered: false };
    expect(await recordClosedOnce(db, app.services.audit, a, NOW)).toBe(true);
    expect(await recordClosedOnce(db, app.services.audit, a, NOW)).toBe(false);
    expect(await rows(m.partyId)).toBe(1);
    const payload = (await db.query<{ payload: Record<string, unknown> }>(`select payload from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.payload;
    expect(payload).toEqual({ refunds: [] });
  });

  it('a recovered row says so in its payload', async () => {
    const m = await member();
    expect(await recordClosedOnce(db, app.services.audit, { partyId: m.partyId, refunds: ['t1'], recovered: true }, NOW)).toBe(true);
    const payload = (await db.query<{ payload: Record<string, unknown> }>(`select payload from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.payload;
    expect(payload).toEqual({ refunds: ['t1'], recovered: true });
  });

  it('a failing audit write inside recordClosedOnce leaves no audited marker (both stand or neither)', async () => {
    const m = await member();
    vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(recordClosedOnce(db, app.services.audit, { partyId: m.partyId, refunds: [], recovered: false }, NOW)).rejects.toThrow('audit unavailable');
    expect(await getMarker(db, CLOSED_AUDIT_MARKER, m.partyId)).toBeUndefined();
    expect(await recordClosedOnce(db, app.services.audit, { partyId: m.partyId, refunds: [], recovered: false }, NOW)).toBe(true);
  });

  it('an old closure with an account.closed row and NO account_closed marker: close() writes no row and no marker, and still ends the grants and runs the revoke', async () => {
    const m = await member();
    await app.services.audit.record({ actorId: m.partyId, actorRole: 'member', action: 'account.closed', subject: m.partyId, reason: 'member closed the account (REQ-WAL-005)', payload: { refunds: [] } }, NOW);
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
    const client = 'https://assistant.example/oauth/client.json';
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Assistant', '{}', now()) on conflict do nothing`, [client]);
    await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, $4, 'active', $5)`, [uuidv7(), client, m.partyId, ['balances:read'], NOW]);
    const revoke = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure');
    await expect(app.services.closure.close(m.partyId, NOW)).resolves.toMatchObject({ state: 'closed' });
    expect((await db.query('select status from agent.grant where party_id = $1', [m.partyId])).rows).toEqual([{ status: 'revoked' }]);
    expect(await rows(m.partyId)).toBe(1);
    expect(await markers(m.partyId)).toEqual([]);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});

describe('TST-WAL-012: the account_closed marker lives and dies with the closure transaction', () => {
  it('a rolled-back closure (a load settled between the read and the lock) leaves no account_closed marker', async () => {
    const m = await member();
    await perDiem(m);
    bank.armOnRead(2, async () => void (await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(1_500n, 'USD'), paymentMethodId: 'pm_ok' }, `load-${m.partyId}`, NOW)));
    expect((await closeReq(app, m)).body).toMatchObject({ state: 'open' });
    expect(await status(m.partyId)).toBe('active');
    expect(await markers(m.partyId)).toEqual([]);
  });

  it('the marker insert runs on the closure transaction after the for update and before the status update; no audit.entry insert runs on that client', async () => {
    const m = await member();
    await perDiem(m);
    rec.reset();
    expect(await recorded.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    const id = rec.closureTx();
    expect(id).toBeDefined();
    const mine = rec.events.filter((e) => e.tx === id).map((e) => e.sql);
    const forUpdate = mine.findIndex((s) => /identity\.user_account[\s\S]*for update/i.test(s));
    const marker = mine.findIndex((s) => /insert into ops\.workflow_marker/.test(s));
    const update = mine.findIndex((s) => /update identity\.user_account set status = 'closed'/.test(s));
    expect(forUpdate).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(forUpdate);
    expect(update).toBeGreaterThan(marker);
    expect(mine.some((s) => /audit\.entry/.test(s))).toBe(false);
    expect(await markers(m.partyId)).toEqual([...KINDS]);
  });
});
