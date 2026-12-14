// T-1183 (TST-PAY-010; REQ-PAY-010, REQ-PAY-005): while `phase1.sendWizard` AND `phase1.recipientContext` are both on, POST /transfers
// requires the whole recipient context at any amount: recipientName, category, israelConnection, qualificationBasis, organizationId,
// in that order, and stores the three new ones in `ops.transfer_send_wizard` beside the transfer (the T-1105 row is unchanged). Rules under
// test: a send missing one is 422 naming the first missing field and creates nothing; agent intents and paid payment requests are untouched;
// with either flag off the server behaves as T-1105 and the three new keys are ignored; a replay keeps the FIRST context and a transfer still
// `created` is never submitted without all five; the name is sealed and never logged or echoed in an error; the organization is one of the
// configured list; the basis and the organization never decide money.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { QUALIFICATION_BASES } from './qualification-basis.ts';
import { RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
const NOW = new Date('2026-11-10T09:00:00Z');
let contextFlag = true;
let wizardFlag = true;
const thresholds = { ILS: 20_000n, USD: 5_000n };
const ORGS = [{ id: 'camp-zuz', name: 'Camp Zuz Fund' }, { id: 'yeshiva-aid', name: 'Yeshiva Aid' }];
const orgs: { id: string; name: string }[] = [...ORGS];
const FIELDS = ['recipientName', 'category', 'israelConnection', 'qualificationBasis', 'organizationId'] as const;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, access, stepUp };
}

const call = (m: Member, method: string, url: string, body: unknown, key: string) => dispatch(app, { method, url, headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const send = (from: Member, body: Record<string, unknown>, key: string) => call(from, 'POST', '/v1/transfers', body, key);
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const usd = (minor: string) => ({ minor, currency: 'USD' });
const fund = (m: Member, minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, currency), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${currency}-${minor}`, NOW);
const available = async (partyId: string, currency: 'ILS' | 'USD' = 'ILS') => (await app.services.accounts.purses(partyId)).find((p) => p.currency === currency)!.available.minor;
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const totals = async () => ({
  transfers: await count(`select count(*)::int as n from ops.transfer`),
  journals: await count(`select count(*)::int as n from ledger.journal`),
  refs: await count(`select count(*)::int as n from ops.external_ref`),
  wizard: await count(`select count(*)::int as n from ops.transfer_send_wizard`),
  context: await count(`select count(*)::int as n from ops.transfer_recipient_context`),
});
const wizardRows = (key: string) => db.query<{ recipient_name: Uint8Array; qualification_basis: string; organization_id: string }>(`select w.recipient_name, w.qualification_basis, w.organization_id from ops.transfer_send_wizard w join ops.transfer t on t.id = w.transfer_id where t.idempotency_key = $1`, [key]);
const contextRows = (key: string) => db.query<{ category: string; israel_connection: Uint8Array | null }>(`select c.category, c.israel_connection from ops.transfer_recipient_context c join ops.transfer t on t.id = c.transfer_id where t.idempotency_key = $1`, [key]);
const journalsOf = (key: string) => count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:settle`]);
const stateOf = async (key: string) => (await app.services.transfers.byKey(key))?.state;
const five = (over: Record<string, unknown> = {}) => ({ recipientName: 'Avi Cohen-Levi', category: 'yeshiva_student', israelConnection: 'Studying in Jerusalem this year', qualificationBasis: 'yeshiva_or_seminary_study', organizationId: 'camp-zuz', ...over });
const without = (c: Record<string, unknown>, field: string) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== field));

