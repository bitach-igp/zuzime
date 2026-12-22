// T-1912 (TST-ADM-007, REQ-ADM-007, REQ-AUTH-006): the risk level operations through dispatch(app) on PGlite with the real
// migrations. Read and list are for the roles that read the compliance alerts; every write is compliance with a staff step-up.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, type TestStaff } from '../test-staff.ts';
import { signedUp } from '../test-accounts.ts';

const START = new Date('2026-12-15T09:00:00Z');
const DAY = 86_400_000;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

let db: TestDatabase;
let app: App;
let offApp: App;
let clock: AdvanceableClock;
let key: CryptoKey;
let alice: TestStaff;
let bruno: TestStaff;
const others: Record<'support' | 'finance' | 'admin', TestStaff> = {} as never;
let seq = 0;

interface Reply { status: number; body: Record<string, unknown> }
interface Opts { body?: unknown; stepUp?: string | false; key?: string; app?: App; token?: string }
/** One call as `who`, with a fresh step-up of their session unless the test says otherwise. */
async function call(who: TestStaff | undefined, method: 'GET' | 'POST', url: string, o: Opts = {}): Promise<Reply> {
  const at = clock.now();
  const token = o.token ?? (who ? await who.token(at) : undefined);
  const stepUp = o.stepUp ?? (who && method === 'POST' ? await who.stepUp((o.app ?? app).services.identity, at) : false);
  const r = await dispatch(o.app ?? app, {
    method,
    url: `/v1${url}`,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(stepUp !== false ? { 'x-step-up': stepUp } : {}), 'idempotency-key': o.key ?? `idem-${++seq}-${uuidv7(START)}` },
    rawBody: method === 'GET' ? '' : JSON.stringify(o.body ?? {}),
    now: at,
  });
  return { status: r.status, body: (r.body ?? {}) as Record<string, unknown> };
}
const tierUrl = (m: string) => `/admin/customers/${m}/risk-tier`;
const read = (who: TestStaff, m: string) => call(who, 'GET', tierUrl(m));
const list = async (who: TestStaff = alice) => (await call(who, 'GET', '/admin/risk-tiers')).body as { items: Record<string, unknown>[] };
const propose = (who: TestStaff, m: string, tier = 'standard', reason = 'verified in person', o: Opts = {}) => call(who, 'POST', tierUrl(m), { body: { tier, reason }, ...o });
const approve = (who: TestStaff, id: unknown, o: Opts = {}) => call(who, 'POST', `/admin/risk-tiers/${String(id)}/approve`, o);
const reject = (who: TestStaff, id: unknown, reason: unknown = 'not enough to go on', o: Opts = {}) => call(who, 'POST', `/admin/risk-tiers/${String(id)}/reject`, { body: { reason }, ...o });

async function member(kyc: 'none' | 'T1' | 'T2' = 'T2'): Promise<string> {
  const id = await signedUp(app.services.identity, uuidv7(START));
  if (kyc !== 'none') await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at) values ($1, $2, $3, 'IL', 'simulator', 'approved', $4, $4)`, [`k-${uuidv7()}`, id, kyc, START]);
  return id;
}
const alert = (partyId: string) => db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'velocity', $2, 'high', 'open', $3, $4)`, [uuidv7(), `t1912-${uuidv7()}`, JSON.stringify({ partyId, summary: 'x' }), START]);
const limit = async (m: string) => (await app.services.p2pLimits.check(m, money(1n, 'ILS'), clock.now())).risk.limit;

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock(START.toISOString()) as AdvanceableClock;
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const options = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], staffAuth: new AuthSimulator(clock), pii, identity: new PostgresIdentityRepository(db, pii), clock: () => clock.now() };
  app = createApp({ ...options, flags: new StaticFlags(undefined, { 'compliance.riskTierChange': true }) });
  offApp = createApp({ ...options, flags: new StaticFlags() });
  const staff = (label: string, roles: string[]) => staffFor(db, label, roles, { key, now: START });
  // alice also holds admin: the decision is taken in her compliance role.
  alice = await staff('alice', ['admin', 'compliance']);
  bruno = await staff('bruno', ['compliance']);
  for (const role of ['support', 'finance', 'admin'] as const) others[role] = await staff(role, [role]);
}, 60_000);
afterAll(async () => db.close());

/** Staff sessions idle out after 30 minutes, so a test that moves the clock signs everyone in again. */
async function advance(ms: number) {
  clock.advance(ms);
  for (const s of [alice, bruno, ...Object.values(others)]) await s.signIn(clock.now());
}

