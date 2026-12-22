// TST-WAL-015, TST-INS-030 accepting a funding link, either kind (T-1369, REQ-WAL-015, REQ-INS-030): `GET /funding-link-invites/{token}`
// previews and `POST .../accept` records the one active link. A funder's invite is accepted by the member; an institution's link by
// the funder, who must have passed T1 (owner Q8). The order is pinned: self-accept 422, then replay 200 / used or expired 409, then
// T1 403, then the record. The accept is one conditional update on an open, unexpired invite; nothing else is written.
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
import { FundingLinks } from './funding-links.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const DAY = 24 * 3_600_000;
let db: TestDatabase;
let app: App;
let off: App; // wallet.funderLink off
let sim: SimulatorHost;
let institutionId: string;
const people: Record<string, { partyId: string }> = {};
const bearers = new Map<App, Record<string, string>>();
let seq = 0;

const callOn = (a: App, who: string, method: string, url: string, key?: string, now = NOW) =>
  dispatch(a, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${bearers.get(a)![who]!}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: '', now });
const preview = (who: string, token: string, a: App = app) => callOn(a, who, 'GET', `/funding-link-invites/${token}`);
const accept = (who: string, token: string, key = `accept-key-${++seq}-xxxx`, a: App = app) => callOn(a, who, 'POST', `/funding-link-invites/${token}/accept`, key);
const code = (r: { body?: unknown }) => (r.body as { code: string }).code;
const body = (r: { body?: unknown }) => r.body as Record<string, unknown>;
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, args)).rows[0]!.n;
const links = (member: string, funder: string) => count(`billing.funding_link where member_party_id = $1 and funder_party_id = $2 and status = 'active'`, [people[member]!.partyId, people[funder]!.partyId]);
const audits = () => count(`audit.entry where action = 'funding_link.created'`);
const statusOf = async (token: string) => (await db.query<{ status: string }>('select status from billing.funding_link_invite where token_hash = $1', [sha256Url(token)])).rows[0]!.status;
const tokenOf = (to: string) => new URL(sim.simulators.notify.sent.filter((n) => n.to === to).at(-1)!.data['inviteUrl']!).searchParams.get('token')!;
const verify = (partyId: string) =>
  db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);

async function person(who: string, o: { first?: string; last?: string; verified?: boolean } = {}): Promise<void> {
  const partyId = uuidv7(NOW);
  people[who] = { partyId };
  for (const a of [app, off]) bearers.set(a, { ...bearers.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, partyId), deviceId: 'phone', roles: ['member'] })).accessToken });
  if (o.first) await app.services.displayNames.set(partyId, { firstName: o.first, lastName: o.last ?? 'Example' }, NOW);
  if (o.verified) await verify(partyId);
}

/** An institution's open link for the member's enrolment, seeded directly (T-1370 sends them later). */
async function institutionLink(member: string, o: { enrolment?: string; memberParty?: string | null } = {}): Promise<{ token: string; inviteId: string; orgMemberId: string }> {
  const n = ++seq;
  const orgMemberId = uuidv7(NOW);
  const token = `inst-link-token-${String(n).padStart(6, '0')}`;
  const inviteId = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Dana Roster-Surname', $3, $4)`, [orgMemberId, institutionId, o.memberParty === null ? null : (o.memberParty ?? people[member]!.partyId), o.enrolment ?? 'active']);
  await db.query(
    `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
     values ($1, $2, 'from_institution', $3, $4, $5, 'h', $6, 'open', $7, $8, $9, $8)`,
    [inviteId, `inst-key-${String(n).padStart(6, '0')}`, people[member]!.partyId, orgMemberId, institutionId, sha256Url(token), new Date(NOW.getTime() + 7 * DAY), NOW, uuidv7(NOW)],
  );
  return { token, inviteId, orgMemberId };
}


beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  const base = { db, fundingInviteRatePerMinute: 100, registry: sim.registry, market: 'US' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW };
  app = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': true }) });
  off = createApp({ ...base, flags: new StaticFlags(undefined, { 'wallet.funderLink': false }) });
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institutionId]);
  await person('ben', { first: 'Ben', last: 'Cohen', verified: true });
  await person('dana', { first: 'Dana', last: 'Lewis' });
  await person('carol', { first: 'Carol' });
  await person('paul', { first: 'Paul', verified: true });
  await person('quinn', { first: 'Quinn' });
  await person('rita', { first: 'Rita', verified: true });
  await person('sam', { first: 'Sam', verified: true });
}, 60_000);
afterAll(async () => db.close());

