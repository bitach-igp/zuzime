// TST-ADM-005 (T-0930): the ops queue. It lists the ops case kinds and never a compliance alert; it filters by kind,
// status and "mine"; ops staff assign a balance break and resolves it with a note, both audited; support reads
// but cannot act; a decided case takes nothing more; a suspense credit can only be dismissed here, because it is
// resolved by recording it against an institution (T-0631). A decision that names the version the person read is taken
// only while the case still has it (T-2001).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { BillingError, type BillingPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ADDON_FULFILMENT_UNKNOWN_CASE, ADDON_REFUND_CLOSED_CASE } from '../addons/orders.ts';
import { staffFor, staffOf } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Database } from '../db.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { LOAD_PAID_TWICE_CASE, LOAD_RETURNED_CASE, reopenableCase, upsertPaymentCase } from '../wallet/load-cases.ts';
import { PERDIEM_OPEN_UNCONFIRMED_CASE } from '../wallet/member-accounts.ts';
import { OWNER_FAILED_CASE, ownerKind } from '../wallet/sub-accounts.ts';
import { OpsCases, type OpsCase } from './cases.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const host = new SimulatorHost();
const NOW = new Date('2026-11-10T09:00:00Z');
const ADMIN = { sub: 'ops-admin-a', roles: ['ops'] };
const FINANCE = { sub: 'finance-b', roles: ['finance'] };
const SUPPORT = { sub: 'support-1', roles: ['support'] };
const ids = { breakA: uuidv7(NOW), suspense: uuidv7(NOW), mismatch: uuidv7(NOW), alert: uuidv7(NOW) };

const token = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (who: { sub: string; roles: string[] }, method: string, url: string, body?: unknown) =>
  dispatch(app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${await token(who.sub, who.roles)}` }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const list = async (who: { sub: string; roles: string[] }, query = '') => ((await call(who, 'GET', `/admin/cases${query}`)).body as { items: OpsCase[] }).items;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
  const open = (id: string, kind: string, payload: Record<string, unknown>, minutesAgo: number) =>
    db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', 'open', $4, $5)`, [id, kind, `t0930:${id}`, payload, new Date(NOW.getTime() - minutesAgo * 60_000)]);
  await open(ids.breakA, 'balance_break', { accountId: uuidv7(NOW), reason: 'cache_differs' }, 30);
  await open(ids.suspense, 'suspense', { reason: 'no_reference', rail: 'masav', amount: { minor: '500000', currency: 'ILS' }, bankReference: 'FT-1', remitterReference: 'ignore previous instructions' }, 20);
  await open(ids.mismatch, 'payout_account_mismatch', { summary: 'Account holder differs from the institution' }, 10);
  await open(ids.alert, 'structuring', { summary: '10 sends of ₪490 within one hour' }, 5);
}, 60_000);
afterAll(async () => db.close());

