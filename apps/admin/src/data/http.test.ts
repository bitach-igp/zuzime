// httpAdminData (T-0906, ADR-013): every call carries a fresh 5-minute staff token for the acting
// admin, responses map to the console's shapes, and API problems become AdminDataError codes.
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { money } from '@zuz/domain';
import { STAFF_AUDIENCE, STAFF_ISSUER, staffSigner } from '../auth/staff-token.ts';
import { complaintSla, exportForBank } from '../compliance/sla.ts';
import { customer360, grantErrorWords } from '../customers/customer360.ts';
import { withStepUp } from '../auth/sign-in.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { asStepUpResult, auditRestricted, flagState, httpAdminData, panelClock, StepUpRequiredError } from './http.ts';
import { memoryAdminData } from './memory.ts';
import { loadGrantActivity } from '../customers/grant-activity.ts';
import { gatesFor } from '../providers/release-gates.ts';
import { type AdminData, AdminDataError, KybChecksOffError, KybOutcomeUnknownError, PayoutOutcomeUnknownError, CreditLimitOutcomeUnknownError, FxOutcomeUnknownError, InstitutionOutcomeUnknownError, StaffOutcomeUnknownError, RiskTierOutcomeUnknownError, RiskTierBlockedError, ComplianceOutcomeUnknownError, LedgerCorrectionOutcomeUnknownError, WebhookReplayOutcomeUnknownError, AssistantClientOutcomeUnknownError, AgentGrantOutcomeUnknownError, AddonResolutionOutcomeUnknownError, ClosureRefundOutcomeUnknownError, PayoutEndOutcomeUnknownError, TopUpEndOutcomeUnknownError } from './types.ts';

vi.mock('../data/index.ts', () => ({ getAdminData: async () => memoryAdminData() }));
vi.mock('../ui/actor.ts', () => ({ currentActor: async () => ({ subject: 'zvi', roles: ['ops'] }) }));
vi.mock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: 'production' }) }));

const NOA = '01932e5a-0000-7000-8000-000000000001';
const cmp1 = { id: '01932e5a-0000-7000-8000-00000000c001', partyId: NOA, channel: 'phone', category: 'card_decline', summary: 'Card declined at pharmacy twice', status: 'open', openedAt: '2026-10-28T10:00:00Z', loggedBy: 'ops-1', escalatedToBank: false };
const cmp2 = { id: '01932e5a-0000-7000-8000-00000000c002', partyId: NOA, channel: 'bank', category: 'disclosure', summary: 'Terms as PDF', status: 'resolved', openedAt: '2026-09-20T10:00:00Z', loggedBy: 'ops-1', acknowledgedAt: '2026-09-22T09:00:00Z', acknowledgedBy: 'cmp-1', resolvedAt: '2026-10-05T12:00:00Z', resolvedBy: 'cmp-1', owner: 'cmp-1', escalatedToBank: true };
const alert1 = { id: '01932e5a-0000-7000-8000-00000000a001', kind: 'structuring', severity: 'high', status: 'open', partyId: NOA, summary: '10 sends of ₪490 within one hour', openedAt: '2026-10-31T11:00:00Z' };
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const dep1 = { id: '01932e5a-0000-7000-8000-00000000d001', institutionId: YESHIVA, amount: { minor: '9007199254740993', currency: 'ILS' }, rail: 'masav', bankReference: 'FT2611-ABC', valueDate: '2026-11-09', status: 'pending', approvals: 1, recordedByMe: true, createdAt: '2026-11-10T09:00:00Z' };
const rule1 = { id: '01932e5a-0000-7000-8000-00000000e001', kind: 'esim', provider: 'simulator', skuPattern: '^IL-', marginBps: 2500, floor: { minor: '0', currency: 'USD' }, roundTo99: true, priority: 10, state: 'proposed', proposedBy: 'zvi', reason: 'Launch margin', createdAt: '2026-11-10T09:00:00Z' };
const case1 = { id: '01932e5a-0000-7000-8000-0000000c5001', kind: 'suspense', severity: 'high', status: 'open', summary: 'ILS 5,000.00 by masav, no payment reference', payload: { reason: 'no_reference', rail: 'masav', amount: { minor: '500000', currency: 'ILS' }, bankReference: 'MSV-1', valueDate: '2026-11-09', remitterReference: 'see email' }, openedAt: '2026-11-10T06:00:00Z', version: 'a1'.repeat(16) };
const case2 = { ...case1, id: '01932e5a-0000-7000-8000-0000000c5002', kind: 'balance_break', summary: 'Balance differs', payload: {}, version: 'b2'.repeat(16) };
const plan1 = { planCode: 'club-il', name: 'Zuz Israel', version: 2, market: 'IL', price: { minor: '9007199254740993', currency: 'ILS' }, termMonths: 10, entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } }, fxMarkupBps: 75, effectiveFrom: '2026-11-10T00:00:00Z', state: 'proposed', offered: false, proposedBy: 'zvi', reason: 'Second year', createdAt: '2026-11-10T09:00:00Z' };
const ref1 = { code: 'KM7Q2XDA', ambassadorPartyId: NOA, createdAt: '2026-11-28T09:00:00Z', status: 'active' as const, signUps: 12, verified: 7, firstTransfer: 3 };
const ANOTHER = '01932e5a-0000-7000-8000-00000000a002';
const qual1 = { partyId: NOA, revision: 1, requestedAt: '2026-11-29T09:00:00Z', category: 'rabbi', program: 'Mir', israelConnection: 'I teach <i>Torah</i>' };
const ref2 = { ...ref1, code: 'T4HNW9RB', createdAt: '2026-11-20T09:00:00Z', status: 'revoked' as const, revokedAt: '2026-11-28T09:00:00Z' };
const problemOf = (status: number, code: string, detail: string) => Response.json({ type: 'about:blank', title: code, status, code, detail }, { status, headers: { 'content-type': 'application/problem+json' } });
const noaSummary = { partyId: NOA, displayName: 'Noa Example', phoneMasked: '•••• 4567', status: 'active', locale: 'he', mode: 'member', createdAt: '2026-10-01T09:00:00Z' };
const noa360 = {
  ...noaSummary,
  restrictedUntil: '2026-11-02T00:00:00Z',
  kyc: { status: 'none' },
  memberships: [{ id: 'mem-1', planCode: 'club', status: 'active', role: 'member', counterpartyId: '01932e5a-0000-7000-8000-000000000002', institutionName: 'Yeshivat Example' }],
  purses: [{ id: 'acc-usd', currency: 'USD', available: { minor: '8000', currency: 'USD' }, holds: { minor: '2000', currency: 'USD' } }],
  cards: [],
  openCases: [{ id: 'case-1', kind: 'balance_break', severity: 'high', status: 'open', openedAt: '2026-10-28T06:00:00Z' }],
  consents: [{ document: 'terms', version: 1, hash: 'h1', acceptedAt: '2026-10-01T09:00:00Z' }],
  grants: [{ id: 'grant-1', clientName: 'Trip Planner', clientId: 'https://trip.example/client.json', scopes: ['balances:read'], createdAt: '2026-10-01T09:00:00Z', revokedAt: '2026-10-15T00:00:00Z' }],
  feeAuthorizations: [{ id: 'fa-1', holderKind: 'member_enrolment', enrolmentId: '01932e5a-0000-7000-8000-0000000000e1', institutionId: YESHIVA, institutionName: 'Yeshivat Example', signerRole: 'member', agreementVersion: 2, agreementHash: 'b'.repeat(64), fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-10-10T09:00:00Z', revokedAt: '2026-10-20T09:00:00Z', revocationReason: 'member' }],
  audit: [{ at: '2026-10-30T09:00:00Z', actorId: 'p-ops-1', actorRole: 'admin', action: 'card.unfrozen', reason: 'cleared' }],
};

async function setup(clock?: () => Promise<Date>) {
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
  const calls: { host: string; url: string; method: string; auth: string | undefined; body?: unknown }[] = [];
  const flags = [
    { key: 'esim.airalo', value: false, default: false, owner: 'Kathleen', gates: 'eSIM purchase', money: false },
    { key: 'billing.stripe', value: true, default: true, owner: 'Ezra', gates: 'Subscriptions', money: false, changedAt: '2026-11-01T09:00:00Z', pendingFlip: { id: 'req-1', kind: 'flag_flip', subject: 'billing.stripe:false:2026-11-01', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'p-ops-1', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } } },
  ];
  let depositsOn = true;
  let auditDenied: { status: number; code: string } | undefined;
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    url.pathname = url.pathname.replace(/^\/v1/, '');
    const headers = new Headers(init?.headers);
    const market = url.host === 'api-us.zuz.example' ? 'US' : 'IL';
    calls.push({ host: url.host, url: url.pathname + url.search, method: init?.method ?? 'GET', auth: headers.get('authorization') ?? undefined, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.pathname === '/admin/flags') return Response.json({ items: flags });
    // Each market's API reports its own bindings: IL bills through Stripe, US is still on the simulator.
    if (url.pathname === '/admin/bindings') return Response.json({ items: [{ capability: 'billing', port: 'BillingPort', direction: 'out', vendors: ['stripe'], flags: ['billing.stripe'], market, provider: market === 'IL' ? 'stripe' : 'simulator', mode: market === 'IL' ? 'sandbox' : 'sim' }, { capability: 'esim', port: 'EsimPort', direction: 'out', vendors: ['airalo'], flags: ['esim.airalo'], market, provider: 'simulator', mode: 'sim' }] });
    if (url.pathname === '/admin/flags/not.a.flag/flips') return Response.json({ type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND', detail: 'Unknown flag' }, { status: 404, headers: { 'content-type': 'application/problem+json' } });
    if (url.pathname.endsWith('/flips')) return Response.json({ id: 'req-2', kind: 'flag_flip', subject: 'x', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'p', expiresAt: '2026-11-02T09:00:00Z', payload: { to: true } }, { status: 201 });
    if (url.pathname === '/admin/flag-flips/req-1/approve') return Response.json({ id: 'req-1', kind: 'flag_flip', subject: 'x', status: 'approved', approvals: 2, requestedBy: 'p', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } });
    if (url.pathname === '/admin/customers') return Response.json({ items: url.searchParams.get('q') === 'noa' ? [noaSummary] : [] });
    if (url.pathname === `/admin/customers/${NOA}`) return Response.json(noa360);
    if (url.pathname.startsWith('/admin/customers/')) return Response.json({ type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND', detail: 'Customer not found' }, { status: 404, headers: { 'content-type': 'application/problem+json' } });
    if (url.pathname === '/admin/complaints') return Response.json({ items: [cmp1, cmp2] });
    if (url.pathname === `/admin/complaints/${cmp1.id}/acknowledge`) return Response.json({ ...cmp1, status: 'acknowledged', acknowledgedAt: '2026-11-02T09:00:00Z', acknowledgedBy: 'zvi', owner: 'zvi' });
    if (url.pathname === `/admin/complaints/${cmp2.id}/resolve`) return Response.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'Complaint already closed' }, { status: 409, headers: { 'content-type': 'application/problem+json' } });
    if (url.pathname === '/admin/qualifications') return Response.json(url.searchParams.get('cursor') === 'q2' ? { items: [{ ...qual1, partyId: ANOTHER }] } : { items: [qual1], nextCursor: 'q2' });
    if (url.pathname === `/admin/qualifications/${NOA}/decisions` && init?.method === 'POST' && JSON.parse(String(init.body)).revision !== 1) return problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This request changed after you read it; reload the queue');
    if (url.pathname === `/admin/qualifications/${NOA}/decisions`) return init?.method === 'POST' && JSON.parse(String(init.body)).basis === 'unlisted' ? problemOf(422, 'VALIDATION_FAILED', 'No evidence kinds are approved yet') : Response.json({ partyId: NOA, status: 'verified', reasonCategory: null, decidedAt: '2026-11-29T10:00:00Z', revision: 2 });
    if (url.pathname === '/admin/referrals') return Response.json(url.searchParams.get('cursor') === 'r2' ? { items: [ref2] } : { items: [ref1], nextCursor: 'r2' });
    if (url.pathname === '/admin/alerts') return Response.json({ items: [alert1] });
    if (url.pathname === `/admin/alerts/${alert1.id}/decisions`) return Response.json({ ...alert1, status: 'cleared', decidedBy: 'zvi', decidedAt: '2026-11-02T09:00:00Z', note: 'tuition' });
    if (url.pathname === '/admin/institutions') return Response.json({ items: [{ id: YESHIVA, name: 'Yeshivat Example', market: 'IL', activeStaff: 2, createdAt: '2026-11-01T09:00:00Z' }] });
    if (url.pathname === `/admin/institutions/${YESHIVA}/staff`) return Response.json({ items: [{ partyId: NOA, institutionId: YESHIVA, role: 'finance', active: true, createdAt: '2026-11-01T09:00:00Z', phoneMasked: '•••• 4567' }], pendingGrants: [] });
    if (url.pathname === `/admin/institutions/${YESHIVA}/deposits` && init?.method === 'POST') return headers.get('idempotency-key') === 'form-key-1' ? Response.json(dep1, { status: 201 }) : problemOf(409, 'IDEMPOTENCY_CONFLICT', 'That bank reference is already recorded on this rail');
    if (url.pathname === `/admin/institutions/${YESHIVA}/deposits`) return depositsOn ? Response.json({ paymentReference: 'ZUZ-7M4QX2HD', balances: [{ minor: '2000000', currency: 'ILS' }], items: [dep1] }) : problemOf(404, 'FEATURE_OFF', 'institutions.deposits is off');
    if (url.pathname === `/admin/deposits/${dep1.id}/approve`) return problemOf(409, 'IDEMPOTENCY_CONFLICT', 'The recorder cannot approve');
    if (url.pathname === `/admin/deposits/${dep1.id}/reject`) return Response.json({ ...dep1, status: 'rejected', recordedByMe: false, decidedAt: '2026-11-10T10:00:00Z' });
    if (url.pathname === '/admin/plans' && init?.method === 'POST') return Response.json(plan1, { status: 201 });
    if (url.pathname === '/admin/plans') return Response.json({ items: [plan1] });
    if (url.pathname === '/admin/plans/club-il/versions/2/approve') return problemOf(409, 'IDEMPOTENCY_CONFLICT', 'The proposer cannot approve');
    if (url.pathname === '/admin/plans/club-il/versions/2/reject') return Response.json({ ...plan1, state: 'rejected', decidedAt: '2026-11-10T10:00:00Z' });
    // The queue answers two pages: the first names a cursor, the second does not.
    if (url.pathname === '/admin/cases') return Response.json(url.searchParams.get('cursor') === 'p2' ? { items: [case2] } : { items: [case1], nextCursor: 'p2' });
    if (url.pathname === `/admin/cases/${case1.id}`) return Response.json(case1);
    if (url.pathname === `/admin/cases/${case1.id}/assign`) return Response.json({ ...case1, status: 'investigating', assignedTo: 'zvi', assignedAt: '2026-11-10T09:00:00Z' });
    if (url.pathname === `/admin/cases/${case1.id}/decisions`) return problemOf(422, 'VALIDATION_FAILED', 'resolve_through_deposit');
    if (url.pathname === `/admin/cases/${case2.id}/decisions` && JSON.parse(String(init?.body)).version !== case2.version) return Response.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'No', ...(JSON.parse(String(init?.body)).version === case1.version ? { reason: 'case_changed' } : {}) }, { status: 409, headers: { 'content-type': 'application/problem+json' } });
    if (url.pathname === `/admin/cases/${case2.id}/decisions`) return Response.json({ ...case2, status: 'resolved', decidedBy: 'zvi', decidedAt: '2026-11-10T09:00:00Z', note: 'Fixed' });
    if (url.pathname.startsWith('/admin/cases/')) return problemOf(404, 'NOT_FOUND', 'Case not found');
    if (url.pathname === '/admin/price-rules' && init?.method === 'POST') return Response.json(rule1, { status: 201 });
    if (url.pathname === '/admin/price-rules') return Response.json({ items: [rule1] });
    if (url.pathname === `/admin/price-rules/${rule1.id}/approve`) return problemOf(409, 'IDEMPOTENCY_CONFLICT', 'The proposer cannot approve');
    if (url.pathname === `/admin/price-rules/${rule1.id}/reject`) return Response.json({ ...rule1, state: 'rejected' });
    if (url.pathname === '/admin/audit' && auditDenied) return problemOf(auditDenied.status, auditDenied.code, 'Needs one of: admin, compliance');
    if (url.pathname === '/admin/audit') return Response.json({ items: [{ seq: 1, id: 'e1', at: '2026-11-01T09:00:00Z', actorId: 'p-ops-2', actorRole: 'admin', action: 'flag.flip', subject: url.searchParams.get('subject'), reason: 'go live', payload: {}, hash: 'h', prevHash: 'genesis' }] });
    if (url.pathname === '/admin/audit/verify') return Response.json({ ok: false, entries: 9, brokenAtSeq: 4, reason: 'hash mismatch' });
    return new Response('nope', { status: 500 });
  };
  const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['ops'] }), fetch: fetchImpl, ...(clock ? { clock } : {}) });
  return { data, calls, publicKey, depositsOff: () => void (depositsOn = false), denyAudit: (status: number, code: string) => void (auditDenied = { status, code }) };
}

