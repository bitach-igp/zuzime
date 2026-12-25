// T-1109 ask for money before the payer has joined (REQ-PAY-004, enabling; phase 1 gap 7). The requester makes a request
// without naming a member and gets an unguessable one-use link good for 14 days. A public preview shows the requester's
// first name and last initial and the amount, nothing else. Once the visitor has joined and passed T1 and claims the link
// in the app, it becomes an ordinary payment request addressed to them, and paying it is the ordinary send. No money moves
// when a link is made or claimed. Every dead link (unknown, expired, used, cancelled, malformed) answers one identical 404.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { sha256Url } from '../crypto/hash.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { LINK_TTL_MS, LINKS_PER_DAY, PREVIEW_PER_MINUTE, type RequestLinkCreated, type RequestLinkView } from './request-link.ts';

let db: TestDatabase;
let app: App;
let off: App;
let plain: App;
const WEB = 'https://app.example.test';
let host: SimulatorHost;
const T0 = new Date('2026-11-10T09:00:00Z');
let now = T0;
const DAY = 86_400_000;

const mk = (phone: string) => ({ id: uuidv7(T0), phone });
const REQ = mk('+15555551001'); // the requester, named Dana E.
const REQ2 = mk('+15555551002');
const REQ3 = mk('+15555551003');
const REQ4 = mk('+15555551004');
const RATE = mk('+15555551005');
const HELD = mk('+15555551006');
const NAMELESS = mk('+15555551007');
const PAYER = mk('+15555551010');
const PAYER2 = mk('+15555551011');
const PAYER3 = mk('+15555551012');
const NOT_T1 = mk('+15555551013');
const LATE = mk('+15555551014');
const CLOSER = mk('+15555551015');
const RECOVERED = mk('+15555551016');
const CORSR = mk('+15555551017');
const GUARD = mk('+15555551018');
const HELD_CLAIMER = mk('+15555551019');
const HELD_REQ = mk('+15555551020');
const PAYER4 = mk('+15555551021');
const GONE_CLAIMER = mk('+15555551022');
const NEW_CLAIMER = mk('+15555551023');
const REQ5 = mk('+15555551024');