const send = async (sender: string, phone: string, memberName = 'Dana Example'): Promise<{ token: string; id: string }> => {
  const r = await dispatch(app, { method: 'POST', url: '/v1/funding-link-invites', headers: { authorization: `Bearer ${bearers.get(app)![sender]!}`, 'idempotency-key': `send-${++seq}-${sender}-xx` }, rawBody: JSON.stringify({ memberName, phone }), now: NOW });
  expect(r.status).toBe(201);
  return { token: tokenOf(phone), id: (r.body as FundingLinkInvite).id };
};

describe('a funder invites a member, who accepts (TST-WAL-015, T-1369)', () => {
  it('Dana previews Ben\'s invite and accepts: one active link Ben to Dana, the invite accepted with her id, one audit row, funderCandidates is [Ben]', async () => {
    const { token } = await send('ben', '+15555550201');
    const p = await preview('dana', token);
    expect(p.status).toBe(200);
    expect(p.body).toEqual({ kind: 'from_funder', status: 'open', expiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString(), funderName: 'Ben C.', memberName: 'Dana Example' });
    expect(JSON.stringify(p.body)).not.toContain(token);
    const audit0 = await audits();
    const r = await accept('dana', token, 'dana-accepts-0001');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ linkId: expect.any(String), role: 'member', otherName: 'Ben C.' });
    expect(await links('dana', 'ben')).toBe(1);
    const inv = (await db.query<{ status: string; member_party_id: string; link_id: string; decided_at: Date | null }>('select status, member_party_id, link_id, decided_at from billing.funding_link_invite where token_hash = $1', [sha256Url(token)])).rows[0]!;
    expect(inv).toMatchObject({ status: 'accepted', member_party_id: people['dana']!.partyId, link_id: body(r)['linkId'] });
    expect(inv.decided_at).not.toBeNull();
    expect(await audits()).toBe(audit0 + 1);
    const entry = (await db.query<{ actor_id: string; actor_role: string; subject: string; payload: unknown }>(`select actor_id, actor_role, subject, payload from audit.entry where action = 'funding_link.created' order by seq desc limit 1`)).rows[0]!;
    // The actor is the acceptor (the consumer token's role is `member` for both kinds); `payload.kind` says which side that is.
    expect(entry).toMatchObject({ actor_id: people['dana']!.partyId, actor_role: 'member', subject: body(r)['linkId'], payload: { kind: 'from_funder' } });
    expect(entry.payload).toEqual({ kind: 'from_funder' });
    expect(JSON.stringify(entry.payload)).not.toMatch(/Dana|Ben|5555550201/);
    expect(await new FundingLinks({ db, flags: app.services.flags }).funderCandidates(people['dana']!.partyId)).toEqual([{ partyId: people['ben']!.partyId, source: 'funder_invite' }]);
    // The same key again, and a new key by Dana: the same link, one row, one audit row.
    const again = await accept('dana', token, 'dana-accepts-0001');
    const fresh = await accept('dana', token);
    for (const x of [again, fresh]) expect([x.status, body(x)['linkId']]).toEqual([200, body(r)['linkId']]);
    expect(await links('dana', 'ben')).toBe(1);
    expect(await audits()).toBe(audit0 + 1);
    // Carol after: 409. The sender reading it later still sees accepted.
    const late = await accept('carol', token);
    expect([late.status, code(late)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(body(late)['detail']).toBe('This link was already used');
    expect((await preview('carol', token)).body).toMatchObject({ status: 'accepted' });
  });

  it('Ben accepting his own invite: 422 VALIDATION_FAILED, nothing written', async () => {
    const { token } = await send('ben', '+15555550202');
    const audit0 = await audits();
    const r = await accept('ben', token);
    expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    expect(body(r)['detail']).toBe('You sent this link: the person it was sent to accepts it');
    expect(await statusOf(token)).toBe('open');
    expect(await audits()).toBe(audit0);
    expect(await count('billing.funding_link where funder_party_id = $1 and member_party_id = $1', [people['ben']!.partyId])).toBe(0);
  });

  it('an unverified member accepts a funder invite: only the sender is checked, at send', async () => {
    const { token } = await send('ben', '+15555550203');
    const r = await accept('quinn', token);
    expect([r.status, body(r)['role']]).toEqual([200, 'member']);
    expect(await links('quinn', 'ben')).toBe(1);
  });

  it('a link already active for the pair answers that link and still marks the second invite accepted, with no audit row', async () => {
    const first = await send('rita', '+15555550204');
    const a = await accept('sam', first.token);
    const second = await send('rita', '+15555550205');
    const audit0 = await audits();
    const b = await accept('sam', second.token);
    expect([b.status, body(b)['linkId']]).toEqual([200, body(a)['linkId']]);
    expect(await statusOf(second.token)).toBe('accepted');
    expect(await links('sam', 'rita')).toBe(1);
    expect(await audits()).toBe(audit0);
  });
});

