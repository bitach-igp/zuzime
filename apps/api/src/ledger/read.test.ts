// T-1808 (REQ-LED-001, REQ-ADM-002): finance reads ledger journals by id, transfer, party or account. Driven over the HTTP
// dispatcher and PGlite with staff tokens. The reads change nothing, and no answer carries a journal's metadata or its key.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { Database, SqlClient } from '../db.ts';
import { SYSTEM_OWNER } from './accounts.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor } from '../test-staff.ts';

interface Posting { accountId: string; accountType: string; ownerPartyId?: string; currency: string; amountMinor: string }
interface Journal { id: string; kind: string; effectiveAt: string; createdAt: string; transferId?: string; reversesId?: string; reversedById?: string; postings: Posting[] }
interface Page { items: Journal[]; nextCursor?: string }

const NOW = new Date('2026-12-20T09:00:00Z');
const MARKER = 'typed-by-a-person-7f3a';
let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
/** Every statement the app sends while a read runs. */
const statements: string[] = [];

const get = async (path: string, roles: string[] = ['finance']) =>
  dispatch(app, { method: 'GET', url: `/v1/admin/ledger/journals${path}`, headers: { authorization: `Bearer ${await staffFor(db, roles.join('+'), roles, { key: privateKey, now: NOW }).then((s) => s.token(NOW))}` }, rawBody: '', now: NOW });
const list = async (query: string): Promise<Page> => {
  const r = await get(`?${query}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as Page;
};
/** Every page of a filter, in order. */
const pages = async (query: string): Promise<Page[]> => {
  const out = [await list(query)];
  while (out.at(-1)!.nextCursor && out.length < 20) out.push(await list(`${query}&cursor=${out.at(-1)!.nextCursor}`));
  return out;
};
const idsOf = (p: Page) => p.items.map((j) => j.id);

async function account(type: string, currency: 'USD' | 'ILS', owner: string | null): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ($1, $2, $3, $4, 'C')`, [id, owner, type, currency]);
  return id;
}
/** `n` journals written by one statement each table, so they share their instants to the microsecond, with ids in no order. All first legs go in before all second legs. Newest posting first: the order the list must give. */
async function burst(n: number, from: string, to: string, transferId: string | null = null): Promise<string[]> {
  const ids = Array.from({ length: n }, () => crypto.randomUUID());
  await db.transaction(async (tx) => {
    await tx.query(`insert into ledger.journal (id, idempotency_key, kind, transfer_id, effective_at) select id, 'burst:' || id, 'p2p', $2::uuid, $3 from unnest($1::uuid[]) id`, [ids, transferId, NOW]);
    for (const [acct, minor] of [[from, 5], [to, -5]] as const) {
      await tx.query(`insert into ledger.posting (journal_id, account_id, currency, amount_minor) select id, $2, 'USD', $3 from unnest($1::uuid[]) with ordinality as t(id, n) order by n`, [ids, acct, minor]);
    }
  });
  return [...ids].reverse();
}
const snapshot = async () =>
  (await db.query(`select (select count(*) from ledger.journal)::int as journals, (select count(*) from ledger.posting)::int as postings, (select count(*) from ledger.account)::int as accounts,
      (select count(*) from ops.approval_request)::int as requests, (select coalesce(json_agg(b order by b.account_id), '[]') from ops.account_balance b)::text as balances`)).rows[0];

const noa = uuidv7();
const dan = uuidv7();
const transferId = uuidv7();
let wallet: string, held: string, ils: string, danWallet: string, partner: string, partnerIls: string;
let p2p: string, original: string, reversal: string;
let before: unknown;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const seen = (q: SqlClient): SqlClient => ({ query: (text, params) => (statements.push(text), q.query(text, params)) });
  const recorded: Database = { ...seen(db), transaction: (fn) => (statements.push('begin'), db.transaction((tx) => fn(seen(tx)))) };
  app = createApp({ db: recorded, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });

  [wallet, held, ils, danWallet] = [await account('wallet', 'USD', noa), await account('pending', 'USD', noa), await account('wallet', 'ILS', noa), await account('wallet', 'USD', dan)];
  [partner, partnerIls] = [await account('partner_settlement', 'USD', null), await account('partner_settlement', 'ILS', null)];
  const { ledger } = app.services;
  await ledger.post({ idempotencyKey: 'read-load', kind: 'load', effectiveAt: NOW, postings: [{ accountId: partner, currency: 'USD', amountMinor: 90_000n }, { accountId: wallet, currency: 'USD', amountMinor: -90_000n }] });
  p2p = (await ledger.post({
    idempotencyKey: `${MARKER}-key`, kind: 'p2p', effectiveAt: NOW, transferId, metadata: { note: MARKER },
    postings: [
      { accountId: wallet, currency: 'USD', amountMinor: 12_345n }, { accountId: danWallet, currency: 'USD', amountMinor: -12_345n },
      { accountId: ils, currency: 'ILS', amountMinor: 400n }, { accountId: partnerIls, currency: 'ILS', amountMinor: -400n },
    ],
  })).id;
  original = (await ledger.post({ idempotencyKey: 'read-original', kind: 'auth_hold', effectiveAt: NOW, transferId, postings: [{ accountId: wallet, currency: 'USD', amountMinor: 700n }, { accountId: held, currency: 'USD', amountMinor: -700n }] })).id;
  reversal = (await ledger.reverse(original, 'read-original:reverse', { effectiveAt: NOW })).id;
  before = await snapshot();
}, 60_000);
afterEach(async () => expect(await snapshot(), 'a read changes no row').toEqual(before));
afterAll(async () => db.close());