describe('httpAdminData', () => {
  it('signs a staff token for the acting admin on every call', async () => {
    const { data, calls, publicKey } = await setup();
    await data.listFlags();
    const auth = calls[0]?.auth ?? '';
    expect(auth).toMatch(/^Bearer /);
    const { payload } = await jwtVerify(auth.slice(7), publicKey, { issuer: STAFF_ISSUER, audience: STAFF_AUDIENCE, algorithms: ['ES256'] });
    expect(payload).toMatchObject({ sub: 'zvi', roles: ['ops'] });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
  });

  it('locally, signs at the demo\'s shared clock read from the panel, so a token stays valid after the clock jumps (T-0923)', async () => {
    const shared = '2026-11-04T10:15:00.000Z';
    const panel: typeof globalThis.fetch = async (input) => (String(input) === 'http://localhost:4010/health' ? Response.json({ ok: true, clock: shared }) : new Response('nope', { status: 500 }));
    const { data, calls } = await setup(panelClock('http://localhost:4010/health', panel));
    await data.listFlags();
    const [, body] = (calls[0]?.auth ?? '').slice(7).split('.');
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))).toMatchObject({ iat: Date.parse(shared) / 1000, exp: Date.parse(shared) / 1000 + 300 });
    await expect(panelClock('http://localhost:4010/nope', panel)()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('maps flags, pending flips, bindings and audit to the console shapes', async () => {
    const { data } = await setup();
    const flags = await data.listFlags();
    expect(flags.find((f) => f.key === 'esim.airalo')).toMatchObject({ on: false, gatesTicked: [] });
    expect(flags.find((f) => f.key === 'billing.stripe')).toMatchObject({ on: true, lastChangedAt: '2026-11-01T09:00:00Z', pendingFlip: { requestId: 'req-1', to: false, requestedBy: 'p-ops-1' } });
    expect((await data.listBindings()).map((b) => [b.market, b.capability, b.binding])).toEqual([
      ['IL', 'billing', 'stripe'],
      ['IL', 'esim', 'simulator'],
      ['US', 'billing', 'simulator'],
      ['US', 'esim', 'simulator'],
    ]);
    const log = await data.auditLog();
    expect(log).toEqual([{ at: '2026-11-01T09:00:00Z', actor: 'p-ops-2', action: 'flag.flip', subject: 'billing.stripe', detail: 'go live' }]);
    expect(flagState({ key: 'wallet.enabled', value: true, default: false, owner: 'o', gates: 'g', money: true }).gatesTicked).toHaveLength(10);
    expect(flagState({ key: 'esim.airalo', value: true, default: false, owner: 'o', gates: 'g', money: false }).gatesTicked).toHaveLength(8);
  });

  it('reads the sign-offs of a flag that is off: the latest of each gate, counted by the rule of @zuz/domain (T-2296)', () => {
    const row = (gate: string, outcome: 'met' | 'not_applicable' | 'withdrawn') => ({ gate, outcome, note: 'n', by: 'Dana', at: '2026-12-30T09:15:00Z' });
    const signoffs = [row('staff7', 'not_applicable'), row('tests', 'met'), row('security', 'withdrawn'), row('runbook', 'not_applicable'), row('pentest', 'met')];
    const f = flagState({ key: 'esim.airalo', value: false, default: false, owner: 'o', gates: 'g', money: false, signoffs });
    expect(f.signoffs).toEqual(signoffs);
    expect(f.gatesTicked).toEqual(['tests', 'staff7']); // pentest is no gate of this flag
  });

  it('signFlagGate posts the sign-off under its key, and a refused flip that names gates is GATES_INCOMPLETE (T-2296)', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const seen: { path: string; idem: string | null; body: unknown }[] = [];
    let answer: () => Response = () => Response.json({ gate: 'tests', outcome: 'met', note: 'n', by: 'Dana', at: '2026-12-30T09:15:00Z' }, { status: 201 });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      seen.push({ path: new URL(String(input)).pathname, idem: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
      return answer();
    };
    const who = { subject: 'zvi', roles: ['admin'] };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => who, fetch: fetchImpl, stepUpToken: async () => 'su' });
    const sign = () => data.signFlagGate('esim.airalo', { gate: 'tests', outcome: 'met', note: 'n' }, 'attempt-1', who, new Date());
    expect(await sign()).toMatchObject({ gate: 'tests', by: 'Dana' });
    expect(seen).toEqual([{ path: '/v1/admin/flags/esim.airalo/gates', idem: 'attempt-1', body: { gate: 'tests', outcome: 'met', note: 'n' } }]);
    answer = () => problemOf(429, 'RATE_LIMITED', 'x');
    await expect(sign()).rejects.toMatchObject({ code: 'CONFLICT', field: 'rate' });
    answer = () => problemOf(422, 'VALIDATION_FAILED', 'x');
    await expect(sign()).rejects.toMatchObject({ code: 'INVALID' });
    await expect(data.proposeFlip('esim.airalo', true, who, new Date())).rejects.toMatchObject({ code: 'INVALID' }); // a refusal that names no gate
    // An unknown outcome is no refusal: it passes as it came, and the form's key makes a second send safe.
    answer = () => new Response('gateway', { status: 502 });
    expect(await sign().catch((e: unknown) => e)).not.toBeInstanceOf(AdminDataError);
    answer = () => Response.json({ type: 'about:blank', title: 'x', status: 422, code: 'VALIDATION_FAILED', detail: 'x', missingGates: ['tests'] }, { status: 422, headers: { 'content-type': 'application/problem+json' } });
    await expect(data.proposeFlip('esim.airalo', true, who, new Date())).rejects.toMatchObject({ code: 'GATES_INCOMPLETE', message: expect.stringContaining('All REQs behind the flag') });
  });

  it('auditLog() answers an empty, flagged list when the API refuses the role (T-1623), and still fails on other problems', async () => {
    const { data, denyAudit } = await setup();
    expect(auditRestricted(await data.auditLog())).toBe(false);
    denyAudit(403, 'FORBIDDEN');
    const log = await data.auditLog();
    expect(log).toEqual([]);
    expect(auditRestricted(log)).toBe(true);
    expect(auditRestricted([])).toBe(false);
    denyAudit(401, 'UNAUTHENTICATED');
    await expect(data.auditLog()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    denyAudit(503, 'PROVIDER_UNAVAILABLE');
    await expect(data.auditLog()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('staffAudit reads GET /admin/audit for the staff id at the 200 cap and verifyAudit posts the walk, neither with a step-up (T-1626)', async () => {
    const { data, calls, denyAudit } = await setup();
    const id = '01932e5a-0000-7000-8000-00000000d0a1';
    const actor = { subject: 'zvi', roles: ['admin'] };
    const rows = await data.staffAudit(id, actor);
    expect(rows).toEqual([{ seq: 1, at: '2026-11-01T09:00:00Z', actorId: 'p-ops-2', actorRole: 'admin', action: 'flag.flip', reason: 'go live', payload: {} }]);
    const read = calls.find((c) => c.url.startsWith('/admin/audit?'))!;
    expect(read.method).toBe('GET');
    expect(new URL(`http://x${read.url}`).searchParams.get('subject')).toBe(id);
    expect(new URL(`http://x${read.url}`).searchParams.get('limit')).toBe('200');
    expect(await data.verifyAudit(actor)).toEqual({ ok: false, entries: 9, brokenAtSeq: 4, reason: 'hash mismatch' });
    expect(calls.find((c) => c.url === '/admin/audit/verify')).toMatchObject({ method: 'POST' });
    denyAudit(403, 'FORBIDDEN');
    await expect(data.staffAudit(id, actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('staffAudit drops a row the API returns for another subject (T-1626)', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const e = (seq: number, subject: string) => ({ seq, id: `e${seq}`, at: '2026-11-01T09:00:00Z', actorId: 'a', actorRole: 'admin', action: 'zuz_staff.invited', subject, reason: 'r', payload: {}, hash: 'h', prevHash: 'p' });
    const d = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['admin'] }), fetch: async () => Response.json({ items: [e(2, 'someone-else'), e(1, 'staff-1')] }) });
    expect((await d.staffAudit('staff-1', { subject: 'zvi', roles: ['admin'] })).map((r) => r.seq)).toEqual([1]);
  });

  it('the staff audit calls send no X-Step-Up header (T-1626)', async () => {
    const seen: Headers[] = [];
    // A recording fetch: the shared setup does not keep headers.
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const rec = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['admin'] }), stepUpToken: async () => 'tok', fetch: async (input, init) => {
      seen.push(new Headers(init?.headers));
      return String(input).includes('/verify') ? Response.json({ ok: true, entries: 0 }) : Response.json({ items: [] });
    } });
    await rec.staffAudit('01932e5a-0000-7000-8000-00000000d0a1', { subject: 'zvi', roles: ['admin'] });
    await rec.verifyAudit({ subject: 'zvi', roles: ['admin'] });
    expect(seen).toHaveLength(2);
    for (const h of seen) expect(h.has('x-step-up')).toBe(false);
  });

  it('the providers page no longer prints the role line when the log is readable (T-1623, T-1637: the line follows auditRestricted)', async () => {
    const { default: ProvidersPage } = await import('../../app/providers/page.tsx');
    const html = renderToStaticMarkup(await ProvidersPage());
    expect(html).not.toContain('Flag audit history is');
    expect(html).toContain('Recent flag changes');
  });

  it('proposes, approves and kills through the API and maps problems to AdminDataError', async () => {
    const { data, calls } = await setup();
    await data.proposeFlip('esim.airalo', true, { subject: 'zvi', roles: ['ops'] }, new Date());
    expect(calls.find((c) => c.url === '/admin/flags/esim.airalo/flips')).toMatchObject({ method: 'POST', body: { to: true } });
    await data.approveFlip('billing.stripe', { subject: 'zvi', roles: ['ops'] }, new Date());
    expect(calls.some((c) => c.url === '/admin/flag-flips/req-1/approve')).toBe(true);
    await data.killSwitch('billing.stripe', { subject: 'zvi', roles: ['ops'] }, new Date());
    expect(calls.find((c) => c.url === '/admin/flags/billing.stripe/flips')?.body).toEqual({ to: false, reason: 'Proposed from the admin console' });
    await expect(data.proposeFlip('not.a.flag', true, { subject: 'zvi', roles: [] }, new Date())).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reads and decides alerts, reads, acknowledges and resolves complaints, and feeds the bank export from the same rows', async () => {
    const { data, calls } = await setup();
    const by = { subject: 'zvi', roles: ['ops'] };
    expect(await data.listAlerts()).toEqual([{ id: alert1.id, kind: 'structuring', severity: 'high', status: 'open', partyId: NOA, summary: '10 sends of ₪490 within one hour', openedAt: '2026-10-31T11:00:00Z', decidedBy: undefined, decidedAt: undefined, note: undefined }]);
    expect(await data.decideAlert(alert1.id, 'cleared', by, 'tuition', new Date())).toMatchObject({ status: 'cleared', decidedBy: 'zvi', note: 'tuition' });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `/admin/alerts/${alert1.id}/decisions`, body: { decision: 'cleared', note: 'tuition' } });

    const complaints = await data.listComplaints();
    expect(complaints.map((c) => [c.id, c.status, c.owner])).toEqual([
      [cmp1.id, 'open', undefined],
      [cmp2.id, 'resolved', 'cmp-1'],
    ]);
    expect(await data.acknowledgeComplaint(cmp1.id, by, new Date())).toMatchObject({ status: 'acknowledged', acknowledgedAt: '2026-11-02T09:00:00Z', owner: 'zvi' });
    await expect(data.resolveComplaint(cmp2.id, by, new Date())).rejects.toMatchObject({ code: 'CONFLICT' });
    // The SLA clocks run from the API's openedAt; the export has one row per listed complaint.
    const now = new Date('2026-11-02T09:00:00Z');
    expect(complaintSla(complaints[0]!, now)).toMatchObject({ ackDue: '2026-10-30T23:59:59.999Z', ackBreached: true, resolveColour: 'green' });
    const csv = exportForBank(complaints, now).trim().split('\r\n');
    expect(csv).toHaveLength(1 + complaints.length);
    expect(csv[1]).toContain(`${cmp1.id},${NOA},phone,card_decline,Card declined at pharmacy twice,2026-10-28T10:00:00Z,`);
  });

  it('searches and reads customers through the API, keeping the phone masked end to end', async () => {
    const { data, calls } = await setup();
    expect(await data.searchCustomers('   ')).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(await data.searchCustomers('nobody')).toEqual([]);
    const [noa] = await data.searchCustomers('noa');
    expect(noa).toEqual({ partyId: NOA, displayName: 'Noa Example', phone: '•••• 4567', status: 'active', locale: 'he', mode: 'member', createdAt: '2026-10-01T09:00:00Z' });
    expect(calls.at(-1)?.url).toBe('/admin/customers?q=noa');
    const record = (await data.getCustomer(NOA))!;
    expect(record.accounts).toEqual([{ id: 'acc-usd', currency: 'USD', available: money(8_000n, 'USD'), holds: money(2_000n, 'USD') }]);
    expect(record.memberships).toEqual([{ id: 'mem-1', planCode: 'club', status: 'active', institutionName: 'Yeshivat Example', currentPeriodEnd: undefined }]);
    expect(record.consents).toEqual([{ document: 'terms', version: '1', acceptedAt: '2026-10-01T09:00:00Z' }]);
    expect(record.feeAuthorizations).toEqual([{ id: 'fa-1', holderKind: 'member_enrolment', institutionName: 'Yeshivat Example', signerRole: 'member', agreementVersion: 2, fee: money(500n, 'USD'), grantedAt: '2026-10-10T09:00:00Z', revokedAt: '2026-10-20T09:00:00Z', revocationReason: 'member' }]);
    expect(record.audit).toEqual([{ at: '2026-10-30T09:00:00Z', actor: 'p-ops-1', action: 'card.unfrozen', detail: 'cleared' }]);
    const view = customer360(record, new Date('2026-11-01T09:00:00Z'));
    expect(view.phoneMasked).toBe('•••• 4567');
    expect(view.emailMasked).toBeUndefined();
    expect(view.flags).toEqual(['recovery_hold', 'kyc_none', 'open_case']);
    expect(view.balances).toEqual([{ id: 'acc-usd', currency: 'USD', available: '$80.00', holds: '$20.00', total: '$100.00' }]);
    expect(view.activeGrants).toEqual([]);
    expect(await data.getCustomer('01932e5a-0000-7000-8000-00000000dead')).toBeUndefined();
  });

  it('lists referral codes through the API a page at a time, counts only (T-1110)', async () => {
    const { data, calls } = await setup();
    const first = await data.listReferrals();
    expect(first).toEqual({ items: [ref1], nextCursor: 'r2' });
    expect(calls.at(-1)?.url).toBe('/admin/referrals');
    expect(await data.listReferrals('r2')).toEqual({ items: [ref2] });
    expect(calls.at(-1)?.url).toBe('/admin/referrals?cursor=r2');
    expect(Object.keys(first.items[0]!).sort()).toEqual(['ambassadorPartyId', 'code', 'createdAt', 'firstTransfer', 'signUps', 'status', 'verified']);
    // T-1137: a revoked code says so and when; an active one carries no revokedAt
    const second = await data.listReferrals('r2');
    expect(second.items[0]).toMatchObject({ status: 'revoked', revokedAt: '2026-11-28T09:00:00Z' });
    expect(first.items[0]).not.toHaveProperty('revokedAt');
  });

  it('lists pending qualification requests a page at a time and sends a decision with only the fields it carries (T-1103)', async () => {
    const { data, calls } = await setup();
    const first = await data.listQualifications();
    expect(first).toEqual({ items: [qual1], nextCursor: 'q2' });
    expect(calls.at(-1)?.url).toBe('/admin/qualifications');
    expect((await data.listQualifications('q2')).items[0]?.partyId).toBe(ANOTHER);
    expect(calls.at(-1)?.url).toBe('/admin/qualifications?cursor=q2');
    expect(await data.decideQualification(NOA, { revision: first.items[0]!.revision, status: 'verified', basis: 'idf_id', evidenceRef: 'ref_a1b2c3d4' }, { subject: 'zvi', roles: ['compliance'] })).toEqual({ status: 'verified', revision: 2 });
    expect(calls.at(-1)?.body).toEqual({ revision: 1, status: 'verified', basis: 'idf_id', evidenceRef: 'ref_a1b2c3d4' });
    await expect(data.decideQualification(NOA, { revision: 1, status: 'verified', basis: 'unlisted', evidenceRef: 'ref_a1b2c3d4' }, { subject: 'zvi', roles: ['compliance'] })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('a decision read at an older revision comes back to the console as CONFLICT (a 409 for staff), never a crash (T-1237)', async () => {
    const { data } = await setup();
    await expect(data.decideQualification(NOA, { revision: 2, status: 'verified', basis: 'idf_id', evidenceRef: 'ref_a1b2c3d4' }, { subject: 'zvi', roles: ['compliance'] })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('reload the queue') });
  });

  it('sends club-wide calls to the IL API only, and keeps a client per market for provider actions (T-0913)', async () => {
    const { data, calls } = await setup();
    await data.listFlags();
    await data.searchCustomers('noa');
    await data.listComplaints();
    await data.listAlerts();
    expect(new Set(calls.map((c) => c.host))).toEqual(new Set(['api-il.zuz.example']));
    calls.length = 0;
    await data.listBindings();
    expect(calls.map((c) => c.host).sort()).toEqual(['api-il.zuz.example', 'api-us.zuz.example']);
    calls.length = 0;
    await data.apiFor('US').get('/admin/bindings');
    expect(calls).toEqual([expect.objectContaining({ host: 'api-us.zuz.example', url: '/admin/bindings' })]);
    expect((await setup()).data.markets).toEqual(['IL', 'US']);
  });

  it('with no US API configured the console has no US market: bindings come from IL only and a US request is refused, never sent to IL (T-1180)', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const hosts: string[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      hosts.push(new URL(String(input)).host);
      return Response.json({ items: [{ capability: 'billing', port: 'BillingPort', direction: 'out', vendors: ['stripe'], flags: ['billing.stripe'], market: 'IL', provider: 'stripe', mode: 'sandbox' }] });
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['ops'] }), fetch: fetchImpl });
    expect(data.markets).toEqual(['IL']);
    expect((await data.listBindings()).map((b) => b.market)).toEqual(['IL']);
    expect(hosts).toEqual(['api-il.zuz.example']);
    expect(() => data.apiFor('US')).toThrow(AdminDataError);
    expect(() => data.apiFor('US')).toThrow(/Market US is not available/);
    expect(() => data.apiFor('US')).toThrowError(expect.objectContaining({ code: 'UNAVAILABLE' }));
    expect(data.apiFor('IL')).toBeDefined();
    expect(hosts).toEqual(['api-il.zuz.example']);
  });

  it('reads an institution with its deposits in bigint, sends the form key as the Idempotency-Key, and serves the page with deposits off (T-0615)', async () => {
    const { data, calls, depositsOff } = await setup();
    const zvi = { subject: 'zvi', roles: ['finance'] };
    const detail = (await data.getInstitution(YESHIVA, zvi))!;
    expect(detail).toMatchObject({ name: 'Yeshivat Example', paymentReference: 'ZUZ-7M4QX2HD', balances: [money(2_000_000n, 'ILS')], depositsOff: false, staff: [{ partyId: NOA, role: 'finance', active: true }], pendingGrants: [] });
    expect(detail.deposits[0]).toMatchObject({ amount: money(9_007_199_254_740_993n, 'ILS'), status: 'pending', recordedByMe: true });
    expect(await data.getInstitution('nope', zvi)).toBeUndefined();

    calls.length = 0;
    const input = { amount: money(2_000_000n, 'ILS'), rail: 'masav' as const, bankReference: 'FT2611-ABC', valueDate: '2026-11-09', key: 'form-key-1' };
    await data.recordDeposit(YESHIVA, input, zvi, new Date());
    expect(calls[0]).toMatchObject({ method: 'POST', body: { amount: { minor: '2000000', currency: 'ILS' }, rail: 'masav', bankReference: 'FT2611-ABC', valueDate: '2026-11-09' } });
    await expect(data.recordDeposit(YESHIVA, { ...input, key: 'form-key-2' }, zvi, new Date())).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.decideDeposit(dep1.id, 'approve', zvi, undefined, new Date())).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await data.decideDeposit(dep1.id, 'reject', zvi, 'Wrong amount', new Date())).toMatchObject({ status: 'rejected' });
    expect(calls.at(-1)).toMatchObject({ body: { reason: 'Wrong amount' } });

    depositsOff();
    expect(await data.getInstitution(YESHIVA, zvi)).toMatchObject({ depositsOff: true, deposits: [], balances: [], staff: [{ partyId: NOA }] });
  });

  it('lists, proposes and decides price rules against the API, money in bigint (T-0929)', async () => {
    const { data, calls } = await setup();
    const zvi = { subject: 'zvi', roles: ['finance'] };
    expect(await data.listPriceRules()).toEqual([{ ...rule1, floor: money(0n, 'USD'), activatedAt: undefined }]);
    calls.length = 0;
    const proposed = await data.proposePriceRule({ kind: 'esim', provider: 'simulator', skuPattern: '^IL-', marginBps: 2500, floor: money(0n, 'USD'), roundTo99: true, priority: 10, reason: 'Launch margin' }, zvi, new Date());
    expect(proposed).toMatchObject({ state: 'proposed', proposedBy: 'zvi' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/admin/price-rules', body: { kind: 'esim', marginBps: 2500, floor: { minor: '0', currency: 'USD' }, priority: 10 } });
    await expect(data.decidePriceRule(rule1.id, 'approve', zvi, undefined, new Date())).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await data.decidePriceRule(rule1.id, 'reject', zvi, 'Too high', new Date())).toMatchObject({ state: 'rejected' });
    expect(calls.at(-1)).toMatchObject({ body: { reason: 'Too high' } });
  });

  it('reads the ops queue through every page with the filter as query, assigns and decides, and records a suspense credit with its caseId (T-0931)', async () => {
    const { data, calls } = await setup();
    const zvi = { subject: 'zvi', roles: ['ops', 'finance'] };
    const now = new Date();
    const cases = await data.listOpsCases({ kind: 'suspense', status: 'open', mine: true }, zvi);
    expect(cases.map((c) => c.id)).toEqual([case1.id, case2.id]);
    expect(cases[0]).toMatchObject({ kind: 'suspense', payload: { remitterReference: 'see email' } });
    expect(calls.map((c) => c.url)).toEqual(['/admin/cases?kind=suspense&status=open&assignee=me', '/admin/cases?kind=suspense&status=open&assignee=me&cursor=p2']);
    expect(await data.getOpsCase(case1.id)).toMatchObject({ id: case1.id, summary: case1.summary });
    expect(await data.getOpsCase('01932e5a-0000-7000-8000-0000000c5999')).toBeUndefined();
    expect(await data.assignOpsCase(case1.id, zvi, now)).toMatchObject({ status: 'investigating', assignedTo: 'zvi' });
    await expect(data.decideOpsCase(case1.id, 'resolved', 'theirs', case1.version, zvi, now)).rejects.toMatchObject({ code: 'INVALID' });
    calls.length = 0;
    // The version read with the case is the one sent (T-2001); a case with another one now comes back as `case_changed`, not as a plain conflict.
    expect(cases.map((c) => c.version)).toEqual([case1.version, case2.version]);
    expect(await data.decideOpsCase(case2.id, 'resolved', 'Fixed', cases[1]!.version, zvi, now)).toMatchObject({ status: 'resolved', note: 'Fixed' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: `/admin/cases/${case2.id}/decisions` });
    expect(calls[0]!.body).toEqual({ decision: 'resolved', note: 'Fixed', version: case2.version });
    await expect(data.decideOpsCase(case2.id, 'resolved', 'Fixed', case1.version, zvi, now)).rejects.toMatchObject({ code: 'CONFLICT', field: 'case_changed' });
    await expect(data.decideOpsCase(case2.id, 'resolved', 'Fixed', 'c3'.repeat(16), zvi, now)).rejects.toMatchObject({ code: 'CONFLICT', field: undefined });
    calls.length = 0;
    await data.recordDeposit(YESHIVA, { amount: money(500_000n, 'ILS'), rail: 'masav', bankReference: 'MSV-1', valueDate: '2026-11-09', key: 'form-key-1', caseId: case1.id }, zvi, now);
    expect(calls[0]).toMatchObject({ method: 'POST', body: { caseId: case1.id, amount: { minor: '500000', currency: 'ILS' }, rail: 'masav', bankReference: 'MSV-1', valueDate: '2026-11-09' } });
  });

  it('lists, proposes and decides plan versions against the API, the price in bigint (T-0933)', async () => {
    const { data, calls } = await setup();
    const zvi = { subject: 'zvi', roles: ['finance'] };
    const now = new Date();
    expect(await data.listPlanVersions()).toEqual([expect.objectContaining({ planCode: 'club-il', version: 2, price: money(9_007_199_254_740_993n, 'ILS'), entitlements: { 'esim.dataGb': { limit: '5', unit: 'gb', period: 'month' } } })]);
    calls.length = 0;
    await data.proposePlanVersion({ planCode: 'club-il', name: 'Zuz Israel', market: 'IL', price: money(21_000n, 'ILS'), termMonths: 10, entitlements: {}, fxMarkupBps: 75, reason: 'Second year' }, zvi, now);
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/admin/plans', body: { planCode: 'club-il', market: 'IL', price: { minor: '21000', currency: 'ILS' }, termMonths: 10, fxMarkupBps: 75, reason: 'Second year' } });
    expect(calls[0]!.body).not.toHaveProperty('effectiveFrom');
    await expect(data.decidePlanVersion('club-il', 2, 'approve', zvi, undefined, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await data.decidePlanVersion('club-il', 2, 'reject', zvi, 'Not agreed', now)).toMatchObject({ state: 'rejected' });
    expect(calls.at(-1)).toMatchObject({ url: '/admin/plans/club-il/versions/2/reject', body: { reason: 'Not agreed' } });
  });
});

// TST-AUTH-009 (g, T-1490): staff tokens carry `sid` when the actor has a staff session, and keep today's claims otherwise.
describe('staff token session id (TST-AUTH-009 g)', () => {
  const SID = '01932e5a-0000-7000-8000-0000000000a1';
  it('staffSigner puts sid in the token when given one and keeps today\'s claims otherwise', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const verify = async (t: string) => (await jwtVerify(t, publicKey, { issuer: STAFF_ISSUER, audience: STAFF_AUDIENCE, algorithms: ['ES256'] })).payload;
    const withSid = await verify(await signer.sign({ subject: 'staff-1', roles: ['ops'], sessionId: SID }));
    expect(withSid).toMatchObject({ sub: 'staff-1', roles: ['ops'], sid: SID });
    const without = await verify(await signer.sign({ subject: 'zvi', roles: ['ops'] }));
    expect(without).toMatchObject({ sub: 'zvi', roles: ['ops'] });
    expect(without).not.toHaveProperty('sid');
    expect(Object.keys(without).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'roles', 'sub']);
  });

  it('httpAdminData sends the bearer with sid to the API', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const seen: (string | null)[] = [];
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return Response.json({ items: [] });
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'staff-1', roles: ['ops'], sessionId: SID }), fetch: fetchImpl });
    await data.listFlags();
    const { payload } = await jwtVerify((seen[0] ?? '').slice(7), publicKey, { issuer: STAFF_ISSUER, audience: STAFF_AUDIENCE, algorithms: ['ES256'] });
    expect(payload).toMatchObject({ sub: 'staff-1', sid: SID });
  });
});

describe('the staff step-up on sensitive operations (T-1495, TST-AUTH-006 (f))', () => {
  const WHO = { subject: 'zvi', roles: ['admin'] };
  const WHEN = new Date('2026-11-10T09:00:00Z');
  const FLIP_ID = '01932e5a-0000-7000-8000-00000000f001';
  const flagRow = { key: 'billing.stripe', value: true, default: true, owner: 'Ezra', gates: 'Subscriptions', money: false, pendingFlip: { id: FLIP_ID, kind: 'flag_flip', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'p-1', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } } };
  /** An API that wants a step-up of `fresh` on the approve: any other value (or none) is 401 STEP_UP_REQUIRED, as the real guard answers. */
  async function stepUpSetup(cookie: () => string | undefined, fresh: () => string) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const seen: { path: string; stepUp: string | null; idem: string | null }[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      seen.push({ path: url.pathname.replace(/^\/v1/, ''), stepUp: h.get('x-step-up'), idem: h.get('idempotency-key') });
      if (url.pathname.endsWith('/admin/flags')) return Response.json({ items: [flagRow] });
      if (url.pathname.endsWith('/admin/customers')) return Response.json({ items: [] });
      if (h.get('x-step-up') !== fresh()) return problemOf(401, 'STEP_UP_REQUIRED', 'Confirm with your passkey to continue');
      return Response.json({ id: FLIP_ID, kind: 'flag_flip', subject: 's', status: 'approved', approvals: 2, requestedBy: 'p-1', expiresAt: '2026-11-02T09:00:00Z', payload: { to: false } });
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['admin'], sessionId: '01932e5a-0000-7000-8000-00000000a0a0' }), fetch: fetchImpl, stepUpToken: async () => cookie() });
    return { data, seen };
  }

  it('sends X-Step-Up from the cookie on a listed call, and not on a read', async () => {
    const { data, seen } = await stepUpSetup(() => 'su_cookie-token', () => 'su_cookie-token');
    await data.approveFlip('billing.stripe', WHO, WHEN);
    expect(seen.find((c) => c.path === `/admin/flag-flips/${FLIP_ID}/approve`)?.stepUp).toBe('su_cookie-token');
    await data.searchCustomers('noa');
    expect(seen.find((c) => c.path === '/admin/customers')?.stepUp).toBeNull();
  });

  it('with no cookie the call goes out with an empty header and the API refusal surfaces as StepUpRequiredError, which no `AdminDataError` catch can swallow', async () => {
    const { data, seen } = await stepUpSetup(() => undefined, () => 'su_cookie-token');
    const err = await data.approveFlip('billing.stripe', WHO, WHEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StepUpRequiredError);
    expect(err).toMatchObject({ code: 'STEP_UP_REQUIRED', stepUpRequired: true });
    expect(err).not.toBeInstanceOf(AdminDataError); // route handlers' AdminDataError catches must not swallow it
    expect(seen.filter((c) => c.path.endsWith('/approve')).map((c) => c.stepUp)).toEqual(['']);
  });

  it('withStepUp runs the ceremony once and retries once; a cancelled ceremony sends nothing more; a second refusal is not looped', async () => {
    let cookie: string | undefined;
    let ceremonies = 0;
    const { data, seen } = await stepUpSetup(() => cookie, () => 'su_new-token');
    const attempt = () => asStepUpResult(() => data.approveFlip('billing.stripe', WHO, WHEN));
    const done = await withStepUp(attempt, async () => ((ceremonies += 1), (cookie = 'su_new-token'), true));
    expect(done.ok).toBe(true);
    expect(ceremonies).toBe(1);
    expect(seen.filter((c) => c.path.endsWith('/approve')).map((c) => c.stepUp)).toEqual(['', 'su_new-token']);

    cookie = undefined;
    seen.length = 0;
    expect(await withStepUp(attempt, async () => false)).toEqual({ ok: false, code: 'STEP_UP_CANCELLED' });
    expect(seen.filter((c) => c.path.endsWith('/approve'))).toHaveLength(1);

    cookie = undefined;
    seen.length = 0;
    expect(await withStepUp(attempt, async () => true)).toEqual({ ok: false, code: 'STEP_UP_REQUIRED' }); // the cookie never arrived: one retry, then the answer
    expect(seen.filter((c) => c.path.endsWith('/approve'))).toHaveLength(2);
  });

  it('keeps the idempotency key a caller passes across the retry, and turns other data errors into their code', async () => {
    const { data, seen } = await stepUpSetup(() => undefined, () => 'x');
    await asStepUpResult(() => data.recordDeposit('01932e5a-0000-7000-8000-0000000000f1', { amount: { minor: 1n, currency: 'ILS' }, rail: 'masav', bankReference: 'FT-1', valueDate: '2026-11-09', key: 'form-key-1' }, WHO, WHEN));
    await asStepUpResult(() => data.recordDeposit('01932e5a-0000-7000-8000-0000000000f1', { amount: { minor: 1n, currency: 'ILS' }, rail: 'masav', bankReference: 'FT-1', valueDate: '2026-11-09', key: 'form-key-1' }, WHO, WHEN));
    expect(seen.filter((c) => c.path.endsWith('/deposits')).map((c) => c.idem)).toEqual(['form-key-1', 'form-key-1']);
    expect(await asStepUpResult(async () => { throw new (await import('./types.ts')).AdminDataError('NOT_FOUND', 'gone'); })).toEqual({ ok: false, code: 'NOT_FOUND' });
    await expect(asStepUpResult(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });
});

