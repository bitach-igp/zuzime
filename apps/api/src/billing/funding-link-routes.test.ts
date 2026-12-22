// TST-WAL-015 each side sees and ends its funding links (T-1371, REQ-WAL-015): `GET /funding-links` lists the caller's active links in
// both directions with the other party's display name only; `DELETE /funding-links/{id}` lets either party end one (204, idempotent,
// one audit row), a non-party and an unknown id answer 404 alike, and ending never touches a per-diem view already confirmed (Q7).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { StaticFlags } from './capabilities.ts';
import { FundingLinks, type LinkSource } from './funding-links.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const PROVIDER = 'sim';
let db: TestDatabase;
let app: App;
let off: App; // wallet.funderLink off
let links: FundingLinks;
let seq = 0;
const people: Record<string, { partyId: string }> = {};
const bearers = new Map<App, Record<string, string>>();
const IDS = { eli: '', dana: '' };

const call = (a: App, who: string, method: string, url: string) =>
  dispatch(a, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${bearers.get(a)![who]!}` }, rawBody: '', now: NOW });
const list = (who: string, a: App = app) => call(a, who, 'GET', '/funding-links');
const end = (who: string, id: string, a: App = app) => call(a, who, 'DELETE', `/funding-links/${id}`);
type Side = { linkId: string; name?: string; since: string };
const lists = (r: { body?: unknown }) => r.body as { funders: Side[]; funded: Side[] };
const code = (r: { body?: unknown }) => (r.body as { code: string }).code;
const ended = async () => (await db.query<{ n: string }>(`select count(*) as n from audit.entry where action = 'funding_link.ended'`)).rows[0]!.n;

async function person(who: string, first?: string, last?: string): Promise<void> {
  const partyId = uuidv7(NOW);
  people[who] = { partyId };
  for (const a of [app, off]) bearers.set(a, { ...bearers.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
  if (first) await app.services.displayNames.set(partyId, { firstName: first, lastName: last ?? 'Example' }, NOW);
}

/** A link through T-1367's `record`, as an accepted invite would leave it. */
async function link(member: string, funder: string, source: LinkSource = 'funder_invite'): Promise<string> {
  const inviteId = uuidv7(NOW);
  const n = ++seq;
  await db.query(
    `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
     values ($1, $2, 'from_funder', $3, 'Member', 'email', $4, $5, 'open', $6, $6, $3, $6)`,
    [inviteId, `key-${n}-00000000`, people[funder]!.partyId, `m${n}@example.com`, `hash-${inviteId}`, NOW],
  );
  return (await db.transaction((tx) => links.record(tx, { inviteId, memberPartyId: people[member]!.partyId, funderPartyId: people[funder]!.partyId, source }, NOW))).linkId;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  // T-1388: the per-diem account binding the funded listing needs (`wallet.perDiem` on, a member-account provider bound for the market).
  host.registry.register('member-account', PROVIDER, () => new MemberAccountSimulator(fixedClock('2026-10-01T00:00:00Z')));
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  const base = { db, registry: host.registry, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': true, 'wallet.perDiem': true }) });
  off = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  links = new FundingLinks({ db, flags: app.services.flags });
  await person('dana', 'Dana', 'Levi');
  await person('ben', 'Ben', 'Katz');
  await person('carol', 'Carol', 'Cohen');
  await person('eli'); // no display name
}, 60_000);
afterAll(async () => db.close());

describe('each side sees and ends its funding links (TST-WAL-015, T-1371)', () => {
  let benLink = '';
  let eliLink = '';

  it('Dana lists Ben (active) and Eli (as funder), not Carol (ended); Ben lists Dana; no party id, phone or email anywhere', async () => {
    benLink = await link('dana', 'ben');
    const carolLink = await link('dana', 'carol');
    expect((await links.end(carolLink, people['carol']!.partyId, NOW)).result).toBe('ended');
    eliLink = await link('eli', 'dana', 'institution_link');
    const r = await list('dana');
    expect(r.status).toBe(200);
    const body = lists(r);
    expect(body.funders).toEqual([{ linkId: benLink, name: 'Ben K.', since: NOW.toISOString() }]);
    expect(body.funded).toEqual([{ linkId: eliLink, since: NOW.toISOString() }]); // Eli has no display name: `name` absent
    const text = JSON.stringify(r.body);
    for (const id of Object.values(people)) expect(text).not.toContain(id.partyId);
    expect(text).not.toMatch(/phone|email|partyId|plan|balance/i);
    const ben = lists(await list('ben'));
    expect(ben.funded).toEqual([{ linkId: benLink, name: 'Dana L.', since: NOW.toISOString() }]);
    expect(ben.funders).toEqual([]);
  });

  it('Dana ends Ben\'s link: 204, one audit row, Ben\'s list drops it, funderCandidates drops Ben; a second DELETE is 204 with no second row', async () => {
    const before = Number(await ended());
    const r = await end('dana', benLink);
    expect(r.status).toBe(204);
    expect(Number(await ended())).toBe(before + 1);
    const row = (await db.query<{ actor_id: string; subject: string; payload: { by?: string } }>(`select actor_id, subject, payload from audit.entry where action = 'funding_link.ended' order by seq desc limit 1`)).rows[0]!;
    expect([row.actor_id, row.subject, row.payload.by]).toEqual([people['dana']!.partyId, benLink, 'member']);
    expect(lists(await list('ben')).funded).toEqual([]);
    expect(lists(await list('dana')).funders).toEqual([]);
    expect((await links.funderCandidates(people['dana']!.partyId)).map((c) => c.partyId)).not.toContain(people['ben']!.partyId);
    expect((await end('dana', benLink)).status).toBe(204);
    expect((await end('ben', benLink)).status).toBe(204); // already ended, still his own link
    expect(Number(await ended())).toBe(before + 1);
  });

  it('Ben ending his own link instead: 204, one audit row by funder, a repeat 204 with none', async () => {
    const id = await link('dana', 'ben');
    const before = Number(await ended());
    expect((await end('ben', id)).status).toBe(204);
    expect(Number(await ended())).toBe(before + 1);
    expect((await db.query<{ payload: { by?: string } }>(`select payload from audit.entry where action = 'funding_link.ended' order by seq desc limit 1`)).rows[0]!.payload.by).toBe('funder');
    expect((await end('ben', id)).status).toBe(204);
    expect(Number(await ended())).toBe(before + 1);
    expect((await links.funderCandidates(people['dana']!.partyId)).map((c) => c.partyId)).not.toContain(people['ben']!.partyId);
  });

  it('Q7: a per-diem view Dana confirmed for Ben survives the link ending', async () => {
    IDS.dana = people['dana']!.partyId;
    const id = await link('dana', 'ben');
    const inst = uuidv7(NOW);
    IDS.eli = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Alef', 'IL')`, [inst]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Roster Fullname', $3, $4, 'active')`, [IDS.eli, inst, IDS.dana, people['ben']!.partyId]);
    expect((await end('dana', id)).status).toBe(204);
    // The read path the funder uses (T-1359), not the column: Ben still lists E1.
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: IDS.eli, provider: PROVIDER, externalId: `acct-${IDS.eli}` });
    const listed = await call(app, 'ben', 'GET', '/funded-per-diems');
    expect(listed.status).toBe(200);
    expect((listed.body as { items: { enrolmentId: string }[] }).items.map((i) => i.enrolmentId)).toEqual([IDS.eli]);
  });

  it('the end and its audit row are one transaction: when the audit write throws, the DELETE fails and the link stays active', async () => {
    const id = await link('dana', 'ben');
    const before = Number(await ended());
    const spy = vi.spyOn(app.services.audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    const r = await end('dana', id);
    spy.mockRestore();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect((await db.query<{ status: string }>('select status from billing.funding_link where id = $1', [id])).rows[0]!.status).toBe('active');
    expect(Number(await ended())).toBe(before);
    expect((await end('dana', id)).status).toBe(204); // a retry works
  });

  it('Carol (not a party), a random id and a malformed id answer 404 NOT_FOUND alike, nothing changed', async () => {
    const id = await link('dana', 'ben');
    const before = Number(await ended());
    const results = [await end('carol', id), await end('carol', uuidv7(NOW)), await end('dana', 'not-a-uuid')];
    for (const r of results) expect([r.status, code(r)]).toEqual([404, 'NOT_FOUND']);
    expect(new Set(results.map((r) => (r.body as { detail?: string }).detail)).size).toBe(1);
    expect(Number(await ended())).toBe(before);
    expect((await db.query<{ status: string }>('select status from billing.funding_link where id = $1', [id])).rows[0]!.status).toBe('active');
  });

  it('with wallet.funderLink off both answer 404 FEATURE_OFF and change nothing', async () => {
    const id = await link('eli', 'ben');
    for (const r of [await list('dana', off), await end('ben', id, off)]) expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    expect((await db.query<{ status: string }>('select status from billing.funding_link where id = $1', [id])).rows[0]!.status).toBe('active');
  });
});

describe('one FundingLinks in the composition root (T-1388)', () => {
  it('app.ts builds `new FundingLinks(` exactly once and the services expose it', () => {
    const source = readFileSync(new URL('../app.ts', import.meta.url), 'utf8');
    expect(source.split('new FundingLinks(')).toHaveLength(2);
    expect(app.services.fundingLinks).toBeInstanceOf(FundingLinks);
  });
});
