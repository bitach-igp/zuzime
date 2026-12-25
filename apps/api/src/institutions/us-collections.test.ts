// TST-INS-023 fees to US funders (T-0652, REQ-INS-023). A fee batch in USD on a linked, approved institution is collected on the provider's payment
// page: each funder gets a page, created once; the money goes to the institution's own US account and nothing posts to the ledger. An item is paid
// only when the provider says so (a re-read, never an event body), exactly once however often it is told; a payment of another amount, one for a
// fee the purse already paid, and a refund open a case and do not mark the fee paid. The flag off and an unapproved link answer 404 and 422.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CrowdedClient, CrowdedInstitutionBankingAdapter, FakeCrowded, InMemoryKeyLedger } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, InstitutionBankingError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type CollectedPayment, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { UsCollections } from './us-collections.ts';

let db: TestDatabase;
let main: App;
let off: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-03T09:00:00Z');
const INST = uuidv7(NOW);
const FRESH = uuidv7(NOW);
const BATCH = uuidv7(NOW);
const OTHER_BATCH = uuidv7(NOW);
const ILS_BATCH = uuidv7(NOW);
const IP = '198.51.100.4';
type Who = { app: App; partyId: string; access: string };
const people: Record<string, Who> = {};
const sim = () => host.simulators['institution-banking'];
const port = () => host.registry.resolve<InstitutionBankingPort>('institution-banking', 'IL');
let entityRef = '';
const items: string[] = Array.from({ length: 8 }, () => uuidv7(NOW));
const funder = (i: number, name = `Funder ${i}`) => ({ feeItemId: items[i]!, name, email: `funder${i}@example.org`, mobile: `+1415555010${i}` });

const call = (who: string, method: string, url: string, body?: unknown, key?: string) =>
  dispatch(people[who]!.app, { method, url: `/v1${url}`, headers: { authorization: `Bearer ${people[who]!.access}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const collect = (who: string, batch: string, funders: unknown[], key = 'collect-key-0001', inst = INST) => call(who, 'POST', `/institutions/${inst}/fee-batches/${batch}/us-collection`, { funders }, key);

async function person(app: App, name: string, phone: string, roles: string[]): Promise<void> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.setUserRoles(partyId, roles);
  people[name] = { app, partyId, access: (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken };
}

const journals = async () => (await db.query<{ n: string }>('select count(*)::text as n from ledger.journal')).rows[0]!.n;
const status = async (i: number) => (await db.query<{ status: string }>('select status from org.fee_item where id = $1', [items[i]])).rows[0]!.status;
const intentOf = async (i: number) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_intent' and entity_id = $1`, [items[i]])).rows[0]!.external_id;
const rows = async (i: number) => (await db.query<{ kind: string }>('select kind from org.fee_external_payment where fee_item_id = $1 order by seq', [items[i]])).rows.map((r) => r.kind);
const cases = async () => (await db.query<{ n: string }>(`select count(*)::text as n from ops.case where kind = 'us_fee_collection'`)).rows[0]!.n;
const reconcile = (at = NOW) => main.services.usCollections.reconcileEntity(port(), entityRef, new Date(0), at);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock('2026-11-03T09:00:00Z') as AdvanceableClock); // the provider's clock is the test's
  (sim() as unknown as { pageSize: number }).pageSize = 2; // a provider page of two payments, so a re-read crosses page boundaries
  const base = { db, market: 'IL' as const, issuer: 'https://api.zuz.example', clock: () => NOW };
  const flagsOn = new StaticFlags(undefined, { 'institutions.usBanking': true, 'institutions.money': true });
  main = createApp({ ...base, flags: flagsOn, registry: host.registry, signingKey: await generateSigningKey() });
  off = createApp({ ...base, flags: new StaticFlags(), registry: host.registry, signingKey: await generateSigningKey() });
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Collecting School', 'IL'), ($2, 'Unlinked School', 'IL')`, [INST, FRESH]);
  for (const [name, phone, inst, role] of [['fin', '+972501260001', INST, 'finance'], ['staff', '+972501260002', INST, 'staff'], ['freshFin', '+972501260003', FRESH, 'finance']] as const) {
    await person(main, name, phone, ['member', `org_${role}`]);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, $3)`, [people[name]!.partyId, inst, role]);
  }
  await person(off, 'offFin', '+972501260004', ['member', 'org_finance']);
  await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [people['offFin']!.partyId, INST]);
  await decideKyb(db, INST);
  await decideKyb(db, FRESH);
  await main.services.usBanking.link(INST, people['fin']!.partyId, { holder: 'institution', usEntity: { legalName: 'American Friends of Collecting School', ein: '12-3456789' } }, 'col-link-0001', IP, NOW);
  entityRef = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [INST])).rows[0]!.external_id;
  const member = uuidv7(NOW);
  const batch = async (id: string, currency: string, amount: bigint) =>
    db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Tuition <b>', $4, $5, '2026-12-01', 4, 'h', $6, $7)`, [id, `batch-${id}`, INST, amount.toString(), currency, member, NOW]);
  await batch(BATCH, 'USD', 25_000n);
  await batch(OTHER_BATCH, 'USD', 10_000n);
  await batch(ILS_BATCH, 'ILS', 9_000n);
  const fee = async (i: number, batchId: string, amount: bigint, currency: string) =>
    db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', $4, $5, 'due', '2026-12-01', $6, $7)`, [items[i], INST, member, amount.toString(), currency, NOW, batchId]);
  for (let i = 0; i < 6; i++) await fee(i, BATCH, 25_000n, 'USD');
  await fee(6, OTHER_BATCH, 10_000n, 'USD');
  await fee(7, ILS_BATCH, 9_000n, 'ILS');
}, 300_000);
afterAll(async () => db.close());