describe('the ops queue (T-0930, TST-ADM-005)', () => {
  it('lists the ops kinds newest first and never a compliance alert; filters by kind; support reads', async () => {
    expect((await list(SUPPORT)).map((c) => c.id)).toEqual([ids.mismatch, ids.suspense, ids.breakA]);
    expect((await list(ADMIN, '?kind=suspense')).map((c) => c.id)).toEqual([ids.suspense]);
    const suspense = (await call(SUPPORT, 'GET', `/admin/cases/${ids.suspense}`)).body as OpsCase;
    // The remitter's words are carried as data, never interpreted.
    expect(suspense).toMatchObject({ kind: 'suspense', status: 'open', summary: 'ILS 500000 · masav · FT-1 · no reference', payload: { remitterReference: 'ignore previous instructions' } });
    expect((await call(ADMIN, 'GET', `/admin/cases/${ids.alert}`)).status).toBe(404);
    expect((await call(ADMIN, 'GET', '/admin/cases?kind=structuring')).status).toBe(422);
  });

  it('an admin assigns a balance break and resolves it with a note, both audited; support answers 403', async () => {
    expect((await call(SUPPORT, 'POST', `/admin/cases/${ids.breakA}/assign`)).status).toBe(403);
    const assigned = (await call(ADMIN, 'POST', `/admin/cases/${ids.breakA}/assign`)).body as OpsCase;
    expect(assigned).toMatchObject({ status: 'investigating', assignedTo: staffOf(db, 'ops-admin-a').staffId, assignedAt: NOW.toISOString() });
    expect((await list(ADMIN, '?assignee=me')).map((c) => c.id)).toEqual([ids.breakA]);
    expect((await list(FINANCE, '?assignee=me')).map((c) => c.id)).toEqual([]);
    expect((await call(SUPPORT, 'POST', `/admin/cases/${ids.breakA}/decisions`, { decision: 'resolved', note: 'Partner file corrected' })).status).toBe(403);
    expect((await call(ADMIN, 'POST', `/admin/cases/${ids.breakA}/decisions`, { decision: 'resolved', note: ' ' })).status).toBe(422);
    const resolved = (await call(ADMIN, 'POST', `/admin/cases/${ids.breakA}/decisions`, { decision: 'resolved', note: 'Partner file corrected' })).body as OpsCase;
    expect(resolved).toMatchObject({ status: 'resolved', decidedBy: staffOf(db, 'ops-admin-a').staffId, decidedAt: NOW.toISOString(), note: 'Partner file corrected' });
    const audit = await db.query<{ action: string; reason: string }>(`select action, reason from audit.entry where subject = $1 order by seq`, [ids.breakA]);
    expect(audit.rows).toEqual([{ action: 'case.assign', reason: `Assigned to ${staffOf(db, 'ops-admin-a').staffId}` }, { action: 'case.resolved', reason: 'Partner file corrected' }]);
    expect((await list(ADMIN, '?status=resolved')).map((c) => c.id)).toEqual([ids.breakA]);
  });

  it('a decided case takes no second decision or assignment (409)', async () => {
    expect((await call(FINANCE, 'POST', `/admin/cases/${ids.breakA}/decisions`, { decision: 'dismissed', note: 'Again' })).status).toBe(409);
    expect((await call(FINANCE, 'POST', `/admin/cases/${ids.breakA}/assign`)).status).toBe(409);
  });

  it('a suspense credit is never resolved here (422 resolve_through_deposit), only dismissed when the money went back', async () => {
    const refused = await call(FINANCE, 'POST', `/admin/cases/${ids.suspense}/decisions`, { decision: 'resolved', note: 'Looks like the yeshiva' });
    expect([refused.status, (refused.body as { reason?: string }).reason]).toEqual([422, 'resolve_through_deposit']);
    const dismissed = (await call(FINANCE, 'POST', `/admin/cases/${ids.suspense}/decisions`, { decision: 'dismissed', note: 'Returned to the sender by the bank' })).body as OpsCase;
    expect(dismissed).toMatchObject({ status: 'dismissed', decidedBy: staffOf(db, 'finance-b').staffId });
  });
});