describe('risk level operations (T-1912, TST-ADM-007)', () => {
  it('a proposal by one compliance person and an approval by another change the tier and the monthly limit', async () => {
    const m = await member('T1');
    const before = await read(alice, m);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      tier: 'new',
      limits: {
        new: { ILS: expect.objectContaining({ currency: 'ILS' }), USD: expect.objectContaining({ currency: 'USD' }) },
        standard: { ILS: { minor: '500000', currency: 'ILS' }, USD: { minor: '150000', currency: 'USD' } },
        trusted: { ILS: expect.objectContaining({ currency: 'ILS' }), USD: expect.objectContaining({ currency: 'USD' }) },
      },
      raiseBlockedBy: [],
    });
    expect(await limit(m)).not.toEqual(money(500_000n, 'ILS'));

    const p = await propose(alice, m);
    expect(p.status).toBe(201);
    expect(p.body).toEqual({ id: p.body['id'], partyId: m, from: 'new', to: 'standard', reason: 'verified in person', proposedBy: alice.staffId, status: 'awaiting_second_approval', expiresAt: new Date(clock.now().getTime() + 7 * DAY).toISOString() });
    expect((await read(bruno, m)).body['open']).toEqual(p.body);
    expect((await approve(alice, p.body['id'])).body).toMatchObject({ code: 'FORBIDDEN' });

    const done = await approve(bruno, p.body['id']);
    expect(done).toMatchObject({ status: 200, body: { id: p.body['id'], status: 'approved', to: 'standard' } });
    expect(await limit(m)).toEqual(money(500_000n, 'ILS'));
    const after = await read(others.finance, m);
    expect(after.body).toMatchObject({ tier: 'standard', setBy: bruno.staffId, reason: 'verified in person', setAt: clock.now().toISOString() });
    expect(after.body).not.toHaveProperty('open');
    for (const r of [await approve(bruno, p.body['id']), await reject(bruno, p.body['id'])]) {
      expect([r.status, r.body['code']]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
      expect(r.body).not.toHaveProperty('blockedBy');
    }
    expect((await read(alice, m)).body).toMatchObject({ tier: 'standard', setBy: bruno.staffId });
  });

  it('a second compliance person rejects with a reason and the tier stays', async () => {
    const m = await member();
    const p = await propose(alice, m);
    expect((await reject(alice, p.body['id'])).body).toMatchObject({ code: 'FORBIDDEN' });
    for (const reason of ['', '  ', 'x'.repeat(501), undefined]) expect((await reject(bruno, p.body['id'], reason ?? null)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await reject(bruno, p.body['id'])).toMatchObject({ status: 200, body: { status: 'rejected' } });
    expect((await read(alice, m)).body['tier']).toBe('new');
  });

  it('two decisions at once: one is taken, the other is refused', async () => {
    const m = await member();
    const p = await propose(alice, m);
    const carla = await staffFor(db, 'carla', ['compliance'], { key, now: clock.now() });
    const [a, b] = await Promise.all([approve(bruno, p.body['id']), reject(carla, p.body['id'])]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await read(alice, m)).body['tier']).toBe(a.status === 200 ? 'standard' : 'new');
  });

  it('each write needs a fresh step-up of this session', async () => {
    const m = await member();
    const p = await propose(alice, m);
    const stale = await bruno.stepUp(app.services.identity, new Date(clock.now().getTime() - 5 * 60_000 - 1000));
    const foreign = await alice.stepUp(app.services.identity, clock.now());
    const free = await member();
    for (const stepUp of [false as const, stale, foreign]) {
      for (const r of [await propose(bruno, free, 'standard', 'why', { stepUp }), await approve(bruno, p.body['id'], { stepUp }), await reject(bruno, p.body['id'], 'why', { stepUp })]) {
        expect([r.status, r.body['code']]).toEqual([401, 'STEP_UP_REQUIRED']);
      }
    }
    expect((await read(alice, free)).body).not.toHaveProperty('open');
    expect((await read(alice, m)).body['open']).toEqual(p.body);
  });

  it('only compliance writes; support reads nothing; a role that may not read the codes never gets blockedBy', async () => {
    const m = await member('none');
    await alert(m);
    const open = await propose(alice, await member());
    for (const who of Object.values(others)) {
      for (const r of [await propose(who, m, 'standard'), await approve(who, open.body['id']), await reject(who, open.body['id'])]) {
        expect([r.status, r.body['code']]).toEqual([403, 'FORBIDDEN']);
        expect(JSON.stringify(r.body)).not.toMatch(/blockedBy|open_alert|kyc_level/);
      }
    }
    for (const r of [await read(others.support, m), await call(others.support, 'GET', '/admin/risk-tiers')]) {
      expect([r.status, r.body['code']]).toEqual([403, 'FORBIDDEN']);
      expect(JSON.stringify(r.body)).not.toMatch(/blockedBy|open_alert|kyc_level/i);
    }
    for (const who of [others.finance, others.admin, bruno]) {
      expect((await read(who, m)).status).toBe(200);
      expect((await call(who, 'GET', '/admin/risk-tiers')).status).toBe(200);
    }
  });

  it('a member token is refused on all five', async () => {
    const m = await member();
    const issued = await app.services.tokens.issue({ partyId: m, roles: ['member'], deviceId: 'd1' });
    const o = { token: issued.accessToken, stepUp: 'su_x' };
    for (const r of [await call(undefined, 'GET', tierUrl(m), o), await call(undefined, 'GET', '/admin/risk-tiers', o), await propose(alice, m, 'standard', 'why', o), await approve(alice, uuidv7(), o), await reject(alice, uuidv7(), 'why', o)]) {
      expect([r.status, r.body['code']]).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('a raise that is stopped names the codes, on the read, the proposal and the approval', async () => {
    const m = await member('none');
    await alert(m);
    expect((await read(alice, m)).body['raiseBlockedBy']).toEqual(['open_alert', 'kyc_level']);
    expect(await propose(alice, m)).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', blockedBy: ['open_alert', 'kyc_level'] } });
    const later = await member();
    const p = await propose(alice, later);
    await alert(later);
    expect(await approve(bruno, p.body['id'])).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', blockedBy: ['open_alert'] } });
  });

  it('a replayed key answers the same proposal; the key with another body, or another person, is 409', async () => {
    const m = await member();
    const k = `replay-${uuidv7()}`;
    const first = await propose(alice, m, 'standard', 'verified', { key: k });
    const again = await propose(alice, m, 'standard', 'verified', { key: k });
    expect(again).toEqual(first);
    for (const r of [await propose(alice, m, 'trusted', 'verified', { key: k }), await propose(alice, m, 'standard', 'other', { key: k }), await propose(bruno, m, 'standard', 'verified', { key: k })]) {
      expect([r.status, r.body['code']]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    }
    expect((await propose(alice, m, 'standard', 'verified', { key: 'short' })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    await approve(bruno, first.body['id']);
    expect((await propose(alice, m, 'standard', 'verified', { key: k })).body).toEqual({ ...first.body, status: 'approved' });
  });

  it('the tier and the reason are checked: 501 characters, a blank one and control characters are refused; 500 pass', async () => {
    const m = await member();
    for (const reason of ['x'.repeat(501), '   ', '', 'a\u0000b', 'a\u001bb']) expect((await propose(alice, m, 'standard', reason)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    for (const body of [{ tier: 'gold', reason: 'why' }, { tier: 'standard' }, {}]) expect((await call(alice, 'POST', tierUrl(m), { body })).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    const p = await propose(alice, m, 'standard', 'x'.repeat(500));
    expect(p.status).toBe(201);
    expect((await reject(bruno, p.body['id'], 'a\u0000b')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await reject(bruno, p.body['id'], 'line one\nline two')).status).toBe(200);
  });

  it.each([
    ['a right-to-left override', 'a\u202Eb'],
    ['a direction isolate', 'a\u2067b'],
    ['a right-to-left mark', 'a\u200Fb'],
    ['a zero-width space', 'a\u200Bb'],
    ['a zero-width joiner', 'a\u200Db'],
    ['a byte order mark', 'why\uFEFF'],
    ['a line separator', 'a\u2028b'],
    ['a lone high surrogate', 'a\uD800b'],
    ['a lone low surrogate', 'a\uDC00b'],
  ])('a reason with %s is refused on a proposal and a rejection', async (_name, reason) => {
    const m = await member();
    expect((await propose(alice, m, 'standard', reason)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    const p = await propose(alice, m, 'standard', 'אושר \u{1F600}');
    expect(p.status).toBe(201);
    expect((await reject(bruno, p.body['id'], reason)).body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('with the flag off, the answer is FEATURE_OFF whatever the key or the body holds', async () => {
    const off = { app: offApp };
    const url = tierUrl(await member());
    for (const r of [
      await call(alice, 'POST', url, { ...off, body: { tier: 'standard', reason: 'a\u200Bb' } }),
      await call(alice, 'POST', url, { ...off, body: { tier: 'standard', reason: 'why' }, key: 'short' }),
      await call(alice, 'POST', url, off),
      await call(bruno, 'POST', `/admin/risk-tiers/${uuidv7()}/reject`, { ...off, body: { reason: 'a\u200Bb' } }),
      await call(bruno, 'POST', `/admin/risk-tiers/${uuidv7()}/approve`, { ...off, body: { reason: 'a\u200Bb' } }),
    ]) {
      expect([r.status, r.body['code']]).toEqual([404, 'FEATURE_OFF']);
    }
  });

  it('every described property of the risk level schemas is one whole description in the contract', () => {
    const yaml = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    const schemas = yaml.slice(yaml.indexOf('    RiskTierName:\n'), yaml.indexOf('    AdminCustomerSummary:\n'));
    expect(schemas).toContain('setBy:');
    // In a `{ ... }` mapping a comma ends an unquoted value.
    expect(schemas.split('\n').filter((l) => /\{.*description: [^"'{}]*,.*\}/.test(l))).toEqual([]);
  });

  it('the reason is written to no log', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))));
    const out = [process.stdout, process.stderr].map((s) => vi.spyOn(s, 'write').mockImplementation((c: unknown) => (lines.push(String(c)), true)));
    const p = await propose(alice, await member(), 'standard', 'marker-reason-propose');
    await reject(bruno, p.body['id'], 'marker-reason-reject');
    for (const s of [...spies, ...out]) s.mockRestore();
    expect(lines.join('\n')).not.toContain('marker-reason');
  });

  it('an unknown member, an unknown proposal and another kind of approval are NOT_FOUND', async () => {
    const unknown = uuidv7();
    const other = await app.services.approvals.request({ kind: 'payout', subject: `payout:${unknown}`, scope: 'platform', requestedBy: { partyId: alice.staffId, role: 'finance' } }, clock.now());
    for (const r of [await read(alice, unknown), await read(alice, 'nobody'), await propose(alice, unknown)]) expect([r.status, r.body['code']]).toEqual([404, 'NOT_FOUND']);
    for (const id of [unknown, 'nothing', other.id]) {
      for (const r of [await approve(bruno, id), await reject(bruno, id)]) expect([r.status, r.body['code']]).toEqual([404, 'NOT_FOUND']);
    }
    expect((await app.services.approvals.get(other.id))?.status).toBe(other.status);
  });

  it('the list shows the open proposals only, oldest first, with no phone or name', async () => {
    await advance(8 * DAY); // what earlier tests left open has expired
    const [a, b, c] = [await member(), await member(), await member()];
    const gone = await propose(alice, a);
    await advance(8 * DAY);
    const first = await propose(alice, b);
    await advance(1000);
    const second = await propose(bruno, c, 'trusted');
    const decided = await propose(alice, await member());
    await reject(bruno, decided.body['id']);
    expect((await list()).items).toEqual([first.body, second.body]);
    expect(Object.keys((await list()).items[0]!).sort()).toEqual(['expiresAt', 'from', 'id', 'partyId', 'proposedBy', 'reason', 'status', 'to']);
    expect((await read(alice, a)).body).not.toHaveProperty('open');
    expect(gone.status).toBe(201);
  });

  it('a proposal past its time, asked for again by its key, says expired', async () => {
    const m = await member();
    const k = `late-${uuidv7()}`;
    const first = await propose(alice, m, 'standard', 'why', { key: k });
    await advance(7 * DAY);
    expect((await propose(alice, m, 'standard', 'why', { key: k })).body).toEqual({ ...first.body, status: 'expired' });
    expect((await approve(bruno, first.body['id'])).body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('with the flag off all five answer FEATURE_OFF', async () => {
    const m = await member();
    const off = { app: offApp };
    for (const r of [await call(alice, 'GET', tierUrl(m), off), await call(alice, 'GET', '/admin/risk-tiers', off), await propose(alice, m, 'standard', 'why', off), await approve(bruno, uuidv7(), off), await reject(bruno, uuidv7(), 'why', off)]) {
      expect([r.status, r.body['code']]).toEqual([404, 'FEATURE_OFF']);
    }
  });
});