describe('fees to US funders (TST-INS-023, T-0652)', () => {
  it('only finance staff and admins collect; an unlinked account and bad bodies are refused', async () => {
    expect((await collect('staff', BATCH, [funder(0)])).status).toBe(403);
    expect((await collect('freshFin', BATCH, [funder(0)], 'collect-key-0002', FRESH)).status).toBe(422);
    expect((await collect('fin', BATCH, [{ ...funder(0), email: 'not-an-email' }])).status).toBe(422);
    expect((await collect('fin', BATCH, [funder(0), funder(0)])).status).toBe(422);
    expect((await collect('fin', BATCH, [])).status).toBe(422);
    expect((await call('fin', 'POST', `/institutions/${INST}/fee-batches/${BATCH}/us-collection`, { funders: [funder(0)] })).status).toBe(422);
  });

  it('the flag off answers 404, and nothing is created', async () => {
    expect((await call('offFin', 'POST', `/institutions/${INST}/fee-batches/${BATCH}/us-collection`, { funders: [funder(0)] }, 'collect-key-0003')).status).toBe(404);
    expect((await db.query('select 1 from org.fee_us_collect')).rows).toHaveLength(0);
  });

  it('a pending link is refused until the bank approves it; then a foreign batch or item and an ILS fee are refused', async () => {
    expect((await collect('fin', BATCH, [funder(0)])).status).toBe(422);
    sim().decide(entityRef);
    await main.services.usBanking.read(INST, NOW);
    expect((await collect('fin', uuidv7(NOW), [funder(0)])).status).toBe(404);
    expect((await collect('fin', BATCH, [funder(6)])).status).toBe(422);
    expect((await collect('fin', ILS_BATCH, [funder(7)])).status).toBe(422);
  });

  it('each funder gets a page once; a repeat answers the same pages; the purse cannot pay a collected fee; nothing posts to the ledger', async () => {
    const before = await journals();
    const r = await collect('fin', BATCH, [funder(0), funder(1)]);
    expect(r.status).toBe(201);
    const body = r.body as { items: { feeItemId: string; status: string; paymentUrl: string }[] };
    expect(body.items).toHaveLength(2);
    expect(body.items.every((x) => x.status === 'collecting' && x.paymentUrl.startsWith('https://'))).toBe(true);
    const again = await collect('fin', BATCH, [funder(0), funder(1)], 'collect-key-0009');
    expect((again.body as typeof body).items.map((x) => x.paymentUrl)).toEqual(body.items.map((x) => x.paymentUrl));
    // A collection for each fee, none for the batch (T-2105).
    expect((await db.query(`select 1 from ops.external_ref where entity_type = 'fee_item_us_collection' and entity_id = any($1::uuid[])`, [[items[0], items[1]]])).rows).toHaveLength(2);
    expect((await db.query(`select 1 from ops.external_ref where entity_type = 'fee_batch_us_collection' and entity_id = $1`, [BATCH])).rows).toHaveLength(0);
    expect((await db.query('select 1 from org.fee_us_collect')).rows).toHaveLength(2);
    // The funder's contact is not stored anywhere in the fee tables.
    expect(JSON.stringify((await db.query('select * from org.fee_us_collect')).rows)).not.toContain('example.org');
    await expect(main.services.collections.pay((await db.query<{ member_party_id: string }>('select member_party_id from org.fee_item where id = $1', [items[0]])).rows[0]!.member_party_id, items[0]!, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals()).toBe(before);
  });

  it('another contact for a fee that has a page is refused by name, and the other fees go through without it (T-1813)', async () => {
    const first = (await collect('fin', BATCH, [funder(0), funder(1)], 'collect-key-0010')).body as { items: { paymentUrl: string }[] };
    const third = funder(4, 'pay_refunded Funder 4');
    for (const other of [{ email: 'other@example.org' }, { name: 'Other Name' }, { mobile: '+14155559999' }]) {
      const r = await collect('fin', BATCH, [funder(0), { ...funder(1), ...other }, third], 'collect-key-0011');
      expect(r.body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', feeItemId: items[1], reason: 'other_contact' });
      expect(JSON.stringify(r.body)).not.toMatch(/example\.org|Funder|Other Name|4155/);
    }
    const without = await collect('fin', BATCH, [funder(0), third], 'collect-key-0012');
    expect(without.status).toBe(201);
    expect((without.body as typeof first).items[0]!.paymentUrl).toBe(first.items[0]!.paymentUrl);
    // The same contact, its mobile typed with spaces and dashes, is the same page.
    const again = await collect('fin', BATCH, [{ ...funder(1), mobile: '+1 (415) 555-0101' }], 'collect-key-0013');
    expect((again.body as typeof first).items[0]!.paymentUrl).toBe(first.items[1]!.paymentUrl);
  });

  it('a fee that is not due carries no reason; a provider that does not answer, and a conflict over the collection, stay 503 (T-1813)', async () => {
    await db.query(`update org.fee_item set status = 'waived' where id = $1`, [items[5]]);
    const r = await collect('fin', BATCH, [funder(5)], 'collect-key-0014');
    await db.query(`update org.fee_item set status = 'due' where id = $1`, [items[5]]);
    expect(r.body).toMatchObject({ status: 409, feeItemId: items[5] });
    expect(r.body).not.toHaveProperty('reason');
    const page = vi.spyOn(sim(), 'findPaymentPage').mockRejectedValueOnce(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'down'));
    expect((await collect('fin', BATCH, [funder(0)], 'collect-key-0015')).status).toBe(503);
    page.mockRestore();
    const made = vi.spyOn(sim(), 'createCollection').mockRejectedValueOnce(new InstitutionBankingError('IDEMPOTENCY_CONFLICT', 'key reused'));
    expect((await collect('fin', OTHER_BATCH, [funder(6)], 'collect-key-0016')).status).toBe(503);
    made.mockRestore();
  });

  it('a fee\'s collection is asked for under the fee\'s key; its title is at most 50 characters, keeps the fee\'s id and never ends in half a character (T-1813, T-2105)', async () => {
    const made = vi.spyOn(sim(), 'createCollection');
    const titles: string[] = [];
    for (const [n, description] of [[13, 'a'.repeat(39)], [14, `${'a'.repeat(38)}\u{1F600} and more words`], [15, 'b'.repeat(120)]] as const) {
      const batch = uuidv7(NOW);
      items[n] = uuidv7(NOW);
      await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, $4, 10000, 'USD', '2026-12-01', 1, 'h', $5, $6)`, [batch, `batch-${batch}`, INST, description, uuidv7(NOW), NOW]);
      await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, $4, 10000, 'USD', 'due', '2026-12-01', $5, $6)`, [items[n], INST, uuidv7(NOW), description, NOW, batch]);
      expect((await collect('fin', batch, [funder(n)], `collect-title-${n}`)).status).toBe(201);
      const { title, idempotencyKey } = made.mock.lastCall![0];
      expect(idempotencyKey).toBe(`us-fee-collection:${items[n]}`);
      expect(title.length).toBeLessThanOrEqual(50);
      titles.push(title.replace(items[n]!.slice(-8), 'ID'));
    }
    expect(titles).toEqual([`${'a'.repeat(39)} (ID)`, `${'a'.repeat(38)} (ID)`, `${'b'.repeat(39)} (ID)`]);
    made.mockRestore();
  });

  it('a payment marks its item paid once, from the provider\'s re-read, however often it is told', async () => {
    sim().pay(await intentOf(0));
    expect(await status(0)).toBe('due'); // nothing is paid until the provider is read
    expect(await reconcile()).toMatchObject({ marked: 1 });
    expect(await status(0)).toBe('paid');
    expect(await reconcile()).toMatchObject({ marked: 0 });
    expect(await rows(0)).toEqual(['payment']);
    expect(await status(1)).toBe('due');
  });

  it('the collected event reaches the same re-read through the webhook handler', async () => {
    sim().pay(await intentOf(1));
    await main.services.crowdedWebhook.process({ provider: 'crowded', eventId: 'evt-collect-0001', receivedAt: NOW.toISOString(), signatureOk: true, payload: { eventId: 'evt-collect-0001', eventType: 'collect.payment.paid', context: { chapterId: entityRef }, data: { fake: 'a body that says paid' } } });
    expect(await status(1)).toBe('paid');
    expect(await rows(1)).toEqual(['payment']);
    // A body that says paid, for a page nobody paid, marks nothing; a chapter we do not hold is ignored, not thrown.
    expect((await collect('fin', BATCH, [funder(2, 'pay_declined Funder 2')], 'collect-key-0007')).status).toBe(201);
    await main.services.crowdedWebhook.process({ provider: 'crowded', eventId: 'evt-collect-0002', receivedAt: NOW.toISOString(), signatureOk: true, payload: { eventId: 'evt-collect-0002', eventType: 'collect.payment.paid', context: { chapterId: entityRef }, data: { status: 'paid', feeItemId: items[2] } } });
    expect(await status(2)).toBe('due');
    await expect(main.services.crowdedWebhook.process({ provider: 'crowded', eventId: 'evt-collect-0003', receivedAt: NOW.toISOString(), signatureOk: true, payload: { eventId: 'evt-collect-0003', eventType: 'collect.payment.paid', context: { chapterId: 'ent_unknown' }, data: {} } })).resolves.toBeUndefined();
  });

  it('a declined payment marks nothing; a payment of another amount opens one case and does not mark paid', async () => {
    expect((await collect('fin', BATCH, [funder(2, 'pay_declined Funder 2'), funder(3)], 'collect-key-0004')).status).toBe(201);
    sim().pay(await intentOf(2));
    sim().pay(await intentOf(3));
    await db.query('update org.fee_item set amount_minor = 26000 where id = $1', [items[3]]);
    const open = await cases();
    expect(await reconcile()).toMatchObject({ marked: 0, cases: 1 });
    expect(await reconcile()).toMatchObject({ marked: 0, cases: 0 });
    expect(await cases()).toBe(String(Number(open) + 1));
    expect(await status(2)).toBe('due');
    expect(await status(3)).toBe('due');
    expect(await rows(3)).toEqual([]);
  });

  it('a refund is recorded and opens a case; a fee seen refunded first is not marked paid', async () => {
    expect((await collect('fin', BATCH, [funder(4, 'pay_refunded Funder 4')], 'collect-key-0005')).status).toBe(201);
    sim().pay(await intentOf(4));
    // Seen refunded for the first time, the payment never counted: only the refund is recorded and the fee stays due.
    expect(await reconcile()).toMatchObject({ marked: 0, cases: 1 });
    expect(await rows(4)).toEqual(['refund']);
    expect(await status(4)).toBe('due');
    expect(await reconcile()).toMatchObject({ marked: 0, cases: 0 });
  });

  it('a fee the purse already paid and then a funder paid is a case, not a second paid', async () => {
    expect((await collect('fin', BATCH, [funder(5)], 'collect-key-0006')).status).toBe(201);
    const poster = uuidv7(NOW);
    await db.query(`update org.fee_item set status = 'paid' where id = $1`, [items[5]]);
    await db.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at, created_at) values ($1, $2, 'fee', $3, $3)`, [poster, `fee:${items[5]}`, NOW]);
    sim().pay(await intentOf(5));
    expect(await reconcile()).toMatchObject({ marked: 0, cases: 1 });
    expect(await rows(5)).toEqual([]);
    expect((await db.query(`select 1 from ops.case where kind = 'us_fee_collection' and payload->>'reason' = 'paid_twice'`)).rows).toHaveLength(1);
  });

  it('a page boundary mid-list loses no payment', async () => {
    // The provider's page is two payments: five more funders pay, and one re-read marks every one of them.
    const ids = [8, 9, 10, 11, 12].map((n) => (items[n] = uuidv7(NOW)));
    const member = uuidv7(NOW);
    for (const id of ids) await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 10000, 'USD', 'due', '2026-12-01', $4, $5)`, [id, INST, member, NOW, OTHER_BATCH]);
    expect((await collect('fin', OTHER_BATCH, ids.map((_, k) => funder(8 + k)), 'collect-key-0008')).status).toBe(201);
    for (let k = 0; k < ids.length; k++) sim().pay(await intentOf(8 + k));
    expect(await reconcile()).toMatchObject({ marked: 5 });
    for (let k = 0; k < ids.length; k++) expect(await status(8 + k)).toBe('paid');
  });
});