describe('GET /v1/admin/ledger/journals/{id} (T-1808)', () => {
  it('answers a P2P journal with its postings, which sum to zero per currency', async () => {
    const r = await get(`/${p2p}`);
    expect(r.status).toBe(200);
    const j = r.body as Journal;
    expect(j).toEqual({
      id: p2p, kind: 'p2p', effectiveAt: NOW.toISOString(), createdAt: expect.stringMatching(/^\d{4}-.*Z$/), transferId,
      postings: [
        { accountId: wallet, accountType: 'wallet', ownerPartyId: noa, currency: 'USD', amountMinor: '12345' },
        { accountId: danWallet, accountType: 'wallet', ownerPartyId: dan, currency: 'USD', amountMinor: '-12345' },
        { accountId: ils, accountType: 'wallet', ownerPartyId: noa, currency: 'ILS', amountMinor: '400' },
        { accountId: partnerIls, accountType: 'partner_settlement', currency: 'ILS', amountMinor: '-400' },
      ],
    });
    for (const c of ['USD', 'ILS']) expect(j.postings.filter((p) => p.currency === c).reduce((sum, p) => sum + BigInt(p.amountMinor), 0n)).toBe(0n);
  });

  it('TST-LED-001: a posting on an account of the club names the club\'s system party as its owner (T-2003)', async () => {
    const { ledger, accounts } = app.services;
    const club = [await accounts.systemAccount('fee_income', 'USD'), await accounts.systemAccount('suspense', 'USD')] as const;
    const { id } = await ledger.post({ idempotencyKey: 'read-club', kind: 'fee', effectiveAt: NOW, postings: [{ accountId: club[0], currency: 'USD', amountMinor: 100n }, { accountId: club[1], currency: 'USD', amountMinor: -100n }] });
    before = await snapshot();
    expect(((await get(`/${id}`)).body as Journal).postings).toEqual([
      { accountId: club[0], accountType: 'fee_income', ownerPartyId: SYSTEM_OWNER, currency: 'USD', amountMinor: '100' },
      { accountId: club[1], accountType: 'suspense', ownerPartyId: SYSTEM_OWNER, currency: 'USD', amountMinor: '-100' },
    ]);
  });

  it('a reversed journal and its reversal name each other', async () => {
    const [a, b] = [(await get(`/${original}`)).body as Journal, (await get(`/${reversal}`)).body as Journal];
    expect(a.reversedById).toBe(reversal);
    expect(a.reversesId).toBeUndefined();
    expect(b.reversesId).toBe(original);
    expect(b.reversedById).toBeUndefined();
    expect(b).toMatchObject({ kind: 'reversal', transferId });
  });

  it('an unknown id and a malformed one are 404', async () => {
    for (const id of [uuidv7(), 'nope', `${p2p}x`]) expect(await get(`/${id}`), id).toMatchObject({ status: 404, body: { code: 'NOT_FOUND', detail: 'Journal not found' } });
  });
});