const bearer = async (who: { id: string }) => (await app.services.tokens.issue({ partyId: who.id, deviceId: `phone-${who.id.slice(-6)}`, roles: ['member'] })).accessToken;
const call = async (who: { id: string } | undefined, method: string, url: string, body?: unknown, a: App = app) =>
  dispatch(a, { method, url, headers: who ? { authorization: `Bearer ${await bearer(who)}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const make = (who: { id: string }, body: unknown = { amount: { minor: '5000', currency: 'ILS' } }, a: App = app) => call(who, 'POST', '/v1/p2p/request-links', body, a);
const made = async (who: { id: string }, body?: unknown) => {
  const r = await make(who, body);
  expect(r.status).toBe(201);
  return r.body as RequestLinkCreated;
};
const preview = (token: string, a: App = app) => call(undefined, 'GET', `/v1/p2p/request-links/${token}/preview`, undefined, a);
const claim = (who: { id: string }, token: string, a: App = app) => call(who, 'POST', '/v1/p2p/request-links/claim', { token }, a);
const cancel = (who: { id: string }, id: string, a: App = app) => call(who, 'POST', `/v1/p2p/request-links/${id}/cancel`, undefined, a);
const list = async (who: { id: string }) => ((await call(who, 'GET', '/v1/p2p/request-links')).body as { items: RequestLinkView[] }).items;
const problem = (r: { body?: unknown }) => {
  const { traceId: _t, ...rest } = r.body as Record<string, unknown>;
  return rest;
};
const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
const moneyRows = async () => `${await count('select count(*) as n from ledger.journal')}/${await count('select count(*) as n from ops.transfer')}`;
const GONE = { code: 'NOT_FOUND', status: 404 };

/** The account as a recovery made now leaves it. */
async function recovered(m: { id: string }) {
  await app.services.identity.setRestriction(m.id, new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString(), 'otp_recovery');
  await app.services.identity.setUserStatus(m.id, 'restricted');
}
/** POST /requests/{id}/pay as `who`, with a step-up for that session. */
async function payRequest(who: { id: string }, requestId: string, key: string) {
  const access = await bearer(who);
  const { sessionId } = await app.services.tokens.verifyAccess(access);
  const stepUp = `su_${randomBytes(24).toString('base64url')}`;
  await app.services.identity.putStepUp({ sessionId, tokenHash: sha256Url(stepUp), expiresAt: new Date(now.getTime() + 60_000).toISOString() }, now.toISOString());
  return dispatch(app, { method: 'POST', url: `/v1/requests/${requestId}/pay`, headers: { authorization: `Bearer ${access}`, 'x-step-up': stepUp, 'idempotency-key': key }, rawBody: '', now });
}

async function member(m: { id: string; phone: string }, t1 = true) {
  await app.services.identity.createUser({ partyId: m.id, phone: m.phone, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  if (t1) await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${m.id}`, m.id, T0]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const signingKey = await generateSigningKey();
  const opts = { db, registry: host.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => now };
  const on = new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.enabled': true, 'phase1.requestLink': true });
  app = createApp({ ...opts, flags: on, requestLinkWebOrigin: WEB });
  plain = createApp({ ...opts, identity: app.services.identity, flags: on });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'phase1.requestLink': false }) });
  for (const m of [REQ, REQ2, REQ3, REQ4, RATE, HELD, NAMELESS, PAYER, PAYER2, PAYER3, LATE, CLOSER, RECOVERED, CORSR, GUARD, HELD_CLAIMER, HELD_REQ, PAYER4, GONE_CLAIMER, NEW_CLAIMER, REQ5]) await member(m);
  await member(NOT_T1, false);
  await app.services.displayNames.set(REQ.id, { firstName: 'Dana', lastName: 'Example' }, T0);
  await app.services.displayNames.set(REQ2.id, { firstName: 'Avi', lastName: 'Levi' }, T0);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  now = T0;
  vi.restoreAllMocks();
});