let a: Member;
let b: Member;
let n = 0;
const fresh = () => `wiz-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  signingKey = await generateSigningKey();
  const base = { db, registry: host.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW };
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true });
  const isOn = (k: string) => (k === RECIPIENT_CONTEXT_FLAG ? contextFlag : k === SEND_WIZARD_FLAG ? wizardFlag : flags.isOn(k));
  app = createApp({ ...base, flags: { isOn, keys: () => flags.keys() }, recipientContextThresholds: thresholds, sendWizardOrganizations: orgs });
  a = await register('+972501183001');
  b = await register('+972501183002');
  await db.query('update ops.risk_limit set p2p_monthly_minor = 100000000000');
  await fund(a, 400_000n);
  await fund(a, 100_000n, 'USD');
}, 60_000);
afterAll(async () => db.close());

describe('the whole context is required (REQ-PAY-010)', () => {
  it('a send missing any one field is 422 naming that field, at every amount in either currency, and creates nothing', async () => {
    const amounts = [ils('100'), ils('19999'), ils('20000'), ils('30000000'), usd('100'), usd('5000'), usd('90000000')];
    for (const amount of amounts) {
      for (const field of FIELDS) {
        const before = await totals();
        const key = fresh();
        const r = await send(a, { toPartyId: b.partyId, amount, recipientContext: without(five(), field) }, key);
        expect(r.status, `${field} ${amount.minor} ${amount.currency}`).toBe(422);
        expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', field: `recipientContext.${field}` });
        expect(await totals()).toEqual(before);
        expect(await app.services.transfers.byKey(key)).toBeUndefined();
      }
    }
    // 30 s: the same cause (T-1535): 7 amounts x 5 fields, each a full dispatch on PGlite.
  }, 30_000);

  it('the first missing field in the order name, type, Israel connection, basis, organization is the one named; no context at all names the name', async () => {
    const bodyFor = (ctx: unknown) => ({ toPartyId: b.partyId, amount: ils('5000'), ...(ctx === undefined ? {} : { recipientContext: ctx }) });
    const named = async (ctx: unknown) => ((await send(a, bodyFor(ctx), fresh())).body as { field?: string }).field;
    expect(await named(undefined)).toBe('recipientContext.recipientName');
    expect(await named(null)).toBe('recipientContext.recipientName');
    expect(await named({})).toBe('recipientContext.recipientName');
    expect(await named({ organizationId: 'camp-zuz' })).toBe('recipientContext.recipientName');
    expect(await named({ recipientName: 'Avi', organizationId: 'camp-zuz' })).toBe('recipientContext.category');
    expect(await named({ recipientName: 'Avi', category: 'rabbi', organizationId: 'camp-zuz' })).toBe('recipientContext.israelConnection');
    expect(await named({ recipientName: 'Avi', category: 'rabbi', israelConnection: 'x' })).toBe('recipientContext.qualificationBasis');
    expect(await named({ recipientName: 'Avi', category: 'rabbi', israelConnection: 'x', qualificationBasis: 'other' })).toBe('recipientContext.organizationId');
    // A blank (after trim) name or connection is missing, not a value.
    expect(await named(five({ recipientName: '   ' }))).toBe('recipientContext.recipientName');
    expect(await named(five({ israelConnection: '  ' }))).toBe('recipientContext.israelConnection');
  });

  it('a bad value is VALIDATION_FAILED on its field and never quotes what was typed', async () => {
    const bad: [string, Record<string, unknown>, string][] = [
      ['a name over 80 code points', five({ recipientName: `secret-name-1${'x'.repeat(70)}` }), 'recipientName'],
      ['a name that is not text', five({ recipientName: 42 }), 'recipientName'],
      ['a name with a control character', five({ recipientName: 'secret-name-2\u0007' }), 'recipientName'],
      ['a name with a bidi override', five({ recipientName: 'secret-name-3‮evil' }), 'recipientName'],
      ['an unknown category', five({ category: 'astronaut' }), 'category'],
      ['an unknown basis', five({ qualificationBasis: 'secret-basis' }), 'qualificationBasis'],
      ['an unknown organization', five({ organizationId: 'secret-org' }), 'organizationId'],
      ['an organization that is not text', five({ organizationId: 7 }), 'organizationId'],
    ];
    for (const [label, ctx, field] of bad) {
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: ctx }, key);
      expect(r.status, label).toBe(422);
      expect(r.body, label).toMatchObject({ code: 'VALIDATION_FAILED', field: `recipientContext.${field}` });
      expect(JSON.stringify(r.body), label).not.toContain('secret');
      expect(await app.services.transfers.byKey(key), label).toBeUndefined();
    }
    // 80 code points after NFC and trim pass (emoji count once); any other unknown key is still refused as T-1105 does.
    const edge = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ recipientName: ` ${'🇮🇱'.repeat(40)} ` }) }, fresh());
    expect(edge.status).toBe(201);
    const unknown = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ nickname: 'secret-key' }) }, fresh());
    expect(unknown).toMatchObject({ status: 422, body: { field: 'recipientContext.<unknown>' } });
  });

  it('all five: 201, settles as an ordinary send, the answer carries them to the sender, the name is sealed at rest', async () => {
    const key = fresh();
    const name = 'Avi Cohen-Levi אבי';
    const before = { a: await available(a.partyId, 'USD'), b: await available(b.partyId, 'USD') };
    const r = await send(a, { toPartyId: b.partyId, amount: usd('5000'), recipientContext: five({ recipientName: ` ${name} ` }) }, key);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: usd('5000'), recipientContext: five({ recipientName: name }) });
    expect(await available(a.partyId, 'USD')).toBe(before.a - 5_000n);
    expect(await available(b.partyId, 'USD')).toBe(before.b + 5_000n);
    const w = (await wizardRows(key)).rows;
    expect(w).toHaveLength(1);
    expect([w[0]!.qualification_basis, w[0]!.organization_id]).toEqual(['yeshiva_or_seminary_study', 'camp-zuz']);
    for (const enc of ['utf8', 'latin1'] as const) expect(Buffer.from(w[0]!.recipient_name).toString(enc)).not.toContain('Cohen');
    expect((await contextRows(key)).rows).toHaveLength(1);
    // The transfer row and the journal never carry any of it.
    const t = (await app.services.transfers.byKey(key))!;
    const journal = await db.query(`select metadata from ledger.journal where transfer_id = $1`, [t.id]);
    const flat = JSON.stringify([t, journal.rows], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    for (const s of ['Cohen', 'yeshiva_or_seminary_study', 'camp-zuz']) expect(flat).not.toContain(s);
    expect(await journalsOf(key)).toBe(1);
  });
});

describe('what the wizard does not touch', () => {
  it('an agent intent and a paid payment request carry no context and behave as today with both flags on', async () => {
    // The call IntentService.approve makes: the service without the wizard option, no context in the body.
    const viaIntent = await app.services.p2p.send(a.partyId, { toPartyId: b.partyId, amount: ils('70000') }, 'intent:wizard-test-1', NOW);
    expect(viaIntent).toMatchObject({ state: expect.stringMatching(/settled|pending_hold/), amount: ils('70000') });
    expect(viaIntent).not.toHaveProperty('recipientContext');
    const intentKey = 'intent:wizard-test-1';
    expect((await wizardRows(intentKey)).rows).toHaveLength(0);
    expect((await contextRows(intentKey)).rows).toHaveLength(0);
    // A request from a to b, paid by b (b funds first): an ordinary send, no wizard row.
    await fund(b, 50_000n);
    const req = (await call(a, 'POST', '/v1/requests', { payerPartyId: b.partyId, amount: ils('30000'), note: 'cake' }, fresh())).body as { id: string };
    const paid = await call(b, 'POST', `/v1/requests/${req.id}/pay`, undefined, fresh());
    expect(paid.status).toBe(200);
    const t = (await db.query<{ idempotency_key: string }>(`select idempotency_key from ops.transfer where from_party_id = $1 and to_party_id = $2 and amount_minor = 30000`, [b.partyId, a.partyId])).rows;
    expect(t.length).toBeGreaterThan(0);
    for (const row of t) {
      expect((await wizardRows(row.idempotency_key)).rows).toHaveLength(0);
      expect((await contextRows(row.idempotency_key)).rows).toHaveLength(0);
    }
  });
});

describe('flags', () => {
  it('wizard on with the context flag off behaves as T-1105 flag-off: nothing required, the context ignored whole, never a cause of refusal', async () => {
    contextFlag = false;
    try {
      const bare = await send(a, { toPartyId: b.partyId, amount: ils('90000') }, fresh());
      expect(bare.status).toBe(201);
      expect(bare.body).toEqual({ id: expect.any(String), state: expect.any(String), amount: ils('90000') });
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: five({ qualificationBasis: 'nope', organizationId: 'nope', category: 'astronaut', recipientName: 42 }) }, key);
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('5000') });
      expect((await contextRows(key)).rows).toHaveLength(0);
      expect((await wizardRows(key)).rows).toHaveLength(0);
    } finally {
      contextFlag = true;
    }
  });

  it('wizard off with the context flag on: the three new keys are accepted and ignored (even invalid), another unknown key is still refused', async () => {
    wizardFlag = false;
    try {
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('90000'), recipientContext: five({ qualificationBasis: 'nope', organizationId: 'nope', recipientName: 42 }) }, key);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ state: expect.any(String), recipientContext: { category: 'yeshiva_student', israelConnection: 'Studying in Jerusalem this year' } });
      expect(JSON.stringify(r.body)).not.toContain('recipientName');
      expect((await contextRows(key)).rows).toHaveLength(1);
      expect((await wizardRows(key)).rows).toHaveLength(0);
      const unknown = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: { category: 'rabbi', nickname: 'x' } }, fresh());
      expect(unknown).toMatchObject({ status: 422, body: { field: 'recipientContext.<unknown>' } });
      // T-1105's amount threshold governs again: at the threshold the context is required, under it optional.
      expect((await send(a, { toPartyId: b.partyId, amount: ils('20000') }, fresh())).body).toMatchObject({ field: 'recipientContext' });
      expect((await send(a, { toPartyId: b.partyId, amount: ils('19999') }, fresh())).status).toBe(201);
    } finally {
      wizardFlag = true;
    }
  });
});

describe('replay (REQ-PAY-005)', () => {
  it('a replay under one key returns the same transfer and keeps the FIRST context, even a different one and two at once', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('1500'), recipientContext: five() };
    const [r1, r2] = await Promise.all([send(a, body, key), send(a, body, key)]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect((r2.body as { id: string }).id).toBe((r1.body as { id: string }).id);
    const other = five({ recipientName: 'Someone Else', qualificationBasis: 'other', organizationId: 'yeshiva-aid', category: 'rabbi' });
    const again = await send(a, { toPartyId: b.partyId, amount: ils('1500'), recipientContext: other }, key);
    expect(again.body).toMatchObject({ id: (r1.body as { id: string }).id, recipientContext: five() });
    expect((await wizardRows(key)).rows).toHaveLength(1);
    expect((await contextRows(key)).rows).toHaveLength(1);
    expect(await journalsOf(key)).toBe(1);
    // Past `created` a replay is answered as made, never re-checked: a bare one, a now-invalid one, and one with the wizard off.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('1500') }, key)).body).toMatchObject({ id: (r1.body as { id: string }).id, state: 'settled' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils('1500'), recipientContext: five({ organizationId: 'nope' }) }, key)).status).toBe(201);
  });

  /** A transfer left `created` with only a T-1105 row: the wizard is off for the first request, whose submit dies. */
  async function leftCreated(context: Record<string, unknown>, amount = ils('2500')): Promise<string> {
    const key = fresh();
    wizardFlag = false;
    const spy = vi.spyOn(app.services.p2p, 'submit').mockRejectedValueOnce(new Error('connection lost'));
    try {
      expect((await send(a, { toPartyId: b.partyId, amount, recipientContext: context }, key)).status).toBeGreaterThanOrEqual(500);
    } finally {
      spy.mockRestore();
      wizardFlag = true;
    }
    expect(await stateOf(key)).toBe('created');
    expect((await contextRows(key)).rows).toHaveLength(1);
    expect((await wizardRows(key)).rows).toHaveLength(0);
    return key;
  }

  it('a created transfer with only a T-1105 row is NOT submitted by a bare retry; a retry carrying the five stores the wizard row and settles', async () => {
    const key = await leftCreated({ category: 'volunteer', israelConnection: 'helping in Sderot' });
    const body = { toPartyId: b.partyId, amount: ils('2500') };
    const before = await available(a.partyId);
    const refs = await count(`select count(*)::int as n from ops.external_ref`);
    const bare = await send(a, body, key);
    expect(bare).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'recipientContext.recipientName' } });
    // A retry that carries only some: the first still missing is named; the stored category and connection count as present.
    const some = await send(a, { ...body, recipientContext: { recipientName: 'Avi', organizationId: 'camp-zuz' } }, key);
    expect(some).toMatchObject({ status: 422, body: { field: 'recipientContext.qualificationBasis' } });
    expect(await stateOf(key)).toBe('created');
    expect(await journalsOf(key)).toBe(0);
    expect((await wizardRows(key)).rows).toHaveLength(0);
    expect(await available(a.partyId)).toBe(before);
    expect(await count(`select count(*)::int as n from ops.external_ref`)).toBe(refs);
    const ok = await send(a, { ...body, recipientContext: five({ category: 'rabbi', israelConnection: 'ignored: the stored one wins' }) }, key);
    expect(ok.status).toBe(201);
    // The T-1105 row is first-wins; the wizard row is stored now.
    expect(ok.body).toMatchObject({ state: 'settled', recipientContext: { category: 'volunteer', israelConnection: 'helping in Sderot', recipientName: 'Avi Cohen-Levi', qualificationBasis: 'yeshiva_or_seminary_study', organizationId: 'camp-zuz' } });
    expect((await wizardRows(key)).rows).toHaveLength(1);
    expect(await journalsOf(key)).toBe(1);
    expect(await available(a.partyId)).toBe(before - 2_500n);
  });

  it('a retry that stores the wizard row but dies before submitting finishes under the same key without a second row', async () => {
    const key = await leftCreated({ category: 'volunteer', israelConnection: 'helping in Sderot' });
    const body = { toPartyId: b.partyId, amount: ils('2500'), recipientContext: five() };
    const spy = vi.spyOn(app.services.p2p, 'submit').mockRejectedValueOnce(new Error('connection lost'));
    expect((await send(a, body, key)).status).toBeGreaterThanOrEqual(500);
    spy.mockRestore();
    expect(await stateOf(key)).toBe('created');
    expect((await wizardRows(key)).rows).toHaveLength(1);
    // The rows now hold all five, so even a bare retry settles it.
    expect((await send(a, { toPartyId: b.partyId, amount: ils('2500') }, key)).body).toMatchObject({ state: 'settled' });
    expect((await wizardRows(key)).rows).toHaveLength(1);
    expect(await journalsOf(key)).toBe(1);
  });

  it('a T-1105 row that lacks israelConnection can never be completed: 409 IDEMPOTENCY_CONFLICT to a bare retry AND to one carrying all five; a new key settles', async () => {
    const key = await leftCreated({ category: 'rabbi' });
    const before = await available(a.partyId);
    const body = { toPartyId: b.partyId, amount: ils('2500') };
    // The first answer closes the key (created -> failed); the carrying-all-five retry then finds a failed transfer and is answered as made.
    const r = await send(a, body, key);
    expect(r).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_send' } });
    const again = await send(a, { ...body, recipientContext: five() }, key);
    expect(again.body).toMatchObject({ state: 'failed' });
    expect(again.body).not.toHaveProperty('reason');
    expect(JSON.stringify([r.body, again.body])).not.toContain('Cohen');
    expect(await stateOf(key)).toBe('failed');
    expect((await wizardRows(key)).rows).toHaveLength(0);
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a.partyId)).toBe(before);
    const fresh2 = fresh();
    const ok = await send(a, { ...body, recipientContext: five() }, fresh2);
    expect(ok).toMatchObject({ status: 201, body: { state: 'settled' } });
    expect(await available(a.partyId)).toBe(before - 2_500n);
    expect(await stateOf(key)).toBe('failed');
  });

  it('T-1283: after start_new_send the key is failed with no hold or journal; a later wizard-off request on it moves no money', async () => {
    const key = await leftCreated({ category: 'rabbi' });
    const before = await available(a.partyId);
    const body = { toPartyId: b.partyId, amount: ils('2500') };
    expect((await send(a, body, key)).body).toMatchObject({ reason: 'start_new_send' });
    expect(await stateOf(key)).toBe('failed');
    expect(await journalsOf(key)).toBe(0);
    wizardFlag = false;
    try {
      const r = await send(a, { ...body, recipientContext: { category: 'rabbi', israelConnection: 'x' } }, key);
      expect(r.body).not.toMatchObject({ state: 'settled' });
    } finally {
      wizardFlag = true;
    }
    expect(await stateOf(key)).toBe('failed');
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a.partyId)).toBe(before);
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [key])).toBe(1);
  });

  it('T-1283: interleaving: the in-flight wizard-off request R1 cannot submit once the wizard-on retry has failed the key', async () => {
    const key = await leftCreated({ category: 'rabbi' });
    const before = await available(a.partyId);
    const t = (await app.services.transfers.byKey(key))!;
    expect((await send(a, { toPartyId: b.partyId, amount: ils('2500') }, key)).body).toMatchObject({ reason: 'start_new_send' });
    await expect(app.services.p2p.submit(t, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await stateOf(key)).toBe('failed');
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a.partyId)).toBe(before);
  });

  it('T-1283: a key already past created is replayed as made by a wizard-on retry, never start_new_send', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('2500'), recipientContext: five() };
    expect((await send(a, body, key)).body).toMatchObject({ state: 'settled' });
    const r = await send(a, { toPartyId: b.partyId, amount: ils('2500') }, key);
    expect(r.status).toBe(201);
    expect(r.body).not.toHaveProperty('reason');
    expect(r.body).toMatchObject({ state: 'settled' });
  });

  it('T-1283: only that 409 carries a reason; a key naming another operation answers 409 without one', async () => {
    const key = await leftCreated({ category: 'rabbi' });
    const other = await send(b, { toPartyId: a.partyId, amount: ils('2500') }, key);
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(other.body).not.toHaveProperty('reason');
  });

  // T-1283: R1 moves the transfer past `created` after R2 read it and before R2 takes the row lock; R2's fail must be refused under the lock.
  for (const stage of ['submitted', 'pending_hold', 'submitted with its settle journal posted'] as const) {
    it(`T-1283: R1 already at ${stage} when the wizard-on retry takes the lock: replayed as made, never failed, no reason`, async () => {
      const key = await leftCreated({ category: 'rabbi' });
      const t = (await app.services.transfers.byKey(key))!;
      const real = app.services.transfers.apply.bind(app.services.transfers);
      const spy = vi.spyOn(app.services.transfers, 'apply').mockImplementationOnce(async (id, event, at, extra) => {
        await real(id, 'submit', at);
        if (stage === 'pending_hold') await real(id, 'hold', at, { holdReleasesAt: new Date(at.getTime() + 7_200_000) });
        if (stage.startsWith('submitted with')) await app.services.p2p.post((await app.services.transfers.get(id))!, key, at);
        return real(id, event, at, extra);
      });
      let r: Awaited<ReturnType<typeof send>>;
      try {
        r = await send(a, { toPartyId: b.partyId, amount: ils('2500') }, key);
      } finally {
        spy.mockRestore();
      }
      expect(r.body).not.toHaveProperty('reason');
      const state = await stateOf(key);
      expect(state).not.toBe('failed');
      expect((r.body as { state?: string }).state).not.toBe('failed');
      const journals = await journalsOf(key);
      if (stage === 'submitted with its settle journal posted') expect(journals).toBe(1);
      if (state === 'settled') expect(journals).toBe(1);
      if (state === 'pending_hold') expect(journals).toBe(0);
      void t;
    });
  }

  it('the worker sweep never picks up a created transfer (stale reads submitted and pending only)', async () => {
    const key = await leftCreated({ category: 'rabbi', israelConnection: 'x' });
    const id = (await app.services.transfers.byKey(key))!.id;
    const stale = await app.services.p2p.stale(new Date(NOW.getTime() + 86_400_000), 0, 1000);
    expect(stale.map((t) => t.id)).not.toContain(id);
    expect(stale.every((t) => t.state === 'submitted' || t.state === 'pending')).toBe(true);
  });
});

describe('the name is never logged and never echoed', () => {
  it('a send, a refusal and a replay leave the name out of every log line and error body', async () => {
    const name = 'Zelig Unlogged-Surname';
    const seen: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void seen.push(args.map(String).join(' '))));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (seen.push(String(chunk)), true));
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (seen.push(String(chunk)), true));
    try {
      const key = fresh();
      const ok = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ recipientName: name }) }, key);
      const refused = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ recipientName: name, organizationId: 'nope' }) }, fresh());
      const refused2 = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ recipientName: name, qualificationBasis: undefined }) }, fresh());
      expect(refused.status).toBe(422);
      expect(refused2.status).toBe(422);
      expect(JSON.stringify([refused.body, refused2.body])).not.toContain('Unlogged');
      expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ recipientName: name }) }, key)).status).toBe(201);
      expect(ok.status).toBe(201);
    } finally {
      for (const s of [...spies, out, err]) s.mockRestore();
    }
    expect(seen.join('\n')).not.toContain('Unlogged');
  });
});

describe('the organization list (REQ-PAY-010 f)', () => {
  it('an unknown id, or any id while the list is empty, is VALIDATION_FAILED on recipientContext.organizationId; each configured id passes', async () => {
    for (const org of ORGS) expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ organizationId: org.id }) }, fresh())).status).toBe(201);
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five({ organizationId: 'camp-zu' }) }, fresh())).body).toMatchObject({ field: 'recipientContext.organizationId' });
    orgs.splice(0, orgs.length);
    try {
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five() }, key);
      expect(r).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'recipientContext.organizationId' } });
      expect(await app.services.transfers.byKey(key)).toBeUndefined();
    } finally {
      orgs.push(...ORGS);
    }
  });
});

describe('the basis and the organization are claims, never read by money (g)', () => {
  it('every basis and every organization gives the same amounts, journal, limit usage and hold', async () => {
    const shape = async (key: string) => {
      const t = (await app.services.transfers.byKey(key))!;
      const postings = await db.query<{ amount_minor: string; currency: string }>(`select p.amount_minor::text, p.currency::text from ledger.posting p join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 order by p.amount_minor, p.currency`, [t.id]);
      return { state: t.state, amount: t.amount, postings: postings.rows };
    };
    const results: unknown[] = [];
    for (const basis of QUALIFICATION_BASES) {
      for (const org of ORGS) {
        const beforeA = await available(a.partyId);
        const beforeB = await available(b.partyId);
        const key = fresh();
        const r = await send(a, { toPartyId: b.partyId, amount: ils('1234'), recipientContext: five({ qualificationBasis: basis, organizationId: org.id }) }, key);
        expect(r.status).toBe(201);
        expect(await available(a.partyId)).toBe(beforeA - 1_234n);
        expect(await available(b.partyId)).toBe(beforeB + 1_234n);
        results.push(await shape(key));
      }
    }
    for (const r of results) expect(r).toEqual(results[0]);
    // The new-pair hold judges the amount and the pair alone: two first sends over the threshold wait alike under different claims.
    const c = await register('+972501183003');
    const d = await register('+972501183004');
    const held = [
      await send(a, { toPartyId: c.partyId, amount: ils('60000'), recipientContext: five({ qualificationBasis: 'military_service', organizationId: 'camp-zuz' }) }, fresh()),
      await send(a, { toPartyId: d.partyId, amount: ils('60000'), recipientContext: five({ qualificationBasis: 'other', organizationId: 'yeshiva-aid' }) }, fresh()),
    ];
    for (const r of held) expect(r.body).toMatchObject({ state: 'pending_hold', holdReleasesAt: expect.any(String) });
    const gap = (r: { body?: unknown }) => Date.parse((r.body as { holdReleasesAt: string }).holdReleasesAt);
    expect(gap(held[0]!)).toBe(gap(held[1]!));
    // 30 s: PGlite runs on the test worker's thread, so under a parallel `pnpm test` its queries get a fraction of a core (T-1535).
  }, 30_000);
});

describe('the migration', () => {
  const sql = fs.readFileSync(new URL('../../../../db/migrations/ledger/0046_transfer_send_wizard.sql', import.meta.url), 'utf8');

  it('lists exactly QUALIFICATION_BASES, is insert-only for club_app, and carries the header', () => {
    const listed = [...sql.match(/qualification_basis in \(([^)]*)\)/)![1]!.split(',')].map((x) => x.trim().replace(/'/g, ''));
    expect(listed).toEqual([...QUALIFICATION_BASES]);
    expect(sql.startsWith('-- T-1183 send wizard context beside the transfer (REQ-PAY-010, REQ-PAY-005)')).toBe(true);
    const grants = sql.match(/^grant .*$/gim)!;
    expect(grants).toEqual(['grant select, insert on ops.transfer_send_wizard to club_app;']);
    expect(sql).not.toMatch(/grant\s+(all|update|delete|truncate)|deleted_at/i);
  });

  it('refuses a second row, an out-of-list basis and an unknown transfer', async () => {
    const key = fresh();
    expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: five() }, key)).status).toBe(201);
    const id = (await app.services.transfers.byKey(key))!.id;
    const row = (basis: string, tid: string) => db.query(`insert into ops.transfer_send_wizard (transfer_id, recipient_name, qualification_basis, organization_id, created_at) values ($1, '\\x01', $2, 'camp-zuz', now())`, [tid, basis]);
    await expect(row('other', id)).rejects.toThrow();
    const other = (await app.services.transfers.byKey((await db.query<{ idempotency_key: string }>(`select idempotency_key from ops.transfer where id <> $1 limit 1`, [id])).rows[0]!.idempotency_key))!.id;
    await expect(row('astronaut', other)).rejects.toThrow();
    await expect(row('other', '00000000-0000-7000-8000-000000000000')).rejects.toThrow();
  });
});