describe('GET /v1/admin/ledger/journals (T-1808)', () => {
  it('filters by transfer, party and account, newest posting first; a journal on two accounts of the party appears once', async () => {
    const load = (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = 'read-load'`)).rows[0]!.id;
    expect(idsOf(await list(`transferId=${transferId}`))).toEqual([reversal, original, p2p]);
    expect(idsOf(await list(`accountId=${wallet}`))).toEqual([reversal, original, p2p, load]);
    expect(idsOf(await list(`accountId=${held}`))).toEqual([reversal, original]);
    expect(idsOf(await list(`partyId=${noa}`))).toEqual([reversal, original, p2p, load]);
    expect(idsOf(await list(`partyId=${noa.toUpperCase()}`))).toEqual([reversal, original, p2p, load]);
    expect(idsOf(await list(`partyId=${dan}`))).toEqual([p2p]);
    for (const by of ['transferId', 'partyId', 'accountId']) expect(await list(`${by}=${uuidv7()}`)).toEqual({ items: [] });
  });

  it('a listed journal is the one the single read gives', async () => {
    for (const j of (await list(`transferId=${transferId}`)).items) expect(j).toEqual((await get(`/${j.id}`)).body);
  });

  it('none, two or a malformed filter is 422', async () => {
    for (const q of ['', '?cursor=', `?transferId=${transferId}&partyId=${noa}`, `?partyId=${noa}&accountId=${wallet}`, `?accountId=${wallet}&transferId=`, '?accountId=nope', '?partyId=', `?transferId=${transferId}x`]) {
      expect(await get(q), q).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
    }
  });

  describe('paging', () => {
    const owner = uuidv7();
    const many = uuidv7();
    let first: string, second: string, order: string[];
    beforeAll(async () => {
      [first, second] = [await account('wallet', 'USD', owner), await account('pending', 'USD', owner)];
      order = await burst(120, first, second, many);
      before = await snapshot();
    });

    it('120 journals of one instant page 50, 50 and 20 with no gap and no repeat, by every filter', async () => {
      for (const q of [`accountId=${first}`, `accountId=${second}`, `partyId=${owner}`, `transferId=${many}`]) {
        const all = await pages(q);
        expect(all.map((p) => p.items.length), q).toEqual([50, 50, 20]);
        expect(all.flatMap(idsOf), q).toEqual(order);
      }
    });

    it('a journal posted between two pages moves nothing on the second', async () => {
      const one = await list(`partyId=${owner}`);
      await burst(1, first, second);
      before = await snapshot();
      expect(idsOf(await list(`partyId=${owner}&cursor=${one.nextCursor}`))).toEqual(order.slice(50, 100));
    });

    it('a malformed cursor, and one given for another filter, are 422', async () => {
      const cursor = (await list(`accountId=${first}`)).nextCursor!;
      const enc = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
      const mine = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
      const [key] = Object.entries(mine).find(([, v]) => typeof v === 'string' && /^\d+$/.test(v))!;
      const bad = ['nope', '%00', enc('null'), enc('[]'), enc('{}'), enc('{'), `${cursor}x`, ...['0', '-1', '1.5', '1e3', ' 1', 'x', '9223372036854775808', '99999999999999999999', 7, null].map((v) => enc({ ...mine, [key]: v }))];
      for (const c of bad) expect(await get(`?accountId=${first}&cursor=${c}`), c).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } });
      for (const q of [`accountId=${second}`, `partyId=${owner}`, `transferId=${many}`, `partyId=${first}`]) expect(await get(`?${q}&cursor=${cursor}`), q).toMatchObject({ status: 422 });
    });
  });
});

describe('every journal read (T-1808)', () => {
  const urls = () => [`/${p2p}`, `?transferId=${transferId}`, `?partyId=${noa}`, `?accountId=${wallet}`];

  it('is for the finance role: another staff role and a member are 403, no token is 401', async () => {
    const member = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, noa), roles: ['member'], deviceId: 'd1' });
    before = await snapshot();
    const as = (path: string, headers: Record<string, string>) => dispatch(app, { method: 'GET', url: `/v1/admin/ledger/journals${path}`, headers, rawBody: '', now: NOW });
    for (const url of [...urls(), '/nope', '']) {
      for (const role of ['admin', 'compliance', 'ops', 'support']) expect(await get(url, [role]), `${role} ${url}`).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      expect((await as(url, { authorization: `Bearer ${member.accessToken}` })).status, url).toBe(403);
      expect((await as(url, {})).status, url).toBe(401);
    }
    for (const url of urls()) expect((await get(url, ['finance', 'support'])).status, url).toBe(200);
  });

  it('carries neither the metadata nor the idempotency key', async () => {
    for (const url of urls()) {
      const r = await get(url);
      const text = JSON.stringify(r.body);
      expect(text, url).toContain(p2p);
      for (const word of [MARKER, 'metadata', 'idempotencyKey', 'idempotency_key']) expect(text, url).not.toContain(word);
    }
  });

  it('sends only selects to the ledger, with no lock and no transaction', async () => {
    for (const url of urls()) {
      statements.length = 0;
      await get(url);
      const ledger = statements.filter((s) => /\bledger\./.test(s));
      expect(ledger.length, url).toBeGreaterThan(0);
      for (const s of ledger) expect(s.trim(), url).toMatch(/^select\b/);
      for (const s of statements) expect(s, url).not.toMatch(/^begin$|\bfor (no key )?(update|share)\b|\block\b/i);
    }
  });
});