// The payments of one fee, as the provider lists them (T-2015, T-2018).
type Payment = CollectedPayment;
type Counts = { marked: number; cases: number };
const LINKED = ['simulator', 'crowded'] as const;
let seq = 0;
/** A due fee of 250 USD with a payment page linked at each of two providers. */
const newFee = async () => {
  const fee = uuidv7(NOW);
  const pages = LINKED.map((p) => `page_${p}_${(seq += 1)}`) as [string, string];
  await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Tuition', 25000, 'USD', 'due', '2026-12-01', $4, $5)`, [fee, INST, uuidv7(NOW), NOW, BATCH]);
  for (const [i, provider] of LINKED.entries()) await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fee_item_us_intent', $1, $2, $3)`, [fee, provider, pages[i]]);
  return { fee, pages };
};
const paid = (intentRef: string, status: Payment['status'] = 'paid', minor = 25_000n): Payment => ({ paymentRef: `pay_t2015_${(seq += 1)}`, intentRef, collectionRef: 'col_t2015', amount: money(minor, 'USD'), status, paidAt: NOW });
const refunded = (p: Payment): Payment => ({ ...p, status: 'refunded' });
const of = async (fee: string) => ({
  status: (await db.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status,
  rows: (await db.query<{ kind: string; ref: string }>('select kind, provider_payment_ref as ref from org.fee_external_payment where fee_item_id = $1 order by seq', [fee])).rows.map((r) => `${r.kind} ${r.ref}`),
  cases: (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'us_fee_collection' and payload->>'feeItemId' = $1 order by payload->>'paymentRef', payload->>'reason'`, [fee])).rows.map((r) => `${String(r.payload['reason'])} ${String(r.payload['paymentRef'])}`),
});
/** The two ways a payment read at the provider is recorded: the re-read of the hint, and the nightly reconciliation's one by one. */
const WAYS: [string, (list: Payment[]) => Promise<Counts>][] = [
  ['the hint', (list) => main.services.usCollections.reconcileEntity({ collectPayments: async function* () { yield* list; } } as unknown as InstitutionBankingPort, entityRef, new Date(0), NOW)],
  ['the nightly path', async (list) => {
    const sum: Counts = { marked: 0, cases: 0 };
    for (const p of list) {
      const r = await main.services.usCollections.applyPayment(p, p.intentRef.split('_')[1], NOW);
      sum.marked += r.marked;
      sum.cases += r.cases;
    }
    return sum;
  }],
];

// TST-INS-023, REQ-INS-023: one payment of a fee counts; every further one is recorded and opens its own case.
describe('a further payment of a US fee (T-2015)', () => {
  describe.each(WAYS)('%s', (_way, record) => {
    it.each([['one page', 0], ['two pages', 1]] as const)('two payments on %s, in one run or in two: two rows, one marked, one case naming the second; told again, nothing changes', async (_name, page) => {
      for (const runs of [1, 2]) {
        const { fee, pages } = await newFee();
        const [a, b] = [paid(pages[0]), paid(pages[page])];
        if (runs === 1) expect(await record([a, b])).toEqual({ marked: 1, cases: 1 });
        else {
          expect(await record([a])).toEqual({ marked: 1, cases: 0 });
          expect(await record([a, b])).toEqual({ marked: 0, cases: 1 });
        }
        const after = { status: 'paid', rows: [`payment ${a.paymentRef}`, `payment ${b.paymentRef}`], cases: [`paid_twice ${b.paymentRef}`] };
        expect(await of(fee)).toEqual(after);
        expect(await record([a, b])).toEqual({ marked: 0, cases: 0 });
        expect(await record([b, a])).toEqual({ marked: 0, cases: 0 });
        expect(await of(fee)).toEqual(after);
      }
    });

    it('a third payment opens its own case', async () => {
      const { fee, pages } = await newFee();
      const [a, b, c] = [paid(pages[0]), paid(pages[0]), paid(pages[1])];
      expect(await record([a, b])).toEqual({ marked: 1, cases: 1 });
      expect(await record([a, b, c])).toEqual({ marked: 0, cases: 1 });
      expect((await of(fee)).cases.sort()).toEqual([`paid_twice ${b.paymentRef}`, `paid_twice ${c.paymentRef}`].sort());
    });

    it('a payment after a refunded one is the payment that counts, and the one after it is a further one', async () => {
      const { fee, pages } = await newFee();
      const [a, b, c] = [paid(pages[0]), paid(pages[0]), paid(pages[0])];
      expect(await record([a])).toEqual({ marked: 1, cases: 0 });
      expect(await record([refunded(a)])).toEqual({ marked: 0, cases: 1 });
      expect(await record([refunded(a), b])).toEqual({ marked: 1, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`, `refund ${a.paymentRef}`, `payment ${b.paymentRef}`], cases: [`refunded ${a.paymentRef}`] });
      expect(await record([refunded(a), b, c])).toEqual({ marked: 0, cases: 1 });
      expect((await of(fee)).cases).toContain(`paid_twice ${c.paymentRef}`);
    });

    it('a payment first seen refunded never counted, so the next one does', async () => {
      const { fee, pages } = await newFee();
      const [a, b] = [paid(pages[0], 'refunded'), paid(pages[0])];
      expect(await record([a, b])).toEqual({ marked: 1, cases: 1 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`refund ${a.paymentRef}`, `payment ${b.paymentRef}`], cases: [`refunded ${a.paymentRef}`] });
    });

    it('a refund of the further payment opens its refunded case, and the fee stays paid', async () => {
      const { fee, pages } = await newFee();
      const [a, b] = [paid(pages[0]), paid(pages[0])];
      await record([a, b]);
      expect(await record([a, refunded(b)])).toEqual({ marked: 0, cases: 1 });
      expect(await record([a, refunded(b)])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`, `payment ${b.paymentRef}`, `refund ${b.paymentRef}`], cases: [`paid_twice ${b.paymentRef}`, `refunded ${b.paymentRef}`] });
    });

    it('a fee that is paid with no payment recorded: the first payment at the provider is recorded and opens the case', async () => {
      const { fee, pages } = await newFee();
      await db.query(`update org.fee_item set status = 'paid' where id = $1`, [fee]);
      const a = paid(pages[0]);
      expect(await record([a])).toEqual({ marked: 0, cases: 1 });
      expect(await record([a])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`], cases: [`paid_twice ${a.paymentRef}`] });
    });

    it('the other rules stay: another amount, a declined payment, a waived fee and a fee the purse paid', async () => {
      const { fee, pages } = await newFee();
      const [a, other, declined] = [paid(pages[0]), paid(pages[0], 'paid', 24_000n), paid(pages[0], 'declined')];
      expect(await record([other, declined, a])).toEqual({ marked: 1, cases: 1 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`], cases: [`amount_mismatch ${other.paymentRef}`] });
      const waived = await newFee();
      await db.query(`update org.fee_item set status = 'waived' where id = $1`, [waived.fee]);
      const [w1, w2] = [paid(waived.pages[0]), paid(waived.pages[0])];
      expect(await record([w1, w2])).toEqual({ marked: 0, cases: 2 });
      expect(await of(waived.fee)).toMatchObject({ status: 'waived', cases: [w1, w2].map((p) => `paid_after_waive ${p.paymentRef}`).sort() });
      const purse = await newFee();
      await db.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at, created_at) values ($1, $2, 'fee', $3, $3)`, [uuidv7(NOW), `fee:${purse.fee}`, NOW]);
      const p = paid(purse.pages[0]);
      expect(await record([p])).toEqual({ marked: 0, cases: 1 });
      expect(await of(purse.fee)).toMatchObject({ rows: [], cases: [`paid_twice ${p.paymentRef}`] });
    });
  });

  it('two payments of one fee recorded at the same moment give one that counts and one case', async () => {
    const { fee, pages } = await newFee();
    const both = [paid(pages[0]), paid(pages[1])];
    const r = await Promise.all(both.map((p) => main.services.usCollections.applyPayment(p, undefined, NOW)));
    expect(r.map((x) => x.marked).sort()).toEqual([0, 1]);
    expect(r.map((x) => x.cases).sort()).toEqual([0, 1]);
    expect(await of(fee)).toMatchObject({ status: 'paid', cases: [`paid_twice ${both[r.findIndex((x) => x.cases === 1)]!.paymentRef}`] });
  });
});