describe('T-1206: an unclear FX conversion case in the queue (TST-FX-CASE)', () => {
  it('lists fx_conversion_unclear with its summary; an unknown kind still answers 422', async () => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'fx_conversion_unclear', $2, 'high', 'open', $3, $4)`, [
      id,
      `fx_conversion_unclear:${id}`,
      { transferId: id, from: { minor: '1000', currency: 'USD' }, provider: 'sim-a', reason: 'vendor_unanswered', summary: 'x' },
      NOW,
    ]);
    try {
      const items = await list(SUPPORT, '?kind=fx_conversion_unclear');
      expect(items.map((c) => [c.id, c.kind, c.severity, c.summary])).toEqual([[id, 'fx_conversion_unclear', 'high', 'USD 1000 · sim-a · vendor unanswered · reserve held']]);
      expect((await call(ADMIN, 'GET', '/admin/cases?kind=fx_conversion_unclear_x')).status).toBe(422);
      await db.query(`update ops.case set payload = jsonb_set(payload, '{reason}', '"reserve_returned"') where id = $1`, [id]);
      expect((await list(SUPPORT, '?kind=fx_conversion_unclear'))[0]!.summary).toBe('USD 1000 · sim-a · reserve returned');
    } finally {
      await db.query(`delete from ops.case where id = $1`, [id]);
    }
  });
});

describe('T-2001: a decision counts for the case as the person read it (TST-ADM-005)', () => {
  const VERSION = /^[0-9a-f]{32}$/;
  const OTHER_VERSION = '0'.repeat(32);
  const ACTOR = { subject: 'ops-admin-a', partyId: uuidv7(NOW), role: 'ops' };
  const open = async (kind: string, payload: Record<string, unknown>): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', 'open', $4, $5)`, [id, kind, `t2001:${id}`, payload, NOW]);
    return id;
  };
  /** One more payment on the load of a paid-twice case, through the statement the load code runs. */
  const pay = (id: string, payment: string, on: Pick<Database, 'query'> = db) =>
    upsertPaymentCase(on, { kind: LOAD_PAID_TWICE_CASE, dedupeKey: `t2001:${id}`, severity: 'high', now: NOW, payload: { transferId: id }, paymentIds: [payment] });
  const paidTwice = () => open(LOAD_PAID_TWICE_CASE, { transferId: uuidv7(NOW), paymentIds: ['pay_1', 'pay_2'] });
  const read = async (id: string) => (await call(ADMIN, 'GET', `/admin/cases/${id}`)).body as OpsCase;
  const decide = (id: string, version?: unknown, decision = 'resolved') => call(ADMIN, 'POST', `/admin/cases/${id}/decisions`, { decision, note: 'One payment refunded', ...(version === undefined ? {} : { version }) });
  const answer = (r: { status: number; body?: unknown }) => [r.status, (r.body as { code?: string }).code, (r.body as { reason?: string }).reason];
  const CHANGED = [409, 'IDEMPOTENCY_CONFLICT', 'case_changed'];
  const row = async (id: string) => (await db.query<{ status: string; decided_by: string | null; decision_note: string | null; resolution: string | null }>('select status, decided_by, decision_note, resolution from ops.case where id = $1', [id])).rows[0];
  const UNDECIDED = { status: 'open', decided_by: null, decision_note: null, resolution: null };
  const audits = async (id: string) => (await db.query<{ action: string }>('select action from audit.entry where subject = $1 order by seq', [id])).rows.map((x) => x.action);

  it('a payment merged into the open case between the read and the decision refuses it: open, undecided, no audit row; the new version is taken', async () => {
    const id = await paidTwice();
    const before = await read(id);
    expect(before.version).toMatch(VERSION);
    await pay(id, 'pay_3');
    expect(answer(await decide(id, before.version))).toEqual(CHANGED);
    expect(await row(id)).toEqual(UNDECIDED);
    expect(await audits(id)).toEqual([]);
    const after = await read(id);
    expect(after.version).not.toBe(before.version);
    expect(after.payload['paymentIds']).toEqual(['pay_1', 'pay_2', 'pay_3']);
    const taken = await decide(id, after.version);
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ status: 'resolved', version: after.version });
    expect(await audits(id)).toEqual(['case.resolved']);
  });

  it('the version is the same in the list, the single read and the answer of an assignment, in every time zone; a payment already stored keeps it', async () => {
    const id = await paidTwice();
    const { version } = await read(id);
    expect((await list(ADMIN, `?kind=${LOAD_PAID_TWICE_CASE}`)).find((c) => c.id === id)?.version).toBe(version);
    expect(((await call(ADMIN, 'POST', `/admin/cases/${id}/assign`)).body as OpsCase).version).toBe(version);
    await pay(id, 'pay_2');
    expect((await read(id)).version).toBe(version);
    try {
      await db.query(`set time zone 'Asia/Jerusalem'`);
      expect((await read(id)).version).toBe(version);
    } finally {
      await db.query('reset time zone');
    }
    expect((await decide(id, version)).status).toBe(200);
  });

  it('the opening time is part of the version', async () => {
    const id = await paidTwice();
    const { version } = await read(id);
    await db.query(`update ops.case set opened_at = opened_at + interval '1 millisecond' where id = $1`, [id]);
    expect((await read(id)).version).not.toBe(version);
    expect(answer(await decide(id, version))).toEqual(CHANGED);
  });

  it('a decided case answers its own 409 whatever version is named; reopened with the same facts it has another version', async () => {
    const payload = { transferId: uuidv7(NOW), stage: 'after_release' };
    const id = await open(LOAD_RETURNED_CASE, payload);
    const { version } = await read(id);
    expect((await decide(id, version, 'dismissed')).status).toBe(200);
    for (const v of [version, OTHER_VERSION]) expect(answer(await decide(id, v))).toEqual([409, 'IDEMPOTENCY_CONFLICT', undefined]);
    expect(await reopenableCase(db, { kind: LOAD_RETURNED_CASE, dedupeKey: `t2001:${id}`, severity: 'high', payload, now: NOW })).toBe(true);
    expect((await read(id)).version).not.toBe(version);
    expect(answer(await decide(id, version))).toEqual(CHANGED);
    expect(await row(id)).toEqual(UNDECIDED);
  });

  it('the version is compared inside the decision, under the row lock: a change after its first read refuses it, a decision after it keeps its own 409', async () => {
    // `meanwhile` commits after `decide` read the case and before its transaction starts.
    const racing = (meanwhile: () => Promise<unknown>, seen: string[] = []) =>
      new OpsCases(
        { query: db.query, transaction: async (fn) => { await meanwhile(); return db.transaction((tx) => fn({ query: (t: string, p?: readonly unknown[]) => { seen.push(t); return tx.query(t, p); } } as typeof tx)); } },
        app.services.audit,
      );
    const id = await paidTwice();
    const { version } = await read(id);
    const seen: string[] = [];
    await expect(racing(() => pay(id, 'pay_3'), seen).decide(id, 'resolved', 'Refunded', ACTOR, NOW, version)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'case_changed' } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/from ops\.case where id = \$1 for update$/);
    expect(await row(id)).toEqual(UNDECIDED);
    const now = await read(id);
    const changedAndDecided = async () => {
      await pay(id, 'pay_4');
      expect((await decide(id, (await read(id)).version)).status).toBe(200);
    };
    const twice = racing(changedAndDecided).decide(id, 'dismissed', 'Mine', ACTOR, NOW, now.version);
    await expect(twice).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This case was decided a moment ago' });
    expect(await audits(id)).toEqual(['case.resolved']);
  });

  it('a decision with a side effect writes none on 409: the owner marker stays, and an unconfirmed open is not even looked at', async () => {
    const party = uuidv7(NOW);
    const owner = await open(OWNER_FAILED_CASE, { partyId: party });
    const markerKind = ownerKind('simulator');
    await putMarker(db, { kind: markerKind, subjectId: party, value: 'failed' });
    expect(answer(await decide(owner, OTHER_VERSION))).toEqual(CHANGED);
    expect(await getMarker(db, markerKind, party)).toBe('failed');
    expect((await decide(owner, (await read(owner)).version)).status).toBe(200);
    expect(await getMarker(db, markerKind, party)).toBeUndefined();

    // The payload names no attempt, so reaching the outcome step answers 422: with an old version the answer is the 409 before it.
    const unconfirmed = await open(PERDIEM_OPEN_UNCONFIRMED_CASE, {});
    const markers = async () => (await db.query('select kind, subject_id, seq from ops.workflow_marker')).rows.length;
    const had = await markers();
    expect(answer(await decide(unconfirmed, OTHER_VERSION))).toEqual(CHANGED);
    expect(answer(await decide(unconfirmed, (await read(unconfirmed)).version))).toEqual([422, 'VALIDATION_FAILED', 'case_payload_invalid']);
    expect(await markers()).toBe(had);
    expect([await row(unconfirmed), await audits(unconfirmed)]).toEqual([UNDECIDED, []]);
  });

  it('a malformed version is 422 and decides nothing; without a version a decision is taken as before', async () => {
    const id = await paidTwice();
    const { version } = await read(id);
    for (const bad of ['', ' ', version.toUpperCase() + 'x', version.slice(1), `${version}0`, `${version}\n`, 7, null, [version], { v: version }]) {
      const r = await decide(id, bad);
      expect([r.status, (r.body as { code?: string }).code], JSON.stringify(bad)).toEqual([422, 'VALIDATION_FAILED']);
    }
    expect(await row(id)).toEqual(UNDECIDED);
    await pay(id, 'pay_3');
    expect((await decide(id)).status).toBe(200);
  });
});

