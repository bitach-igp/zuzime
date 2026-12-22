// Customer search and Customer 360 through /admin/customers (T-0907, ADR-013), end to end over the
// dispatcher and PGlite. The model is assembled from the identity repository, billing, the ledger,
// ops cases, legal consents, agent grants and the audit chain; it never carries a full phone or a PAN.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { staffFor } from '../test-staff.ts';
import { maskPhone, type Customer360, type CustomerSummary } from './customers.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-01T09:00:00Z');
const T0 = new Date('2026-10-01T09:00:00Z');
const identity = new InMemoryIdentityRepository();
const noa = uuidv7(T0);
const dana = uuidv7(T0);
const NOA_PHONE = '+972501234567';
const DANA_PHONE = '+12125550123';
const institution = uuidv7(T0);
/** The flags the app reads; one test turns the risk level on. */
let riskTierOn = false;
const defaults = new StaticFlags();
const flags = { isOn: (k: string) => (k === 'compliance.riskTierChange' ? riskTierOn : defaults.isOn(k)), keys: () => defaults.keys() };

const staffToken = async (sub: string, roles: string[] = ['ops']) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (url: string, token?: string) => dispatch(app, { method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: NOW });
const search = async (q: string) => (await call(`/v1/admin/customers?q=${encodeURIComponent(q)}`, await staffToken('ops-1'))).body as { items: CustomerSummary[] };

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', identity, staffJwks: [jwk], flags, clock: () => NOW });
  const s = app.services;

  await identity.createUser({ partyId: noa, phone: NOA_PHONE, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  await identity.createUser({ partyId: dana, phone: DANA_PHONE, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  await identity.setRestriction(noa, '2026-11-02T00:00:00Z', 'otp_recovery');

  // Roster: Noa is on Yeshivat Example's list under her name; Dana invited by email.
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  const memberRow = uuidv7(T0);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, 'active')`, [memberRow, institution, noa, dana]);
  await db.query(`insert into org.invite (id, idempotency_key, member_id, channel, recipient_hash, token_hash, status, sent_at, expires_at) values ($1, 'inv-1', $2, 'email', $3, 'tok-1', 'accepted', $4, $5)`, [uuidv7(T0), memberRow, createHash('sha256').update('noa@example.com').digest('base64url'), T0, NOW]);

  // Billing: Dana funds Noa's club membership.
  await s.plans.ensurePlan('club', 'Zuz');
  await s.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await s.memberships.create({ idempotencyKey: 'm-noa', memberPartyId: noa, funderPartyId: dana, funderEmail: 'dana@example.com', planCode: 'club' }, T0);

  // Ledger: a $100 load and a $20 hold on Noa's USD purse; nothing in ILS.
  await s.accounts.provisionMember(noa);
  const wallet = await s.accounts.memberAccount(noa, 'wallet', 'USD');
  const pending = await s.accounts.memberAccount(noa, 'pending', 'USD');
  const partner = await s.accounts.systemAccount('partner_settlement', 'USD');
  await s.ledger.post({ idempotencyKey: 'load:noa', kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: wallet, currency: 'USD', amountMinor: -10_000n }] });
  await s.ledger.post({ idempotencyKey: 'hold:noa', kind: 'auth_hold', postings: [{ accountId: wallet, currency: 'USD', amountMinor: 2_000n }, { accountId: pending, currency: 'USD', amountMinor: -2_000n }] });

  // Ops: one open balance break on Noa's wallet, one resolved; a recon break with no party.
  await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'balance_break', 'bb:open', 'high', 'open', $2, $3)`, [uuidv7(NOW), JSON.stringify({ accountId: wallet, deltaMinor: '1' }), '2026-10-28T06:00:00Z']);
  await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at, resolved_at) values ($1, 'balance_break', 'bb:done', 'high', 'resolved', $2, $3, $3)`, [uuidv7(NOW), JSON.stringify({ accountId: wallet }), '2026-10-20T06:00:00Z']);
  await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'recon_break', 'recon:x', 'medium', 'open', '{}', $2)`, [uuidv7(NOW), '2026-10-29T06:00:00Z']);

  // Legal: terms v1 accepted in Hebrew.
  await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'Terms', 'תנאים', 'b', 'b', 'h1', true, $1, $2, $2)`, [uuidv7(T0), T0]);
  await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h1', 'iphone-1', '203.0.113.9', 'he', $3)`, [uuidv7(T0), noa, T0]);

  // Agent: one live grant and one revoked.
  await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ('https://trip.example/client.json', 'Trip Planner', '{}', $1)`, [T0]);
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, last_used_at) values ($1, 'https://trip.example/client.json', $2, $3, 'active', $4, $5)`, [uuidv7(T0), noa, ['balances:read'], T0, '2026-10-31T20:00:00Z']);
  await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, 'https://trip.example/client.json', $2, $3, 'revoked', $4, $5)`, [uuidv7(T0), noa, ['esim:read'], T0, '2026-10-15T00:00:00Z']);

  // Audit: party-scoped entries use the party id as the subject.
  await s.audit.record({ actorId: dana, actorRole: 'admin', action: 'card.frozen', subject: noa, reason: 'member report', payload: {} }, new Date('2026-10-30T08:00:00Z'));
  await s.audit.record({ actorId: dana, actorRole: 'admin', action: 'card.unfrozen', subject: noa, reason: 'cleared', payload: {} }, new Date('2026-10-30T09:00:00Z'));
}, 60_000);
afterAll(async () => db.close());

describe('GET /admin/customers (search)', () => {
  it('finds by exact phone, party id, roster name and invite email; nothing for the rest', async () => {
    expect((await search(NOA_PHONE)).items.map((c) => c.partyId)).toEqual([noa]);
    expect((await search(noa.toUpperCase())).items.map((c) => c.partyId)).toEqual([noa]);
    expect((await search('noa ex')).items.map((c) => c.partyId)).toEqual([noa]);
    expect((await search('NOA@Example.com')).items.map((c) => c.partyId)).toEqual([noa]);
    expect((await search('0501234567')).items).toEqual([]);
    expect((await search('%')).items).toEqual([]);
    expect((await search('nobody')).items).toEqual([]);
  });

  it('returns summaries with a masked phone and a roster or fallback name', async () => {
    const [c] = (await search(NOA_PHONE)).items;
    expect(c).toEqual({ partyId: noa, displayName: 'Noa Example', phoneMasked: '•••• 4567', status: 'active', locale: 'he', mode: 'member', createdAt: T0.toISOString() });
    expect(JSON.stringify(c)).not.toContain('+972');
    const [f] = (await search(DANA_PHONE)).items;
    expect(f).toMatchObject({ partyId: dana, displayName: 'Member •••• 0123', mode: 'funder', locale: 'en' });
    expect(maskPhone('+12125550123')).toBe('•••• 0123');
  });

  it('needs a staff token and a query', async () => {
    expect((await call('/v1/admin/customers?q=x')).status).toBe(401);
    expect((await call('/v1/admin/customers', await staffToken('ops-1'))).status).toBe(422);
  });
});

describe('GET /admin/customers/{id} (Customer 360)', () => {
  it.each([
    ['finance', true],
    ['compliance', true],
    ['admin', true],
    ['support', false],
    ['ops', false],
  ] as const)('the reason of a risk level change in the audit tail, as %s (T-1912)', async (role, reads) => {
    const party = uuidv7(T0);
    await identity.createUser({ partyId: party, phone: `+1212555${1000 + ['finance', 'compliance', 'admin', 'support', 'ops'].indexOf(role)}`, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
    const actions = ['risk_tier.proposed', 'risk_tier.approved', 'risk_tier.rejected', 'risk_tier.set', 'card.frozen'];
    for (const action of actions) await app.services.audit.record({ actorId: dana, actorRole: 'compliance', action, subject: party, reason: `typed for ${action}`, payload: { from: 'new' } }, NOW);
    const body = (await call(`/v1/admin/customers/${party}`, await staffToken(`risk-${role}`, [role]))).body as Customer360;
    const tail = [...body.audit].reverse();
    expect(tail.map((e) => e.action)).toEqual(actions);
    expect(tail.map((e) => e.reason)).toEqual(actions.map((a) => (reads || !a.startsWith('risk_tier.') ? `typed for ${a}` : '')));
    expect(tail.every((e) => !('payload' in e))).toBe(true);
  });

  it('carries the risk level only while its flag is on (T-1912, TST-ADM-007)', async () => {
    const read = async () => (await call(`/v1/admin/customers/${noa}`, await staffToken('ops-1'))).body as Customer360;
    expect(await read()).not.toHaveProperty('riskTier');
    riskTierOn = true;
    expect((await read()).riskTier).toBe('new');
    await app.services.p2pLimits.setTier(noa, 'trusted', 'system', 'seed', NOW);
    expect((await read()).riskTier).toBe('trusted');
    riskTierOn = false;
    expect(await read()).not.toHaveProperty('riskTier');
  });

  it('reads KYC and cards from where they live (T-0925): the highest approved tier wins, a later pending session does not hide it; cards newest first with active tokens counted, last four only', async () => {
    const party = uuidv7(T0);
    await identity.createUser({ partyId: party, phone: '+12125550188', status: 'active', roles: ['member'], createdAt: T0.toISOString() });
    const session = (id: string, tier: string, status: string, started: string, decided: string | null) =>
      db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, $3, 'US', 'simulator', $4, $5, $5::timestamptz + interval '1 day', $6)`, [id, party, tier, status, started, decided]);
    const kycOf = async () => ((await call(`/v1/admin/customers/${party}`, await staffToken('ops-1'))).body as Customer360).kyc;
    expect(await kycOf()).toEqual({ status: 'none' });
    await session('kyc-1', 'T1', 'rejected', '2026-10-02T09:00:00Z', '2026-10-02T10:00:00Z');
    expect(await kycOf()).toEqual({ status: 'rejected', provider: 'simulator', checkedAt: '2026-10-02T10:00:00.000Z' });
    await session('kyc-2', 'T1', 'approved', '2026-10-03T09:00:00Z', '2026-10-03T10:00:00Z');
    await session('kyc-3', 'T2', 'review', '2026-10-05T09:00:00Z', null);
    expect(await kycOf()).toEqual({ status: 'verified', tier: 'T1', provider: 'simulator', checkedAt: '2026-10-03T10:00:00.000Z' });

    const card = (id: string, last4: string, status: string, issued: string) =>
      db.query(`insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, workflow_id, issued_at) values ($1, $2, 'simulator', $3, 'ch-1', 'virtual', $4, $5, 'USD', $6, $7)`, [id, party, `pc-${id}`, status, last4, `wf-${id}`, issued]);
    const [old, current] = [uuidv7(T0), uuidv7(T0)];
    await card(old, '1111', 'closed', '2026-10-04T09:00:00Z');
    await card(current, '4242', 'active', '2026-10-06T09:00:00Z');
    await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('tok-1', $1, 'apple', 'dev-1', 'active'), ('tok-2', $1, 'google', 'dev-2', 'deleted')`, [current]);
    const c = (await call(`/v1/admin/customers/${party}`, await staffToken('ops-1'))).body as Customer360;
    expect(c.cards).toEqual([
      { id: current, last4: '4242', type: 'virtual', status: 'active', tokens: 1 },
      { id: old, last4: '1111', type: 'virtual', status: 'closed', tokens: 0 },
    ]);
    expect(JSON.stringify(c)).not.toContain('pc-');
  });

  it('assembles memberships, purses, open cases, consents, grants, the recovery hold and the audit tail', async () => {
    const r = await call(`/v1/admin/customers/${noa}`, await staffToken('ops-1'));
    expect(r.status).toBe(200);
    const c = r.body as Customer360;
    expect(c).toMatchObject({ partyId: noa, displayName: 'Noa Example', phoneMasked: '•••• 4567', restrictedUntil: '2026-11-02T00:00:00Z', kyc: { status: 'none' }, cards: [] });
    expect(c.memberships).toEqual([expect.objectContaining({ planCode: 'club', status: 'active', role: 'member', counterpartyId: dana, institutionName: 'Yeshivat Example' })]);
    expect(c.purses).toEqual([
      { id: expect.any(String), currency: 'ILS', available: { minor: '0', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' } },
      { id: expect.any(String), currency: 'USD', available: { minor: '8000', currency: 'USD' }, holds: { minor: '2000', currency: 'USD' } },
    ]);
    expect(c.openCases).toEqual([{ id: expect.any(String), kind: 'balance_break', severity: 'high', status: 'open', openedAt: '2026-10-28T06:00:00.000Z' }]);
    expect(c.consents).toEqual([{ document: 'terms', version: 1, hash: 'h1', acceptedAt: T0.toISOString() }]);
    expect(c.grants.map((g) => [g.clientName, g.scopes[0], g.revokedAt ?? 'live'])).toEqual([
      ['Trip Planner', 'balances:read', 'live'],
      ['Trip Planner', 'esim:read', '2026-10-15T00:00:00.000Z'],
    ]);
    expect(c.audit.map((e) => e.action)).toEqual(['card.unfrozen', 'card.frozen']);
    // No full phone, no card-number-shaped digit run anywhere in the document.
    const json = JSON.stringify(c);
    expect(json).not.toContain(NOA_PHONE);
    expect(json).not.toMatch(/\d{13,19}/);
  });

  it('a funder with no purses or roster row still reads', async () => {
    const c = (await call(`/v1/admin/customers/${dana}`, await staffToken('ops-1'))).body as Customer360;
    expect(c).toMatchObject({ displayName: 'Member •••• 0123', mode: 'funder', purses: [], openCases: [], consents: [], grants: [], audit: [] });
    expect(c.memberships).toEqual([expect.objectContaining({ role: 'funder', counterpartyId: noa })]);
    expect(c.restrictedUntil).toBeUndefined();
  });

  it('404s for an unknown party and never provisions anything on read', async () => {
    const ghost = uuidv7(NOW);
    expect((await call(`/v1/admin/customers/${ghost}`, await staffToken('ops-1'))).status).toBe(404);
    expect((await db.query(`select count(*)::int as n from ledger.account where owner_party_id = $1`, [ghost])).rows[0]).toEqual({ n: 0 });
    expect((await db.query(`select count(*)::int as n from ledger.account where owner_party_id = $1`, [dana])).rows[0]).toEqual({ n: 0 });
  });

  it('refuses a member token', async () => {
    const member = await app.services.tokens.issue({ partyId: noa, roles: ['member'], deviceId: 'd1' });
    const r = await call(`/v1/admin/customers/${noa}`, member.accessToken);
    expect(r.status).toBe(403);
  });
});

// T-1529: the Customer 360 lists the customer's fee authorizations (ADR-019 decision 5) with their revocations,
// read-only. The IP and device are evidence kept in the record and never leave it through this read.
describe('GET /admin/customers/{id} (fee authorizations, T-1529)', () => {
  type FeeAuth = { id: string; holderKind: string; enrolmentId?: string; institutionId: string; institutionName?: string; signerRole: string; agreementVersion: number; agreementHash: string; fee: { minor: string; currency: string }; grantedAt: string; revokedAt?: string; revocationReason?: string };
  const T = new Date('2026-10-02T09:00:00Z');
  const IP = '198.51.100.77';
  const DEVICE = 'device-secret-xyz';
  const HASH2 = 'b'.repeat(64);
  const read = async (party: string) => (await call(`/v1/admin/customers/${party}`, await staffToken('ops-1'))).body as Customer360 & { feeAuthorizations: FeeAuth[] };
  const newParty = async (phone: string) => {
    const id = uuidv7(T);
    await identity.createUser({ partyId: id, phone, status: 'active', roles: ['member'], createdAt: T.toISOString() });
    return id;
  };
  const enrol = async (party: string) => {
    const id = uuidv7(T);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Fee Tester', $3, 'active')`, [id, institution, party]);
    return id;
  };
  const grant = async (o: { party: string; enrolment: string | null; kind?: 'member_enrolment' | 'institution'; role?: 'member' | 'institution_signatory'; version: number; hash: string; fee: bigint; at: string }) => {
    const id = uuidv7(T);
    await db.query(
      `insert into billing.fee_authorization (id, holder_kind, institution_id, enrolment_id, signer_party_id, signer_role, agreement_version, agreement_hash, monthly_fee_minor, currency, ip, device_id, locale, idempotency_key, granted_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'USD', $10, $11, 'en', $12, $13)`,
      [id, o.kind ?? 'member_enrolment', institution, o.enrolment, o.party, o.role ?? 'member', o.version, o.hash, o.fee, IP, DEVICE, `key-${id}`, o.at],
    );
    return id;
  };
  const revoke = async (authId: string, by: string, reason: string, at: string) =>
    db.query(`insert into billing.fee_authorization_revocation (id, authorization_id, revoked_by_party_id, reason, ip, revoked_at) values ($1, $2, $3, $4, $5, $6)`, [uuidv7(T), authId, by, reason, IP, at]);

  beforeAll(async () => {
    await db.query(`insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at) values (2, 'Fee v2', 'v2', 'b', 'b', 500, 'USD', $1, false, $2, $2)`, [HASH2, T]);
  });

  it('C1: a customer with no authorizations has an empty list', async () => {
    expect((await read(dana)).feeAuthorizations).toEqual([]);
  });

  it('C2: a grant, a superseding grant on a new version, then a member revocation: newest first, wire Money, the holder kind and signer role', async () => {
    const party = await newParty('+12125550301');
    const enrolment = await enrol(party);
    const seed = (await db.query<{ hash: string }>(`select hash from billing.fee_agreement_version where version = 1`)).rows[0]!.hash;
    const g1 = await grant({ party, enrolment, version: 1, hash: seed, fee: 0n, at: '2026-10-05T09:00:00Z' });
    const g2 = await grant({ party, enrolment, version: 2, hash: HASH2, fee: 500n, at: '2026-10-10T09:00:00Z' });
    await revoke(g1, party, 'superseded', '2026-10-10T09:00:00Z');
    await revoke(g2, party, 'member', '2026-10-20T09:00:00Z');
    const rows = (await read(party)).feeAuthorizations;
    expect(rows.map((r) => r.id)).toEqual([g2, g1]);
    expect(rows[0]).toEqual({ id: g2, holderKind: 'member_enrolment', enrolmentId: enrolment, institutionId: institution, institutionName: 'Yeshivat Example', signerRole: 'member', agreementVersion: 2, agreementHash: HASH2, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-10-10T09:00:00.000Z', revokedAt: '2026-10-20T09:00:00.000Z', revocationReason: 'member' });
    expect(rows[1]).toMatchObject({ id: g1, agreementVersion: 1, fee: { minor: '0', currency: 'USD' }, revokedAt: '2026-10-10T09:00:00.000Z', revocationReason: 'superseded' });
  });

  it('C2b: a live authorization has no revocation fields; the list is capped at 50', async () => {
    const party = await newParty('+12125550302');
    const enrolment = await enrol(party);
    for (let i = 0; i < 52; i++) await grant({ party, enrolment, version: 2, hash: HASH2, fee: 500n, at: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString() });
    const rows = (await read(party)).feeAuthorizations;
    expect(rows).toHaveLength(50);
    expect(rows[0]!.grantedAt).toBe('2026-10-01T00:51:00.000Z');
    expect(rows[0]).not.toHaveProperty('revokedAt');
    expect(rows[0]).not.toHaveProperty('revocationReason');
  });

  it('C3: the response carries no IP address and no device id', async () => {
    const party = await newParty('+12125550303');
    const enrolment = await enrol(party);
    const g = await grant({ party, enrolment, version: 2, hash: HASH2, fee: 500n, at: '2026-10-11T09:00:00Z' });
    await revoke(g, party, 'member', '2026-10-12T09:00:00Z');
    const json = JSON.stringify(await read(party));
    expect(json).toContain(g);
    expect(json).not.toContain(IP);
    expect(json).not.toContain(DEVICE);
    expect(json).not.toMatch(/"(ip|deviceId|device_id)"/);
  });

  it('C4: with billing.monthlyFee off the evidence is still returned', async () => {
    const party = await newParty('+12125550304');
    const enrolment = await enrol(party);
    await grant({ party, enrolment, version: 2, hash: HASH2, fee: 500n, at: '2026-10-13T09:00:00Z' });
    expect(await app.services.flags.isOn('billing.monthlyFee')).toBe(false);
    expect((await read(party)).feeAuthorizations).toHaveLength(1);
  });

  it('C7: an institution holder row signed by the customer as institution_signatory is listed with its kind, no enrolment, and the institution name', async () => {
    const party = await newParty('+12125550307');
    const g = await grant({ party, enrolment: null, kind: 'institution', role: 'institution_signatory', version: 2, hash: HASH2, fee: 500n, at: '2026-10-14T09:00:00Z' });
    const rows = (await read(party)).feeAuthorizations;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: g, holderKind: 'institution', signerRole: 'institution_signatory', institutionId: institution, institutionName: 'Yeshivat Example' });
    expect(rows[0]).not.toHaveProperty('enrolmentId');
  });

  it("shows another party's member-enrolment grant on this customer's enrolment, and not a stranger's", async () => {
    const party = await newParty('+12125550308');
    const stranger = await newParty('+12125550309');
    const enrolment = await enrol(party);
    const other = await enrol(stranger);
    const mine = await grant({ party: stranger, enrolment, version: 2, hash: HASH2, fee: 500n, at: '2026-10-15T09:00:00Z' });
    await grant({ party: stranger, enrolment: other, version: 2, hash: HASH2, fee: 500n, at: '2026-10-15T10:00:00Z' });
    expect((await read(party)).feeAuthorizations.map((r) => r.id)).toEqual([mine]);
  });
});