describe('the institution link, accepted by a T1-verified funder (TST-INS-030, T-1369, owner Q8)', () => {
  it('Paul previews Dana\'s link (institution, "Dana L.", no roster name) and accepts: role funder, one link Paul to Dana, org.member.funder_party_id still null', async () => {
    const { token, inviteId, orgMemberId } = await institutionLink('dana');
    const p = await preview('paul', token);
    expect(p.body).toEqual({ kind: 'from_institution', status: 'open', expiresAt: new Date(NOW.getTime() + 7 * DAY).toISOString(), institutionName: 'Yeshivat Example', memberName: 'Dana L.', needsVerification: false });
    expect(JSON.stringify(p.body)).not.toMatch(/Roster|Surname/);
    const r = await accept('paul', token, 'paul-accepts-0001');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ linkId: expect.any(String), role: 'funder', otherName: 'Dana L.' });
    expect(await links('dana', 'paul')).toBe(1);
    const inv = (await db.query<{ status: string; funder_party_id: string; link_id: string }>('select status, funder_party_id, link_id from billing.funding_link_invite where id = $1', [inviteId])).rows[0]!;
    expect(inv).toEqual({ status: 'accepted', funder_party_id: people['paul']!.partyId, link_id: body(r)['linkId'] });
    expect((await db.query<{ funder_party_id: string | null }>('select funder_party_id from org.member where id = $1', [orgMemberId])).rows[0]!.funder_party_id).toBeNull();
    expect((await db.query<{ source: string }>('select source from billing.funding_link where id = $1', [body(r)['linkId']])).rows[0]!.source).toBe('institution_link');
    const entry = (await db.query<{ actor_id: string; actor_role: string; payload: unknown }>(`select actor_id, actor_role, payload from audit.entry where subject = $1`, [body(r)['linkId']])).rows[0]!;
    expect(entry).toMatchObject({ actor_id: people['paul']!.partyId, actor_role: 'member' });
    expect(entry.payload).toEqual({ kind: 'from_institution' });
  });

  it('Quinn (no T1) previews needsVerification true and is refused 403 with nothing written; after T1 the same key accepts', async () => {
    const { token } = await institutionLink('dana');
    expect(body(await preview('quinn', token))['needsVerification']).toBe(true);
    const audit0 = await audits();
    const no = await accept('quinn', token, 'quinn-accepts-0001');
    expect([no.status, code(no)]).toEqual([403, 'FORBIDDEN']);
    expect(body(no)['detail']).toBe('Linking yourself as a funder needs your identity verified first (T1)');
    expect(await links('dana', 'quinn')).toBe(0);
    expect(await audits()).toBe(audit0);
    expect(await statusOf(token)).toBe('open');
    await verify(people['quinn']!.partyId);
    expect(body(await preview('quinn', token))['needsVerification']).toBe(false);
    const yes = await accept('quinn', token, 'quinn-accepts-0001');
    expect([yes.status, body(yes)['role']]).toEqual([200, 'funder']);
    expect(await links('dana', 'quinn')).toBe(1);
    expect(await audits()).toBe(audit0 + 1);
  });

  it('Dana, the member, accepting her own link unverified: 422 (self-accept first), not 403', async () => {
    const { token } = await institutionLink('dana');
    const r = await accept('dana', token);
    expect([r.status, code(r)]).toEqual([422, 'VALIDATION_FAILED']);
    expect(body(r)['detail']).toBe('This link is for your funder');
    expect(await statusOf(token)).toBe('open');
  });

  it('Paul loses T1 and accepts again with a new key: 200, the same link (replay before the T1 check), nothing written', async () => {
    await person('uri', { first: 'Uri', verified: true });
    const { token } = await institutionLink('dana');
    const first = await accept('uri', token);
    expect(first.status).toBe(200);
    await db.query(`update identity.kyc_session set status = 'rejected' where party_id = $1`, [people['uri']!.partyId]);
    const audit0 = await audits();
    const again = await accept('uri', token);
    expect([again.status, body(again)['linkId']]).toEqual([200, body(first)['linkId']]);
    expect(await audits()).toBe(audit0);
    // Someone else, even verified, is refused: already used.
    const other = await accept('rita', token);
    expect([other.status, body(other)['detail']]).toEqual([409, 'This link was already used']);
  });

  it('the enrolment removed, or handed to another party, before the accept: preview expired, accept 409, no link', async () => {
    const removed = await institutionLink('dana', { enrolment: 'removed' });
    expect(body(await preview('paul', removed.token))['status']).toBe('expired');
    const r = await accept('paul', removed.token);
    expect([r.status, code(r)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect(body(r)['detail']).toBe('This link has expired');
    const moved = await institutionLink('dana', { memberParty: uuidv7(NOW) });
    expect(body(await preview('paul', moved.token))['status']).toBe('expired');
    expect((await accept('paul', moved.token)).status).toBe(409);
    expect(await statusOf(removed.token)).toBe('open');
    expect(await count(`billing.funding_link where source = 'institution_link' and invite_id in ($1, $2)`, [removed.inviteId, moved.inviteId])).toBe(0);
  });
});