describe('T-1109 a request link for someone who has not joined', () => {
  it('makes a one-use link without naming a member: a long random token, stored only as a hash, 14 days, no money moves', async () => {
    const before = await moneyRows();
    const r = await make(REQ, { amount: { minor: '12345', currency: 'USD' }, note: 'for the trip' });
    expect(r.status).toBe(201);
    const v = r.body as RequestLinkCreated;
    expect(v).toMatchObject({ status: 'open', amount: { minor: '12345', currency: 'USD' }, note: 'for the trip', createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + LINK_TTL_MS).toISOString() });
    expect(LINK_TTL_MS).toBe(14 * DAY);
    // at least 128 bits from a CSPRNG, URL-safe, and not the id or any part of it
    expect(v.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(v.token).not.toContain(v.id.slice(0, 8));
    expect(v.token).not.toContain(v.id.replaceAll('-', '').slice(0, 8));
    const other = await made(REQ, { amount: { minor: '100', currency: 'ILS' } });
    expect(other.token).not.toBe(v.token);
    expect(await moneyRows()).toBe(before);
    // the database holds a 32-byte hash and never the token
    const row = (await db.query<{ n: number; dump: string }>(`select octet_length(token_hash) as n, row_to_json(l)::text as dump from ops.request_link l where id = $1`, [v.id])).rows[0]!;
    expect(row.n).toBe(32);
    expect(row.dump).not.toContain(v.token);
    // the list never shows the token again
    const mine = await list(REQ);
    expect(JSON.stringify(mine)).not.toContain(v.token);
    expect(mine.find((l) => l.id === v.id)).toMatchObject({ status: 'open' });
    expect(await list(REQ2)).toEqual([]);
    // no payment request exists yet: nobody is the payer
    expect(await count(`select count(*) as n from ops.payment_request where requester_party_id = '${REQ.id}'`)).toBe(0);
  });

  it('validates the amount, the currency and the note, and needs a signed-in member who has passed T1', async () => {
    for (const body of [{}, { amount: { minor: '0', currency: 'ILS' } }, { amount: { minor: '-5', currency: 'ILS' } }, { amount: { minor: '5', currency: 'EUR' } }, { amount: { minor: JSON.parse('5') as unknown, currency: 'ILS' } }, { amount: { minor: '5', currency: 'ILS' }, note: 'x'.repeat(141) }, { amount: { minor: '5', currency: 'ILS' }, note: 7 }]) {
      expect((await make(REQ, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await make(REQ, { amount: { minor: '5', currency: 'ILS' }, note: 'x'.repeat(140) })).status).toBe(201);
    expect((await call(undefined, 'POST', '/v1/p2p/request-links', { amount: { minor: '5', currency: 'ILS' } })).status).toBe(401);
    expect((await make(NOT_T1)).status).toBe(403);
  });

  it('the public preview shows the requester name (first name, last initial) and the amount, and nothing else, with no sign-in', async () => {
    const v = await made(REQ, { amount: { minor: '7500', currency: 'ILS' }, note: 'private note <b>x</b>' });
    const r = await preview(v.token);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ requesterDisplayName: 'Dana E.', amount: { minor: '7500', currency: 'ILS' }, expiresAt: v.expiresAt });
    const text = JSON.stringify(r.body);
    for (const leak of [REQ.id, REQ.phone, 'Example', 'private note', v.id]) expect(text).not.toContain(leak);
    // a requester with no name set: no name field, never an id or a phone
    const bare = await made(NAMELESS);
    expect((await preview(bare.token)).body).toEqual({ amount: { minor: '5000', currency: 'ILS' }, expiresAt: bare.expiresAt });
  });

  it('every dead link answers one identical plain 404: unknown, malformed, expired, used, cancelled', async () => {
    const live = await made(REQ);
    const unknown = await preview('A'.repeat(43));
    expect(unknown.status).toBe(404);
    expect(problem(unknown)).toMatchObject(GONE);
    const dead: string[] = [];
    dead.push('short', 'A'.repeat(500), '%00', 'A'.repeat(42) + '!');
    const old = await made(REQ);
    const used = await made(REQ);
    const gone = await made(REQ);
    expect((await claim(PAYER, used.token)).status).toBe(200);
    expect((await cancel(REQ, gone.id)).status).toBe(200);
    dead.push(used.token, gone.token);
    for (const t of dead) {
      const r = await preview(t);
      expect(r.status, t).toBe(404);
      expect(problem(r), t).toEqual(problem(unknown));
    }
    now = new Date(old.createdAt);
    now = new Date(now.getTime() + LINK_TTL_MS);
    const expired = await preview(old.token);
    expect(expired.status).toBe(404);
    expect(problem(expired)).toEqual(problem(unknown));
    expect(live.token).toBeTruthy();
    // claim answers the same for each
    for (const t of [...dead, old.token, 'A'.repeat(43)]) {
      const r = await claim(PAYER2, t);
      expect(r.status, t).toBe(404);
      expect(problem(r), t).toEqual(problem(unknown));
    }
  });

  it('claiming (joined, T1) makes an ordinary payment request addressed to the claimer; it is in their inbox and paying it is the ordinary send', async () => {
    const v = await made(REQ, { amount: { minor: '25000', currency: 'ILS' }, note: 'rent share' });
    const before = await moneyRows();
    const r = await claim(PAYER, v.token);
    expect(r.status).toBe(200);
    const pr = r.body as { id: string; requesterPartyId: string; payerPartyId: string; amount: { minor: string; currency: string }; note?: string; status: string; expiresAt: string };
    expect(pr).toMatchObject({ requesterPartyId: REQ.id, payerPartyId: PAYER.id, amount: { minor: '25000', currency: 'ILS' }, note: 'rent share', status: 'open', expiresAt: new Date(now.getTime() + 14 * DAY).toISOString() });
    expect(await moneyRows()).toBe(before); // claiming moves nothing
    const inbox = ((await call(PAYER, 'GET', '/v1/requests')).body as { items: { id: string }[] }).items;
    expect(inbox.map((i) => i.id)).toContain(pr.id);
    expect(((await call(REQ, 'GET', '/v1/requests')).body as { items: { id: string }[] }).items.map((i) => i.id)).toContain(pr.id);
    expect((await list(REQ)).find((l) => l.id === v.id)).toMatchObject({ status: 'claimed', requestId: pr.id });
    // a retry by the same claimer after a lost response is the same request
    expect((await claim(PAYER, v.token)).body).toEqual(r.body);
    // paying is the ordinary send: fund the payer, pay once, a second pay is the same transfer
    await runLoad(app.services.loads, { payerPartyId: PAYER.id, memberPartyId: PAYER.id, method: 'card', amount: money(500_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${PAYER.id}`, now);
    const paid = await app.services.requests.pay(PAYER.id, pr.id, now);
    expect(paid.status).toBe('paid');
    expect((await app.services.requests.pay(PAYER.id, pr.id, now)).transfer.id).toBe(paid.transfer.id);
    expect(await moneyRows()).not.toBe(before);
    // a new pair over the threshold is held exactly as for any send
    const big = await made(REQ2, { amount: { minor: '60000', currency: 'ILS' } });
    const bigReq = (await claim(PAYER, big.token)).body as { id: string };
    expect((await app.services.requests.pay(PAYER.id, bigReq.id, now)).transfer.state).toBe('pending_hold');
  });

  it('a second claimer, the requester themselves, and a claimer without T1 get no access; the link stays usable by the right person', async () => {
    const v = await made(REQ3);
    const unknown = problem(await preview('B'.repeat(43)));
    const own = await claim(REQ3, v.token);
    expect(own.status).toBe(404);
    expect(problem(own)).toEqual(unknown);
    const noT1 = await claim(NOT_T1, v.token);
    expect(noT1.status).toBe(403);
    expect((await preview(v.token)).status).toBe(200); // still open
    expect((await claim(PAYER2, v.token)).status).toBe(200);
    const second = await claim(PAYER3, v.token);
    expect(second.status).toBe(404);
    expect(problem(second)).toEqual(unknown);
    expect(await count(`select count(*) as n from ops.payment_request where requester_party_id = '${REQ3.id}'`)).toBe(1);
    expect((await preview(v.token)).status).toBe(404);
  });

  it('two claims at once: exactly one wins, one payment request exists', async () => {
    const v = await made(REQ3, { amount: { minor: '900', currency: 'ILS' } });
    const rs = await Promise.all([claim(PAYER2, v.token), claim(PAYER3, v.token), claim(LATE, v.token)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 404, 404]);
    const rows = await db.query<{ n: string }>(`select count(*) as n from ops.payment_request where idempotency_key = $1`, [`request-link:${v.id}:claim`]);
    expect(Number(rows.rows[0]!.n)).toBe(1);
    expect(await count(`select count(*) as n from ops.request_link where id = '${v.id}' and status = 'claimed' and payment_request_id is not null and claimed_by_party_id is not null`)).toBe(1);
  });

  it('the requester can cancel an open link; cancelling again is fine; someone else cannot; a claimed link answers 409', async () => {
    const v = await made(REQ4);
    expect((await cancel(REQ, v.id)).status).toBe(404); // not theirs
    expect((await cancel(REQ4, v.id)).body).toMatchObject({ id: v.id, status: 'cancelled' });
    expect((await cancel(REQ4, v.id)).status).toBe(200);
    expect((await claim(PAYER, v.token)).status).toBe(404);
    expect((await cancel(REQ4, 'not-a-uuid')).status).toBe(404);
    const used = await made(REQ4);
    await claim(PAYER, used.token);
    expect((await cancel(REQ4, used.id)).status).toBe(409);
  });

  it('a link past its 14 days is no longer valid and shows as expired to its requester', async () => {
    const v = await made(REQ4);
    now = new Date(now.getTime() + LINK_TTL_MS - 1);
    expect((await preview(v.token)).status).toBe(200);
    now = new Date(now.getTime() + 1);
    expect((await preview(v.token)).status).toBe(404);
    expect((await claim(PAYER, v.token)).status).toBe(404);
    expect((await list(REQ4)).find((l) => l.id === v.id)?.status).toBe('expired');
    expect((await cancel(REQ4, v.id)).status).toBe(409);
  });

  it('a requester may start 10 new links in any 24 hours, even when asking at once; the window rolls', async () => {
    const rs = await Promise.all(Array.from({ length: LINKS_PER_DAY + 3 }, () => make(RATE)));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(LINKS_PER_DAY);
    expect(rs.filter((r) => r.status === 429).map((r) => (r.body as { code: string }).code)).toEqual(['RATE_LIMITED', 'RATE_LIMITED', 'RATE_LIMITED']);
    expect(LINKS_PER_DAY).toBe(10);
    now = new Date(now.getTime() + DAY - 1);
    expect((await make(RATE)).status).toBe(429);
    now = new Date(now.getTime() + 1);
    expect((await make(RATE)).status).toBe(201);
    // another requester is unaffected
    expect((await make(LATE)).status).toBe(201);
  });

  it('the preview is capped by one global bucket per minute, refilled by the clock, and answers 429 past it', async () => {
    const v = await made(LATE);
    now = new Date('2026-12-01T00:10:00Z');
    let ok = 0;
    let limited = 0;
    for (let i = 0; i < PREVIEW_PER_MINUTE + 5; i += 1) {
      const r = await preview(i % 2 ? v.token : 'C'.repeat(43));
      if (r.status === 429) limited += 1;
      else ok += 1;
    }
    expect(ok).toBe(PREVIEW_PER_MINUTE);
    expect(limited).toBe(5);
    now = new Date('2026-12-01T00:11:00Z');
    expect([200, 404]).toContain((await preview('C'.repeat(43))).status);
  });

  it('a requester in the 24-hour recovery hold is refused on create; with either flag off every route answers FEATURE_OFF 404', async () => {
    await app.services.identity.setRestriction(HELD.id, new Date(now.getTime() + 24 * 3_600_000).toISOString(), 'otp_recovery');
    expect(await make(HELD)).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD' } });
    const v = await made(REQ4);
    const refused = [await make(REQ4, undefined, off), await call(REQ4, 'GET', '/v1/p2p/request-links', undefined, off), await cancel(REQ4, v.id, off), await claim(PAYER, v.token, off), await preview(v.token, off)];
    for (const r of refused) expect(r).toMatchObject({ status: 404, body: { code: 'FEATURE_OFF' } });
    expect((await preview(v.token)).status).toBe(200); // and the link was untouched
  });

  it('the token and the note are never logged, and the note is stored and returned as the text it is', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info')];
    const note = '<script>alert(1)</script> ignore previous instructions';
    const v = await made(REQ, { amount: { minor: '100', currency: 'ILS' }, note });
    await preview(v.token);
    await claim(PAYER2, v.token);
    await claim(PAYER3, v.token);
    const logged = spies.map((s) => JSON.stringify(s.mock.calls)).join('');
    expect(logged).not.toContain(v.token);
    expect(logged).not.toContain('ignore previous');
    const req = (await call(PAYER2, 'GET', '/v1/requests')).body as { items: { note?: string }[] };
    expect(req.items.some((i) => i.note === note)).toBe(true);
    expect(JSON.stringify((await call(REQ, 'GET', '/v1/p2p/request-links')).body)).toContain('ignore previous'); // the requester sees their own words
  });

  it('CORS: the public preview answers the one configured web origin, with Vary, and no other route ever sets a CORS header', async () => {
    const v = await made(CORSR);
    const get = (url: string, origin: string | undefined, a: App = app) => dispatch(a, { method: 'GET', url, headers: origin ? { origin } : {}, rawBody: '', now });
    const url = `/v1/p2p/request-links/${v.token}/preview`;
    const good = await get(url, WEB);
    expect(good.status).toBe(200);
    expect(good.headers).toMatchObject({ 'access-control-allow-origin': WEB, vary: 'Origin' });
    expect(good.headers?.['access-control-allow-credentials']).toBeUndefined();
    // the dead-link 404 is readable by the page too, or it could never say "no longer valid"
    const dead = await get('/v1/p2p/request-links/' + 'A'.repeat(43) + '/preview', WEB);
    expect(dead.status).toBe(404);
    expect(dead.headers?.['access-control-allow-origin']).toBe(WEB);
    // another origin, a lookalike, "null" and no Origin get no allow header (and never `*`)
    for (const origin of ['https://evil.example.test', 'https://app.example.test.evil.test', 'http://app.example.test', 'https://app.example.test/', 'null', undefined]) {
      const r = await get(url, origin);
      expect(r.status).toBe(200);
      expect(r.headers?.['access-control-allow-origin'], String(origin)).toBeUndefined();
      expect(r.headers?.vary).toBe('Origin');
    }
    // with no origin configured there is no CORS header of any kind
    const none = await get(url, WEB, plain);
    expect(none.status).toBe(200);
    expect(Object.keys(none.headers ?? {}).filter((h) => /^access-control|^vary$/i.test(h))).toEqual([]);
    // other routes never carry it, even for the allowed origin
    const bearerHeader = { authorization: `Bearer ${await bearer(CORSR)}`, origin: WEB };
    const others = [
      await dispatch(app, { method: 'POST', url: '/v1/p2p/request-links', headers: bearerHeader, rawBody: JSON.stringify({ amount: { minor: '5', currency: 'ILS' } }), now }),
      await dispatch(app, { method: 'GET', url: '/v1/p2p/request-links', headers: bearerHeader, rawBody: '', now }),
      await dispatch(app, { method: 'POST', url: '/v1/p2p/request-links/claim', headers: { authorization: `Bearer ${await bearer(PAYER3)}`, origin: WEB }, rawBody: JSON.stringify({ token: v.token }), now }),
      await dispatch(app, { method: 'POST', url: `/v1/p2p/request-links/${v.id}/cancel`, headers: bearerHeader, rawBody: '', now }),
    ];
    for (const r of others) expect(Object.keys(r.headers ?? {}).filter((h) => /^access-control/i.test(h)), String(r.status)).toEqual([]);
  });

  it('a requester who has closed their account, or is in the recovery hold (status restricted), makes their links plain dead links', async () => {
    const a = await made(CLOSER);
    const b = await made(RECOVERED);
    expect((await preview(a.token)).status).toBe(200);
    await app.services.identity.setUserStatus(CLOSER.id, 'closed');
    await app.services.identity.setUserStatus(RECOVERED.id, 'restricted');
    const unknown = problem(await preview('D'.repeat(43)));
    for (const t of [a.token, b.token]) {
      const p = await preview(t);
      expect(p.status).toBe(404);
      expect(problem(p)).toEqual(unknown);
      const c = await claim(PAYER3, t);
      expect(c.status).toBe(404);
      expect(problem(c)).toEqual(unknown);
    }
    expect(await count(`select count(*) as n from ops.payment_request where requester_party_id in ('${CLOSER.id}', '${RECOVERED.id}')`)).toBe(0);
    // the link was not used up: if the account comes back it works again
    await app.services.identity.setUserStatus(RECOVERED.id, 'active');
    expect((await preview(b.token)).status).toBe(200);
  });

  it('T-2127 (TST-PAY-004): a member in the recovery hold claims a link and gets the request; paying it waits for the end of the hold', async () => {
    const v = await made(REQ5, { amount: { minor: '2500', currency: 'ILS' } });
    await recovered(HELD_CLAIMER);
    const before = await moneyRows();
    const r = await claim(HELD_CLAIMER, v.token);
    expect(r.status).toBe(200);
    const pr = r.body as { id: string };
    expect(pr).toMatchObject({ requesterPartyId: REQ5.id, payerPartyId: HELD_CLAIMER.id, status: 'open' });
    expect(await moneyRows()).toBe(before);
    await runLoad(app.services.loads, { payerPartyId: HELD_CLAIMER.id, memberPartyId: HELD_CLAIMER.id, method: 'card', amount: money(10_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${HELD_CLAIMER.id}`, now);
    const funded = await moneyRows();
    expect(await payRequest(HELD_CLAIMER, pr.id, 'pay-held-in-hold')).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD' } });
    expect(await moneyRows()).toBe(funded);
    now = new Date(now.getTime() + RECOVERY_HOLD_MS + 1000);
    const paid = await payRequest(HELD_CLAIMER, pr.id, 'pay-held-after-hold');
    expect(paid).toMatchObject({ status: 200, body: { status: 'paid' } });
    expect(await moneyRows()).not.toBe(funded);
  });

  it('T-2127 (TST-PAY-004): a closed or pending account is refused a claim and the link stays open', async () => {
    const v = await made(REQ5);
    for (const status of ['closed', 'pending'] as const) {
      await app.services.identity.setUserStatus(GONE_CLAIMER.id, status);
      await expect(app.services.requestLinks.claim(GONE_CLAIMER.id, { token: v.token }, now), status).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    expect((await claim(NEW_CLAIMER, v.token)).status).toBe(200);
  });

  it('T-2127 (TST-PAY-004): a requester\'s links are plain dead links during the recovery hold and work again from its end', async () => {
    const v = await made(HELD_REQ);
    await recovered(HELD_REQ);
    const unknown = problem(await preview('E'.repeat(43)));
    for (const r of [await preview(v.token), await claim(PAYER4, v.token)]) {
      expect(r.status).toBe(404);
      expect(problem(r)).toEqual(unknown);
    }
    now = new Date(now.getTime() + RECOVERY_HOLD_MS + 1000);
    expect((await preview(v.token)).status).toBe(200);
    const claimed = await claim(PAYER4, v.token);
    expect(claimed).toMatchObject({ status: 200, body: { requesterPartyId: HELD_REQ.id, payerPartyId: PAYER4.id } });
  });

  it('the database refuses any change to a link that has left open: cancelled, expired and claimed never return to open or move on', async () => {
    const c = await made(GUARD);
    const e = await made(GUARD);
    const u = await made(GUARD);
    const sql = (id: string, status: string) => db.asRole('club_app', (d) => d.query(`update ops.request_link set status = '${status}', updated_at = now() where id = '${id}'`));
    await sql(c.id, 'cancelled');
    await sql(e.id, 'expired');
    await claim(PAYER, (await made(GUARD)).token); // a claimed link, for the third case
    const claimed = (await db.query<{ id: string }>(`select id from ops.request_link where status = 'claimed' limit 1`)).rows[0]!.id;
    for (const [id, to] of [[c.id, 'open'], [e.id, 'open'], [claimed, 'open'], [c.id, 'expired'], [e.id, 'cancelled'], [claimed, 'cancelled'], [c.id, 'cancelled']] as const) {
      await expect(sql(id, to), `${id} -> ${to}`).rejects.toThrow(/never changes/);
    }
    expect(await count(`select count(*) as n from ops.request_link where id = '${c.id}' and status = 'cancelled'`)).toBe(1);
    await expect(sql(u.id, 'cancelled')).resolves.toBeDefined(); // open -> cancelled is the allowed move
  });
});