// T-0775: a name or invite-email search reads the users it found in one identity read, and answers what it
// answered when it read them one by one: the order the roster query gave, a roster row whose account is
// gone left out, a member on two roster rows once.
describe('GET /admin/customers (name search reads its users together, T-0775)', () => {
  const T = new Date('2026-10-02T09:00:00Z');
  const ids = Array.from({ length: 6 }, () => uuidv7(T));
  const gone = uuidv7(T); // on the roster, no account
  const tail = (i: number) => String(2000 + i);
  const rosterOrder = async () => (await db.query<{ member_party_id: string }>(`select distinct member_party_id from org.member where member_party_id is not null and member_name ilike '%zelig tester%' limit 20`)).rows.map((r) => r.member_party_id);

  beforeAll(async () => {
    for (const [i, id] of ids.entries()) {
      await identity.createUser({ partyId: id, phone: `+97250300${tail(i)}`, status: i === 2 ? 'restricted' : 'active', roles: ['member'], createdAt: T.toISOString() });
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, $3, $4, 'active')`, [uuidv7(T), institution, `Zelig Tester ${i}`, id]);
    }
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Zelig Tester Gone', $3, 'active')`, [uuidv7(T), institution, gone]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Zelig Tester Again', $3, 'active')`, [uuidv7(T), institution, ids[0]]); // the same member on a second row
  });

  /** How many times the search went to the identity repository for the users it found. */
  const reads = async (fn: () => Promise<unknown>): Promise<number> => {
    const spies = [vi.spyOn(identity, 'findUser'), vi.spyOn(identity, 'findUsers')];
    await fn();
    const n = spies.reduce((sum, sp) => sum + sp.mock.calls.length, 0);
    spies.forEach((sp) => sp.mockRestore());
    return n;
  };

  it('answers the roster query\'s order, each member once, without the roster row whose account is gone', async () => {
    const order = (await rosterOrder()).filter((p) => p !== gone);
    expect(new Set(order)).toEqual(new Set(ids));
    const r = await search('zelig tester');
    expect(r.items.map((c) => c.partyId)).toEqual(order);
    expect(r.items).toHaveLength(6);
    expect(r.items.map((c) => [c.status, c.phoneMasked])).toEqual(order.map((p) => [ids.indexOf(p) === 2 ? 'restricted' : 'active', `•••• ${tail(ids.indexOf(p))}`]));
    expect(JSON.stringify(r)).not.toContain('+97250300');
  });

  it('answers nothing for a name nobody carries', async () => {
    expect((await search('zelig nobody')).items).toEqual([]);
  });

  it('reads the six members it found in one identity read', async () => {
    expect(await reads(() => search('zelig tester'))).toBe(1);
  });

  it('leaves the single lookups alone: a phone is found by phone, a party id by one findUser', async () => {
    expect(await reads(() => search(NOA_PHONE))).toBe(0);
    expect(await reads(() => search(noa))).toBe(1);
  });
});