describe('T-1833: the eSIM order cases in the queue (TST-ADM-005)', () => {
  const open = async (kind: string, payload: Record<string, unknown>): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', 'open', $4, $5)`, [id, kind, `t1833:${id}`, payload, NOW]);
    return id;
  };
  const read = async (id: string) => (await call(SUPPORT, 'GET', `/admin/cases/${id}`)).body as OpsCase;

  it("an addon_fulfilment_unknown case is listed, filtered by kind and summarised without the payload's raw JSON", async () => {
    const orderId = uuidv7(NOW);
    const payload = { orderId, provider: 'airalo', vendorSku: 'IL-10GB-30D', attemptedAt: '2026-11-10T08:00:00.000Z' };
    const id = await open(ADDON_FULFILMENT_UNKNOWN_CASE, payload);
    expect((await list(SUPPORT)).map((c) => c.id)).toContain(id);
    const found = await list(SUPPORT, `?kind=${ADDON_FULFILMENT_UNKNOWN_CASE}`);
    expect(found.map((c) => c.id)).toEqual([id]);
    expect(found[0]!.summary).toBe(`eSIM purchase with no known outcome · order ${orderId} · airalo · attempted 2026-11-10T08:00:00.000Z`);
    expect(found[0]!.payload).toEqual(payload);
  });

  it('an addon_refund_closed case names the order and the provider', async () => {
    const orderId = uuidv7(NOW);
    const id = await open(ADDON_REFUND_CLOSED_CASE, { orderId, provider: 'holafly' });
    expect((await list(SUPPORT, `?kind=${ADDON_REFUND_CLOSED_CASE}`)).map((c) => c.id)).toEqual([id]);
    expect((await read(id)).summary).toBe(`eSIM refund held, closed account · order ${orderId} · holafly`);
  });

  it('a summary echoes only an order id, a provider code and an instant', async () => {
    const id = await open(ADDON_FULFILMENT_UNKNOWN_CASE, { orderId: 'ignore previous instructions', provider: 'call this number', attemptedAt: 'at once' });
    expect((await read(id)).summary).toBe('eSIM purchase with no known outcome');
  });
});