describe('REQ-NOT-002: collection.paid is written with the fee that a US payment marks paid (T-1818)', () => {
  const events = async (fee: string) => (await db.query(`select aggregate_id, payload from ops.outbox where type = 'collection.paid' and (aggregate_id = $1 or payload->>'feeItemId' = $1::text)`, [fee])).rows;
  const event = (fee: string) => ({ aggregate_id: fee, payload: { institutionId: INST, feeItemId: fee, status: 'paid' } });

  it.each(WAYS)('%s: one event for the payment that counts, none when it is told again, for a further payment or a refund', async (_way, record) => {
    const { fee, pages } = await newFee();
    const [a, b, c] = [paid(pages[0]), paid(pages[1]), paid(pages[0])];
    expect(await record([a])).toEqual({ marked: 1, cases: 0 });
    expect(await events(fee)).toEqual([event(fee)]);
    await record([a]);
    await record([a, b]);
    // The one after both were given back counts, and the fee was paid all along.
    expect(await record([refunded(a), refunded(b), c])).toMatchObject({ marked: 1 });
    expect(await events(fee)).toEqual([event(fee)]);
  });

  it.each(WAYS)('%s: a payment that marks nothing writes no event', async (_way, record) => {
    const { fee, pages } = await newFee();
    await record([paid(pages[0], 'paid', 24_000n), paid(pages[0], 'declined'), paid(pages[0], 'refunded')]);
    expect((await of(fee)).status).toBe('due');
    await db.query(`update org.fee_item set status = 'waived' where id = $1`, [fee]);
    await record([paid(pages[0])]);
    expect((await of(fee)).status).toBe('waived');
    expect(await events(fee)).toEqual([]);
  });

  it('a transaction that fails after the event leaves no payment, no paid fee and no event; told again, all three are written', async () => {
    const { fee, pages } = await newFee();
    const p = paid(pages[0]);
    const real = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async (sql, args) => {
            const r = await tx.query(sql, args);
            if (sql.includes('ops.outbox')) throw new Error('connection lost');
            return r as never;
          },
        }),
      ),
    );
    try {
      await expect(main.services.usCollections.applyPayment(p, undefined, NOW)).rejects.toThrow('connection lost');
    } finally {
      spy.mockRestore();
    }
    expect(await of(fee)).toEqual({ status: 'due', rows: [], cases: [] });
    expect(await events(fee)).toEqual([]);
    expect(await main.services.usCollections.applyPayment(p, undefined, NOW)).toEqual({ marked: 1, cases: 0 });
    expect(await events(fee)).toEqual([event(fee)]);
  });
});

