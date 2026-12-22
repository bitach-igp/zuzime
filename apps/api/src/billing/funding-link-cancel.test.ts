// TST-WAL-015 the funder cancels their own open free invite (T-1378, REQ-WAL-015): `POST /funding-link-invites/{id}/cancel` ends the
// sender's own open `from_funder` invite with one conditional update. Another sender's invite, an institution row and an unknown id
// answer 404 alike; a decided one 409; a cancelled invite still counts toward T-1368's rolling caps; the flag gates it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from './capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { FundingLinkInvite } from './funding-link-invites.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const DAY = 24 * 3_600_000;
let db: TestDatabase;
let app: App;
let off: App; // wallet.funderLink off
let sim: SimulatorHost;
const people: Record<string, { partyId: string }> = {};
const tokens = new Map<App, Record<string, string>>();

const callOn = (a: App, who: string, method: string, url: string, body?: unknown, key?: string, now = NOW) =>
  dispatch(a, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${tokens.get(a)![who]!}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const invite = (who: string, key: string, phone = '+15555550101') => callOn(app, who, 'POST', '/funding-link-invites', { memberName: 'Dana Example', phone }, key);
const cancel = (who: string, id: string, a: App = app, now = NOW) => callOn(a, who, 'POST', `/funding-link-invites/${id}/cancel`, undefined, undefined, now);
const code = (r: { body?: unknown }) => (r.body as { code: string }).code;
const statusOf = async (id: string) => (await db.query<{ status: string }>('select status from billing.funding_link_invite where id = $1', [id])).rows[0]!.status;
const tokenOf = (to: string) => new URL(sim.simulators.notify.sent.filter((n) => n.to === to).at(-1)!.data['inviteUrl']!).searchParams.get('token')!;
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  const base = { db, registry: sim.registry, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }) });
  off = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  for (const who of ['ben', 'carol', 'dave']) {
    const partyId = uuidv7(NOW);
    people[who] = { partyId };
    for (const a of [app, off]) tokens.set(a, { ...tokens.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
    await verify(partyId);
  }
}, 60_000);
afterAll(async () => db.close());

describe('the funder cancels an open free invite (TST-WAL-015, T-1378)', () => {
  it('Ben cancels his open invite: 200 cancelled, its token no longer opens, a second cancel 409', async () => {
    const sent = await invite('ben', 'ben-invites-dana-1');
    const id = (sent.body as FundingLinkInvite).id;
    const r = await cancel('ben', id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, status: 'cancelled', contact: '•••• 0101' });
    expect(JSON.stringify(r.body)).not.toMatch(/token|5555550101/);
    // The token's row reads cancelled, so nothing may open it.
    const row = await db.query<{ id: string; status: string }>('select id, status from billing.funding_link_invite where token_hash = $1', [sha256Url(tokenOf('+15555550101'))]);
    expect(row.rows).toEqual([{ id, status: 'cancelled' }]);
    expect((await db.query<{ decided_at: Date | null }>('select decided_at from billing.funding_link_invite where id = $1', [id])).rows[0]!.decided_at).not.toBeNull();
    const again = await cancel('ben', id);
    expect([again.status, code(again)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await statusOf(id)).toBe('cancelled');
  });

  it('another funder, a from_institution row and a random or malformed id answer 404 alike, nothing changed', async () => {
    const id = ((await invite('ben', 'ben-invites-dana-2')).body as FundingLinkInvite).id;
    const instId = uuidv7(NOW);
    await db.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, 'inst-key-0001', 'from_institution', $2, $3, $4, 'h', 'inst-token-hash', 'open', $5, $5, $6, $5)`,
      [instId, uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), NOW, people['ben']!.partyId],
    );
    const results = [await cancel('carol', id), await cancel('ben', instId), await cancel('ben', uuidv7(NOW)), await cancel('ben', 'not-a-uuid')];
    for (const r of results) expect([r.status, code(r)]).toEqual([404, 'NOT_FOUND']);
    expect(new Set(results.map((r) => (r.body as { detail?: string }).detail)).size).toBe(1);
    expect(await statusOf(id)).toBe('open');
    expect(await statusOf(instId)).toBe('open');
  });

  it('an open invite past its 7 days reads expired: cancel answers 409 and leaves it open in the row', async () => {
    const id = ((await invite('carol', 'carol-key-0001', '+15555550102')).body as FundingLinkInvite).id;
    const r = await cancel('carol', id, app, new Date(NOW.getTime() + 7 * DAY + 1));
    expect([r.status, code(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(await statusOf(id)).toBe('open');
  });

  it('cancel-and-resend to Dana: three sends each followed by a cancel, then a fourth send answers 429 RATE_LIMITED', async () => {
    for (const n of [1, 2, 3]) {
      const s = await invite('dave', `dave-send-000${n}`, '+15555550199');
      expect(s.status, `send ${n}`).toBe(201);
      expect((await cancel('dave', (s.body as FundingLinkInvite).id)).status).toBe(200);
    }
    const fourth = await invite('dave', 'dave-send-0004', '+15555550199');
    expect([fourth.status, code(fourth)]).toEqual([429, 'RATE_LIMITED']);
    // The daily cap, not the minute limiter: its own detail and a retry about a day out.
    expect((fourth.body as { detail?: string }).detail).toBe('You have sent the most invites allowed in a day; try again tomorrow');
    expect((fourth.body as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(86_000);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from billing.funding_link_invite where sent_by = $1`, [people['dave']!.partyId])).rows[0]!.n).toBe(3);
  });

  it('flag off: 404 FEATURE_OFF and nothing changed', async () => {
    const id = ((await invite('ben', 'ben-invites-dana-3', '+15555550103')).body as FundingLinkInvite).id;
    const r = await cancel('ben', id, off);
    expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    expect(await statusOf(id)).toBe('open');
  });
});