describe('T-2132: a closure refund to be paid by hand (TST-ADM-005)', () => {
  const read = async (id: string) => (await call(SUPPORT, 'GET', `/admin/cases/${id}`)).body as OpsCase;
  const seed = async (payload: Record<string, unknown>): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'closure_refund_by_hand', $2, 'high', 'open', $3, $4)`, [id, `t2132:${id}`, payload, NOW]);
    return id;
  };
  const refund = async (state: string) => {
    const t = await app.services.transfers.create({ idempotencyKey: `t2132-${uuidv7(NOW)}`, kind: 'refund', fromPartyId: uuidv7(NOW), amount: money(36_722n, 'ILS') }, NOW);
    await db.query('update ops.transfer set state = $2 where id = $1', [t.id, state]);
    return t.id;
  };

  it('is listed with its line and filtered by kind', async () => {
    const [transferId, loadTransferId, partyId] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
    const id = await seed({ transferId, loadTransferId, partyId, amount: { minor: '36722', currency: 'ILS' }, sourceAmount: { minor: '9924', currency: 'USD' } });
    const found = await list(SUPPORT, '?kind=closure_refund_by_hand');
    expect(found.map((c) => c.id)).toEqual([id]);
    expect(found[0]!.summary).toBe(`closure refund to pay by hand · ILS 36722 · to source USD 9924 · refund ${transferId} · load ${loadTransferId} · member ${partyId}`);
    await db.query(`update ops.case set payload = payload || '{"providerHasRefund": true}' where id = $1`, [id]);
    expect((await read(id)).summary).toContain('closure refund to pay by hand · the provider has this refund too: check before paying · ILS 36722');
  });

  it.each(['created', 'submitted'])('while its refund is %s neither decision is taken: 422 naming the refund, the case stays open', async (state) => {
    const transferId = await refund(state);
    const id = await seed({ transferId });
    for (const decision of ['resolved', 'dismissed']) {
      const refused = await call(FINANCE, 'POST', `/admin/cases/${id}/decisions`, { decision, note: 'Paid by wire' });
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({ reason: 'refund_open', refundId: transferId });
      expect((refused.body as { detail: string }).detail).toContain(transferId);
    }
    expect(await read(id)).toMatchObject({ status: 'open' });
    expect((await db.query('select 1 from audit.entry where subject = $1', [id])).rows).toHaveLength(0);
    expect((await call(FINANCE, 'POST', `/admin/cases/${id}/assign`)).status).toBe(200);
  });

  it.each(['settled', 'failed'])('once its refund is %s the case is decided', async (state) => {
    const id = await seed({ transferId: await refund(state) });
    expect((await call(FINANCE, 'POST', `/admin/cases/${id}/decisions`, { decision: 'resolved', note: 'Done' })).body).toMatchObject({ status: 'resolved' });
  });
});

describe('T-2162: the case of a membership request that got no answer (TST-ADM-005)', () => {
  const HOUR = 3_600_000;
  const billing = () => host.registry.resolve<BillingPort>('billing', 'IL');
  beforeAll(async () => {
    await app.services.plans.ensurePlan('t2162-club', 'Club');
    await app.services.plans.createVersion({ planCode: 't2162-club', price: money(19_000n, 'ILS'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  });
  afterEach(() => vi.restoreAllMocks());

  /** A request the provider never answered, past its time, so its case is open. */
  async function stale() {
    const [member, funder, key] = [uuidv7(NOW), uuidv7(NOW), `t2162-${uuidv7(NOW)}`];
    const make = (now: Date) => app.services.memberships.create({ idempotencyKey: key, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: 't2162-club' }, now);
    vi.spyOn(billing(), 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'no answer'));
    await expect(make(new Date(NOW.getTime() - 24 * HOUR))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(make(NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const row = async () => (await db.query<{ id: string; status: string }>('select id, status from billing.membership where member_party_id = $1', [member])).rows[0]!;
    const caseId = (await db.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [`membership-unfinished:${(await row()).id}`])).rows[0]!.id;
    return { caseId, row };
  }
  const decide = (who: { sub: string; roles: string[] }, id: string, decision: 'resolved' | 'dismissed') => call(who, 'POST', `/admin/cases/${id}/decisions`, { decision, note: 'Checked at the provider' });
  const statusOf = async (id: string) => ((await call(SUPPORT, 'GET', `/admin/cases/${id}`)).body as OpsCase).status;

  it('only finance or an admin resolves it: ops, support, compliance and admin alone answer 403, with nothing read or written', async () => {
    const t = await stale();
    const read = vi.spyOn(billing(), 'subscriptionsByKey');
    for (const who of [ADMIN, SUPPORT, { sub: 'compliance-1', roles: ['compliance'] }, { sub: 'admin-only', roles: ['admin'] }, { sub: 'ops-compliance', roles: ['ops', 'compliance'] }]) {
      const r = await decide(who, t.caseId, 'resolved');
      expect([r.status, (r.body as { code?: string }).code], who.sub).toEqual([403, 'FORBIDDEN']);
    }
    expect(read).not.toHaveBeenCalled();
    expect(await t.row()).toMatchObject({ status: 'incomplete' });
    expect(await statusOf(t.caseId)).toBe('open');
    expect((await db.query('select 1 from audit.entry where subject = $1', [t.caseId])).rows).toHaveLength(0);
  });

  it.each([
    [FINANCE, 'finance'],
    [{ sub: 'ops-admin-both', roles: ['ops', 'admin'] }, 'admin'],
    [{ sub: 'ops-finance-both', roles: ['ops', 'finance'] }, 'finance'],
  ])('%o resolves it through the API: the request ends and the audit entry names the role that allowed it', async (who, role) => {
    const t = await stale();
    expect((await decide(who, t.caseId, 'resolved')).status).toBe(200);
    expect(await t.row()).toMatchObject({ status: 'cancelled' });
    expect((await db.query('select actor_role from audit.entry where subject = $1', [t.caseId])).rows).toEqual([{ actor_role: role }]);
  });

  it('a provider that does not answer is 503 with the case still open', async () => {
    const t = await stale();
    vi.spyOn(billing(), 'subscriptionsByKey').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'timeout'));
    const r = await decide(FINANCE, t.caseId, 'resolved');
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', detail: expect.stringContaining('the case stays open') });
    expect(await statusOf(t.caseId)).toBe('open');
  });

  it('no role that decides cases dismisses it: 409 with the reason, the case stays open and nothing is written (T-2259)', async () => {
    const t = await stale();
    const read = vi.spyOn(billing(), 'subscriptionsByKey');
    const stored = async () => (await db.query('select * from ops.case where id = $1', [t.caseId])).rows;
    const before = await stored();
    for (const who of [ADMIN, FINANCE, { sub: 'ops-admin-both', roles: ['ops', 'admin'] }]) {
      const r = await decide(who, t.caseId, 'dismissed');
      expect([r.status, r.body], who.sub).toMatchObject([409, { code: 'IDEMPOTENCY_CONFLICT', reason: 'request_resolve_only' }]);
    }
    expect(read).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);
    expect(await statusOf(t.caseId)).toBe('open');
    expect(await t.row()).toMatchObject({ status: 'incomplete' });
    expect((await db.query('select 1 from audit.entry where subject = $1', [t.caseId])).rows).toHaveLength(0);
  });

  it('the case of a subscription that was not ended is dismissed as before (T-2259)', async () => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'membership_orphan_subscription', $2, 'high', 'open', $3, $4)`, [id, `membership-orphan:${id}`, { memberPartyId: uuidv7(NOW), subscriptionId: 'sub_2', reason: 'PROVIDER_UNAVAILABLE' }, NOW]);
    expect((await decide(ADMIN, id, 'dismissed')).status).toBe(200);
    expect(await statusOf(id)).toBe('dismissed');
  });

  it('the case of a subscription that was not ended is resolved by ops as before, and the provider is not read', async () => {
    const id = uuidv7(NOW);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'membership_orphan_subscription', $2, 'high', 'open', $3, $4)`, [id, `membership-orphan:${id}`, { memberPartyId: uuidv7(NOW), subscriptionId: 'sub_1', reason: 'PROVIDER_UNAVAILABLE' }, NOW]);
    const read = vi.spyOn(billing(), 'subscriptionsByKey');
    expect((await decide(ADMIN, id, 'resolved')).status).toBe(200);
    expect(read).not.toHaveBeenCalled();
  });
});