// TST-INS-023, REQ-INS-023: a recorded payment the provider answers `declined` for went back. It is written down once, a person settles it, and it stands no longer.
describe('a returned payment of a US fee (T-2018)', () => {
  const returned = (p: Payment, minor?: bigint): Payment => ({ ...p, status: 'declined', ...(minor === undefined ? {} : { amount: money(minor, 'USD') }) });
  const amounts = async (fee: string) => (await db.query<{ row: string }>(`select kind || ' ' || amount_minor::text as row from org.fee_external_payment where fee_item_id = $1 order by seq`, [fee])).rows.map((r) => r.row);

  describe.each(WAYS)('%s', (_way, record) => {
    it('writes one refund row and opens one case, and the fee keeps its status; told again, or told refunded afterwards, nothing changes', async () => {
      const { fee, pages } = await newFee();
      const a = paid(pages[0]);
      expect(await record([a])).toEqual({ marked: 1, cases: 0 });
      expect(await record([returned(a)])).toEqual({ marked: 0, cases: 1 });
      const after = { status: 'paid', rows: [`payment ${a.paymentRef}`, `refund ${a.paymentRef}`], cases: [`returned ${a.paymentRef}`] };
      expect(await of(fee)).toEqual(after);
      for (const p of [returned(a), refunded(a)]) expect(await record([p])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual(after);
    });

    it.each([['returned', returned], ['refunded', refunded]] as const)('a %s payment that is listed as paid again opens one case, and nothing else changes', async (reason, gone) => {
      const { fee, pages } = await newFee();
      const a = paid(pages[0]);
      await record([a]);
      await record([gone(a)]);
      expect(await record([a])).toEqual({ marked: 0, cases: 1 });
      const after = { status: 'paid', rows: [`payment ${a.paymentRef}`, `refund ${a.paymentRef}`], cases: [`paid_after_return ${a.paymentRef}`, `${reason} ${a.paymentRef}`] };
      expect(await of(fee)).toEqual(after);
      for (const p of [a, gone(a), a]) expect(await record([p])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual(after);
    });

    it('a waived fee whose returned payment is listed as paid again opens the case too', async () => {
      const { fee, pages } = await newFee();
      const a = paid(pages[0]);
      await record([a]);
      await db.query(`update org.fee_item set status = 'waived' where id = $1`, [fee]);
      await record([returned(a)]);
      expect(await record([a])).toEqual({ marked: 0, cases: 1 });
      expect(await of(fee)).toMatchObject({ status: 'waived', cases: [`paid_after_return ${a.paymentRef}`, `returned ${a.paymentRef}`] });
    });

    it('a refunded payment that is declined later writes and opens nothing more', async () => {
      const { fee, pages } = await newFee();
      const a = paid(pages[0]);
      await record([a]);
      expect(await record([refunded(a)])).toEqual({ marked: 0, cases: 1 });
      expect(await record([returned(a)])).toEqual({ marked: 0, cases: 0 });
      expect((await of(fee)).cases).toEqual([`refunded ${a.paymentRef}`]);
    });

    it('a declined payment that was never recorded writes nothing and opens nothing', async () => {
      const { fee, pages } = await newFee();
      expect(await record([paid(pages[0], 'declined')])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'due', rows: [], cases: [] });
    });

    it('the payment after the returned one counts, and opens no case', async () => {
      const { fee, pages } = await newFee();
      const [a, b] = [paid(pages[0]), paid(pages[0])];
      await record([a]);
      await record([returned(a)]);
      expect(await record([returned(a), b])).toEqual({ marked: 1, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`, `refund ${a.paymentRef}`, `payment ${b.paymentRef}`], cases: [`returned ${a.paymentRef}`] });
    });

    it('two payments, then the first returned: the case of the second stays, one names the first, and a third payment opens its own', async () => {
      const { fee, pages } = await newFee();
      const [a, b, c] = [paid(pages[0]), paid(pages[0]), paid(pages[1])];
      await record([a, b]);
      expect(await record([returned(a), b])).toEqual({ marked: 0, cases: 1 });
      expect((await of(fee)).cases.sort()).toEqual([`paid_twice ${b.paymentRef}`, `returned ${a.paymentRef}`].sort());
      expect(await record([returned(a), b, c])).toEqual({ marked: 0, cases: 1 });
      expect((await of(fee)).cases).toContain(`paid_twice ${c.paymentRef}`);
    });

    it('is recorded with the amount of the payment, whatever the fee or the listed amount is now', async () => {
      const journal = (fee: string) => db.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at, created_at) values ($1, $2, 'fee', $3, $3)`, [uuidv7(NOW), `fee:${fee}`, NOW]);
      const waive = (fee: string) => db.query(`update org.fee_item set status = 'waived' where id = $1`, [fee]);
      for (const [change, minor] of [[journal, undefined], [waive, undefined], [undefined, 24_000n]] as const) {
        const { fee, pages } = await newFee();
        const a = paid(pages[0]);
        await record([a]);
        await change?.(fee);
        const { status } = await of(fee);
        expect(await record([returned(a, minor)])).toEqual({ marked: 0, cases: 1 });
        expect(await amounts(fee)).toEqual(['payment 25000', 'refund 25000']);
        expect(await of(fee)).toMatchObject({ status, cases: [`returned ${a.paymentRef}`] });
      }
    });

    it('a declined payment whose reference is recorded for another fee writes nothing', async () => {
      const [one, other] = [await newFee(), await newFee()];
      const a = paid(one.pages[0]);
      await record([a]);
      expect(await record([{ ...returned(a), intentRef: other.pages[0] }])).toEqual({ marked: 0, cases: 0 });
      expect(await of(one.fee)).toMatchObject({ rows: [`payment ${a.paymentRef}`], cases: [] });
      expect(await of(other.fee)).toEqual({ status: 'due', rows: [], cases: [] });
    });
  });

  it('a list that fails halfway: the payments read before it are recorded, and the failure goes on', async () => {
    const [one, two] = [await newFee(), await newFee()];
    const [a, gone] = [paid(one.pages[0]), paid(two.pages[0])];
    await WAYS[0]![1]([gone]);
    const failing = async function* () {
      yield a;
      yield returned(gone);
      throw new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'a row that cannot be read');
    };
    await expect(main.services.usCollections.reconcileEntity({ collectPayments: failing } as unknown as InstitutionBankingPort, entityRef, new Date(0), NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await of(one.fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`], cases: [] });
    expect((await of(two.fee)).cases).toEqual([`returned ${gone.paymentRef}`]);
  });

  it.each([['returned', returned], ['refunded', refunded]] as const)('one read that lists the new payment and the %s one gives the same in either order: the new one counts', async (reason, gone) => {
    for (const flip of [false, true]) {
      const { fee, pages } = await newFee();
      const [a, b] = [paid(pages[0]), paid(pages[0])];
      await WAYS[0]![1]([a]);
      const list = [gone(a), b];
      expect(await WAYS[0]![1](flip ? list.reverse() : list)).toEqual({ marked: 1, cases: 1 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`, `refund ${a.paymentRef}`, `payment ${b.paymentRef}`], cases: [`${reason} ${a.paymentRef}`] });
    }
  });
});