describe('the team calls (T-1496, TST-AUTH-011 e)', () => {
  const WHO = { subject: '01932e5a-0000-7000-8000-00000000d0a1', roles: ['admin'] };
  const NOW = new Date('2026-12-15T09:00:00Z');
  const STAFF = '01932e5a-0000-7000-8000-00000000d0b1';
  const CHG = '01932e5a-0000-7000-8000-00000000d0f1';
  const member = { id: STAFF, displayName: 'Noa Ops', emailMasked: 'n***@zuz.example', status: 'active', roles: ['ops'], passkeys: 2, lastSignInAt: '2026-12-14T08:00:00Z' };
  const change = { id: CHG, staffId: STAFF, change: 'roles', roles: ['ops', 'support'], status: 'awaiting_second_approval', proposedBy: WHO.subject, expiresAt: '2026-12-20T09:00:00Z' };

  async function teamSetup(answer: (path: string, method: string) => Response | undefined = () => undefined) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const seen: { method: string; path: string; idem: string | null; stepUp: string | null; body?: unknown }[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      const path = url.pathname.replace(/^\/v1/, '');
      const method = init?.method ?? 'GET';
      seen.push({ method, path, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const custom = answer(path, method);
      if (custom) return custom;
      if (method === 'GET') return Response.json({ items: [member], changes: [change] });
      if (path.endsWith('/suspensions')) return Response.json({ ...member, status: 'suspended' });
      if (path.includes('/team-changes/')) return Response.json({ change: { ...change, status: path.endsWith('/reject') ? 'rejected' : 'approved' } });
      return Response.json({ change }, { status: 201 });
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_team-token' });
    return { data, seen };
  }

  it('reads the list without a step-up and keeps the address masked, the roles and the open changes', async () => {
    const { data, seen } = await teamSetup();
    const team = await data.listTeam(WHO);
    expect(team.members).toEqual([{ id: STAFF, displayName: 'Noa Ops', emailMasked: 'n***@zuz.example', status: 'active', roles: ['ops'], passkeys: 2, lastSignInAt: '2026-12-14T08:00:00Z' }]);
    expect(team.changes).toEqual([change]);
    expect(seen).toEqual([{ method: 'GET', path: '/admin/team', idem: null, stepUp: null }]);
  });

  it('every write carries the form key as Idempotency-Key and the step-up as X-Step-Up, on the right route with the right body', async () => {
    const { data, seen } = await teamSetup();
    await data.proposeTeamChange({ kind: 'invite', displayName: 'Rina', email: 'rina@zuz.example', roles: ['support'] }, 'key-invite-1', WHO, NOW);
    await data.proposeTeamChange({ kind: 'roles', staffId: STAFF, roles: ['ops', 'support'] }, 'key-roles-1', WHO, NOW);
    await data.proposeTeamChange({ kind: 'remove', staffId: STAFF }, 'key-remove-1', WHO, NOW);
    await data.proposeTeamChange({ kind: 'reenrol', staffId: STAFF }, 'key-reenrol-1', WHO, NOW);
    await data.proposeTeamChange({ kind: 'reinstate', staffId: STAFF }, 'key-reinstate-1', WHO, NOW);
    await data.decideTeamChange(CHG, 'approve', 'key-approve-1', WHO, undefined, NOW);
    await data.decideTeamChange(CHG, 'reject', 'key-reject-1', WHO, 'not now', NOW);
    await data.suspendStaff(STAFF, 'left the team', 'key-suspend-1', WHO, NOW);
    expect(seen).toEqual([
      { method: 'POST', path: '/admin/team', idem: 'key-invite-1', stepUp: 'su_team-token', body: { displayName: 'Rina', email: 'rina@zuz.example', roles: ['support'] } },
      { method: 'PATCH', path: `/admin/team/${STAFF}`, idem: 'key-roles-1', stepUp: 'su_team-token', body: { roles: ['ops', 'support'] } },
      { method: 'POST', path: `/admin/team/${STAFF}/removals`, idem: 'key-remove-1', stepUp: 'su_team-token' },
      { method: 'POST', path: `/admin/team/${STAFF}/reenrolments`, idem: 'key-reenrol-1', stepUp: 'su_team-token' },
      { method: 'POST', path: `/admin/team/${STAFF}/reinstatements`, idem: 'key-reinstate-1', stepUp: 'su_team-token' },
      { method: 'POST', path: `/admin/team-changes/${CHG}/approve`, idem: 'key-approve-1', stepUp: 'su_team-token' },
      { method: 'POST', path: `/admin/team-changes/${CHG}/reject`, idem: 'key-reject-1', stepUp: 'su_team-token', body: { reason: 'not now' } },
      { method: 'POST', path: `/admin/team/${STAFF}/suspensions`, idem: 'key-suspend-1', stepUp: 'su_team-token', body: { reason: 'left the team' } },
    ]);
  });

  it('the approve answers the invite code when the API gives one, and says it was shown on a replay; a reject answers none', async () => {
    const issued = await teamSetup((path) => (path.endsWith('/approve') ? Response.json({ change: { ...change, change: 'invite', status: 'approved' }, inviteCode: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEEE' }) : undefined));
    expect(await issued.data.decideTeamChange(CHG, 'approve', 'key-approve-2', WHO, undefined, NOW)).toMatchObject({ inviteCode: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEEE' });
    const replay = await teamSetup((path) => (path.endsWith('/approve') ? Response.json({ change: { ...change, change: 'invite', status: 'approved' }, inviteCodeShown: true }) : undefined));
    const again = await replay.data.decideTeamChange(CHG, 'approve', 'key-approve-3', WHO, undefined, NOW);
    expect(again.inviteCodeShown).toBe(true);
    expect(again.inviteCode).toBeUndefined();
    const rejected = await replay.data.decideTeamChange(CHG, 'reject', 'key-reject-2', WHO, 'no', NOW);
    expect(rejected).toEqual({ change: expect.objectContaining({ status: 'rejected' }) });
  });

  it('with no step-up cookie a write surfaces StepUpRequiredError, and the API refusals map to the console codes', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const answers = [problemOf(401, 'STEP_UP_REQUIRED', 'Confirm with your passkey to continue'), problemOf(403, 'FORBIDDEN', 'At least two active admins must remain'), problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This change cannot be made now'), problemOf(404, 'NOT_FOUND', 'Staff member not found')];
    const fetchImpl: typeof globalThis.fetch = async () => answers.shift()!;
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => undefined });
    await expect(data.proposeTeamChange({ kind: 'remove', staffId: STAFF }, 'key-remove-2', WHO, NOW)).rejects.toBeInstanceOf(StepUpRequiredError);
    await expect(data.proposeTeamChange({ kind: 'remove', staffId: STAFF }, 'key-remove-2', WHO, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'At least two active admins must remain' });
    await expect(data.suspendStaff(STAFF, 'x', 'key-suspend-2', WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.decideTeamChange(CHG, 'approve', 'key-approve-4', WHO, undefined, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the legal document calls (T-1622, TST-ADM-001 b)', () => {
  const WHO = { subject: '01932e5a-0000-7000-8000-00000000d0a1', roles: ['admin'] };
  const NOW = new Date('2026-12-15T09:00:00Z');
  const REQ = '01932e5a-0000-7000-8000-00000000f101';
  const proposal = { id: REQ, docKey: 'terms', title: { en: 'Terms', he: 'תנאים' }, body: { en: 'Body <b>one</b>', he: 'גוף' }, changeSummary: { en: 'Why', he: 'למה' }, material: true, effectiveAt: '2027-03-01T08:00:00.000Z', status: 'awaiting_second_approval', approvals: 1, requestedBy: WHO.subject, expiresAt: '2026-12-22T09:00:00.000Z' };
  const inForce = { docKey: 'terms', version: 3, title: { en: 'Terms', he: 'תנאים' }, body: { en: 'Old', he: 'ישן' }, effectiveAt: '2026-09-01T00:00:00.000Z', hash: 'ab', material: false };

  async function setup() {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const seen: { method: string; path: string; stepUp: string | null; idem: string | null; body?: unknown }[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      const method = init?.method ?? 'GET';
      const path = url.pathname.replace(/^\/v1/, '');
      seen.push({ method, path, stepUp: h.get('x-step-up'), idem: h.get('idempotency-key'), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (method === 'GET' && path === '/admin/legal/documents') return Response.json({ items: [proposal] });
      if (method === 'GET' && path === '/legal/documents') return Response.json({ items: [inForce] });
      if (path.endsWith('/approve')) return Response.json({ ...proposal, status: 'approved', approvals: 2, published: { ...inForce, version: 4 } });
      return Response.json(proposal, { status: 201 });
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_legal-token' });
    return { data, seen };
  }

  it('reads GET /admin/legal/documents (and the public texts in force) with no step-up, keeping the whole text and dropping the bodies in force', async () => {
    const { data, seen } = await setup();
    const o = await data.listLegalProposals(WHO);
    // The two reads run side by side, so the order they arrive in is not part of the contract.
    expect(seen.map((c) => [c.method, c.path, c.stepUp]).sort((x, y) => String(x[1]).localeCompare(String(y[1])))).toEqual([['GET', '/admin/legal/documents', null], ['GET', '/legal/documents', null]]);
    expect(o.proposals).toEqual([{ ...proposal }]);
    expect(o.inForce).toEqual([{ docKey: 'terms', version: 3, title: { en: 'Terms', he: 'תנאים' }, effectiveAt: '2026-09-01T00:00:00.000Z' }]);
  });

  it('propose and approve POST the right routes and bodies with X-Step-Up and no idempotency key', async () => {
    const { data, seen } = await setup();
    await data.proposeLegalDocument({ docKey: 'terms', title: proposal.title, body: proposal.body, changeSummary: proposal.changeSummary, material: true, effectiveAt: proposal.effectiveAt }, WHO, NOW);
    await data.proposeLegalDocument({ docKey: 'privacy', title: proposal.title, body: proposal.body, material: false, effectiveAt: proposal.effectiveAt }, WHO, NOW);
    const approved = await data.approveLegalDocument(REQ, WHO, NOW);
    expect(seen).toEqual([
      { method: 'POST', path: '/admin/legal/documents', stepUp: 'su_legal-token', idem: null, body: { docKey: 'terms', title: proposal.title, body: proposal.body, changeSummary: proposal.changeSummary, material: true, effectiveAt: proposal.effectiveAt } },
      { method: 'POST', path: '/admin/legal/documents', stepUp: 'su_legal-token', idem: null, body: { docKey: 'privacy', title: proposal.title, body: proposal.body, material: false, effectiveAt: proposal.effectiveAt } },
      { method: 'POST', path: `/admin/legal/documents/${REQ}/approve`, stepUp: 'su_legal-token', idem: null },
    ]);
    expect(approved).toMatchObject({ status: 'approved', approvals: 2, publishedVersion: 4 });
  });

  it('with no step-up cookie a write surfaces StepUpRequiredError; the API refusals map to the console codes', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const answers = [problemOf(401, 'STEP_UP_REQUIRED', 'Confirm'), problemOf(409, 'IDEMPOTENCY_CONFLICT', 'own'), problemOf(422, 'VALIDATION_FAILED', 'field'), problemOf(404, 'NOT_FOUND', 'gone')];
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: async () => answers.shift()!, stepUpToken: async () => undefined });
    await expect(data.approveLegalDocument(REQ, WHO, NOW)).rejects.toBeInstanceOf(StepUpRequiredError);
    await expect(data.approveLegalDocument(REQ, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.approveLegalDocument(REQ, WHO, NOW)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(data.approveLegalDocument(REQ, WHO, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('T-1634 legal errors: the API field is carried and a failed read is "unavailable" (TST-ADM-001 a, b)', () => {
  const WHO = { subject: '01932e5a-0000-7000-8000-00000000d0a1', roles: ['admin'] };
  const NOW = new Date('2026-12-15T09:00:00Z');
  const input = { docKey: 'terms' as const, title: { en: 'T', he: 'ת' }, body: { en: 'B', he: 'ג' }, material: false, effectiveAt: '2027-03-01T08:00:00.000Z' };
  const refusal = (field: unknown) => Response.json({ type: 'about:blank', title: 'VALIDATION_FAILED', status: 422, code: 'VALIDATION_FAILED', detail: 'bad', field }, { status: 422, headers: { 'content-type': 'application/problem+json' } });
  async function dataWith(fetchImpl: typeof globalThis.fetch) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_legal-token' });
  }

  it('(a) a refusal naming effectiveAt rejects with INVALID and the field; a script, a 65-character or a numeric field is dropped', async () => {
    const answers = [refusal('effectiveAt'), refusal('<script>'), refusal('a'.repeat(65)), refusal(7), refusal('a'.repeat(64))];
    const data = await dataWith(async () => answers.shift()!);
    await expect(data.proposeLegalDocument(input, WHO, NOW)).rejects.toMatchObject({ code: 'INVALID', field: 'effectiveAt' });
    for (let i = 0; i < 3; i++) {
      const e = await data.proposeLegalDocument(input, WHO, NOW).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'INVALID' });
      expect((e as { field?: unknown }).field).toBeUndefined();
    }
    await expect(data.proposeLegalDocument(input, WHO, NOW)).rejects.toMatchObject({ field: 'a'.repeat(64) });
  });

  it('(b) a 500 or a refused connection on the public read is UNAVAILABLE; a 403 on the admin read stays FORBIDDEN', async () => {
    const adminOk = Response.json({ items: [] });
    const route = (publicAnswer: () => Response, adminAnswer: () => Response = () => adminOk.clone()): typeof globalThis.fetch => async (input) => (new URL(String(input)).pathname.endsWith('/admin/legal/documents') ? adminAnswer() : publicAnswer());
    await expect((await dataWith(route(() => problemOf(500, 'INTERNAL', 'boom')))).listLegalProposals(WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect((await dataWith(route(() => { throw new TypeError('fetch failed'); }))).listLegalProposals(WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect((await dataWith(route(() => Response.json({ items: [] }), () => problemOf(500, 'INTERNAL', 'boom')))).listLegalProposals(WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect((await dataWith(route(() => Response.json({ items: [] }), () => problemOf(403, 'FORBIDDEN', 'no')))).listLegalProposals(WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('adding a person to a KYB record (T-1796)', () => {
  const WHO = { subject: '01932e5a-0000-7000-8000-00000000d0a1', roles: ['compliance'] };
  const NOW = new Date('2026-12-22T09:00:00Z');
  const INST = '01932e5a-0000-7000-8000-0000000000f1';

  it('sends the path, the body and the form key; FORBIDDEN, a 409 and a 422 become AdminDataError codes', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const answers = [Response.json({ id: 'p-1', fullName: 'Dov Example', roles: ['board'] }, { status: 201 }), problemOf(403, 'FORBIDDEN', 'no'), problemOf(409, 'IDEMPOTENCY_CONFLICT', 'another'), problemOf(422, 'VALIDATION_FAILED', 'bad')];
    const seen: unknown[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      seen.push({ method: init?.method, path: new URL(String(input)).pathname, key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
      return answers.shift()!;
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl });
    const add = () => data.addKybPerson(INST, { fullName: 'Dov Example', roles: ['board'] }, 'form-key-1', WHO, NOW);
    await add();
    expect(seen).toEqual([{ method: 'POST', path: `/v1/admin/institutions/${INST}/kyb/people`, key: 'form-key-1', body: { fullName: 'Dov Example', roles: ['board'] } }]);
    await expect(add()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(add()).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(add()).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('T-2310: sends the account id when one is chosen and leaves it out when not; a refusal names the field; the record says who is linked and who is replaced', async () => {
    const ACCOUNT = '01932e5a-0000-7000-8000-000000000001';
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const people = [{ id: 'p-1', fullName: 'Dov Example', roles: ['control'], replaced: true }, { id: 'p-2', fullName: 'Dov Example', roles: ['control'], partyId: ACCOUNT, kycTier: 'T2' }];
    const answers = [
      Response.json({}, { status: 201 }),
      Response.json({}, { status: 201 }),
      Response.json({ type: 'about:blank', title: 'x', status: 422, code: 'VALIDATION_FAILED', field: 'partyId' }, { status: 422, headers: { 'content-type': 'application/problem+json' } }),
      Response.json({ institutionId: INST, decision: { status: 'needs_more_info', reasons: [] }, people, checks: [], blocking: [] }),
    ];
    const bodies: unknown[] = [];
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return answers.shift()!;
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl });
    const person = { fullName: 'Dov Example', roles: ['control' as const] };
    await data.addKybPerson(INST, { ...person, partyId: ACCOUNT }, 'form-key-1', WHO, NOW);
    await data.addKybPerson(INST, person, 'form-key-2', WHO, NOW);
    expect(bodies).toEqual([{ ...person, partyId: ACCOUNT }, person]);
    await expect(data.addKybPerson(INST, { ...person, partyId: ACCOUNT }, 'form-key-3', WHO, NOW)).rejects.toMatchObject({ code: 'INVALID', field: 'partyId' });
    expect((await data.getKyb(INST, WHO))!.people.map((p) => [p.id, p.linked, p.partyId, p.kycTier, p.replaced])).toEqual([['p-1', false, undefined, undefined, true], ['p-2', true, ACCOUNT, 'T2', undefined]]);
  });

  it('T-2346: records the bank’s identity check with the form key, with and without a reference; a refusal names its field; the record says whether it counts', async () => {
    const PERSON = '01932e5a-0000-7000-8000-0000000000c1';
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const refusal = (field: string) => Response.json({ type: 'about:blank', title: 'x', status: 422, code: 'VALIDATION_FAILED', field }, { status: 422, headers: { 'content-type': 'application/problem+json' } });
    const identityCheck = { id: 'i-1', personId: PERSON, reference: 'BNK-77', note: 'Folder 4', recordedBy: 'cmp-1', recordedAt: '2026-12-31T09:00:00Z', counts: false };
    const people = [{ id: PERSON, fullName: 'Dov Example', roles: ['control'], identityCheck }, { id: 'p-2', fullName: 'Noa Example', roles: ['board'] }];
    const answers = [
      Response.json(identityCheck, { status: 201 }),
      Response.json(identityCheck, { status: 201 }),
      refusal('personId'),
      refusal('note'),
      Response.json({ institutionId: INST, decision: { status: 'needs_more_info', reasons: [] }, people, checks: [], blocking: [] }),
    ];
    const seen: unknown[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (init?.body) seen.push({ method: init.method, path: url.pathname + url.search, key: new Headers(init.headers).get('idempotency-key'), body: JSON.parse(String(init.body)) });
      return answers.shift()!;
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl });
    const bare = { personId: PERSON, note: 'Folder 4' };
    const path = `/v1/admin/institutions/${INST}/kyb/identity-checks`;
    await data.recordKybIdentityCheck(INST, { ...bare, reference: 'BNK-77' }, 'form-key-1', WHO, NOW);
    await data.recordKybIdentityCheck(INST, bare, 'form-key-2', WHO, NOW);
    expect(seen).toEqual([
      { method: 'POST', path, key: 'form-key-1', body: { ...bare, reference: 'BNK-77' } },
      { method: 'POST', path, key: 'form-key-2', body: bare },
    ]);
    for (const field of ['personId', 'note']) await expect(data.recordKybIdentityCheck(INST, bare, 'form-key-3', WHO, NOW)).rejects.toMatchObject({ code: 'INVALID', field });
    expect((await data.getKyb(INST, WHO))!.people.map((p) => p.identityCheck)).toEqual([{ reference: 'BNK-77', note: 'Folder 4', recordedAt: '2026-12-31T09:00:00Z', counts: false }, undefined]);
  });

  it('T-1797: records a check and runs the provider checks on their paths; FEATURE_OFF, an outage and a 422 map', async () => {
    const INST = '01932e5a-0000-7000-8000-0000000000f1';
    const WHO = { subject: 'cmp-1', roles: ['compliance' as const] };
    const NOW = new Date('2026-12-22T09:00:00Z');
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const invalid = () => Response.json({ type: 'about:blank', title: 'x', status: 422, code: 'VALIDATION_FAILED', field: 'identifier' }, { status: 422, headers: { 'content-type': 'application/problem+json' } });
    const answers = [Response.json({}, { status: 201 }), Response.json({}), problemOf(404, 'FEATURE_OFF', 'off'), problemOf(503, 'PROVIDER_UNAVAILABLE', 'down'), invalid(), invalid()];
    const seen: unknown[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      seen.push({ method: init?.method, path: new URL(String(input)).pathname, key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
      return answers.shift()!;
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl });
    const check = { kind: 'pep' as const, personId: 'p-1', result: 'excepted' as const, evidenceRef: 'drive:1', reason: 'why' };
    const run = { identifier: '580000000', legalName: 'Example' };
    await data.recordKybCheck(INST, check, WHO, NOW);
    await data.runKybChecks(INST, run, WHO, NOW);
    expect(seen).toEqual([
      { method: 'POST', path: `/v1/admin/institutions/${INST}/kyb/checks`, key: null, body: check },
      { method: 'POST', path: `/v1/admin/institutions/${INST}/kyb/run`, key: null, body: run },
    ]);
    const off = await data.runKybChecks(INST, run, WHO, NOW).catch((e: unknown) => e);
    expect(off).toBeInstanceOf(KybChecksOffError);
    expect(off).toMatchObject({ code: 'UNAVAILABLE' });
    const down = await data.runKybChecks(INST, run, WHO, NOW).catch((e: unknown) => e);
    expect(down).not.toBeInstanceOf(KybChecksOffError);
    expect(down).toMatchObject({ code: 'UNAVAILABLE' });
    await expect(data.runKybChecks(INST, run, WHO, NOW)).rejects.toMatchObject({ code: 'INVALID', field: 'identifier' });
    await expect(data.recordKybCheck(INST, check, WHO, NOW)).rejects.toMatchObject({ code: 'INVALID', field: 'identifier' });
  });

  it('T-1797: a write with no answer from the API has an unknown outcome; only the API’s own refusal reads otherwise', async () => {
    const INST = '01932e5a-0000-7000-8000-0000000000f1';
    const WHO = { subject: 'cmp-1', roles: ['compliance' as const] };
    const NOW = new Date('2026-12-22T09:00:00Z');
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    let answer: () => Promise<Response> = async () => new Response('');
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: async () => answer() });
    const record = () => data.recordKybCheck(INST, { kind: 'pep', result: 'clear', evidenceRef: 'e' }, WHO, NOW).catch((e: unknown) => e);
    const run = () => data.runKybChecks(INST, { identifier: '580000000', legalName: 'Example' }, WHO, NOW).catch((e: unknown) => e);
    const html = (status: number) => async () => new Response('<html>Gateway</html>', { status, headers: { 'content-type': 'text/html' } });
    const unanswered = [html(504), html(502), html(503), async () => Promise.reject(new TypeError('fetch failed')), async () => Promise.reject(new DOMException('timed out', 'TimeoutError')), async () => problemOf(500, 'INTERNAL', 'x')];
    for (const a of unanswered) {
      answer = a;
      expect(await record()).toBeInstanceOf(KybOutcomeUnknownError);
      expect(await run()).toBeInstanceOf(KybOutcomeUnknownError);
    }
    // The API says of a provider outage that nothing was recorded; a hand record has no provider behind it.
    answer = async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'nothing was recorded');
    expect(await run()).not.toBeInstanceOf(KybOutcomeUnknownError);
    expect(await record()).toBeInstanceOf(KybOutcomeUnknownError);
    answer = async () => problemOf(422, 'VALIDATION_FAILED', 'bad');
    for (const e of [await record(), await run()]) {
      expect(e).not.toBeInstanceOf(KybOutcomeUnknownError);
      expect(e).toMatchObject({ code: 'INVALID' });
    }
  });
});

describe('the payout account calls (T-1798)', () => {
  const INST = '01932e5a-0000-7000-8000-0000000000f1';
  const ID = '01932e5a-0000-7000-8000-00000000ba01';
  const WHO = { subject: 'cmp-1', roles: ['compliance' as const] };
  const NOW = new Date('2026-12-22T09:00:00Z');
  const account = { id: ID, currency: 'ILS', ibanMasked: 'IL62 •••• 9999', holderName: 'Yeshivat Example', evidenceRef: 'e', status: 'pending', recordedBy: 'cmp-1', recordedAt: '2026-12-22T09:00:00Z' };
  const input = { iban: 'IL620108000000099999999', holderName: 'Yeshivat Example', evidenceRef: 'e', key: 'form-key-1' };
  const calls: { method: string; path: string; body: unknown; idem: string | null; stepUp: string | null }[] = [];
  let answer: () => Promise<Response> = async () => Response.json(account);

  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const fetchImpl: typeof fetch = async (url, init) => {
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname.replace(/^\/v1/, ''), body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up') });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su' });
  };
  const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => async () => Response.json({ type: 'about:blank', title: code, status, code, detail: code, ...extra }, { status, headers: { 'content-type': 'application/problem+json' } });

  it('lists, records with the body, key and step-up, and approves with the step-up', async () => {
    const data = await make();
    calls.length = 0;
    answer = async () => Response.json({ items: [{ ...account, status: 'active', approvedBy: 'cmp-2', approvedAt: '2026-12-22T10:00:00Z' }] });
    expect(await data.listPayoutAccounts(INST, WHO)).toEqual([{ ...account, status: 'active', approvedBy: 'cmp-2', approvedAt: '2026-12-22T10:00:00Z' }]);
    answer = async () => Response.json(account, { status: 201 });
    expect(await data.recordPayoutAccount(INST, input, WHO, NOW)).toEqual(account);
    answer = async () => Response.json({ ...account, status: 'active' });
    expect((await data.approvePayoutAccount(ID, WHO, NOW)).status).toBe('active');
    expect(calls.map((c) => [c.method, c.path])).toEqual([['GET', `/admin/institutions/${INST}/payout-accounts`], ['POST', `/admin/institutions/${INST}/payout-accounts`], ['POST', `/admin/payout-accounts/${ID}/approve`]]);
    expect(calls[1]).toMatchObject({ body: { iban: input.iban, holderName: input.holderName, evidenceRef: 'e' }, idem: 'form-key-1', stepUp: 'su' });
    expect(Object.keys(calls[1]!.body as object).sort()).toEqual(['evidenceRef', 'holderName', 'iban']);
    expect(calls[2]).toMatchObject({ stepUp: 'su' });
  });

  it('maps a holder-name mismatch to INVALID with its field, and the other refusals too', async () => {
    const data = await make();
    const record = () => data.recordPayoutAccount(INST, input, WHO, NOW);
    for (const [extra, field] of [
      [{ reason: 'holder_not_registered_name', registeredName: 'Other' }, 'holderName'],
      [{ reason: 'no_registered_name' }, 'registeredName'],
      [{ problems: ['IBAN_CHECKSUM'] }, 'iban'],
      [{ problems: ['NOT_ISRAELI'] }, 'iban'],
      [{ problems: ['NAME_INVALID'] }, 'holderName'],
    ] as const) {
      answer = refusal(422, 'VALIDATION_FAILED', extra);
      await expect(record()).rejects.toMatchObject({ code: 'INVALID', field });
    }
    answer = refusal(409, 'IDEMPOTENCY_CONFLICT');
    await expect(record()).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.approvePayoutAccount(ID, WHO, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    answer = refusal(401, 'STEP_UP_REQUIRED');
    await expect(record()).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', stepUpRequired: true });
    await expect(data.approvePayoutAccount(ID, WHO, NOW)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', stepUpRequired: true });
    answer = refusal(403, 'FORBIDDEN');
    await expect(record()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a write with no answer, or a 5xx, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), refusal(500, 'INTERNAL'), refusal(503, 'PROVIDER_UNAVAILABLE'), async () => new Response('<html></html>', { status: 504 })]) {
      answer = a;
      await expect(data.recordPayoutAccount(INST, input, WHO, NOW)).rejects.toBeInstanceOf(PayoutOutcomeUnknownError);
      await expect(data.approvePayoutAccount(ID, WHO, NOW)).rejects.toBeInstanceOf(PayoutOutcomeUnknownError);
    }
  });
});

describe('the credit limit calls (T-1799)', () => {
  const INST = '01932e5a-0000-7000-8000-0000000000f1';
  const APPROVED = '01932e5a-0000-7000-8000-0000000000f2';
  const ID = '01932e5a-0000-7000-8000-00000000cc01';
  const WHO = { subject: 'adm-1', roles: ['admin' as const] };
  const NOW = new Date('2026-12-22T09:00:00Z');
  const request = { id: ID, kind: 'credit_limit', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'adm-1', expiresAt: '2026-12-29T09:00:00.000Z', payload: { institutionId: INST, limitMinor: '9007199254740993', currency: 'ILS', reason: 'Term opens' } };
  const proposal = { id: ID, status: 'awaiting_second_approval', limit: money(9_007_199_254_740_993n, 'ILS'), reason: 'Term opens', proposedBy: 'adm-1', expiresAt: '2026-12-29T09:00:00.000Z' };
  const input = { limit: money(9_007_199_254_740_993n, 'ILS'), reason: 'Term opens', key: 'form-key-1' };
  const calls: { method: string; path: string; body: unknown; idem: string | null; stepUp: string | null }[] = [];
  let answer: () => Promise<Response> = async () => Response.json({ request });

  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const fetchImpl: typeof fetch = async (url, init) => {
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname.replace(/^\/v1/, ''), body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up') });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su' });
  };
  const refusal = (status: number, code: string) => async () => Response.json({ type: 'about:blank', title: code, status, code, detail: code }, { status, headers: { 'content-type': 'application/problem+json' } });

  it('lists limits and open proposals, proposes with the body, key and step-up, and approves with the step-up', async () => {
    const data = await make();
    calls.length = 0;
    answer = async () => Response.json({ items: [{ currency: 'ILS', limit: { minor: '500', currency: 'ILS' }, setAt: '2026-12-01T09:00:00.000Z' }, { currency: 'USD', limit: { minor: '0', currency: 'USD' } }], pending: [request] });
    expect(await data.listCreditLimits(INST, WHO)).toEqual({ limits: [{ currency: 'ILS', limit: money(500n, 'ILS'), setAt: '2026-12-01T09:00:00.000Z' }, { currency: 'USD', limit: money(0n, 'USD') }], pending: [proposal] });
    answer = async () => Response.json({ request }, { status: 201 });
    expect(await data.proposeCreditLimit(INST, input, WHO, NOW)).toEqual(proposal);
    answer = async () => Response.json({ request: { ...request, status: 'approved', approvals: 2 }, limit: { currency: 'ILS', limit: { minor: '9007199254740993', currency: 'ILS' }, setAt: '2026-12-22T09:00:00.000Z' } });
    expect(await data.approveCreditLimit(ID, WHO, NOW)).toEqual({ status: 'approved', limit: { currency: 'ILS', limit: input.limit, setAt: '2026-12-22T09:00:00.000Z' } });
    answer = async () => Response.json({ request });
    expect(await data.approveCreditLimit(ID, WHO, NOW)).toEqual({ status: 'awaiting_second_approval' });
    expect(calls.map((c) => [c.method, c.path])).toEqual([['GET', `/admin/institutions/${INST}/credit-limits`], ['POST', `/admin/institutions/${INST}/credit-limits`], ['POST', `/admin/credit-limits/${ID}/approve`], ['POST', `/admin/credit-limits/${ID}/approve`]]);
    expect(calls[1]).toMatchObject({ body: { limit: { minor: '9007199254740993', currency: 'ILS' }, reason: 'Term opens' }, idem: 'form-key-1', stepUp: 'su' });
    expect(calls[2]).toMatchObject({ stepUp: 'su' });
  });

  it('maps a refusal of either write: a 409 as for deposits, a closed KYB and a rate limit told apart', async () => {
    const data = await make();
    for (const write of [() => data.proposeCreditLimit(INST, input, WHO, NOW), () => data.approveCreditLimit(ID, WHO, NOW)]) {
      for (const [status, code, mapped] of [
        [409, 'IDEMPOTENCY_CONFLICT', { code: 'CONFLICT', field: undefined }],
        [404, 'FEATURE_OFF', { code: 'CONFLICT', field: 'kyb' }],
        [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
        [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
        [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
        [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
        [401, 'STEP_UP_REQUIRED', { code: 'STEP_UP_REQUIRED', stepUpRequired: true }],
      ] as const) {
        answer = refusal(status, code);
        const e = await write().then(() => undefined, (x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(CreditLimitOutcomeUnknownError);
      }
    }
  });

  it('a write with no answer, or a 5xx, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), refusal(500, 'INTERNAL'), refusal(503, 'PROVIDER_UNAVAILABLE'), async () => new Response('<html></html>', { status: 504 })]) {
      answer = a;
      await expect(data.proposeCreditLimit(INST, input, WHO, NOW)).rejects.toBeInstanceOf(CreditLimitOutcomeUnknownError);
      await expect(data.approveCreditLimit(ID, WHO, NOW)).rejects.toBeInstanceOf(CreditLimitOutcomeUnknownError);
    }
  });

  it('the memory binding holds the KYB gate', async () => {
    const data = memoryAdminData();
    await expect(data.proposeCreditLimit(INST, input, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'kyb' });
    expect((await data.listCreditLimits(INST, WHO)).pending).toEqual([]);
  });

  it('the memory binding scopes a key by currency and institution', async () => {
    const data = memoryAdminData();
    const ils = await data.proposeCreditLimit(APPROVED, input, WHO, NOW);
    const usd = await data.proposeCreditLimit(APPROVED, { ...input, limit: money(1n, 'USD') }, WHO, NOW);
    expect(usd.id).not.toBe(ils.id);
    expect((await data.proposeCreditLimit(APPROVED, { ...input, limit: money(1n, 'USD') }, WHO, NOW)).id).toBe(usd.id);
  });

  it('the memory binding holds the two-person rule', async () => {
    const data = memoryAdminData();
    const other = { subject: 'adm-2', roles: ['admin' as const] };
    const p = await data.proposeCreditLimit(APPROVED, input, WHO, NOW);
    expect((await data.proposeCreditLimit(APPROVED, input, WHO, NOW)).id).toBe(p.id);
    await expect(data.proposeCreditLimit(APPROVED, { ...input, limit: money(1n, 'ILS') }, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(data.approveCreditLimit(p.id, WHO, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    await expect(data.approveCreditLimit(p.id, { subject: 'fin-1', roles: ['finance'] }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.approveCreditLimit(p.id, other, new Date('2027-01-01T00:00:00Z'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await data.approveCreditLimit(p.id, other, NOW)).status).toBe('approved');
    await expect(data.approveCreditLimit(p.id, other, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('the club FX rate calls (T-1804)', () => {
  const ID = '01932e5a-0000-7000-8000-00000000f501';
  const WHO = { subject: 'zvi', roles: ['finance'] };
  const NOW = new Date();
  const wire = { id: ID, pair: 'USD/ILS', version: 2, mid: '3.712345', source: 'manual', status: 'proposed', proposedBy: 'dana', reason: 'Fixing', createdAt: '2026-11-10T09:00:00Z', approval: { id: 'a', status: 'awaiting_second_approval' } };
  const { approval: _approval, ...shown } = wire;

  async function fx(answer: (path: string, method: string) => Response) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const calls: { url: string; method: string; body?: unknown; stepUp: string | null }[] = [];
    const data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su_token',
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^\/v1/, '') + url.search;
        calls.push({ url: path, method: init?.method ?? 'GET', stepUp: new Headers(init?.headers).get('x-step-up'), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
        return answer(path, init?.method ?? 'GET');
      },
    });
    return { data, calls };
  }

  it('lists the rates for USD/ILS with and without a rate in force, the mid as the API wrote it', async () => {
    let current = true;
    const { data, calls } = await fx(() => Response.json({ pair: 'USD/ILS', ...(current ? { current: { ...wire, status: 'active', validFrom: '2026-11-10T09:00:00Z', validUntil: '2026-11-11T09:00:00Z' } } : {}), items: [wire] }));
    expect(await data.listFxRates()).toEqual({ current: { ...shown, status: 'active', validFrom: '2026-11-10T09:00:00Z', validUntil: '2026-11-11T09:00:00Z' }, items: [shown] });
    current = false;
    expect(await data.listFxRates()).toEqual({ items: [shown] });
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/admin/fx/rates?pair=USD%2FILS' });
  });

  it('proposes, approves and rejects with the step-up, the mid a string', async () => {
    const { data, calls } = await fx((path) => Response.json(wire, { status: path === '/admin/fx/rates' ? 201 : 200 }));
    await data.proposeFxRate({ mid: '3.712345', reason: 'Fixing' }, WHO, NOW);
    await data.approveFxRate(ID, WHO, NOW);
    await data.rejectFxRate(ID, 'Typo', WHO, NOW);
    expect(calls).toEqual([
      { method: 'POST', url: '/admin/fx/rates', stepUp: 'su_token', body: { pair: 'USD/ILS', mid: '3.712345', reason: 'Fixing' } },
      { method: 'POST', url: `/admin/fx/rates/${ID}/approve`, stepUp: 'su_token' },
      { method: 'POST', url: `/admin/fx/rates/${ID}/reject`, stepUp: 'su_token', body: { reason: 'Typo' } },
    ]);
  });

  it('answers a 429 as too many tries on every write, and an unreachable list as unavailable', async () => {
    let next = () => problemOf(429, 'RATE_LIMITED', 'Too many requests');
    const { data } = await fx(() => next());
    const limited = { code: 'CONFLICT', field: 'rate' };
    await expect(data.proposeFxRate({ mid: '3.7', reason: 'r' }, WHO, NOW)).rejects.toMatchObject(limited);
    await expect(data.approveFxRate(ID, WHO, NOW)).rejects.toMatchObject(limited);
    await expect(data.rejectFxRate(ID, 'r', WHO, NOW)).rejects.toMatchObject(limited);
    next = () => new Response('slow down', { status: 429 });
    await expect(data.approveFxRate(ID, WHO, NOW)).rejects.toMatchObject(limited);
    next = () => {
      throw new TypeError('fetch failed');
    };
    await expect(data.listFxRates()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it("maps a person's second decision to SAME_APPROVER, other conflicts to CONFLICT, and no clear answer to an unknown outcome", async () => {
    let next = () => problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This person already decided');
    const { data } = await fx(() => next());
    await expect(data.approveFxRate(ID, WHO, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    await expect(data.rejectFxRate(ID, 'r', WHO, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    next = () => problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This rate is already active');
    await expect(data.approveFxRate(ID, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT' });
    next = () => problemOf(403, 'FORBIDDEN', 'Only finance');
    await expect(data.proposeFxRate({ mid: '3.7', reason: 'r' }, WHO, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    next = () => problemOf(500, 'INTERNAL', 'boom');
    await expect(data.approveFxRate(ID, WHO, NOW)).rejects.toBeInstanceOf(FxOutcomeUnknownError);
    next = () => {
      throw new TypeError('fetch failed');
    };
    await expect(data.proposeFxRate({ mid: '3.7', reason: 'r' }, WHO, NOW)).rejects.toBeInstanceOf(FxOutcomeUnknownError);
    next = () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    await expect(data.rejectFxRate(ID, 'r', WHO, NOW)).rejects.toBeInstanceOf(StepUpRequiredError);
  });
});

describe('creating an institution (T-1800)', () => {
  const WHO = { subject: 'zvi', roles: ['admin'] };
  const input = { name: 'Yeshivat Or', market: 'US' as const, reason: 'Pilot' };
  const made = { id: '01932e5a-0000-7000-8000-00000000f901', name: 'Yeshivat Or', market: 'US', activeStaff: 0, createdAt: '2026-11-10T09:00:00Z' };

  async function creating(answer: () => Response) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const calls: { path: string; method: string; key: string | null; body: unknown; timed: boolean }[] = [];
    const data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      fetch: async (url, init) => {
        calls.push({ path: new URL(String(url)).pathname, method: init?.method ?? 'GET', key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)), timed: init?.signal instanceof AbortSignal });
        return answer();
      },
    });
    return { create: () => data.createInstitution(input, 'attempt-key-0001', WHO, new Date()), calls };
  }

  it('posts the body with the attempt key and a time limit, and answers the new row', async () => {
    const { create, calls } = await creating(() => Response.json(made, { status: 201 }));
    expect(await create()).toEqual(made);
    expect(calls).toEqual([{ path: '/v1/admin/institutions', method: 'POST', key: 'attempt-key-0001', body: input, timed: true }]);
  });

  it('maps the refusals the API states', async () => {
    let next = () => problemOf(403, 'FORBIDDEN', 'Admin only');
    const { create } = await creating(() => next());
    await expect(create()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    next = () => problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This key created a different institution');
    await expect(create()).rejects.toMatchObject({ code: 'CONFLICT', field: undefined });
    next = () => problemOf(422, 'VALIDATION_FAILED', 'name');
    await expect(create()).rejects.toMatchObject({ code: 'INVALID' });
    next = () => problemOf(429, 'RATE_LIMITED', 'Slow down');
    await expect(create()).rejects.toMatchObject({ code: 'CONFLICT', field: 'rate' });
  });

  it('reads a timeout, a 5xx, an unreadable answer and a gateway page as an unknown outcome', async () => {
    let next: () => Response = () => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    };
    const { create } = await creating(() => next());
    const unknown = async () => expect(create()).rejects.toBeInstanceOf(InstitutionOutcomeUnknownError);
    await unknown();
    next = () => problemOf(500, 'INTERNAL', 'boom');
    await unknown();
    next = () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'later');
    await unknown();
    next = () => new Response('<html>Request timeout</html>', { status: 408 });
    await unknown();
    next = () => new Response('<html>', { status: 201 });
    await unknown();
    next = () => Response.json({}, { status: 201 });
    await unknown();
  });
});

describe('an institution’s staff (T-1801)', () => {
  const WHO = { subject: 'zvi', roles: ['admin'] };
  const NOW = new Date('2026-11-10T09:00:00Z');
  const PARTY = '01932e5a-0000-7000-8000-000000000001';
  const GRANT = '01932e5a-0000-7000-8000-00000000b001';
  const member = { partyId: PARTY, institutionId: YESHIVA, role: 'staff', active: true, createdAt: '2026-11-01T09:00:00Z', phoneMasked: '•••• 4567' };
  const wire = { id: GRANT, kind: 'staff_grant', subject: 's', status: 'awaiting_second_approval', approvals: 1, requestedBy: 'ada', expiresAt: '2026-11-17T09:00:00Z', payload: { institutionId: YESHIVA, partyId: PARTY, role: 'admin', reason: 'Runs the office' } };
  const row = { id: GRANT, partyId: PARTY, role: 'admin', reason: 'Runs the office', requestedBy: 'ada', status: 'awaiting_second_approval', expiresAt: '2026-11-17T09:00:00Z' };

  async function staff(answer: (path: string) => Response) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const calls: { path: string; method: string; key: string | null; stepUp: string | null; body: unknown; timed: boolean }[] = [];
    const data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname.replace('/v1', '');
        const h = new Headers(init?.headers);
        calls.push({ path, method: init?.method ?? 'GET', key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: init?.body ? JSON.parse(String(init.body)) : undefined, timed: init?.signal instanceof AbortSignal });
        return answer(path);
      },
    });
    return { data, calls };
  }
  const assign = (d: ReturnType<typeof httpAdminData>) => d.assignInstitutionStaff(YESHIVA, { partyId: PARTY, role: 'admin', reason: 'r' }, 'attempt-key-0001', WHO, NOW);
  const remove = (d: ReturnType<typeof httpAdminData>) => d.removeInstitutionStaff(YESHIVA, PARTY, 'Left', WHO, NOW);
  const approve = (d: ReturnType<typeof httpAdminData>) => d.approveStaffGrant(GRANT, WHO, NOW);
  const unlink = (d: ReturnType<typeof httpAdminData>) => d.unlinkInstitutionStaffSso(YESHIVA, PARTY, 'Left the provider', WHO, NOW);

  it('reads whether a staff row has a sign-in link: true, false and absent (T-1817)', async () => {
    const { data } = await staff((path) => {
      if (path === '/admin/institutions') return Response.json({ items: [{ id: YESHIVA, name: 'Y', market: 'IL', activeStaff: 1, createdAt: '2026-11-01T09:00:00Z' }] });
      if (path.endsWith('/staff')) return Response.json({ items: [{ ...member, ssoLinked: true }, { ...member, ssoLinked: false }, member], pendingGrants: [] });
      return problemOf(404, 'FEATURE_OFF', 'off');
    });
    expect((await data.getInstitution(YESHIVA, WHO))!.staff.map((s) => s.ssoLinked)).toEqual([true, false, undefined]);
  });

  it('ends a sign-in link with path, reason and step-up, and reads what ended (T-1817)', async () => {
    const { data, calls } = await staff(() => Response.json({ unlinked: true, sessionsRevoked: 2 }));
    expect(await unlink(data)).toEqual({ unlinked: true, sessionsRevoked: 2 });
    expect(calls).toEqual([{ path: `/admin/institutions/${YESHIVA}/staff/${PARTY}/sso-unlink`, method: 'POST', key: null, stepUp: 'su', body: { reason: 'Left the provider' }, timed: true }]);
    const before = await staff(() => Response.json({ unlinked: false, sessionsRevoked: 0 }));
    expect(await unlink(before.data)).toEqual({ unlinked: false, sessionsRevoked: 0 });
  });

  it('maps the refusals to ending a link, and reads an answer without both facts as unknown (T-1817)', async () => {
    let next = () => problemOf(404, 'NOT_FOUND', 'Not linked here');
    const { data } = await staff(() => next());
    await expect(unlink(data)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    next = () => problemOf(403, 'FORBIDDEN', 'Admin only');
    await expect(unlink(data)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const body of [{ unlinked: true }, { sessionsRevoked: 1 }, { unlinked: 'yes', sessionsRevoked: 1 }, { unlinked: true, sessionsRevoked: -1 }, { unlinked: true, sessionsRevoked: '1' }]) {
      next = () => Response.json(body);
      await expect(unlink(data), JSON.stringify(body)).rejects.toBeInstanceOf(StaffOutcomeUnknownError);
    }
  });

  it('reads the open grants with what their payload holds', async () => {
    const { data } = await staff((path) => {
      if (path === '/admin/institutions') return Response.json({ items: [{ id: YESHIVA, name: 'Y', market: 'IL', activeStaff: 1, createdAt: '2026-11-01T09:00:00Z' }] });
      if (path.endsWith('/staff')) return Response.json({ items: [member], pendingGrants: [wire] });
      return problemOf(404, 'FEATURE_OFF', 'off');
    });
    expect((await data.getInstitution(YESHIVA, WHO))!.pendingGrants).toEqual([row]);
  });

  it('sends path, body, the attempt key on assign only, and the step-up', async () => {
    const { data, calls } = await staff((path) => (path.endsWith('/remove') ? Response.json({ ...member, active: false }) : path.endsWith('/approve') ? Response.json({ grant: { ...wire, status: 'approved' }, staff: member }) : Response.json({ grant: wire }, { status: 201 })));
    expect(await assign(data)).toEqual({ grant: row });
    await remove(data);
    expect(await approve(data)).toEqual({ applied: true });
    expect(calls).toEqual([
      { path: `/admin/institutions/${YESHIVA}/staff`, method: 'POST', key: 'attempt-key-0001', stepUp: 'su', body: { partyId: PARTY, role: 'admin', reason: 'r' }, timed: true },
      { path: `/admin/institutions/${YESHIVA}/staff/${PARTY}/remove`, method: 'POST', key: null, stepUp: 'su', body: { reason: 'Left' }, timed: true },
      { path: `/admin/staff-grants/${GRANT}/approve`, method: 'POST', key: null, stepUp: 'su', body: undefined, timed: true },
    ]);
    const applied = await staff(() => Response.json({ staff: member }, { status: 201 }));
    expect(await assign(applied.data)).toEqual({ staff: { partyId: PARTY, role: 'staff', active: true, phoneMasked: '•••• 4567' } });
    const waiting = await staff(() => Response.json({ grant: wire }));
    expect(await approve(waiting.data)).toEqual({ applied: false });
  });

  it('maps the refusals the API states, SAME_APPROVER and the closed reasons among them', async () => {
    let next = () => problemOf(409, 'IDEMPOTENCY_CONFLICT', 'This person already decided');
    const { data } = await staff(() => next());
    await expect(approve(data)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    for (const [detail, field] of [['Request already approved', 'decided'], ['Request already rejected', 'decided'], ['Request expired', 'expired'], ['Already staff of another institution', 'elsewhere'], ['The member\u0027s account is closed', 'account'], ['something else', undefined]]) {
      next = () => problemOf(409, 'IDEMPOTENCY_CONFLICT', detail!);
      await expect(approve(data), detail).rejects.toMatchObject({ code: 'CONFLICT', field });
    }
    next = () => problemOf(403, 'FORBIDDEN', 'Admin only');
    await expect(remove(data)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    next = () => problemOf(404, 'NOT_FOUND', 'No member');
    await expect(assign(data)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    next = () => problemOf(422, 'VALIDATION_FAILED', 'role');
    await expect(assign(data)).rejects.toMatchObject({ code: 'INVALID' });
    next = () => problemOf(429, 'RATE_LIMITED', 'Slow down');
    await expect(remove(data)).rejects.toMatchObject({ code: 'CONFLICT', field: 'rate' });
    next = () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const write of [assign, remove, approve, unlink]) await expect(write(data)).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('reads no answer, a 5xx, a gateway page and an unreadable answer as an unknown outcome on all four writes', async () => {
    const answers: (() => Response)[] = [
      () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      },
      () => problemOf(500, 'INTERNAL', 'boom'),
      () => new Response('<html>Request timeout</html>', { status: 408 }),
      () => new Response('<html>', { status: 200 }),
      () => Response.json({}),
    ];
    for (const answer of answers) {
      const { data } = await staff(answer);
      for (const write of [assign, remove, approve, unlink]) await expect(write(data)).rejects.toBeInstanceOf(StaffOutcomeUnknownError);
    }
  });
});

describe('the risk level calls (T-1913)', () => {
  const MEMBER = '01932e5a-0000-7000-8000-000000000001';
  const ID = '01932e5a-0000-7000-8000-00000000ab01';
  const WHO = { subject: 'cmp-1', roles: ['compliance' as const] };
  const NOW = new Date('2026-12-22T09:00:00Z');
  const proposal = { id: ID, partyId: MEMBER, from: 'standard', to: 'trusted', reason: 'Clean terms', proposedBy: 'cmp-1', status: 'awaiting_second_approval', expiresAt: '2026-12-29T09:00:00.000Z' };
  const wire = { minor: '9007199254740993', currency: 'ILS' };
  const limits = { ILS: wire, USD: { minor: '100', currency: 'USD' } };
  const input = { tier: 'trusted' as const, reason: 'Clean terms', key: 'form-key-1' };
  const calls: { method: string; path: string; body: unknown; idem: string | null; stepUp: string | null }[] = [];
  let answer: () => Promise<Response> = async () => Response.json(proposal);

  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const fetchImpl: typeof fetch = async (url, init) => {
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname.replace(/^\/v1/, ''), body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up') });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su' });
  };
  const refusal = (status: number, code: string, extra: object = {}, detail: string = code) => async () => Response.json({ type: 'about:blank', title: code, status, code, detail, ...extra }, { status, headers: { 'content-type': 'application/problem+json' } });
  const writes = (data: Awaited<ReturnType<typeof make>>) => [() => data.proposeRiskTier(MEMBER, input, WHO, NOW), () => data.approveRiskTier(ID, WHO, NOW), () => data.rejectRiskTier(ID, 'No', WHO, NOW)];

  it('reads, lists, proposes, approves and rejects with the path, body, key and step-up', async () => {
    const data = await make();
    calls.length = 0;
    answer = async () => Response.json({ tier: 'standard', setBy: 'system', setAt: '2026-12-01T09:00:00.000Z', reason: 'r', limits: { new: limits, standard: limits, trusted: limits }, raiseBlockedBy: ['kyc_level'], open: proposal });
    const l = { ILS: money(9_007_199_254_740_993n, 'ILS'), USD: money(100n, 'USD') };
    expect(await data.getRiskTier(MEMBER, WHO)).toEqual({ tier: 'standard', setBy: 'system', setAt: '2026-12-01T09:00:00.000Z', reason: 'r', limits: { new: l, standard: l, trusted: l }, raiseBlockedBy: ['kyc_level'], open: proposal });
    answer = async () => Response.json({ items: [proposal] });
    expect(await data.listRiskTierProposals(WHO)).toEqual([proposal]);
    answer = async () => Response.json(proposal, { status: 201 });
    expect(await data.proposeRiskTier(MEMBER, input, WHO, NOW)).toEqual(proposal);
    answer = async () => Response.json({ ...proposal, status: 'approved' });
    expect((await data.approveRiskTier(ID, WHO, NOW)).status).toBe('approved');
    answer = async () => Response.json({ ...proposal, status: 'rejected' });
    expect((await data.rejectRiskTier(ID, 'Not yet', WHO, NOW)).status).toBe('rejected');
    expect(calls.map((c) => [c.method, c.path, c.body, c.idem, c.stepUp])).toEqual([
      ['GET', `/admin/customers/${MEMBER}/risk-tier`, undefined, null, null],
      ['GET', '/admin/risk-tiers', undefined, null, null],
      ['POST', `/admin/customers/${MEMBER}/risk-tier`, { tier: 'trusted', reason: 'Clean terms' }, 'form-key-1', 'su'],
      ['POST', `/admin/risk-tiers/${ID}/approve`, undefined, null, 'su'],
      ['POST', `/admin/risk-tiers/${ID}/reject`, { reason: 'Not yet' }, null, 'su'],
    ]);
  });

  it('a 409 with blockedBy names what stops it, and a refusal of the same person is told as that', async () => {
    const data = await make();
    for (const write of writes(data)) {
      answer = refusal(409, 'IDEMPOTENCY_CONFLICT', { blockedBy: ['recovery_hold', 'open_alert', 'something_else'] });
      const blocked = await write().catch((x: unknown) => x);
      expect(blocked).toBeInstanceOf(RiskTierBlockedError);
      expect(blocked).toMatchObject({ code: 'CONFLICT', blockedBy: ['recovery_hold', 'open_alert'] });
      for (const [status, code, detail, mapped] of [
        [403, 'FORBIDDEN', 'A different compliance person decides a risk level change', { code: 'SAME_APPROVER' }],
        [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
        [403, 'FORBIDDEN', 'Not permitted', { code: 'FORBIDDEN' }],
        [409, 'IDEMPOTENCY_CONFLICT', 'Request already approved', { code: 'CONFLICT', field: undefined }],
        [404, 'FEATURE_OFF', 'off', { code: 'CONFLICT', field: 'off' }],
        [429, 'RATE_LIMITED', 'slow', { code: 'CONFLICT', field: 'rate' }],
        [422, 'VALIDATION_FAILED', 'bad', { code: 'INVALID' }],
      ] as const) {
        answer = refusal(status, code, {}, detail);
        const e = await write().catch((x: unknown) => x);
        expect(e, detail).toMatchObject(mapped);
        expect(e, detail).not.toBeInstanceOf(RiskTierOutcomeUnknownError);
        expect(e, detail).not.toBeInstanceOf(RiskTierBlockedError);
      }
      answer = refusal(401, 'STEP_UP_REQUIRED');
      await expect(write()).rejects.toBeInstanceOf(StepUpRequiredError);
    }
  });

  it('a write with no clear answer has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), refusal(500, 'INTERNAL'), async () => new Response('<html></html>', { status: 504 }), async () => new Response('<html></html>', { status: 403 }), async () => Response.json({})]) {
      answer = a;
      for (const write of writes(data)) await expect(write()).rejects.toBeInstanceOf(RiskTierOutcomeUnknownError);
    }
  });

  it('with the flag off the customer carries no level, the page reads nothing and the list is absent', async () => {
    const data = await make();
    answer = refusal(404, 'FEATURE_OFF');
    expect(await data.getRiskTier(MEMBER, WHO)).toBeUndefined();
    expect(await data.listRiskTierProposals(WHO)).toBeUndefined();
    const mem = memoryAdminData();
    expect((await mem.getCustomer(MEMBER))!.riskTier).toBeUndefined();
    expect(await mem.getRiskTier(MEMBER, WHO)).toBeUndefined();
    expect(await mem.listRiskTierProposals(WHO)).toBeUndefined();
    await expect(mem.proposeRiskTier(MEMBER, input, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'off' });
  });

  it('the memory binding holds the two-person rule once the flag is on', async () => {
    const mem = memoryAdminData();
    const key = 'compliance.riskTierChange';
    const [a, b] = [{ subject: 'adm-1', roles: ['admin'] }, { subject: 'adm-2', roles: ['admin'] }];
    for (const g of gatesFor(key)) await mem.tickGate(key, g.id, true, a, NOW);
    await mem.proposeFlip(key, true, a, NOW);
    await mem.approveFlip(key, b, NOW);
    expect((await mem.getCustomer(MEMBER))!.riskTier).toBe('new');
    const later = new Date('2099-01-01T00:00:00Z');
    const p = await mem.proposeRiskTier(MEMBER, { ...input, tier: 'standard' }, WHO, later);
    expect((await mem.proposeRiskTier(MEMBER, { ...input, tier: 'standard' }, WHO, later)).id).toBe(p.id);
    await expect(mem.proposeRiskTier(MEMBER, { ...input, key: 'form-key-2' }, WHO, later)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(mem.approveRiskTier(p.id, WHO, later)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    const other = { subject: 'cmp-2', roles: ['compliance'] };
    expect((await mem.approveRiskTier(p.id, other, later)).status).toBe('approved');
    await expect(mem.approveRiskTier(p.id, other, later)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await mem.getRiskTier(MEMBER, WHO))!.tier).toBe('standard');
  });
});

describe('logging a complaint and recording a phone opt-out (T-1805)', () => {
  const WHO = { subject: 'cmp-1', roles: ['compliance'] };
  const NOW = new Date('2026-11-10T12:00:00Z');
  const input = { partyId: NOA, channel: 'bank' as const, category: 'fees', summary: 'Charged twice', escalatedToBank: true, openedAt: '2026-11-09T08:30:00.000Z' };
  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const state: { answer: () => Response; calls: { method: string; url: string; body: unknown }[] } = { answer: () => Response.json({ ...cmp1, ...input }, { status: 201 }), calls: [] };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, fetch: async (url, init) => {
      state.calls.push({ method: init?.method ?? 'GET', url: String(url), body: JSON.parse(String(init?.body)) });
      return state.answer();
    } });
    return { data, state };
  };
  const optOut = (status: number) => () => Response.json({ id: 'o-1', recordedAt: '2026-11-10T12:00:00Z' }, { status });

  it('posts the complaint to /admin/complaints with the received time as openedAt', async () => {
    const { data, state } = await make();
    expect(await data.openComplaint(input, WHO, NOW)).toMatchObject({ channel: 'bank', openedAt: '2026-11-09T08:30:00.000Z' });
    expect(state.calls).toEqual([{ method: 'POST', url: 'https://api-il.zuz.example/v1/admin/complaints', body: input }]);
  });

  it('posts the number in the body, and reads 201 and 200 differently', async () => {
    const { data, state } = await make();
    state.answer = optOut(201);
    expect(await data.recordPhoneOptOut('+972501234567', WHO, NOW)).toEqual({ recorded: true });
    state.answer = optOut(200);
    expect(await data.recordPhoneOptOut('+972501234567', WHO, NOW)).toEqual({ recorded: false });
    expect(state.calls[0]).toEqual({ method: 'POST', url: 'https://api-il.zuz.example/v1/admin/phone-opt-outs', body: { phone: '+972501234567' } });
  });

  it('maps FEATURE_OFF to UNAVAILABLE and FORBIDDEN to FORBIDDEN, and a lost answer to an unknown outcome', async () => {
    const { data, state } = await make();
    state.answer = () => problemOf(404, 'FEATURE_OFF', 'Phone opt-outs are not enabled');
    const off = await data.recordPhoneOptOut('+972501234567', WHO, NOW).catch((e: unknown) => e);
    expect(off).toMatchObject({ code: 'UNAVAILABLE' });
    expect(off).not.toBeInstanceOf(ComplianceOutcomeUnknownError);
    state.answer = () => problemOf(403, 'FORBIDDEN', 'Needs one of: compliance');
    await expect(data.openComplaint(input, WHO, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    state.answer = () => new Response('gateway', { status: 502 });
    await expect(data.openComplaint(input, WHO, NOW)).rejects.toBeInstanceOf(ComplianceOutcomeUnknownError);
    await expect(data.recordPhoneOptOut('+972501234567', WHO, NOW)).rejects.toBeInstanceOf(ComplianceOutcomeUnknownError);
    state.answer = optOut(202);
    await expect(data.recordPhoneOptOut('+972501234567', WHO, NOW)).rejects.toBeInstanceOf(ComplianceOutcomeUnknownError);
  });

  it('the memory binding holds the roles, the flag and ids-only audit rows', async () => {
    const mem = memoryAdminData();
    await expect(mem.openComplaint(input, { subject: 'x', roles: ['marketing'] }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mem.openComplaint({ ...input, openedAt: '2026-11-10T12:01:00.000Z' }, WHO, NOW)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(mem.recordPhoneOptOut('+972501234567', WHO, NOW)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(mem.recordPhoneOptOut('+972501234567', { subject: 'x', roles: ['admin'] }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const made = await mem.openComplaint(input, WHO, NOW);
    expect((await mem.listComplaints()).map((c) => c.id)).toContain(made.id);
    const audit = JSON.stringify(await mem.auditLog());
    expect(audit).toContain('complaint.opened');
    expect(audit).not.toContain('Charged twice');
  });
});

describe('the ledger reads (T-1809)', () => {
  const ID = '01932e5a-0000-7000-8000-0000000e0001';
  const WHO = { subject: 'zvi', roles: ['finance'] };
  const wire = {
    id: ID, kind: 'load', effectiveAt: '2026-11-10T09:00:00Z', createdAt: '2026-11-10T09:00:05Z', transferId: ANOTHER, reversedById: NOA,
    postings: [
      { accountId: ANOTHER, accountType: 'suspense', currency: 'USD', amountMinor: '9007199254740993' },
      { accountId: ID, accountType: 'wallet', ownerPartyId: NOA, currency: 'USD', amountMinor: '-9007199254740993' },
    ],
  };
  const shown = {
    id: ID, kind: 'load', effectiveAt: '2026-11-10T09:00:00Z', createdAt: '2026-11-10T09:00:05Z', transferId: ANOTHER, reversedById: NOA,
    postings: [
      { accountId: ANOTHER, accountType: 'suspense', amount: money(9_007_199_254_740_993n, 'USD') },
      { accountId: ID, accountType: 'wallet', ownerPartyId: NOA, amount: money(-9_007_199_254_740_993n, 'USD') },
    ],
  };

  async function ledger(answer: () => Response | Promise<Response>) {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const calls: string[] = [];
    const data = httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
        return answer();
      },
    });
    return { data, calls };
  }

  it('reads one journal, its amounts in bigint past what a number holds', async () => {
    const { data, calls } = await ledger(() => Response.json(wire));
    expect(await data.getLedgerJournal(ID, WHO)).toEqual(shown);
    expect(calls).toEqual([`GET https://api-il.zuz.example/v1/admin/ledger/journals/${ID}`]);
  });

  it('lists by transfer, party and account, each with its one filter and the cursor', async () => {
    const { data, calls } = await ledger(() => Response.json({ items: [wire], nextCursor: 'c1' }));
    expect(await data.listLedgerJournals({ by: 'transferId', id: ID }, undefined, WHO)).toEqual({ items: [shown], nextCursor: 'c1' });
    await data.listLedgerJournals({ by: 'partyId', id: NOA }, undefined, WHO);
    await data.listLedgerJournals({ by: 'accountId', id: ID }, 'c1', WHO);
    const at = 'GET https://api-il.zuz.example/v1/admin/ledger/journals';
    expect(calls).toEqual([`${at}?transferId=${ID}`, `${at}?partyId=${NOA}`, `${at}?accountId=${ID}&cursor=c1`]);
  });

  it('maps NOT_FOUND, FORBIDDEN and a refused cursor', async () => {
    const { data: missing } = await ledger(() => problemOf(404, 'NOT_FOUND', 'Journal not found'));
    await expect(missing.getLedgerJournal(ID, WHO)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const { data: refused } = await ledger(() => problemOf(403, 'FORBIDDEN', 'Needs one of: finance'));
    await expect(refused.getLedgerJournal(ID, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(refused.listLedgerJournals({ by: 'partyId', id: NOA }, undefined, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const { data: stale } = await ledger(() => problemOf(422, 'VALIDATION_FAILED', 'cursor'));
    await expect(stale.listLedgerJournals({ by: 'partyId', id: NOA }, 'x', WHO)).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('reads no answer, a gateway page and an amount that is not a whole number as unavailable', async () => {
    const lost = async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    };
    const odd = { ...wire, postings: [{ ...wire.postings[0], amountMinor: '1.5' }] };
    for (const answer of [lost, () => new Response('gateway', { status: 502 }), () => new Response('gone', { status: 404 }), () => problemOf(500, 'INTERNAL', 'x'), () => Response.json({}), () => Response.json(odd), () => Response.json({ items: [odd] })]) {
      const { data } = await ledger(answer);
      await expect(data.listLedgerJournals({ by: 'partyId', id: NOA }, undefined, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      await expect(data.getLedgerJournal(ID, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
  });

  it('the memory binding holds a balanced journal, its reversal and a two-page list, for finance only', async () => {
    const mem = memoryAdminData();
    const by = { by: 'partyId', id: NOA } as const;
    const first = await mem.listLedgerJournals(by, undefined, WHO);
    const second = await mem.listLedgerJournals(by, first.nextCursor, WHO);
    expect(first.items).toHaveLength(50);
    expect(second.items.length).toBeGreaterThan(0);
    expect(second.nextCursor).toBeUndefined();
    const all = [...first.items, ...second.items];
    expect(new Set(all.map((j) => j.id)).size).toBe(all.length);
    expect(all.map((j) => j.createdAt)).toEqual(all.map((j) => j.createdAt).sort().reverse());
    for (const j of all) expect(j.postings.reduce((n, p) => n + p.amount.minor, 0n), j.id).toBe(0n);
    const reversal = all.find((j) => j.reversesId)!;
    const reversed = await mem.getLedgerJournal(reversal.reversesId!, WHO);
    expect(reversed.reversedById).toBe(reversal.id);
    expect(reversal.postings.map((p) => [p.accountId, p.amount.minor])).toEqual(reversed.postings.map((p) => [p.accountId, -p.amount.minor]));
    expect((await mem.listLedgerJournals({ by: 'transferId', id: reversed.transferId! }, undefined, WHO)).items.map((j) => j.id)).toEqual([reversal.id, reversed.id]);
    expect(await mem.listLedgerJournals(by, '', WHO)).toEqual(first);
    expect((await mem.listLedgerJournals({ by: 'accountId', id: reversed.postings[0]!.accountId }, undefined, WHO)).items.length).toBeGreaterThan(0);
    await expect(mem.listLedgerJournals({ by: 'accountId', id: NOA }, first.nextCursor, WHO)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(mem.getLedgerJournal(NOA, WHO)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const support = { subject: 's', roles: ['support', 'admin'] };
    await expect(mem.listLedgerJournals(by, undefined, support)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mem.getLedgerJournal(reversed.id, support)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('the ledger corrections (T-1810)', () => {
  const ID = '01932e5a-0000-7000-8000-0000000f0001';
  const JOURNAL = '01932e5a-0000-7000-8000-0000000e0001';
  const WHO = { subject: 'fin-1', roles: ['finance'] };
  const NOW = new Date('2026-12-23T09:00:00Z');
  const row = { id: ID, journalId: JOURNAL, reason: 'Loaded twice', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-1', expiresAt: '2026-12-30T09:00:00.000Z' };
  const executed = { ...row, status: 'approved', approvals: 2, reversal: { journalId: ANOTHER, effectiveAt: '2026-12-23T09:00:00.000Z', totals: [{ currency: 'USD', minor: '0' }] } };
  const input = { journalId: JOURNAL, reason: 'Loaded twice', key: 'form-key-1' };
  const calls: { method: string; path: string; body: unknown; idem: string | null; stepUp: string | null; timed: boolean }[] = [];
  let answer: () => Promise<Response> = async () => Response.json(row);

  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    calls.length = 0;
    return httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const h = new Headers(init?.headers);
        const u = new URL(String(url));
        calls.push({ method: init?.method ?? 'GET', path: u.pathname.replace(/^\/v1/, '') + u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), timed: init?.signal instanceof AbortSignal });
        return answer();
      },
    });
  };
  const writes = (data: AdminData) => [() => data.proposeLedgerCorrection(input, WHO, NOW), () => data.approveLedgerCorrection(ID, WHO, NOW), () => data.rejectLedgerCorrection(ID, 'No', WHO, NOW)];

  it('T-1970: keeps the reserve journal to correct next, and ends a conversion with the four calls', async () => {
    const data = await make();
    answer = async () => Response.json({ ...executed, reserveToCorrect: ANOTHER });
    expect((await data.approveLedgerCorrection(ID, WHO, NOW)).reserveToCorrect).toBe(ANOTHER);
    calls.length = 0;
    const end = { id: ID, transferId: ANOTHER, reason: 'No fill', vendorFilled: false, statementReference: 'ST-9', status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: 'fin-1', expiresAt: '2026-12-30T09:00:00Z' };
    answer = async () => Response.json({ items: [end] });
    expect(await data.listFxConversionEnds(ANOTHER, WHO)).toEqual([end]);
    answer = async () => Response.json(end, { status: 201 });
    expect(await data.proposeFxConversionEnd({ transferId: ANOTHER, reason: 'No fill', vendorFilled: false, statementReference: 'ST-9', key: 'form-key-1' }, WHO, NOW)).toEqual(end);
    const ended = { state: 'failed', at: '2026-12-23T09:00:00Z' };
    answer = async () => Response.json({ ...end, status: 'approved', approvals: 2, ended });
    expect((await data.approveFxConversionEnd(ID, WHO, NOW)).ended).toEqual(ended);
    answer = async () => Response.json({ ...end, status: 'rejected' });
    expect((await data.rejectFxConversionEnd(ID, 'No', WHO, NOW)).status).toBe('rejected');
    expect(calls.map((c) => [c.method, c.path, c.idem, c.stepUp, c.body])).toEqual([
      ['GET', `/admin/fx/conversion-ends?transferId=${ANOTHER}`, null, null, undefined],
      ['POST', '/admin/fx/conversion-ends', 'form-key-1', 'su', { transferId: ANOTHER, reason: 'No fill', vendorFilled: false, statementReference: 'ST-9' }],
      ['POST', `/admin/fx/conversion-ends/${ID}/approve`, null, 'su', undefined],
      ['POST', `/admin/fx/conversion-ends/${ID}/reject`, null, 'su', { reason: 'No' }],
    ]);
    answer = async () => Response.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'This person already decided' }, { status: 409, headers: { 'content-type': 'application/problem+json' } });
    await expect(data.approveFxConversionEnd(ID, WHO, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    for (const reason of ['fill_known', 'settlement_in_force']) {
      answer = async () => Response.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'Refused', reason }, { status: 409, headers: { 'content-type': 'application/problem+json' } });
      await expect(data.approveFxConversionEnd(ID, WHO, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: reason });
    }
    answer = async () => new Response('gateway', { status: 502 });
    await expect(data.approveFxConversionEnd(ID, WHO, NOW)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('lists, proposes with the attempt key, approves and rejects, each write with the step-up', async () => {
    const data = await make();
    answer = async () => Response.json({ items: [row, executed], nextCursor: 'c1' });
    const reversal = { journalId: ANOTHER, effectiveAt: '2026-12-23T09:00:00.000Z' };
    expect(await data.listLedgerCorrections({ status: 'approved', cursor: 'c0' }, WHO)).toEqual({ items: [row, { ...executed, reversal }], nextCursor: 'c1' });
    await data.listLedgerCorrections({}, WHO);
    answer = async () => Response.json(row, { status: 201 });
    expect(await data.proposeLedgerCorrection(input, WHO, NOW)).toEqual(row);
    answer = async () => Response.json(executed);
    expect((await data.approveLedgerCorrection(ID, WHO, NOW)).reversal).toEqual(reversal);
    answer = async () => Response.json({ ...row, status: 'rejected' });
    expect((await data.rejectLedgerCorrection(ID, 'No', WHO, NOW)).status).toBe('rejected');
    expect(calls).toEqual([
      { method: 'GET', path: '/admin/ledger-corrections?status=approved&cursor=c0', body: undefined, idem: null, stepUp: null, timed: true },
      { method: 'GET', path: '/admin/ledger-corrections', body: undefined, idem: null, stepUp: null, timed: true },
      { method: 'POST', path: '/admin/ledger-corrections', body: { journalId: JOURNAL, reason: 'Loaded twice' }, idem: 'form-key-1', stepUp: 'su', timed: true },
      { method: 'POST', path: `/admin/ledger-corrections/${ID}/approve`, body: undefined, idem: null, stepUp: 'su', timed: true },
      { method: 'POST', path: `/admin/ledger-corrections/${ID}/reject`, body: { reason: 'No' }, idem: null, stepUp: 'su', timed: true },
    ]);
  });

  it('tells the refusals of the approval apart from those of the posting, whose line is kept as the API wrote it', async () => {
    const data = await make();
    const line = 'The transfer of this journal is processing and has not ended: wait for its end, then correct the journal';
    for (const [status, code, detail, mapped] of [
      [409, 'IDEMPOTENCY_CONFLICT', line, { code: 'CONFLICT', field: undefined, message: line }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Journal already reversed', { code: 'CONFLICT', field: 'reversed' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already approved', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already rejected', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request expired', { code: 'CONFLICT', field: 'decided' }],
      [403, 'FORBIDDEN', 'The proposer cannot approve their own ledger correction', { code: 'FORBIDDEN', field: 'own' }],
      [403, 'FORBIDDEN', 'Only a finance user other than the proposer can complete this correction', { code: 'FORBIDDEN', field: 'own' }],
      [403, 'FORBIDDEN', 'Needs one of: finance', { code: 'FORBIDDEN', field: undefined }],
      [401, 'UNAUTHENTICATED', 'Sign in', { code: 'FORBIDDEN', field: 'session' }],
      [404, 'NOT_FOUND', 'Ledger correction not found', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', 'A reason is required', { code: 'INVALID' }],
      [429, 'RATE_LIMITED', 'slow', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, detail);
      for (const write of writes(data)) {
        const e = await write().catch((x: unknown) => x);
        expect(e, detail).toMatchObject(mapped);
        expect(e, detail).not.toBeInstanceOf(LedgerCorrectionOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const write of writes(data)) await expect(write()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('reads the texts the API writes: every conflict of a decision is one of them, so any other comes from the posting', () => {
    const src = (f: string) => fs.readFileSync(new URL(`../../../api/src/${f}`, import.meta.url), 'utf8');
    const decisions = src('approvals/service.ts');
    const said = [...decisions.matchAll(/DomainError\('IDEMPOTENCY_CONFLICT', (['`])(.*?)\1/g)].map((m) => m[2]);
    expect(decisions.match(/'IDEMPOTENCY_CONFLICT'/g)).toHaveLength(said.length);
    expect(new Set(said)).toEqual(new Set(['Request already ${r.status}', 'Request expired', 'This person already decided']));
    expect(decisions).toContain("'The proposer cannot approve their own ledger correction'");
    expect(src('approvals/ledger-correction.ts')).toContain("'Only a finance user other than the proposer can complete this correction'");
    for (const f of ['approvals/ledger-correction.ts', 'ledger/post.ts']) expect(src(f), f).toContain("'Journal already reversed'");
  });

  it('a write with no clear answer has an unknown outcome, and a list with none is unavailable', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 504 }), async () => new Response('<html></html>', { status: 403 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ items: [{}] })]) {
      answer = a;
      for (const write of writes(data)) await expect(write()).rejects.toBeInstanceOf(LedgerCorrectionOutcomeUnknownError);
      await expect(data.listLedgerCorrections({}, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    answer = async () => problemOf(403, 'FORBIDDEN', 'Needs one of: finance');
    await expect(data.listLedgerCorrections({}, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    answer = async () => problemOf(422, 'VALIDATION_FAILED', 'cursor');
    await expect(data.listLedgerCorrections({ cursor: 'x' }, WHO)).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('the memory binding posts one reversal at the second other approval, none at the first', async () => {
    const mem = memoryAdminData();
    const [ann, ben, cat] = ['fin-a', 'fin-b', 'fin-c'].map((subject) => ({ subject, roles: ['finance'] }));
    const target = (await mem.listLedgerJournals({ by: 'partyId', id: NOA }, undefined, WHO)).items.find((j) => !j.reversedById && !j.reversesId)!;
    const made = await mem.proposeLedgerCorrection({ journalId: target.id, reason: 'Loaded twice', key: 'form-key-1' }, ann!, NOW);
    expect(made).toMatchObject({ status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: 'fin-a' });
    expect(await mem.proposeLedgerCorrection({ journalId: target.id, reason: 'Again', key: 'form-key-1' }, ann!, NOW)).toEqual(made);
    const elsewhere = (await mem.listLedgerJournals({ by: 'partyId', id: NOA }, undefined, WHO)).items.find((j) => !j.reversedById && j.id !== target.id)!;
    await expect(mem.proposeLedgerCorrection({ journalId: elsewhere.id, reason: 'Loaded twice', key: 'form-key-1' }, ann!, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: undefined, message: 'This Idempotency-Key was used for another correction' });
    const other = await mem.proposeLedgerCorrection({ journalId: target.id, reason: 'Same one', key: 'form-key-2' }, ann!, NOW);
    await expect(mem.approveLedgerCorrection(made.id, ann!, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN', field: 'own' });
    const first = await mem.approveLedgerCorrection(made.id, ben!, NOW);
    expect([first.approvals, first.status, first.reversal]).toEqual([1, 'awaiting_second_approval', undefined]);
    expect((await mem.getLedgerJournal(target.id, WHO)).reversedById).toBeUndefined();
    await expect(mem.approveLedgerCorrection(made.id, ben!, NOW)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    const second = await mem.approveLedgerCorrection(made.id, cat!, NOW);
    expect([second.approvals, second.status]).toEqual([2, 'approved']);
    const reversal = await mem.getLedgerJournal(second.reversal!.journalId, WHO);
    expect(reversal.reversesId).toBe(target.id);
    expect(reversal.postings.map((p) => [p.accountId, p.amount.minor])).toEqual(target.postings.map((p) => [p.accountId, -p.amount.minor]));
    expect((await mem.getLedgerJournal(target.id, WHO)).reversedById).toBe(reversal.id);
    expect(await mem.approveLedgerCorrection(made.id, ben!, NOW)).toEqual(second);

    // A second correction of the same journal is approved and posts nothing.
    await mem.approveLedgerCorrection(other.id, ben!, NOW);
    await expect(mem.approveLedgerCorrection(other.id, cat!, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'reversed' });
    const listed = (await mem.listLedgerCorrections({ status: 'approved' }, WHO)).items;
    expect(listed.map((c) => [c.id, c.reversal?.journalId])).toEqual([[other.id, undefined], [made.id, reversal.id]]);
    await expect(mem.proposeLedgerCorrection({ journalId: target.id, reason: 'r', key: 'form-key-3' }, ann!, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'reversed' });

    const third = await mem.proposeLedgerCorrection({ journalId: reversal.id, reason: 'r', key: 'form-key-4' }, ann!, NOW);
    expect((await mem.rejectLedgerCorrection(third.id, 'Withdrawn', ann!, NOW)).status).toBe('rejected');
    await expect(mem.approveLedgerCorrection(third.id, ben!, NOW)).rejects.toMatchObject({ code: 'CONFLICT', field: 'decided' });
    await expect(mem.listLedgerCorrections({}, { subject: 's', roles: ['admin'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('the webhook delivery calls (T-1829)', () => {
  const WHO = { subject: 'zvi', roles: ['admin'] };
  const wire = {
    messageId: 'msg_1',
    institutionId: YESHIVA,
    institutionName: 'Yeshivat Example',
    eventType: 'collection.paid',
    sentAt: '2026-12-20T09:00:00Z',
    endpoints: [
      { endpointId: 'ep_1', url: 'https://hooks.example/zuz', active: true, attempts: [{ attemptId: 'att_1', messageId: 'msg_1', endpointId: 'ep_1', attemptNumber: 1, status: 'failed', responseStatus: 500, at: '2026-12-20T09:00:01Z', nextRetryAt: '2026-12-20T09:00:06Z' }] },
      { endpointId: 'ep_2', active: false, attempts: [{ attemptId: 'att_2', messageId: 'msg_1', endpointId: 'ep_2', attemptNumber: 1, status: 'pending', at: '2026-12-20T09:00:02Z' }] },
    ],
  };
  const replayed = { attemptId: 'att_3', messageId: 'msg_1', endpointId: 'ep_1', attemptNumber: 2, status: 'succeeded', responseStatus: 200, at: '2026-12-20T10:00:00Z' };
  let answer: () => Promise<Response>;
  let calls: { method: string; url: string; key: string | null; stepUp: string | null; body: unknown }[] = [];
  const make = async () => {
    calls = [];
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', url: url.pathname.replace(/^\/v1/, '') + url.search, key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_token' });
  };

  it('lists with the filters and the cursor as query parameters, and nothing when there are none', async () => {
    const data = await make();
    answer = async () => Response.json({ items: [wire], nextCursor: 'c2' });
    const page = await data.listWebhookDeliveries({ institutionId: YESHIVA, eventType: 'collection.paid' }, 'c1', WHO);
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: `/admin/webhook-deliveries?institutionId=${YESHIVA}&eventType=collection.paid&cursor=c1` });
    expect(page.nextCursor).toBe('c2');
    expect(page.items[0]).toMatchObject({ messageId: 'msg_1', institutionName: 'Yeshivat Example', eventType: 'collection.paid' });
    expect(page.items[0]!.endpoints[0]).toEqual({ endpointId: 'ep_1', url: 'https://hooks.example/zuz', active: true, attempts: [{ attemptNumber: 1, status: 'failed', responseStatus: 500, at: '2026-12-20T09:00:01Z', nextRetryAt: '2026-12-20T09:00:06Z' }] });
    expect(page.items[0]!.endpoints[1]).toEqual({ endpointId: 'ep_2', active: false, attempts: [{ attemptNumber: 1, status: 'pending', at: '2026-12-20T09:00:02Z' }] });
    await data.listWebhookDeliveries({}, undefined, WHO);
    expect(calls.at(-1)!.url).toBe('/admin/webhook-deliveries');
  });

  it('replays one message to one endpoint with the form key and the step-up', async () => {
    const data = await make();
    answer = async () => Response.json(replayed);
    expect(await data.replayWebhookDelivery('msg_1', 'ep_1', 'form-key-1', WHO)).toEqual({ attemptNumber: 2, status: 'succeeded', responseStatus: 200, at: '2026-12-20T10:00:00Z' });
    expect(calls).toEqual([{ method: 'POST', url: '/admin/webhook-deliveries/msg_1/replay', key: 'form-key-1', stepUp: 'su_token', body: { endpointId: 'ep_1' } }]);
  });

  it('maps off, not found, the role and the other refusals', async () => {
    const data = await make();
    const list = () => data.listWebhookDeliveries({}, undefined, WHO);
    const replay = () => data.replayWebhookDelivery('msg_1', 'ep_1', 'form-key-1', WHO);
    answer = async () => problemOf(404, 'FEATURE_OFF', 'Outbound webhooks are not enabled');
    for (const call of [list, replay]) await expect(call()).rejects.toMatchObject({ code: 'UNAVAILABLE', field: 'off' });
    for (const [status, code, mapped] of [
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [409, 'IDEMPOTENCY_CONFLICT', { code: 'CONFLICT' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      const e = await replay().catch((x: unknown) => x);
      expect(e, code).toMatchObject(mapped);
      expect(e, code).not.toBeInstanceOf(WebhookReplayOutcomeUnknownError);
    }
    answer = async () => problemOf(401, 'UNAUTHENTICATED', 'Sign in');
    for (const call of [list, replay]) await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN', field: 'session' });
    answer = async () => problemOf(403, 'FORBIDDEN', 'Needs one of: admin');
    for (const call of [list, replay]) expect(((await call().catch((x: unknown) => x)) as AdminDataError).field).toBeUndefined();
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    await expect(replay()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('a replay with no clear answer has an unknown outcome, and a list with none is unavailable and not "off"', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 504 }), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => new Response(null, { status: 204 })]) {
      answer = a;
      await expect(data.replayWebhookDelivery('msg_1', 'ep_1', 'form-key-1', WHO)).rejects.toBeInstanceOf(WebhookReplayOutcomeUnknownError);
      const e = await data.listWebhookDeliveries({}, undefined, WHO).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'UNAVAILABLE' });
      expect((e as AdminDataError).field).toBeUndefined();
    }
  });

  it('the memory binding replays once for one key, to an admin, on an active endpoint', async () => {
    const mem = memoryAdminData();
    const attemptsOf = async () => (await mem.listWebhookDeliveries({ institutionId: YESHIVA, eventType: 'collection.paid' }, undefined, WHO)).items[0]!.endpoints.find((e) => e.endpointId === 'ep_demo_main')!.attempts;
    const before = (await attemptsOf()).length;
    const first = await mem.replayWebhookDelivery('msg_demo_2', 'ep_demo_main', 'form-key-1', WHO);
    expect(await mem.replayWebhookDelivery('msg_demo_2', 'ep_demo_main', 'form-key-1', WHO)).toEqual(first);
    expect(await attemptsOf()).toHaveLength(before + 1);
    await expect(mem.replayWebhookDelivery('msg_demo_2', 'ep_demo_old', 'form-key-2', WHO)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(mem.replayWebhookDelivery('msg_demo_2', 'ep_demo_main', 'short', WHO)).rejects.toMatchObject({ code: 'INVALID' });
    const other = { subject: 's', roles: ['finance'] };
    await expect(mem.replayWebhookDelivery('msg_demo_2', 'ep_demo_main', 'form-key-3', other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(mem.listWebhookDeliveries({}, undefined, other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await mem.listWebhookDeliveries({}, undefined, WHO)).items.map((d) => d.messageId)).toEqual(['msg_demo_3', 'msg_demo_2', 'msg_demo_1']);
  });
});

describe('the assistant client calls (T-1875, TST-AGT-003)', () => {
  const WHO = { subject: 'zvi', roles: ['compliance'] };
  const ID = 'https://planner.example/client.json';
  const wire = { clientId: ID, clientName: 'Trip <b>Planner</b>', status: 'blocked', blockedReason: 'r', activeGrants: 0, lastUsedAt: '2026-12-20T09:00:00Z', calls: 4, rateLimited: 1 };
  const decision = { clientId: ID, reason: 'Asked members for codes', key: 'form-key-1' };
  const NOW = new Date('2026-12-24T09:00:00Z');
  let answer: () => Promise<Response>;
  let calls: { method: string; url: string; key: string | null; stepUp: string | null; body: unknown }[] = [];
  const make = async () => {
    calls = [];
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', url: url.pathname.replace(/^\/v1/, '') + url.search, key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_token' });
  };

  it('lists, with the status as a query parameter and none when there is none', async () => {
    const data = await make();
    answer = async () => Response.json({ items: [wire] });
    expect(await data.listAssistantClients()).toEqual([wire]);
    await data.listAssistantClients('blocked');
    expect(calls.map((c) => [c.method, c.url])).toEqual([['GET', '/admin/assistant-clients'], ['GET', '/admin/assistant-clients?status=blocked']]);
  });

  it('blocks and unblocks with the client id and the reason in the body, the step-up and the form key', async () => {
    const data = await make();
    answer = async () => Response.json(wire);
    expect(await data.blockAssistantClient(decision, WHO, NOW)).toEqual(wire);
    const { blockedReason: _gone, ...rest } = wire;
    answer = async () => Response.json({ ...rest, status: 'active' });
    expect(await data.unblockAssistantClient(decision, WHO, NOW)).toEqual({ ...rest, status: 'active' });
    const body = { clientId: ID, reason: decision.reason };
    expect(calls).toEqual([
      { method: 'POST', url: '/admin/assistant-clients/block', key: 'form-key-1', stepUp: 'su_token', body },
      { method: 'POST', url: '/admin/assistant-clients/unblock', key: 'form-key-1', stepUp: 'su_token', body },
    ]);
  });

  it('a 403 is FORBIDDEN, the other refusals keep their codes, and STEP_UP_REQUIRED reaches the prompt', async () => {
    const data = await make();
    const all = [() => data.listAssistantClients(), () => data.blockAssistantClient(decision, WHO, NOW), () => data.unblockAssistantClient(decision, WHO, NOW)];
    answer = async () => problemOf(403, 'FORBIDDEN', 'Needs one of: compliance, admin');
    for (const call of all) await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const call of all) expect(((await call().catch((e: unknown) => e)) as AdminDataError).field).toBeUndefined();
    answer = async () => problemOf(401, 'UNAUTHENTICATED', 'Sign in');
    for (const call of all) await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN', field: 'session' });
    for (const [status, code, mapped] of [
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [409, 'IDEMPOTENCY_CONFLICT', { code: 'CONFLICT' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      for (const call of all.slice(1)) {
        const e = await call().catch((x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(AssistantClientOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const call of all.slice(1)) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('a write with no clear answer has an unknown outcome, and a list with none is unavailable', async () => {
    const data = await make();
    const other = { ...wire, clientId: 'https://other.example/client.json' };
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 504 }), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => new Response(null, { status: 204 })]) {
      answer = a;
      await expect(data.blockAssistantClient(decision, WHO, NOW)).rejects.toBeInstanceOf(AssistantClientOutcomeUnknownError);
      await expect(data.unblockAssistantClient(decision, WHO, NOW)).rejects.toBeInstanceOf(AssistantClientOutcomeUnknownError);
      await expect(data.listAssistantClients()).rejects.toMatchObject({ name: 'AdminDataError', code: 'UNAVAILABLE' });
    }
    // An answer that is not what was asked for does not say it was done: another client, or the other state.
    answer = async () => Response.json(other);
    await expect(data.blockAssistantClient(decision, WHO, NOW)).rejects.toBeInstanceOf(AssistantClientOutcomeUnknownError);
    answer = async () => Response.json(wire);
    await expect(data.unblockAssistantClient(decision, WHO, NOW)).rejects.toBeInstanceOf(AssistantClientOutcomeUnknownError);
    answer = async () => Response.json({ ...wire, status: 'active' });
    await expect(data.blockAssistantClient(decision, WHO, NOW)).rejects.toBeInstanceOf(AssistantClientOutcomeUnknownError);
  });
});

describe('the grant revoke call (T-1876, TST-AGT-008)', () => {
  const WHO = { subject: 'zvi', roles: ['compliance'] };
  const GRANT = '01932e5a-0000-7000-8000-00000000a901';
  const NOW = new Date('2026-12-24T09:00:00Z');
  const wire = { id: GRANT, revokedAt: '2026-12-24T09:00:00Z' };
  let answer: () => Promise<Response>;
  let calls: { method: string; url: string; key: string | null; stepUp: string | null; body: unknown }[] = [];
  const make = async () => {
    calls = [];
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const h = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', url: url.pathname.replace(/^\/v1/, '') + url.search, key: h.get('idempotency-key'), stepUp: h.get('x-step-up'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return answer();
    };
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => WHO, fetch: fetchImpl, stepUpToken: async () => 'su_token' });
    return () => data.revokeCustomerGrant(NOA, GRANT, 'Member asked', 'form-key-1', WHO, NOW);
  };

  it('posts the reason to the customer’s grant, with the step-up and the form key', async () => {
    const revoke = await make();
    answer = async () => Response.json(wire);
    expect(await revoke()).toEqual(wire);
    expect(calls).toEqual([{ method: 'POST', url: `/admin/customers/${NOA}/agent-grants/${GRANT}/revoke`, key: 'form-key-1', stepUp: 'su_token', body: { reason: 'Member asked' } }]);
  });

  it('NOT_FOUND and FORBIDDEN map to their words, and STEP_UP_REQUIRED reaches the prompt', async () => {
    const revoke = await make();
    const refused = async (status: number, code: string) => {
      answer = async () => problemOf(status, code, 'x');
      return (await revoke().catch((e: unknown) => e)) as AdminDataError;
    };
    const missing = await refused(404, 'NOT_FOUND');
    expect(missing).toMatchObject({ code: 'NOT_FOUND' });
    expect(grantErrorWords(missing.code)).toBe('This grant was already revoked or is not this customer\'s.');
    const forbidden = await refused(403, 'FORBIDDEN');
    expect([forbidden.code, forbidden.field]).toEqual(['FORBIDDEN', undefined]);
    expect(grantErrorWords(forbidden.code)).toBe('Only compliance and admin staff revoke an assistant grant. Nothing was changed.');
    expect(await refused(401, 'UNAUTHENTICATED')).toMatchObject({ code: 'FORBIDDEN', field: 'session' });
    expect(await refused(429, 'RATE_LIMITED')).toMatchObject({ code: 'CONFLICT', field: 'rate' });
    expect(await refused(401, 'STEP_UP_REQUIRED')).toBeInstanceOf(StepUpRequiredError);
  });

  it('with no clear answer the outcome is unknown, and so is an answer about something else', async () => {
    const revoke = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 504 }), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ id: GRANT }), async () => Response.json({ ...wire, id: 'another' }), async () => new Response(null, { status: 204 })]) {
      answer = a;
      await expect(revoke()).rejects.toBeInstanceOf(AgentGrantOutcomeUnknownError);
    }
  });
});

describe('the grant activity read (T-1879, TST-AGT-009)', () => {
  const WHO = { subject: 'zvi', roles: ['support'] };
  const GRANT = '01932e5a-0000-7000-8000-00000000a901';
  const path = `/admin/customers/${NOA}/agent-grants/${GRANT}/activity`;
  const call = { tool: 'get_balances', outcome: 'done', at: '2026-12-24T09:00:00.000Z' };
  let answer: () => Promise<Response>;
  let calls: { method: string; url: string }[] = [];
  let customer: (() => Response) | undefined;
  const make = async () => {
    calls = [];
    customer = undefined;
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const at = url.pathname.replace(/^\/v1/, '');
      if (at === `/admin/customers/${NOA}`) return customer ? customer() : Response.json({ ...noa360, grants: [{ id: GRANT, clientName: 'Trip Planner', scopes: ['balances:read'], createdAt: '2026-12-01T09:00:00Z' }] });
      calls.push({ method: init?.method ?? 'GET', url: at + url.search });
      return answer();
    };
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => WHO, fetch: fetchImpl });
  };

  it('asks for the grant’s calls, with the cursor only when there is one', async () => {
    const data = await make();
    answer = async () => Response.json({ items: [call], nextCursor: 'abc' });
    expect(await data.grantActivity(NOA, GRANT)).toEqual({ items: [call], nextCursor: 'abc' });
    answer = async () => Response.json({ items: [] });
    expect(await data.grantActivity(NOA, GRANT, 'abc')).toEqual({ items: [] });
    expect(calls).toEqual([
      { method: 'GET', url: path },
      { method: 'GET', url: `${path}?cursor=abc` },
    ]);
  });

  it('NOT_FOUND becomes the not-found page and FORBIDDEN the refused state', async () => {
    const data = await make();
    answer = async () => problemOf(404, 'NOT_FOUND', 'Grant not found');
    expect(await loadGrantActivity(data, NOA, GRANT)).toEqual({ kind: 'notfound' });
    answer = async () => problemOf(403, 'FORBIDDEN', 'x');
    expect(await loadGrantActivity(data, NOA, GRANT)).toMatchObject({ kind: 'refused', copy: 'Your role cannot see what an assistant did.' });
    answer = async () => problemOf(401, 'UNAUTHENTICATED', 'x');
    expect(await loadGrantActivity(data, NOA, GRANT)).toMatchObject({ kind: 'refused', copy: 'Your session has ended. Sign in again.' });
  });

  it('an ended session at the customer read asks to sign in again, and asks for no calls', async () => {
    const data = await make();
    for (const reply of [() => problemOf(401, 'UNAUTHENTICATED', 'x'), () => new Response('<html></html>', { status: 401 })]) {
      customer = reply;
      expect(await loadGrantActivity(data, NOA, GRANT)).toEqual({ kind: 'refused', copy: 'Your session has ended. Sign in again.' });
    }
    customer = () => problemOf(403, 'FORBIDDEN', 'x');
    expect(await loadGrantActivity(data, NOA, GRANT)).toEqual({ kind: 'refused', copy: 'Your role cannot see what an assistant did.' });
    expect(calls).toEqual([]);
  });

  it('anything else that is not a page of calls is unavailable, never an empty list', async () => {
    const data = await make();
    for (const a of [
      async () => Promise.reject(new TypeError('fetch failed')),
      async () => problemOf(500, 'INTERNAL', 'x'),
      async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'),
      async () => new Response('<html></html>', { status: 404 }),
      async () => new Response('<html></html>', { status: 403 }),
      async () => new Response('<html>', { status: 200 }),
      async () => new Response(null, { status: 204 }),
      async () => Response.json({}),
      async () => Response.json({ items: null }),
      async () => Response.json({ items: [null] }),
      async () => Response.json({ items: [{ ...call, tool: 1 }] }),
      async () => Response.json({ items: [{ ...call, outcome: undefined }] }),
      async () => Response.json({ items: [{ ...call, at: undefined }] }),
      async () => Response.json({ items: [], nextCursor: 7 }),
    ]) {
      answer = a;
      await expect(data.grantActivity(NOA, GRANT)).rejects.toMatchObject({ name: 'AdminDataError', code: 'UNAVAILABLE' });
    }
  });
});

describe('the add-on order calls (T-1841)', () => {
  const WHO = { subject: 'fin-1', roles: ['finance'] };
  const NOW = new Date('2026-12-24T09:00:00Z');
  const ID = '01932e5a-0000-7000-8000-00000000ad01';
  const PROPOSAL = '01932e5a-0000-7000-8000-00000000ab01';
  const LPA = 'LPA:1$smdp.example.com$SECRET-MATCHING-ID';
  const money = { minor: '9007199254740993', currency: 'ILS' };
  const wire = { id: ID, memberPartyId: NOA, sku: 'IL-10GB', kind: 'esim', provider: 'airalo', quantity: 1, state: 'fulfilling', price: money, creditApplied: money, cost: money, createdAt: '2026-12-24T08:00:00Z', updatedAt: '2026-12-24T08:00:00Z' };
  const proposal = { id: PROPOSAL, outcome: 'purchased', note: 'n', vendorOrderId: 'V-1', iccidLast4: '0123', requestedBy: 'fin-2', requestedAt: '2026-12-24T08:30:00Z', expiresAt: '2026-12-31T08:30:00Z' };
  const detail = { ...wire, events: [{ to: 'created', at: '2026-12-24T08:00:00Z' }, { from: 'charged', to: 'fulfilling', reason: 'asked', at: '2026-12-24T08:00:01Z' }], attemptedAt: '2026-12-24T08:00:01Z', caseId: ID, chargeJournalId: ID, vendorOrderId: 'V-1', proposal, lpa: LPA };
  const resolution = { id: PROPOSAL, orderId: ID, outcome: 'purchased', note: 'n', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-1', expiresAt: '2026-12-31T08:30:00Z', orderState: 'fulfilling' };
  const base = { orderId: ID, market: 'US' as const, key: 'form-key-1' };
  const purchased = { ...base, outcome: 'purchased' as const, note: 'n', vendorOrderId: 'V-1', iccid: '8997201234567890123', lpa: LPA };
  const calls: { method: string; host: string; path: string; body: unknown; idem: string | null; stepUp: string | null; timed: boolean }[] = [];
  let answer: (host: string) => Promise<Response>;
  const make = async () => {
    calls.length = 0;
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    return httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const h = new Headers(init?.headers);
        const u = new URL(String(url));
        calls.push({ method: init?.method ?? 'GET', host: u.host.slice(0, 6), path: u.pathname.replace(/^\/v1/, '') + u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), timed: init?.signal instanceof AbortSignal });
        return answer(u.host.slice(0, 6));
      },
    });
  };
  const writes = (data: AdminData) => [() => data.proposeAddonResolution(purchased, WHO, NOW), () => data.approveAddonResolution({ ...base, proposalId: PROPOSAL }, WHO, NOW), () => data.rejectAddonResolution({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)];

  it('reads the list from the chosen market and one order from the market that holds it, field by field', async () => {
    const data = await make();
    answer = async () => Response.json({ items: [{ ...wire, lpa: LPA }], nextCursor: 'c2' });
    const amount = { minor: 9007199254740993n, currency: 'ILS' };
    const row = { ...wire, price: amount, creditApplied: amount, cost: amount };
    expect(await data.listAddonOrders({ state: 'fulfilling', kind: 'esim', memberPartyId: NOA }, 'c1', WHO)).toEqual({ items: [row], nextCursor: 'c2', market: 'IL', markets: ['IL', 'US'] });
    expect((await data.listAddonOrders({ market: 'US' }, undefined, WHO)).market).toBe('US');
    answer = async (host) => (host === 'api-il' ? problemOf(404, 'NOT_FOUND', 'Order not found') : Response.json(detail));
    const got = await data.getAddonOrder(ID, WHO);
    const { lpa: _never, ...shown } = detail;
    expect(got).toEqual({ ...shown, price: amount, creditApplied: amount, cost: amount, market: 'US' });
    expect(JSON.stringify(got, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('SECRET');
    expect(calls.map((c) => [c.method, c.host, c.path])).toEqual([
      ['GET', 'api-il', `/admin/addon-orders?state=fulfilling&kind=esim&memberPartyId=${NOA}&cursor=c1`],
      ['GET', 'api-us', '/admin/addon-orders'],
      ['GET', 'api-il', `/admin/addon-orders/${ID}`],
      ['GET', 'api-us', `/admin/addon-orders/${ID}`],
    ]);
    answer = async () => problemOf(404, 'NOT_FOUND', 'Order not found');
    expect(await data.getAddonOrder(ID, WHO)).toBeUndefined();
    // A market that does not answer hides no other market's order, and it is never read as "no such order".
    answer = async (host) => (host === 'api-il' ? new Response('gateway', { status: 502 }) : Response.json(detail));
    expect((await data.getAddonOrder(ID, WHO))?.market).toBe('US');
    answer = async (host) => (host === 'api-il' ? new Response('gateway', { status: 502 }) : problemOf(404, 'NOT_FOUND', 'x'));
    await expect(data.getAddonOrder(ID, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('writes to the order’s market with the form key and the step-up, a decision naming its proposal', async () => {
    const data = await make();
    answer = async () => Response.json(resolution, { status: 201 });
    expect(await data.proposeAddonResolution(purchased, WHO, NOW)).toEqual({ id: PROPOSAL, status: 'awaiting_second_approval', outcome: 'purchased', orderState: 'fulfilling' });
    answer = async () => Response.json({ ...resolution, outcome: 'not_purchased' }, { status: 201 });
    await data.proposeAddonResolution({ ...base, outcome: 'not_purchased', note: 'n' }, WHO, NOW);
    answer = async () => Response.json({ ...resolution, status: 'approved', orderState: 'fulfilled' });
    expect((await data.approveAddonResolution({ ...base, proposalId: PROPOSAL }, WHO, NOW)).orderState).toBe('fulfilled');
    answer = async () => Response.json({ ...resolution, status: 'rejected' });
    expect((await data.rejectAddonResolution({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)).status).toBe('rejected');
    const at = `/admin/addon-orders/${ID}/resolution`;
    expect(calls.map((c) => [c.method, c.host, c.path, c.idem, c.stepUp, c.timed, c.body])).toEqual([
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'purchased', note: 'n', vendorOrderId: 'V-1', iccid: purchased.iccid, lpa: LPA }],
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'not_purchased', note: 'n' }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/reject`, 'form-key-1', 'su', true, { proposalId: PROPOSAL, reason: 'r' }],
    ]);
  });

  it('a write with no clear answer, or an answer that is not the one asked for, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ ...resolution, orderId: PROPOSAL, status: 'approved' })]) {
      answer = a;
      for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(AddonResolutionOutcomeUnknownError);
    }
    // Another proposal, or another state than the one asked for, does not say it was done.
    for (const other of [{ ...resolution, id: ID, status: 'approved' }, resolution]) {
      answer = async () => Response.json(other);
      for (const call of writes(data).slice(1)) await expect(call()).rejects.toBeInstanceOf(AddonResolutionOutcomeUnknownError);
    }
    answer = async () => Response.json({ ...resolution, outcome: 'not_purchased' });
    await expect(writes(data)[0]!()).rejects.toBeInstanceOf(AddonResolutionOutcomeUnknownError);
  });

  it('the API’s refusals are told apart, each by a text the API has', async () => {
    const data = await make();
    const api = fs.readFileSync(new URL('../../../api/src/admin/addon-resolution.ts', import.meta.url), 'utf8') + fs.readFileSync(new URL('../../../api/src/approvals/service.ts', import.meta.url), 'utf8');
    for (const [status, code, detailText, mapped] of [
      [409, 'IDEMPOTENCY_CONFLICT', 'A proposal for this order is open: it is approved or rejected first', { code: 'CONFLICT', field: 'open' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This vendor order id belongs to another order', { code: 'CONFLICT', field: 'vendor_id_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This vendor order id cannot be linked to this order', { code: 'CONFLICT', field: 'vendor_id_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This ICCID belongs to another order', { code: 'CONFLICT', field: 'iccid_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Only an eSIM order whose purchase outcome is unknown is settled here', { code: 'CONFLICT', field: 'not_unknown' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another proposal', { code: 'CONFLICT', field: 'key_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already rejected', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request expired', { code: 'CONFLICT', field: 'decided' }],
      [403, 'FORBIDDEN', 'A different finance member decides this proposal', { code: 'FORBIDDEN', field: 'own' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
    ] as const) {
      // `Request already ${r.status}` is a template in the service.
      expect(api, detailText).toContain(detailText.replace('already rejected', 'already ${r.status}'));
      answer = async () => problemOf(status, code, detailText);
      for (const call of writes(data)) await expect(call()).rejects.toMatchObject(mapped);
    }
    for (const [status, code, mapped] of [
      [401, 'UNAUTHENTICATED', { code: 'FORBIDDEN', field: 'session' }],
      [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      for (const call of writes(data)) {
        const e = await call().catch((x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(AddonResolutionOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
    for (const a of [async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Promise.reject(new TypeError('x'))]) {
      answer = a;
      await expect(data.listAddonOrders({}, undefined, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      await expect(data.getAddonOrder(ID, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
  });
});

describe('the closure refund calls (T-2135, TST-WAL-005, TST-ADM-005)', () => {
  const WHO = { subject: 'fin-1', roles: ['finance'] };
  const NOW = new Date('2026-12-25T09:00:00Z');
  const ID = '01932e5a-0000-7000-8000-00000000cf01';
  const PROPOSAL = '01932e5a-0000-7000-8000-00000000ab01';
  const big = { minor: '9007199254740993', currency: 'ILS' };
  const usd = { minor: '10000', currency: 'USD' };
  const proposal = { id: PROPOSAL, refundId: ID, outcome: 'paid', reference: 'REF-1', paidOn: '2026-12-25', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-2', expiresAt: '2027-01-01T00:00:00Z', refundState: 'submitted' };
  const wire = { id: ID, partyId: NOA, loadTransferId: PROPOSAL, amount: big, sourceAmount: usd, state: 'submitted', waitsByHand: true, createdAt: '2026-12-24T08:00:00Z' };
  const base = { refundId: ID, market: 'US' as const, key: 'form-key-1' };
  const paid = { ...base, outcome: 'paid' as const, reference: 'REF-1', paidOn: '2026-12-25' };
  const calls: { method: string; host: string; path: string; body: unknown; idem: string | null; stepUp: string | null; timed: boolean }[] = [];
  let answer: (host: string) => Promise<Response>;
  const make = async () => {
    calls.length = 0;
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    return httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const h = new Headers(init?.headers);
        const u = new URL(String(url));
        calls.push({ method: init?.method ?? 'GET', host: u.host.slice(0, 6), path: u.pathname.replace(/^\/v1/, ''), body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), timed: init?.signal instanceof AbortSignal });
        return answer(u.host.slice(0, 6));
      },
    });
  };
  const writes = (data: AdminData) => [() => data.proposeClosureRefundResolution(paid, WHO, NOW), () => data.approveClosureRefundResolution({ ...base, proposalId: PROPOSAL }, WHO, NOW), () => data.rejectClosureRefundResolution({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)];

  it('reads a refund from the market that holds it, field by field, both amounts exact', async () => {
    const data = await make();
    answer = async (host) => (host === 'api-il' ? problemOf(404, 'NOT_FOUND', 'Refund not found') : Response.json({ ...wire, proposal, phone: '+12125550000' }));
    expect(await data.getClosureRefund(ID, WHO)).toEqual({
      ...wire,
      amount: { minor: 9007199254740993n, currency: 'ILS' },
      sourceAmount: { minor: 10000n, currency: 'USD' },
      proposal: { id: PROPOSAL, outcome: 'paid', reference: 'REF-1', paidOn: '2026-12-25', requestedBy: 'fin-2', expiresAt: '2027-01-01T00:00:00Z' },
      market: 'US',
    });
    expect(calls.map((c) => [c.method, c.host, c.path])).toEqual([['GET', 'api-il', `/admin/closure-refunds/${ID}`], ['GET', 'api-us', `/admin/closure-refunds/${ID}`]]);
    answer = async () => problemOf(404, 'NOT_FOUND', 'Refund not found');
    expect(await data.getClosureRefund(ID, WHO)).toBeUndefined();
    // A market that does not answer hides no other market's refund, and it is never read as "no such refund".
    answer = async (host) => (host === 'api-il' ? new Response('gateway', { status: 502 }) : Response.json(wire));
    expect((await data.getClosureRefund(ID, WHO))?.market).toBe('US');
    for (const a of [async (host: string) => (host === 'api-il' ? new Response('gateway', { status: 502 }) : problemOf(404, 'NOT_FOUND', 'x')), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Promise.reject(new TypeError('x'))]) {
      answer = a;
      await expect(data.getClosureRefund(ID, WHO)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
  });

  it('writes to the refund’s market with the form key and the step-up, a decision naming its proposal', async () => {
    const data = await make();
    answer = async () => Response.json(proposal, { status: 201 });
    expect(await data.proposeClosureRefundResolution(paid, WHO, NOW)).toEqual({ id: PROPOSAL, status: 'awaiting_second_approval', outcome: 'paid', refundState: 'submitted' });
    answer = async () => Response.json({ ...proposal, outcome: 'not_paid' }, { status: 201 });
    await data.proposeClosureRefundResolution({ ...base, outcome: 'not_paid' }, WHO, NOW);
    answer = async () => Response.json({ ...proposal, status: 'approved', refundState: 'settled' });
    expect((await data.approveClosureRefundResolution({ ...base, proposalId: PROPOSAL }, WHO, NOW)).refundState).toBe('settled');
    // An approval the API keeps without ending the refund is an answer, not a lost one.
    answer = async () => Response.json(proposal);
    expect((await data.approveClosureRefundResolution({ ...base, proposalId: PROPOSAL }, WHO, NOW)).status).toBe('awaiting_second_approval');
    answer = async () => Response.json({ ...proposal, status: 'rejected' });
    expect((await data.rejectClosureRefundResolution({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)).status).toBe('rejected');
    const at = `/admin/closure-refunds/${ID}/resolution`;
    expect(calls.map((c) => [c.method, c.host, c.path, c.idem, c.stepUp, c.timed, c.body])).toEqual([
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'paid', reference: 'REF-1', paidOn: '2026-12-25' }],
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'not_paid' }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/reject`, 'form-key-1', 'su', true, { proposalId: PROPOSAL, reason: 'r' }],
    ]);
  });

  it('a write with no clear answer, or an answer that is not the one asked for, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ ...proposal, refundId: PROPOSAL, status: 'approved' })]) {
      answer = a;
      for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(ClosureRefundOutcomeUnknownError);
    }
    // Another proposal, or a state that does not answer what was asked, does not say it was done.
    answer = async () => Response.json({ ...proposal, id: ID, status: 'approved' });
    for (const call of writes(data).slice(1)) await expect(call()).rejects.toBeInstanceOf(ClosureRefundOutcomeUnknownError);
    answer = async () => Response.json(proposal);
    await expect(writes(data)[2]!()).rejects.toBeInstanceOf(ClosureRefundOutcomeUnknownError);
    answer = async () => Response.json({ ...proposal, outcome: 'not_paid' });
    await expect(writes(data)[0]!()).rejects.toBeInstanceOf(ClosureRefundOutcomeUnknownError);
  });

  it('the API’s refusals are told apart, each by a text the API has', async () => {
    const data = await make();
    const api = ['admin/closure-refunds.ts', 'wallet/closure.ts', 'approvals/service.ts'].map((f) => fs.readFileSync(new URL(`../../../api/src/${f}`, import.meta.url), 'utf8')).join('');
    // A text the API builds from a value is looked for as its template.
    const inSource = (text: string) => text.replace('already rejected', 'already ${r.status}').replace('1 to 64 letters', '1 to ${MAX_REFERENCE} letters').replace('at most 500 characters', 'at most ${MAX_REASON} characters');
    for (const [status, code, detail, mapped] of [
      [409, 'IDEMPOTENCY_CONFLICT', 'A proposal for this refund is open: it is approved or rejected first', { code: 'CONFLICT', field: 'open' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'The provider has this refund and may still pay it', { code: 'CONFLICT', field: 'payable' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'The refund does not wait to be paid by hand', { code: 'CONFLICT', field: 'not_waiting' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'The refund has moved on', { code: 'CONFLICT', field: 'moved' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another proposal', { code: 'CONFLICT', field: 'key_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already rejected', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request expired', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
      [403, 'FORBIDDEN', 'A different finance member decides this proposal', { code: 'FORBIDDEN', field: 'own' }],
      [422, 'VALIDATION_FAILED', 'reference must not be an account or card number', { code: 'INVALID', field: 'reference_account' }],
      [422, 'VALIDATION_FAILED', 'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes', { code: 'INVALID', field: 'reference_shape' }],
      [422, 'VALIDATION_FAILED', 'paidOn is a day from the day of the refund to today', { code: 'INVALID', field: 'paid_on_range' }],
      [422, 'VALIDATION_FAILED', 'paidOn is the day it was paid, as yyyy-mm-dd', { code: 'INVALID', field: 'paid_on_format' }],
      [422, 'VALIDATION_FAILED', 'reason must not quote an account or card number', { code: 'INVALID', field: 'reason_account' }],
      [422, 'VALIDATION_FAILED', 'reason is required, at most 500 characters', { code: 'INVALID', field: 'reason_length' }],
    ] as const) {
      expect(api, detail).toContain(inSource(detail));
      answer = async () => problemOf(status, code, detail);
      for (const call of writes(data)) await expect(call()).rejects.toMatchObject(mapped);
    }
    for (const [status, code, mapped] of [
      [401, 'UNAUTHENTICATED', { code: 'FORBIDDEN', field: 'session' }],
      [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      for (const call of writes(data)) {
        const e = await call().catch((x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(ClosureRefundOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
  });
});

describe('the held payout calls (T-2165, TST-PO-002, TST-ADM-002, TST-ADM-005)', () => {
  const WHO = { subject: 'fin-1', roles: ['finance'] };
  const NOW = new Date('2026-12-25T09:00:00Z');
  const ID = '01932e5a-0000-7000-8000-00000000fa01';
  const PROPOSAL = '01932e5a-0000-7000-8000-00000000ab01';
  const big = { minor: '9007199254740993', currency: 'ILS' };
  const proposal = { id: PROPOSAL, payoutId: ID, outcome: 'paid', reference: 'REF-1', paidOn: '2026-12-25', status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-2', expiresAt: '2027-01-01T00:00:00Z', payoutState: 'processing' };
  const wire = { id: ID, payerKind: 'member', amount: big, ibanLast4: '4321', state: 'processing', createdAt: '2026-12-24T08:00:00Z', heldAt: '2026-12-24T09:00:00Z', payoutKey: 'wd-1', bankReference: 'BNK-1' };
  const base = { payoutId: ID, market: 'US' as const, key: 'form-key-1' };
  const paid = { ...base, outcome: 'paid' as const, reference: 'REF-1', paidOn: '2026-12-25' };
  const calls: { method: string; host: string; path: string; body: unknown; idem: string | null; stepUp: string | null; timed: boolean }[] = [];
  let answer: (host: string) => Promise<Response>;
  const make = async () => {
    calls.length = 0;
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    return httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const h = new Headers(init?.headers);
        const u = new URL(String(url));
        calls.push({ method: init?.method ?? 'GET', host: u.host.slice(0, 6), path: `${u.pathname.replace(/^\/v1/, '')}${u.search}`, body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), timed: init?.signal instanceof AbortSignal });
        return answer(u.host.slice(0, 6));
      },
    });
  };
  const writes = (data: AdminData) => [() => data.proposePayoutEnd(paid, WHO, NOW), () => data.approvePayoutEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW), () => data.rejectPayoutEnd({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)];

  it('lists each market’s held payouts field by field, the amount exact, and pages one market', async () => {
    const data = await make();
    answer = async (host) => Response.json(host === 'api-il' ? { items: [] } : { items: [{ ...wire, proposal, holderName: 'Someone' }], nextCursor: 'c2' });
    const { payoutId: _p, status: _s, approvals: _a, required: _r, payoutState: _ps, ...shown } = proposal;
    expect(await data.listHeldPayouts({}, WHO)).toEqual({ markets: [{ market: 'IL', items: [] }, { market: 'US', items: [{ ...wire, market: 'US', amount: { minor: 9007199254740993n, currency: 'ILS' }, proposal: shown }], nextCursor: 'c2' }] });
    // The two markets are asked at the same time, so the order the calls arrive in is not fixed.
    expect(calls.map((c) => [c.method, c.host, c.path]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([['GET', 'api-il', '/admin/payouts/held'], ['GET', 'api-us', '/admin/payouts/held']]);
    calls.length = 0;
    await data.listHeldPayouts({ market: 'US', cursor: 'c2' }, WHO);
    expect(calls.map((c) => [c.host, c.path])).toEqual([['api-us', '/admin/payouts/held?cursor=c2']]);
  });

  it('a market that does not answer is unread, never empty; a role the API turns down is said as that', async () => {
    const data = await make();
    for (const a of [async () => new Response('gateway', { status: 502 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ items: [{}] }), async () => Promise.reject(new TypeError('x'))]) {
      answer = async (host) => (host === 'api-il' ? a() : Response.json({ items: [wire] }));
      const { markets } = await data.listHeldPayouts({}, WHO);
      expect(markets[0]).toEqual({ market: 'IL', items: [], unread: true });
      expect(markets[1]!.items).toHaveLength(1);
    }
    // One market, so that no other request is still on its way when the next test starts.
    answer = async () => problemOf(403, 'FORBIDDEN', 'x');
    await expect(data.listHeldPayouts({ market: 'IL' }, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    answer = async () => problemOf(401, 'UNAUTHENTICATED', 'x');
    await expect(data.listHeldPayouts({ market: 'IL' }, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN', field: 'session' });
  });

  it('writes to the payout’s market with the form key and the step-up, a decision naming its proposal', async () => {
    const data = await make();
    answer = async () => Response.json(proposal, { status: 201 });
    expect(await data.proposePayoutEnd(paid, WHO, NOW)).toEqual({ id: PROPOSAL, status: 'awaiting_second_approval', outcome: 'paid', payoutState: 'processing' });
    answer = async () => Response.json({ ...proposal, outcome: 'not_paid' }, { status: 201 });
    await data.proposePayoutEnd({ ...base, outcome: 'not_paid' }, WHO, NOW);
    answer = async () => Response.json({ ...proposal, status: 'approved', payoutState: 'settled' });
    expect((await data.approvePayoutEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW)).payoutState).toBe('settled');
    // An approval the API keeps without ending the payout (T-2124) still waits, and says so.
    answer = async () => Response.json(proposal);
    expect((await data.approvePayoutEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW)).status).toBe('awaiting_second_approval');
    answer = async () => Response.json({ ...proposal, status: 'rejected' });
    expect((await data.rejectPayoutEnd({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)).status).toBe('rejected');
    const at = `/admin/payouts/${ID}/end-proposals`;
    expect(calls.map((c) => [c.method, c.host, c.path, c.idem, c.stepUp, c.timed, c.body])).toEqual([
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'paid', reference: 'REF-1', paidOn: '2026-12-25' }],
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'not_paid' }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/reject`, 'form-key-1', 'su', true, { proposalId: PROPOSAL, reason: 'r' }],
    ]);
  });

  it('a write with no clear answer, or an answer that is not the one asked for, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ ...proposal, payoutId: PROPOSAL, status: 'approved' })]) {
      answer = a;
      for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(PayoutEndOutcomeUnknownError);
    }
    answer = async () => Response.json({ ...proposal, id: ID, status: 'approved' });
    for (const call of writes(data).slice(1)) await expect(call()).rejects.toBeInstanceOf(PayoutEndOutcomeUnknownError);
    answer = async () => Response.json(proposal);
    await expect(writes(data)[2]!()).rejects.toBeInstanceOf(PayoutEndOutcomeUnknownError);
    answer = async () => Response.json({ ...proposal, outcome: 'not_paid' });
    await expect(writes(data)[0]!()).rejects.toBeInstanceOf(PayoutEndOutcomeUnknownError);
  });

  it('the API’s refusals are told apart, each by a text the API has', async () => {
    const data = await make();
    const api = ['admin/payout-end.ts', 'payouts/service.ts', 'approvals/service.ts'].map((f) => fs.readFileSync(new URL(`../../../api/src/${f}`, import.meta.url), 'utf8')).join('');
    // A text the API builds from a value is looked for as its template.
    const inSource = (text: string) => text.replace('already rejected', 'already ${r.status}').replace('1 to 64 letters', '1 to ${MAX_REFERENCE} letters').replace('at most 500 characters', 'at most ${MAX_REASON} characters');
    for (const [status, code, detail, mapped] of [
      [409, 'IDEMPOTENCY_CONFLICT', 'A proposal for this payout is open: it is approved or rejected first', { code: 'CONFLICT', field: 'open' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another proposal', { code: 'CONFLICT', field: 'key_used' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This payout is not waiting for its outcome', { code: 'CONFLICT', field: 'not_waiting' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Only a payout held as unconfirmed is ended here', { code: 'CONFLICT', field: 'not_held' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'The money of this payout is going back already', { code: 'CONFLICT', field: 'going_back' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'The account that paid is closed', { code: 'CONFLICT', field: 'closed' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This payout has ended or cannot be returned', { code: 'CONFLICT', field: 'not_returnable' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already rejected', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request expired', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
      [403, 'FORBIDDEN', 'A different finance member decides this proposal', { code: 'FORBIDDEN', field: 'own' }],
      [422, 'VALIDATION_FAILED', 'reference must not be an account or card number', { code: 'INVALID', field: 'reference_account' }],
      [422, 'VALIDATION_FAILED', 'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes', { code: 'INVALID', field: 'reference_shape' }],
      [422, 'VALIDATION_FAILED', 'paidOn is a day from the day of the payout to today', { code: 'INVALID', field: 'paid_on_range' }],
      [422, 'VALIDATION_FAILED', 'paidOn is the day it was paid, as yyyy-mm-dd', { code: 'INVALID', field: 'paid_on_format' }],
      [422, 'VALIDATION_FAILED', 'reason must not quote an account or card number', { code: 'INVALID', field: 'reason_account' }],
      [422, 'VALIDATION_FAILED', 'reason is required, at most 500 characters', { code: 'INVALID', field: 'reason_length' }],
    ] as const) {
      expect(api, detail).toContain(inSource(detail));
      answer = async () => problemOf(status, code, detail);
      for (const call of writes(data)) await expect(call()).rejects.toMatchObject(mapped);
    }
    for (const [status, code, mapped] of [
      [401, 'UNAUTHENTICATED', { code: 'FORBIDDEN', field: 'session' }],
      [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      for (const call of writes(data)) {
        const e = await call().catch((x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(PayoutEndOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
  });
});

describe('the per-diem load calls (T-2392, TST-WAL-016, TST-ADM-005)', () => {
  const WHO = { subject: 'fin-1', roles: ['finance'] };
  const NOW = new Date('2026-12-31T09:00:00Z');
  const ID = '01932e5a-0000-7000-8000-00000000fd01';
  const PROPOSAL = '01932e5a-0000-7000-8000-00000000ab01';
  const big = { minor: '9007199254740993', currency: 'ILS' };
  const usd = { minor: '9007199254740995', currency: 'USD' };
  const proposal = { id: PROPOSAL, loadId: ID, outcome: 'topup_paid', reference: 'REF-1', paidOn: '2026-12-30', attempt: 1, status: 'awaiting_second_approval', approvals: 1, required: 2, requestedBy: 'fin-2', expiresAt: '2027-01-07T00:00:00Z', loadState: 'pending' };
  const attempt = { number: 1, state: 'submitted', memo: `topup:${ID}:1` };
  const wire = { id: ID, amount: big, createdAt: '2026-12-29T08:00:00Z', topUp: usd, attempt, returned: true, returnCode: 'returned', onlyBankCanEnd: false, endableFrom: '2026-12-30T09:00:00Z' };
  const base = { loadId: ID, market: 'US' as const, key: 'form-key-1' };
  const paid = { ...base, outcome: 'topup_paid' as const, reference: 'REF-1', paidOn: '2026-12-30' };
  const calls: { method: string; host: string; path: string; body: unknown; idem: string | null; stepUp: string | null; timed: boolean }[] = [];
  let answer: (host: string) => Promise<Response>;
  const make = async () => {
    calls.length = 0;
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    return httpAdminData({
      apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' },
      signer: await staffSigner(await exportJWK(privateKey), 'admin-1'),
      actor: async () => WHO,
      stepUpToken: async () => 'su',
      fetch: async (url, init) => {
        const h = new Headers(init?.headers);
        const u = new URL(String(url));
        calls.push({ method: init?.method ?? 'GET', host: u.host.slice(0, 6), path: `${u.pathname.replace(/^\/v1/, '')}${u.search}`, body: init?.body ? JSON.parse(String(init.body)) : undefined, idem: h.get('idempotency-key'), stepUp: h.get('x-step-up'), timed: init?.signal instanceof AbortSignal });
        return answer(u.host.slice(0, 6));
      },
    });
  };
  const writes = (data: AdminData) => [() => data.proposeTopUpEnd(paid, WHO, NOW), () => data.approveTopUpEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW), () => data.rejectTopUpEnd({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)];

  it('lists each market’s loads field by field, the amounts exact, and pages one market', async () => {
    const data = await make();
    answer = async (host) => Response.json(host === 'api-il' ? { items: [] } : { items: [{ ...wire, proposal, holderName: 'Someone' }], nextCursor: 'c2' });
    const { loadId: _l, status: _s, approvals: _a, required: _r, loadState: _ls, ...shown } = proposal;
    expect(await data.listTopUpEnds({}, WHO)).toEqual({ markets: [{ market: 'IL', items: [] }, { market: 'US', items: [{ ...wire, market: 'US', amount: { minor: 9007199254740993n, currency: 'ILS' }, topUp: { minor: 9007199254740995n, currency: 'USD' }, proposal: shown }], nextCursor: 'c2' }] });
    expect(calls.map((c) => [c.method, c.host, c.path]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([['GET', 'api-il', '/admin/loads/topup-ends'], ['GET', 'api-us', '/admin/loads/topup-ends']]);
    calls.length = 0;
    await data.listTopUpEnds({ market: 'US', cursor: 'c2' }, WHO);
    expect(calls.map((c) => [c.host, c.path])).toEqual([['api-us', '/admin/loads/topup-ends?cursor=c2']]);
    // A load with none of the optional fields: nothing is filled in for it.
    const bare = { id: ID, amount: big, createdAt: '2026-12-29T08:00:00Z', returned: false, onlyBankCanEnd: true };
    answer = async () => Response.json({ items: [bare] });
    expect((await data.listTopUpEnds({ market: 'US' }, WHO)).markets[0]!.items[0]).toStrictEqual({ ...bare, market: 'US', amount: { minor: 9007199254740993n, currency: 'ILS' } });
  });

  it('a market that does not answer is unread, never empty; a role the API turns down is said as that', async () => {
    const data = await make();
    for (const a of [async () => new Response('gateway', { status: 502 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ items: [{}] }), async () => Promise.reject(new TypeError('x'))]) {
      answer = async (host) => (host === 'api-il' ? a() : Response.json({ items: [wire] }));
      const { markets } = await data.listTopUpEnds({}, WHO);
      expect(markets[0]).toEqual({ market: 'IL', items: [], unread: true });
      expect(markets[1]!.items).toHaveLength(1);
    }
    answer = async () => problemOf(403, 'FORBIDDEN', 'x');
    await expect(data.listTopUpEnds({ market: 'IL' }, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    answer = async () => problemOf(401, 'UNAUTHENTICATED', 'x');
    await expect(data.listTopUpEnds({ market: 'IL' }, WHO)).rejects.toMatchObject({ code: 'FORBIDDEN', field: 'session' });
  });

  it('writes to the load’s market with the form key and the step-up, a decision naming its proposal', async () => {
    const data = await make();
    answer = async () => Response.json(proposal, { status: 201 });
    expect(await data.proposeTopUpEnd(paid, WHO, NOW)).toEqual({ id: PROPOSAL, status: 'awaiting_second_approval', outcome: 'topup_paid', loadState: 'pending' });
    answer = async () => Response.json({ ...proposal, outcome: 'paid_by_hand' }, { status: 201 });
    await data.proposeTopUpEnd({ ...paid, outcome: 'paid_by_hand' }, WHO, NOW);
    answer = async () => Response.json({ ...proposal, outcome: 'payer_repaid' }, { status: 201 });
    await data.proposeTopUpEnd({ ...base, outcome: 'payer_repaid' }, WHO, NOW);
    answer = async () => Response.json({ ...proposal, status: 'approved', loadState: 'settled' });
    expect((await data.approveTopUpEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW)).loadState).toBe('settled');
    answer = async () => Response.json(proposal);
    expect((await data.approveTopUpEnd({ ...base, proposalId: PROPOSAL }, WHO, NOW)).status).toBe('awaiting_second_approval');
    answer = async () => Response.json({ ...proposal, status: 'rejected' });
    expect((await data.rejectTopUpEnd({ ...base, proposalId: PROPOSAL, reason: 'r' }, WHO, NOW)).status).toBe('rejected');
    const at = `/admin/loads/${ID}/topup-end-proposals`;
    expect(calls.map((c) => [c.method, c.host, c.path, c.idem, c.stepUp, c.timed, c.body])).toEqual([
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'topup_paid', reference: 'REF-1', paidOn: '2026-12-30' }],
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'paid_by_hand', reference: 'REF-1', paidOn: '2026-12-30' }],
      ['POST', 'api-us', at, 'form-key-1', 'su', true, { outcome: 'payer_repaid' }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/approve`, 'form-key-1', 'su', true, { proposalId: PROPOSAL }],
      ['POST', 'api-us', `${at}/reject`, 'form-key-1', 'su', true, { proposalId: PROPOSAL, reason: 'r' }],
    ]);
  });

  it('a write with no clear answer, or an answer that is not the one asked for, has an unknown outcome', async () => {
    const data = await make();
    for (const a of [async () => Promise.reject(new TypeError('fetch failed')), async () => problemOf(503, 'PROVIDER_UNAVAILABLE', 'x'), async () => problemOf(500, 'INTERNAL', 'x'), async () => new Response('<html></html>', { status: 404 }), async () => new Response('<html>', { status: 200 }), async () => Response.json({}), async () => Response.json({ ...proposal, loadId: PROPOSAL, status: 'approved' })]) {
      answer = a;
      for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(TopUpEndOutcomeUnknownError);
    }
    answer = async () => Response.json({ ...proposal, id: ID, status: 'approved' });
    for (const call of writes(data).slice(1)) await expect(call()).rejects.toBeInstanceOf(TopUpEndOutcomeUnknownError);
    answer = async () => Response.json(proposal);
    await expect(writes(data)[2]!()).rejects.toBeInstanceOf(TopUpEndOutcomeUnknownError);
    answer = async () => Response.json({ ...proposal, outcome: 'payer_repaid' });
    await expect(writes(data)[0]!()).rejects.toBeInstanceOf(TopUpEndOutcomeUnknownError);
  });

  it('the API’s refusals are told apart, each by a reason or a text the API has', async () => {
    const data = await make();
    const api = ['wallet/per-diem-topup-end.ts', 'approvals/service.ts'].map((f) => fs.readFileSync(new URL(`../../../api/src/${f}`, import.meta.url), 'utf8')).join('');
    const refused = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) => Response.json({ type: 'about:blank', title: code, status, code, detail, ...extra }, { status, headers: { 'content-type': 'application/problem+json' } });
    // Every reason the API refuses with is one the console tells apart: the list is read from its source.
    const reasons = [...new Set([...api.matchAll(/refuse\('([a-z_]+)'/g)].map((m) => m[1]!))];
    expect(reasons.length).toBeGreaterThanOrEqual(12);
    for (const reason of reasons) {
      answer = async () => refused(409, 'IDEMPOTENCY_CONFLICT', 'x', { reason });
      for (const call of writes(data)) await expect(call(), reason).rejects.toMatchObject({ code: 'CONFLICT', field: reason });
    }
    answer = async () => refused(409, 'IDEMPOTENCY_CONFLICT', 'x', { reason: 'something_else' });
    await expect(writes(data)[0]!()).rejects.toMatchObject({ code: 'CONFLICT', field: undefined });
    const inSource = (text: string) => text.replace('already rejected', 'already ${r.status}').replace('1 to 64 letters', '1 to ${MAX_REFERENCE} letters').replace('at most 500 characters', 'at most ${MAX_REASON} characters');
    for (const [status, code, detail, mapped] of [
      [409, 'IDEMPOTENCY_CONFLICT', 'Request already rejected', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'Request expired', { code: 'CONFLICT', field: 'decided' }],
      [409, 'IDEMPOTENCY_CONFLICT', 'This person already decided', { code: 'SAME_APPROVER' }],
      [403, 'FORBIDDEN', 'A different finance member decides this proposal', { code: 'FORBIDDEN', field: 'own' }],
      [422, 'VALIDATION_FAILED', 'reference must not be an account or card number', { code: 'INVALID', field: 'reference_account' }],
      [422, 'VALIDATION_FAILED', 'reference is 1 to 64 letters, digits, spaces, dots, hyphens and slashes', { code: 'INVALID', field: 'reference_shape' }],
      [422, 'VALIDATION_FAILED', 'paidOn is a day from the day of the load to today', { code: 'INVALID', field: 'paid_on_range' }],
      [422, 'VALIDATION_FAILED', 'paidOn is the day it was paid, as yyyy-mm-dd', { code: 'INVALID', field: 'paid_on_format' }],
      [422, 'VALIDATION_FAILED', 'reference and paidOn say how and when the payer was repaid', { code: 'INVALID', field: 'repayment' }],
      [422, 'VALIDATION_FAILED', 'reason must not quote an account or card number', { code: 'INVALID', field: 'reason_account' }],
      [422, 'VALIDATION_FAILED', 'reason is required, at most 500 characters', { code: 'INVALID', field: 'reason_length' }],
    ] as const) {
      expect(api, detail).toContain(inSource(detail));
      answer = async () => problemOf(status, code, detail);
      for (const call of writes(data)) await expect(call()).rejects.toMatchObject(mapped);
    }
    for (const [status, code, mapped] of [
      [401, 'UNAUTHENTICATED', { code: 'FORBIDDEN', field: 'session' }],
      [403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
      [404, 'NOT_FOUND', { code: 'NOT_FOUND' }],
      [422, 'VALIDATION_FAILED', { code: 'INVALID' }],
      [429, 'RATE_LIMITED', { code: 'CONFLICT', field: 'rate' }],
    ] as const) {
      answer = async () => problemOf(status, code, 'x');
      for (const call of writes(data)) {
        const e = await call().catch((x: unknown) => x);
        expect(e, code).toMatchObject(mapped);
        expect(e, code).not.toBeInstanceOf(TopUpEndOutcomeUnknownError);
      }
    }
    answer = async () => problemOf(401, 'STEP_UP_REQUIRED', 'again');
    for (const call of writes(data)) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
  });
});

/** A `fetch` that never answers; `sent` resolves when a request reaches it. */
function silentApi() {
  let reached: () => void = () => undefined;
  const sent = new Promise<void>((r) => (reached = r));
  const fetch = (() => (reached(), new Promise<Response>(() => undefined))) as typeof globalThis.fetch;
  return { fetch, sent };
}
/** What the call has come to once 20 seconds have passed since its request was sent, and not a millisecond before. */
async function at20s(call: Promise<unknown>, sent: Promise<void>): Promise<unknown> {
  let outcome: unknown = 'waiting';
  void call.then((v) => (outcome = { answered: v }), (e: unknown) => (outcome = e));
  await sent;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(outcome).toBe('waiting');
  await vi.advanceTimersByTimeAsync(1);
  return outcome;
}
// Only the timers are faked: signing a token and reading a module take real turns of the event loop.
const fakeTimers = () => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('an API that does not answer (T-2201, TST-PAY-005, TST-AUTH-007)', () => {
  const make = async (fetch: typeof globalThis.fetch) => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['admin'] }), stepUpToken: async () => 'su', fetch });
  };
  const WHO = { subject: 'zvi', roles: ['admin'] };

  it("a page's read ends in 20 seconds", async () => {
    const api = silentApi();
    const data = await make(api.fetch);
    fakeTimers();
    try {
      const outcome = await at20s(data.listFlags(), api.sent);
      expect(outcome).toBeInstanceOf(AdminDataError);
      expect(outcome).toMatchObject({ code: 'UNAVAILABLE' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a write with no limit of its own ends in 20 seconds too, and its outcome is unknown', async () => {
    const api = silentApi();
    const data = await make(api.fetch);
    fakeTimers();
    try {
      expect(await at20s(data.approvePayoutAccount(NOA, WHO, new Date()), api.sent)).toBeInstanceOf(PayoutOutcomeUnknownError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an answer that is unclear (T-2203, TST-ADM-004, TST-INS-011)', () => {
  const INST = '01932e5a-0000-7000-8000-0000000000f1';
  const WHO = { subject: 'cmp-1', roles: ['compliance' as const] };
  const NOW = new Date('2026-12-25T09:00:00Z');
  let answer: () => Promise<Response>;
  const make = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => WHO, stepUpToken: async () => 'su', fetch: async () => answer() });
  };
  const html = (status: number) => async () => new Response('<html>Gateway</html>', { status, headers: { 'content-type': 'text/html' } });
  const own = (status: number, code: string) => async () => problemOf(status, code, 'x');
  const lost = async () => Promise.reject(new TypeError('fetch failed'));
  const late = async () => Promise.reject(new DOMException('timed out', 'TimeoutError'));

  const reads = (d: AdminData) => [() => d.getKyb(INST, WHO), () => d.listFlags(), () => d.getOpsCase('c1')];
  const writes = (d: AdminData) => [
    () => d.addKybPerson(INST, { fullName: 'Dov Example', roles: ['board'] }, 'form-key-1', WHO, NOW),
    () => d.recordKybCheck(INST, { kind: 'pep', result: 'clear', evidenceRef: 'e' }, WHO, NOW),
    () => d.disposeKybCheck('c1', 'false_positive', 'n', WHO, NOW),
    () => d.decideKyb(INST, { status: 'rejected', reasons: ['r'], key: 'form-key-2' }, WHO, NOW),
    () => d.approveKybDecision('a1', WHO, NOW),
    () => d.runKybChecks(INST, { identifier: '580000000', legalName: 'Example' }, WHO, NOW),
    () => d.recordKybIdentityCheck(INST, { personId: 'p-1', note: 'n' }, 'form-key-3', WHO, NOW),
  ];
  const thrown = async (call: () => Promise<unknown>) => call().then(() => 'answered', (e: unknown) => e);

  it('each answer gives one error to a read and one to each KYB write', async () => {
    const data = await make();
    const unavailable = { code: 'UNAVAILABLE' };
    const conflict = { code: 'CONFLICT', field: undefined };
    const rate = { code: 'CONFLICT', field: 'rate' };
    for (const [name, a, read, write] of [
      ['409', own(409, 'IDEMPOTENCY_CONFLICT'), conflict, conflict],
      ['422', own(422, 'VALIDATION_FAILED'), { code: 'INVALID' }, { code: 'INVALID' }],
      ['422 of another code', own(422, 'LIMIT_EXCEEDED'), { code: 'INVALID' }, { code: 'INVALID' }],
      ['403 of another code', own(403, 'RECOVERY_HOLD'), { code: 'FORBIDDEN' }, { code: 'FORBIDDEN' }],
      ['429', own(429, 'RATE_LIMITED'), rate, rate],
      ['429 page', html(429), rate, rate],
      ['500', own(500, 'INTERNAL'), unavailable, 'unknown'],
      ['502 page', html(502), unavailable, 'unknown'],
      ['503', own(503, 'PROVIDER_UNAVAILABLE'), unavailable, 'unknown'],
      ['403 page', html(403), unavailable, 'unknown'],
      ['a page with 200', html(200), unavailable, 'unknown'],
      ['no answer', lost, unavailable, 'unknown'],
      ['timeout', late, unavailable, 'unknown'],
    ] as const) {
      answer = a;
      for (const [i, call] of reads(data).entries()) {
        const e = await thrown(call);
        expect(e, `${name}, read ${i}`).toBeInstanceOf(AdminDataError);
        expect(e, `${name}, read ${i}`).toMatchObject(read);
      }
      for (const [i, call] of writes(data).entries()) {
        const e = await thrown(call);
        // The provider checks alone have an outage the API answers for: it says nothing was recorded.
        if (name === '503' && i === 5) {
          expect(e, name).not.toBeInstanceOf(KybOutcomeUnknownError);
          expect(e, name).toMatchObject(unavailable);
          continue;
        }
        if (write === 'unknown') expect(e, `${name}, write ${i}`).toBeInstanceOf(KybOutcomeUnknownError);
        else {
          expect(e, `${name}, write ${i}`).not.toBeInstanceOf(KybOutcomeUnknownError);
          expect(e, `${name}, write ${i}`).toMatchObject(write);
        }
      }
    }
  });

  it('a step-up the API asks for is asked for, on a read and on every KYB write', async () => {
    const data = await make();
    answer = own(401, 'STEP_UP_REQUIRED');
    for (const call of [...reads(data), ...writes(data)]) await expect(call()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('a decision answer that names neither a decision nor an approval has an unknown outcome', async () => {
    const data = await make();
    const decide = writes(data)[3]!;
    answer = async () => Response.json({});
    await expect(decide()).rejects.toBeInstanceOf(KybOutcomeUnknownError);
    answer = async () => Response.json({ decision: { status: 'rejected' } });
    expect(await decide()).toBe('decided');
    answer = async () => Response.json({ approval: { id: 'a1' } });
    expect(await decide()).toBe('awaiting_second_approval');
  });

  it('a write with no wording of its own is never called refused or undone when the outcome is not known', async () => {
    const data = await make();
    const assign = () => data.assignOpsCase('c1', WHO, NOW);
    for (const a of [own(500, 'INTERNAL'), html(502), html(503), lost, late]) {
      answer = a;
      const e = await thrown(assign);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(AdminDataError);
    }
    answer = own(503, 'PROVIDER_UNAVAILABLE');
    await expect(assign()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    answer = own(422, 'INSUFFICIENT_FUNDS');
    await expect(assign()).rejects.toMatchObject({ code: 'INVALID' });
    answer = own(409, 'QUOTE_EXPIRED');
    await expect(assign()).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('the answers to a case decision (T-2221, TST-BIL-002, TST-ADM-005)', () => {
  const RESOLUTION = ['request_settling', 'unaccounted_subscription', 'more_than_one_subscription'];
  const decided = async (status: number, code: string, extra: Record<string, unknown> = {}) => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const answer = async () => Response.json({ type: 'about:blank', title: 'Refused', status, code, detail: 'x', ...extra }, { status, headers: { 'content-type': 'application/problem+json' } });
    const data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer, actor: async () => ({ subject: 'fin-1', roles: ['finance'] }), fetch: answer });
    return data.decideOpsCase(case1.id, 'resolved', 'checked', case1.version, { subject: 'fin-1', roles: ['finance'] }, new Date()).catch((e: unknown) => e);
  };
  const conflict = (extra: Record<string, unknown> = {}) => decided(409, 'IDEMPOTENCY_CONFLICT', extra);

  it('each reason of a refused resolution, and case_changed, comes through as itself', async () => {
    for (const reason of [...RESOLUTION, 'request_resolve_only', 'case_changed']) expect(await conflict({ reason }), reason).toMatchObject({ code: 'CONFLICT', field: reason });
  });

  it('an unknown reason, a conflict with none and a reason on another answer do not', async () => {
    for (const extra of [{ reason: 'account_exists' }, { reason: 'made_up' }, { reason: 7 }, {}]) expect(await conflict(extra)).toMatchObject({ code: 'CONFLICT', field: undefined });
    for (const reason of RESOLUTION) expect(await decided(422, 'VALIDATION_FAILED', { reason })).toMatchObject({ code: 'INVALID', field: undefined });
  });

  it('a 503 reads as UNAVAILABLE and a 403 as FORBIDDEN', async () => {
    expect(await decided(503, 'PROVIDER_UNAVAILABLE')).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await decided(403, 'FORBIDDEN')).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('the reasons are the ones the API writes on a resolution', () => {
    const api = fs.readFileSync(new URL('../../../api/src/billing/memberships.ts', import.meta.url), 'utf8');
    const settler = api.slice(api.indexOf('async settlerFor('), api.indexOf('async finishUnfinished('));
    expect([...settler.matchAll(/reason: '([a-z_]+)'/g)].map((m) => m[1])).toEqual(RESOLUTION);
  });

  it('the reason of a refused dismissal is one the API writes on a decision (T-2259)', () => {
    const api = fs.readFileSync(new URL('../../../api/src/admin/cases.ts', import.meta.url), 'utf8');
    expect(api).toContain("reason: 'request_resolve_only'");
  });
});