describe('tokens that do not open, and the writes an accept never makes (T-1369)', () => {
  it('malformed and unknown tokens: 404 NOT_FOUND on preview and accept, the same detail', async () => {
    const answers = [];
    for (const t of ['short', `${'a'.repeat(65)}`, 'has.dots.in.it.xxxxxxxxxx', 'unknown-token-0123456789']) {
      const p = await preview('dana', t);
      const a = await accept('dana', t);
      for (const r of [p, a]) expect([r.status, code(r)], t).toEqual([404, 'NOT_FOUND']);
      answers.push(body(p)['detail'], body(a)['detail']);
    }
    expect(new Set(answers).size).toBe(1);
  });

  it('a rotated token (the hash replaced) no longer opens the invite', async () => {
    const { token, id } = await send('ben', '+15555550211');
    await db.query('update billing.funding_link_invite set token_hash = $2 where id = $1', [id, sha256Url('rotated-away-0123456789')]);
    expect([(await preview('dana', token)).status, (await accept('dana', token)).status]).toEqual([404, 404]);
    expect(await links('dana', 'ben')).toBe(1); // the earlier test's link only
  });

  it('cancelled reads expired: preview and accept 409 This link has expired, nothing written', async () => {
    const { token, id } = await send('ben', '+15555550212');
    const c = await callOn(app, 'ben', 'POST', `/funding-link-invites/${id}/cancel`);
    expect(c.status).toBe(200);
    expect(body(await preview('carol', token))['status']).toBe('expired');
    const r = await accept('carol', token);
    expect([r.status, body(r)['detail']]).toEqual([409, 'This link has expired']);
    expect(await links('carol', 'ben')).toBe(0);
    expect(await statusOf(token)).toBe('cancelled');
  });

  it('8 days later the open invite reads expired: accept 409 and the row stays open; the service answers (the bearer would be stale)', async () => {
    const { token } = await send('ben', '+15555550213');
    const later = new Date(NOW.getTime() + 8 * DAY);
    const s = app.services.fundingLinkInvites;
    expect(await s.preview(token, people['carol']!.partyId, later)).toMatchObject({ status: 'expired' });
    await expect(s.accept(token, people['carol']!.partyId, later)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This link has expired' });
    expect(await statusOf(token)).toBe('open');
    expect(await links('carol', 'ben')).toBe(0);
  });

  it('two concurrent accepts of one invite by Dana and Carol: exactly one link, the other 409', async () => {
    const { token } = await send('rita', '+15555550214');
    const [a, b] = await Promise.all([accept('dana', token), accept('carol', token)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await links('dana', 'rita') + (await links('carol', 'rita'))).toBe(1);
    expect(await count('billing.funding_link where invite_id = (select id from billing.funding_link_invite where token_hash = $1)', [sha256Url(token)])).toBe(1);
  });

  it('no membership, card, ledger or transfer row is written by an accept', async () => {
    const tables = ['billing.membership', 'cards.card', 'ledger.journal', 'ledger.posting', 'ops.transfer'];
    const before = await Promise.all(tables.map((t) => count(t)));
    const { token } = await send('sam', '+15555550215');
    expect((await accept('carol', token)).status).toBe(200);
    const inst = await institutionLink('dana');
    expect((await accept('rita', inst.token)).status).toBe(200);
    expect(await Promise.all(tables.map((t) => count(t)))).toEqual(before);
  });

  it('flag off: preview and accept 404 FEATURE_OFF, nothing changed', async () => {
    const { token } = await send('ben', '+15555550216');
    for (const r of [await preview('dana', token, off), await accept('dana', token, 'off-key-0000001', off)]) expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
    expect(await statusOf(token)).toBe('open');
  });

  it('an Idempotency-Key under 8 characters answers 422 and writes nothing', async () => {
    const { token } = await send('ben', '+15555550217');
    expect((await accept('dana', token, 'short')).status).toBe(422);
    expect(await statusOf(token)).toBe('open');
  });
});