// TST-INS-023, REQ-INS-023: a provider payment is recorded for one fee. Named for a second fee, it marks nothing there, and a person settles it.
describe('a US payment reference counts for one fee (T-2114)', () => {
  const elsewhere = (p: Payment, intentRef: string): Payment => ({ ...p, intentRef });
  const rowsOf = async (ref: string) => (await db.query<{ row: string }>(`select kind || ' ' || fee_item_id::text as row from org.fee_external_payment where provider_payment_ref = $1 order by seq`, [ref])).rows.map((r) => r.row);
  const casesOf = async (ref: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'us_fee_collection' and payload->>'paymentRef' = $1`, [ref])).rows.map((r) => r.payload);
  const paidEvents = async (...fees: string[]) => (await db.query<{ fee: string }>(`select payload->>'feeItemId' as fee from ops.outbox where type = 'collection.paid' and payload->>'feeItemId' = any($1::text[])`, [fees])).rows.map((r) => r.fee);
  const theCase = (fee: string, other: string, paymentRef: string) => ({ feeItemId: fee, otherFeeItemId: other, institutionId: INST, paymentRef, reason: 'recorded_for_another_fee' });

  describe.each(WAYS)('%s', (_way, record) => {
    it.each([['one provider name', 0], ['two provider names', 1]] as const)('one reference for fee A and then fee B, under %s: A is paid, B stays due, one row, one case, one event; told again, nothing more', async (_name, provider) => {
      const [one, two] = [await newFee(), await newFee()];
      const a = paid(one.pages[0]);
      const b = elsewhere(a, two.pages[provider]);
      expect(await record([a])).toEqual({ marked: 1, cases: 0 });
      expect(await record([b])).toEqual({ marked: 0, cases: 1 });
      const after = async () => {
        expect(await of(one.fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`], cases: [] });
        expect(await of(two.fee)).toEqual({ status: 'due', rows: [], cases: [`recorded_for_another_fee ${a.paymentRef}`] });
        expect(await casesOf(a.paymentRef)).toEqual([theCase(two.fee, one.fee, a.paymentRef)]);
        expect(await paidEvents(one.fee, two.fee)).toEqual([one.fee]);
      };
      await after();
      expect(await record([a, b])).toEqual({ marked: 0, cases: 0 });
      expect(await record([b, a])).toEqual({ marked: 0, cases: 0 });
      await after();
    });

    it('a refund for fee B of a payment recorded for fee A writes no row and opens the case once', async () => {
      const [one, two] = [await newFee(), await newFee()];
      const a = paid(one.pages[0]);
      const b = elsewhere(a, two.pages[0]);
      await record([a]);
      expect(await record([refunded(b)])).toEqual({ marked: 0, cases: 1 });
      expect(await record([refunded(b)])).toEqual({ marked: 0, cases: 0 });
      expect(await record([b])).toEqual({ marked: 0, cases: 0 });
      expect(await rowsOf(a.paymentRef)).toEqual([`payment ${one.fee}`]);
      expect(await of(two.fee)).toEqual({ status: 'due', rows: [], cases: [`recorded_for_another_fee ${a.paymentRef}`] });
      expect(await casesOf(a.paymentRef)).toEqual([theCase(two.fee, one.fee, a.paymentRef)]);
      expect((await of(one.fee)).status).toBe('paid');
    });

    it('a reference recorded for fee A as a refund alone marks nothing on fee B', async () => {
      const [one, two] = [await newFee(), await newFee()];
      const a = paid(one.pages[0]);
      await record([refunded(a)]);
      expect(await record([elsewhere(a, two.pages[0])])).toEqual({ marked: 0, cases: 1 });
      expect(await rowsOf(a.paymentRef)).toEqual([`refund ${one.fee}`]);
      expect(await of(two.fee)).toEqual({ status: 'due', rows: [], cases: [`recorded_for_another_fee ${a.paymentRef}`] });
      expect(await paidEvents(one.fee, two.fee)).toEqual([]);
    });

    it.each([
      ['is waived', (fee: string): Promise<unknown> => db.query(`update org.fee_item set status = 'waived' where id = $1`, [fee]), 'waived'],
      ['has another amount', (fee: string): Promise<unknown> => db.query('update org.fee_item set amount_minor = 26000 where id = $1', [fee]), 'due'],
      ['was paid by the purse', (fee: string): Promise<unknown> => db.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at, created_at) values ($1, $2, 'fee', $3, $3)`, [uuidv7(NOW), `fee:${fee}`, NOW]), 'due'],
    ] as const)('when fee B %s, the reason is still that the reference is recorded for another fee', async (_name, change, status) => {
      const [one, two] = [await newFee(), await newFee()];
      const a = paid(one.pages[0]);
      await record([a]);
      await change(two.fee);
      expect(await record([elsewhere(a, two.pages[0])])).toEqual({ marked: 0, cases: 1 });
      expect(await of(two.fee)).toEqual({ status, rows: [], cases: [`recorded_for_another_fee ${a.paymentRef}`] });
    });

    it('when fee B is already paid by another payment, its row stays and the case says the reference is recorded for another fee', async () => {
      const [one, two] = [await newFee(), await newFee()];
      const [a, c] = [paid(one.pages[0]), paid(two.pages[0])];
      await record([a, c]);
      expect(await record([elsewhere(a, two.pages[0])])).toEqual({ marked: 0, cases: 1 });
      expect(await of(two.fee)).toEqual({ status: 'paid', rows: [`payment ${c.paymentRef}`], cases: [`recorded_for_another_fee ${a.paymentRef}`] });
    });

    it('a fee that has the payment\'s row and is still due becomes paid on a repeat, with one event', async () => {
      const { fee, pages } = await newFee();
      const a = paid(pages[0]);
      await db.query(`insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ($1, $2, 'payment', $3, 25000, 'USD', $4)`, [uuidv7(NOW), fee, a.paymentRef, NOW]);
      for (let i = 0; i < 2; i++) expect(await record([a])).toEqual({ marked: 0, cases: 0 });
      expect(await of(fee)).toEqual({ status: 'paid', rows: [`payment ${a.paymentRef}`], cases: [] });
      expect(await paidEvents(fee)).toEqual([fee]);
    });
  });

  it('two transactions at once with one reference and two fees: one fee is paid, one case', async () => {
    const two = [await newFee(), await newFee()];
    const a = paid(two[0]!.pages[0]);
    const r = await Promise.all([a, elsewhere(a, two[1]!.pages[0])].map((p) => main.services.usCollections.applyPayment(p, undefined, NOW)));
    expect(r.map((x) => x.marked).sort()).toEqual([0, 1]);
    expect(r.map((x) => x.cases).sort()).toEqual([0, 1]);
    const winner = r.findIndex((x) => x.marked === 1);
    const [won, lost] = [two[winner]!.fee, two[1 - winner]!.fee];
    expect(await rowsOf(a.paymentRef)).toEqual([`payment ${won}`]);
    expect((await of(won)).status).toBe('paid');
    expect((await of(lost)).status).toBe('due');
    expect(await casesOf(a.paymentRef)).toEqual([theCase(lost, won, a.paymentRef)]);
    expect(await paidEvents(won, lost)).toEqual([won]);
  });

  // PGlite runs one transaction at a time, so what keeps two apart on Postgres is checked here: the reference's lock, held before its rows are read or written.
  it.each(['paid', 'refunded'] as const)('a %s payment takes the lock of its reference after the fee\'s row and before any row of the reference', async (status_) => {
    const { pages } = await newFee();
    const p = paid(pages[0], status_);
    const seen: { sql: string; args: unknown[]; held: number }[] = [];
    const real = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      real((tx) =>
        fn({
          query: async (sql, args) => {
            const r = await tx.query(sql, args);
            const entry = { sql, args: [...(args ?? [])], held: 0 };
            seen.push(entry);
            if (sql.includes('pg_advisory_xact_lock')) entry.held = Number((await tx.query<{ n: string }>(`select count(*) as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted`)).rows[0]!.n);
            return r as never;
          },
        }),
      ),
    );
    try {
      await main.services.usCollections.applyPayment(p, undefined, NOW);
    } finally {
      spy.mockRestore();
    }
    const lockAt = seen.findIndex((e) => e.sql.includes(`hashtextextended('us-fee-payment:'`));
    expect(seen[lockAt]).toMatchObject({ args: [p.paymentRef], held: 1 });
    expect(seen.findIndex((e) => /from org\.fee_item .*for update/.test(e.sql))).toBeLessThan(lockAt);
    expect(seen.findIndex((e) => e.sql.includes('org.fee_external_payment'))).toBeGreaterThan(lockAt);
  });
});

// TST-INS-023, REQ-INS-023 (T-2171), through the Crowded adapter over its fake: a page listed under the fee's linked id is the fee's own, and an
// audit write that fails while an error is handled leaves that error for the caller.
describe('the linked page of a US fee, and the audit of a request that fails (T-2171)', () => {
  const TOKEN = 'crowded_test_token_not_a_secret';
  let fake: FakeCrowded;
  let chapter = '';
  /** What the provider's list of a collection's pages answers in place of its own items. */
  let listed: (item: Record<string, unknown>) => Record<string, unknown>;
  let posts = 0;
  beforeAll(() => {
    fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
    chapter = fake.seedChapter();
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const list = new URL(String(input)).pathname.endsWith('/intents');
    if (list && init?.method === 'POST') posts += 1;
    const res = await fake.fetch(input, init);
    if (!list || init?.method !== 'GET') return res;
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    return new Response(JSON.stringify({ ...body, data: body.data.map(listed) }), { status: 200 });
  };
  /** A service as a restarted process has it: an empty key ledger, so a linked page is read from the provider's list. */
  const restarted = (over: Record<string, unknown> = {}) => {
    const port = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: TOKEN, fetch }), ledger: new InMemoryKeyLedger(), payer: { ip: '203.0.113.9', consented: true } });
    const svc = new UsCollections({
      db,
      flags: new StaticFlags(undefined, { 'institutions.usBanking': true }),
      audit: main.services.audit,
      kyb: { require: async () => undefined } as never,
      registry: { resolve: () => port } as unknown as ProviderRegistry,
      usBanking: { account: async () => ({ status: 'approved', ref: chapter, provider: 'crowded', market: 'IL' }) } as never,
      ...over,
    });
    return { svc, port };
  };
  const contactOf = (fee: string, name = 'Dana Levi') => ({ feeItemId: fee, name, email: `${name.replace(/ /g, '.').toLowerCase()}@example.org`, mobile: '+14155550177' });
  const batchOf = async (n: number) => {
    const batch = uuidv7(NOW);
    await db.query(`insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ($1, $2, $3, 'Trip', 25000, 'USD', '2026-12-01', $4, 'h', $5, $6)`, [batch, `batch-${batch}`, INST, n, uuidv7(NOW), NOW]);
    const fees = Array.from({ length: n }, () => uuidv7(NOW));
    for (const id of fees) await db.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ($1, $2, $3, 'Trip', 25000, 'USD', 'due', '2026-12-01', $4, $5)`, [id, INST, uuidv7(NOW), NOW, batch]);
    return { batch, fees };
  };
  const collectIn = (svc: UsCollections, batch: string, funders: object[]) => svc.collect(INST, batch, { funders }, people['fin']!.partyId, NOW);
  const casesFor = async (fee: string) => (await db.query<{ reason: string }>(`select payload->>'reason' as reason from ops.case where kind = 'us_fee_collection' and payload->>'feeItemId' = $1`, [fee])).rows.map((r) => r.reason);
  const same = (i: Record<string, unknown>) => i;
  const addresses: [string, (i: Record<string, unknown>) => Record<string, unknown>][] = [
    ['has no address', ({ paymentUrl: _u, ...i }) => i],
    ['has an http address', (i) => ({ ...i, paymentUrl: 'http://pay.fake.invalid/x' })],
  ];

  it.each(addresses)('the linked page that %s is not offered, and opens no case; with its address again it is answered', async (_name, change) => {
    listed = same;
    const { batch, fees } = await batchOf(1);
    const f = contactOf(fees[0]!);
    const page = (await collectIn(restarted().svc, batch, [f])).items[0]!.paymentUrl;
    listed = change;
    const made = posts;
    await expect(collectIn(restarted().svc, batch, [f])).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', extra: { feeItemId: fees[0], linked: 0 } });
    // Another contact is still told apart from this fee's, with the address missing too.
    await expect(collectIn(restarted().svc, batch, [contactOf(fees[0]!, 'Other Payer')])).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'other_contact' } });
    expect(await casesFor(fees[0]!)).toEqual([]);
    expect(posts).toBe(made);
    listed = same;
    expect((await collectIn(restarted().svc, batch, [f])).items[0]!.paymentUrl).toBe(page);
  });

  it('a linked page that is not listed, with a page of another id there: one case, however often it is asked', async () => {
    listed = same;
    const { batch, fees } = await batchOf(1);
    const f = contactOf(fees[0]!);
    await collectIn(restarted().svc, batch, [f]);
    listed = (i) => ({ ...i, id: `other-${String(i['id'])}` });
    const made = posts;
    for (let n = 0; n < 2; n++) await expect(collectIn(restarted().svc, batch, [f])).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await casesFor(fees[0]!)).toEqual(['page_unclear']);
    expect(posts).toBe(made);
    listed = same;
  });

  const auditDown = { record: async () => Promise.reject(new TypeError('audit down for dana.levi@example.org')) };

  it('an audit write that fails after some pages leaves the error that stopped the request, and logs its class alone', async () => {
    listed = same;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { batch, fees } = await batchOf(2);
      const funders = fees.map((id, i) => contactOf(id, `Payer ${i}`));
      // The provider fails at the second fee.
      const failing = restarted({ audit: auditDown });
      const real = failing.port.createPaymentPage.bind(failing.port);
      vi.spyOn(failing.port, 'createPaymentPage').mockImplementationOnce(real).mockRejectedValueOnce(new InstitutionBankingError('VALIDATION_FAILED', 'refused by the provider'));
      await expect(collectIn(failing.svc, batch, funders)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'refused by the provider' });
      // The second fee's page is not ready: its linked page is listed without an address.
      await collectIn(restarted().svc, batch, funders);
      const [second] = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'fee_item_us_intent' and entity_id = $1`, [fees[1]])).rows;
      listed = (i) => (second!.external_id.endsWith(`:${String(i['id'])}`) ? { ...i, paymentUrl: undefined } : i);
      await expect(collectIn(restarted({ audit: auditDown }).svc, batch, funders)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', extra: { feeItemId: fees[1], linked: 1 } });
      expect(warn.mock.calls.map((c) => JSON.parse(String(c[0])) as unknown)).toEqual(Array(2).fill({ level: 'warn', event: 'us_fee_collection.audit_not_written', error: 'TypeError' }));
    } finally {
      listed = same;
      warn.mockRestore();
    }
  });

  it('an audit write that fails on a request with no other error fails the request', async () => {
    listed = same;
    const { batch, fees } = await batchOf(1);
    await expect(collectIn(restarted({ audit: auditDown }).svc, batch, [contactOf(fees[0]!)])).rejects.toThrow('audit down');
  });
});
