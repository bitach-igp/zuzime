// CrowdedInstitutionBankingAdapter passes institutionBankingContract against the in-memory FakeCrowded, for an
// institution's own entity and for the platform's (T-0648, REQ-INS-022, REQ-INS-024). Crowded has no per-account pooled
// mode in its docs, so the pooled setup is not run here. A real-sandbox run needs a human to approve the bank
// application, so sandbox.test.ts is a read-only smoke test (skipped without CROWDED_SANDBOX_TOKEN).
import { describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { institutionBankingContract } from '@zuz/ports/contracts';
import type { WireCents } from './book.ts';
import { CrowdedClient, redact } from './client.ts';
import { FAKE_ACH_FEE, FakeCrowded } from './fake-crowded.ts';
import { CrowdedInstitutionBankingAdapter, InMemoryKeyLedger, type CrowdedInstitutionBankingOptions, type KeyLedger } from './institution-banking.ts';
import { CrowdedPerDiemAccounts } from './per-diem-accounts.ts';
import { InstitutionBankingError } from '@zuz/ports';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const verify = (h: Record<string, string>) => h['x-webhook-signature'] === 'sha256=fake';

function harness(extra: Partial<CrowdedInstitutionBankingOptions> = {}, token = TOKEN, pageSize = 2) {
  const fake = new FakeCrowded({ token: TOKEN, pageSize });
  const onAuth = vi.fn();
  const adapter = new CrowdedInstitutionBankingAdapter({
    client: new CrowdedClient({ baseUrl: BASE, token, fetch: fake.fetch, onAuthFailure: onAuth }),
    ledger: new InMemoryKeyLedger(),
    subAccountEmail: 'ops@zuz.example',
    collectionCounterpartyRef: 'cp_zuz',
    payer: { ip: '203.0.113.9', consented: true },
    verifyWebhookSignature: verify,
    ...extra,
  });
  return { fake, adapter, onAuth };
}

const fakes = new WeakMap<object, FakeCrowded>();
const make = () => {
  const h = harness();
  fakes.set(h.adapter, h.fake);
  return h.adapter;
};
const fakeOf = (p: object): FakeCrowded => fakes.get(p)!;

const common = {
  approve: async (p: CrowdedInstitutionBankingAdapter, ref: string) => fakeOf(p).decide(ref),
  fund: async (p: CrowdedInstitutionBankingAdapter, ref: string, minor: bigint) => fakeOf(p).fund(ref, minor),
  post: async (p: CrowdedInstitutionBankingAdapter, ref: string, count: number) => fakeOf(p).post(ref, count),
  // The per-diem account is opened and paid by the per-diem binding itself, so its ref is the one that is stored (T-2320).
  spread: async (p: CrowdedInstitutionBankingAdapter, ref: string) => {
    const fake = fakeOf(p);
    const perDiem = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch }), hmacKey: 'test-only-mac-key-not-a-secret-0123456789', ledger: new InMemoryKeyLedger() });
    const opened = await perDiem.openAccount({ subjectId: 'enrol-1', homeRef: `h:${ref}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: 's1@example.test', mobile: '+14155551001', dateOfBirth: '2004-04-17' } }, 'open-key-0001');
    if (!('accountRef' in opened)) throw new Error('expected an account');
    await perDiem.move({ fromRef: `h:${ref}`, toRef: opened.accountRef, amount: money(2_500n, 'USD'), memo: 'per diem' }, 'move-key-0001');
    fake.purchase(Number(opened.accountRef.split(':')[2]), 700n);
    fake.debitUnnamed(ref, 900n);
    return { accountRef: opened.accountRef };
  },
  pay: async (p: CrowdedInstitutionBankingAdapter, intentRef: string) => fakeOf(p).pay(intentRef),
  advanceAch: async (p: CrowdedInstitutionBankingAdapter, ref: string) => fakeOf(p).advanceAch(ref),
  signed: (p: CrowdedInstitutionBankingAdapter) => fakeOf(p).webhook([{ eventType: 'finance.application.approved', chapterId: 'ch000003' }]),
  forge: (n: { headers: Record<string, string>; rawBody: string }) => ({ ...n, headers: { ...n.headers, 'x-webhook-signature': 'sha256=forged' } }),
  outageLegalName: 'OUTAGE Friends',
};
institutionBankingContract('crowded (fake), institution holder', make, { ...common, holder: 'institution' });
institutionBankingContract('crowded (fake), platform holder', make, { ...common, holder: 'platform', legalName: 'Israel Global Pay, LLC' });

const NEW = (key: string, legalName = 'American Friends of Yeshiva Or') => ({ holder: 'institution' as const, institutionId: '0190a0a0-0000-7000-8000-000000000001', legalName, ein: '12-3456789', idempotencyKey: key });
const approvedEntity = async (h: ReturnType<typeof harness>) => {
  const { entityRef } = await h.adapter.createEntity(NEW('key-entity-0001'));
  h.fake.decide(entityRef);
  return entityRef;
};

describe('CrowdedInstitutionBankingAdapter over the fake', () => {
  it('a retry with an empty ledger looks the object up and makes no second organization, chapter or collection', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const col = { entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' };
    const first = await h.adapter.createCollection(col);
    // A restarted process: same fake, a fresh adapter with nothing remembered.
    const again = harness();
    const second = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: h.fake.fetch }), ledger: new InMemoryKeyLedger() });
    expect(await second.createEntity(NEW('key-entity-0001'))).toEqual({ entityRef });
    expect(await second.createCollection(col)).toEqual(first);
    expect([h.fake.count('organizations'), h.fake.count('chapters'), h.fake.count('collections')]).toEqual([1, 1, 1]);
    expect(again.fake.count('organizations')).toBe(0);
  });

  describe('objects are matched on our id, not the name (T-0657)', () => {
    const A = '0190a0a0-0000-7000-8000-00000000000a';
    const B = '0190a0a0-0000-7000-8000-00000000000b';
    const as = (institutionId: string, key: string, legalName = 'American Friends of Yeshiva Or') => ({ holder: 'institution' as const, institutionId, legalName, ein: '12-3456789', idempotencyKey: key });

    it('two institutions with the same legal name get two organizations and two chapters, each named with its own id', async () => {
      const h = harness();
      const a = await h.adapter.createEntity(as(A, 'key-entity-000A'));
      const b = await h.adapter.createEntity(as(B, 'key-entity-000B'));
      expect(a.entityRef).not.toBe(b.entityRef);
      expect([h.fake.count('organizations'), h.fake.count('chapters')]).toEqual([2, 2]);
      expect(h.fake.names('organizations')).toEqual([`American Friends of Yeshiva Or [${A}]`, `American Friends of Yeshiva Or [${B}]`]);
      expect(h.fake.names('chapters')).toEqual([`American Friends of Yeshiva Or [${A}]`, `American Friends of Yeshiva Or [${B}]`]);
    });

    it('a retry after a lost response finds its own organization and chapter even with a namesake present; nothing is made twice; the same id under another legal name is the same entity (T-2236)', async () => {
      const h = harness();
      const a = await h.adapter.createEntity(as(A, 'key-entity-000A'));
      const b = await h.adapter.createEntity(as(B, 'key-entity-000B'));
      const fresh = () => new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: h.fake.fetch }), ledger: new InMemoryKeyLedger() });
      expect(await fresh().createEntity(as(A, 'key-entity-000A'))).toEqual(a);
      expect(await fresh().createEntity(as(B, 'key-entity-000B'))).toEqual(b);
      expect([h.fake.count('organizations'), h.fake.count('chapters')]).toEqual([2, 2]);
      expect(await fresh().createEntity(as(A, 'key-entity-000C', 'American Friends of Yeshiva Or, Inc.'))).toEqual(a);
      expect([h.fake.count('organizations'), h.fake.count('chapters')]).toEqual([2, 2]);
    });

    it.each(['/organizations', '/chapters'])('the answer to the create on %s is lost: a retry under another legal name gets the same entity (T-2236)', async (lost) => {
      const h = harness();
      let drop = true;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const res = await h.fake.fetch(input, init);
        if (drop && init?.method === 'POST' && String(input).endsWith(lost)) {
          drop = false;
          throw new TypeError('fetch failed');
        }
        return res;
      };
      const adapter = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), ledger: new InMemoryKeyLedger() });
      await expect(adapter.createEntity(as(A, 'key-entity-000A'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const { entityRef } = await adapter.createEntity(as(A, 'key-entity-000B', 'Another Legal Name'));
      expect([h.fake.count('organizations'), h.fake.count('chapters')]).toEqual([1, 1]);
      expect(await adapter.createEntity(as(A, 'key-entity-000C', 'A Third Name'))).toEqual({ entityRef });
    });

    it('another institution\'s tag inside a legal name does not match (T-2236)', async () => {
      const h = harness();
      const inside = await h.adapter.createEntity(as(B, 'key-entity-000B', `Friends [${A}] Trust`));
      const atEnd = await h.adapter.createEntity(as('other-institution-0003', 'key-entity-000D', `Friends [${A}]`));
      const a = await h.adapter.createEntity(as(A, 'key-entity-000A'));
      expect(new Set([a.entityRef, inside.entityRef, atEnd.entityRef]).size).toBe(3);
    });

    it('an id that is not a plain identifier, or a name too long once the id is added, is refused before anything is sent', async () => {
      const h = harness();
      await expect(h.adapter.createEntity(as('x] [evil', 'key-entity-000A'))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(h.adapter.createEntity(as(A, 'key-entity-000B', 'N'.repeat(250)))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(h.fake.count('organizations')).toBe(0);
    });

    it('two fee items with the same title and amount get two collections; each retry, with the ledger kept, answers its own', async () => {
      const h = harness();
      const entityRef = await approvedEntity(h);
      const one = { entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-0000A' };
      const two = { ...one, idempotencyKey: 'key-col-0000B' };
      const first = await h.adapter.createCollection(one);
      const second = await h.adapter.createCollection(two);
      expect(first.collectionRef).not.toBe(second.collectionRef);
      expect(h.fake.count('collections')).toBe(2);
      expect(await h.adapter.createCollection(one)).toEqual(first);
      expect(await h.adapter.createCollection(two)).toEqual(second);
      expect(h.fake.count('collections')).toBe(2);
    });

    it('a retry after a lost response, before its collection was noted, reuses it; the next same-titled fee item still gets its own', async () => {
      const h = harness();
      const entityRef = await approvedEntity(h);
      const one = { entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-0000A' };
      const first = await h.adapter.createCollection(one);
      const fresh = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: h.fake.fetch }), ledger: new InMemoryKeyLedger() });
      expect(await fresh.createCollection(one)).toEqual(first);
      const next = await fresh.createCollection({ ...one, idempotencyKey: 'key-col-0000B' });
      expect(next.collectionRef).not.toBe(first.collectionRef);
      expect(h.fake.count('collections')).toBe(2);
    });
  });

  it('a 201 whose status says Rejected is a failure', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    await expect(h.adapter.sendAch({ entityRef, counterpartyRef: 'ach_rejected_201_zuz', amount: money(10_000n, 'USD'), addenda: 'ZUZ-7M4QX2HD', idempotencyKey: 'key-ach-00001' })).rejects.toMatchObject({ code: 'REJECTED' });
  });

  it('never returns the account number: last four only, and nothing is logged', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 12_345n);
    const number = h.fake.accountNumber(entityRef);
    const acct = await h.adapter.account(entityRef);
    expect(Object.keys(acct).sort()).toEqual(['accountRef', 'balance', 'last4']);
    expect(acct.last4).toBe(number.slice(-4));
    const text = JSON.stringify(acct, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(text).not.toContain(number);
    expect(text).not.toContain(number.slice(-8));
    expect(text).not.toContain('accountNumber');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('a credential failure is reported and read as unavailable; an outage is not retried', async () => {
    const bad = harness({}, 'a_wrong_token');
    await expect(bad.adapter.createEntity(NEW('key-entity-0001'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(bad.onAuth).toHaveBeenCalledWith(401);

    const h = harness();
    h.fake.outageRequests = 1;
    await expect(h.adapter.createEntity(NEW('key-entity-0001'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(h.fake.calls).toHaveLength(1);
  });

  it('refuses without the caller\'s payer consent; sends nothing', async () => {
    const h = harness({ payer: undefined as never });
    const entityRef = await approvedEntity(h);
    const { collectionRef } = await h.adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
    const before = h.fake.calls.length;
    await expect(h.adapter.createPaymentPage({ collectionRef, funder: { name: 'Dana Levi', email: 'dana@example.com', mobile: '+12125550123' }, idempotencyKey: 'key-page-0001' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('a funder\'s name is split for Crowded; a one-word name serves as both', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const { collectionRef } = await h.adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
    await h.adapter.createPaymentPage({ collectionRef, funder: { name: 'Dana Ben David Levi', email: 'dana@example.com', mobile: '12125550123' }, idempotencyKey: 'key-page-0001' });
    await h.adapter.createPaymentPage({ collectionRef, funder: { name: 'Madonna', email: 'm@example.com', mobile: '+12125550124' }, idempotencyKey: 'key-page-0002' });
    const intents = h.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/intents')).map((c) => (c.body as { data: Record<string, unknown> }).data);
    expect(intents[0]).toMatchObject({ firstName: 'Dana Ben David', lastName: 'Levi', mobile: '+12125550123', userConsented: true, payerIp: '203.0.113.9' });
    expect(intents[1]).toMatchObject({ firstName: 'Madonna', lastName: 'Madonna' });
  });

  it('with no signature verifier every webhook is refused; objectRef names our ref for the object', async () => {
    const h = harness({ verifyWebhookSignature: undefined as never });
    const n = h.fake.webhook([{ eventType: 'finance.application.approved', chapterId: 'ch000003' }]);
    expect(await h.adapter.parseWebhook(n.headers, n.rawBody)).toEqual({ rejected: 'BAD_SIGNATURE' });

    const ok = harness();
    const batch = ok.fake.webhook([
      { eventType: 'finance.application.approved', chapterId: 'ch000003' },
      { eventType: 'finance.ach_payment.sent', chapterId: 'ch000003', data: { id: 'pay000009' } },
      { eventType: 'platform.chapter.updated' },
    ]);
    const parsed = await ok.adapter.parseWebhook(batch.headers, batch.rawBody);
    expect('events' in parsed && parsed.events.map((e) => [e.type, e.objectRef])).toEqual([
      ['finance.application.approved', 'ch000003'],
      ['finance.ach_payment.sent', 'ch000003:pay000009'],
      ['platform.chapter.updated', undefined],
    ]);
  });

  it('a book transfer only goes parent to sub-account, through the funding call', async () => {
    const h = harness();
    const platform = await h.adapter.createEntity({ ...NEW('key-entity-0009', 'Israel Global Pay, LLC'), holder: 'platform' });
    h.fake.decide(platform.entityRef);
    h.fake.fund(platform.entityRef, 500_000n);
    const sub = await h.adapter.createSubAccount({ entityRef: platform.entityRef, institutionId: '0190a0a0-0000-7000-8000-000000000101', idempotencyKey: 'key-sub-00001' });
    const book = (fromRef: string, toRef: string, key: string) => h.adapter.bookTransfer({ fromRef, toRef, amount: money(1_000n, 'USD'), memo: 'ZUZ-7M4QX2HD', idempotencyKey: key });
    await expect(book(sub.subAccountRef, platform.entityRef, 'key-book-0001')).rejects.toBeInstanceOf(Error);
    await book(platform.entityRef, sub.subAccountRef, 'key-book-0002');
    expect(h.fake.calls.filter((c) => c.path.endsWith('/subaccounts/fund'))).toHaveLength(1);
  });
});

describe('idempotency keys on the wire (T-0734)', () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  it('an ACH, a sub-account create and a book transfer reach Crowded with a v4 key and succeed (the live API refuses any other version)', async () => {
    const h = harness();
    const platform = await h.adapter.createEntity({ ...NEW('key-entity-0734', 'Israel Global Pay, LLC'), holder: 'platform' });
    h.fake.decide(platform.entityRef);
    h.fake.fund(platform.entityRef, 500_000n);
    const sub = await h.adapter.createSubAccount({ entityRef: platform.entityRef, institutionId: '0190a0a0-0000-7000-8000-000000000101', idempotencyKey: 'key-sub-00734' });
    await h.adapter.bookTransfer({ fromRef: platform.entityRef, toRef: sub.subAccountRef, amount: money(1_000n, 'USD'), memo: 'ZUZ-7M4QX2HD', idempotencyKey: 'key-book-00734' });
    await expect(h.adapter.sendAch(ach(platform.entityRef, 'key-ach-00734'))).resolves.toMatchObject({ status: expect.any(String) });
    const body = (c: { body: unknown }) => (c.body as { data: unknown }).data;
    const sent = h.fake.calls.filter((c) => c.method === 'POST').map((c) => {
      const d = body(c) as { idempotencyKey?: string; payments?: { idempotencyKey: string }[] } | { idempotencyKey: string }[];
      return Array.isArray(d) ? d[0]?.idempotencyKey : 'payments' in d ? d.payments?.[0]?.idempotencyKey : d.idempotencyKey;
    }).filter((k): k is string => typeof k === 'string');
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (const k of sent) expect(k).toMatch(V4);
  });

  it('the fake refuses a non-v4 key as the live API does: 400 ValidationError on a payment and a sub-account create', async () => {
    const h = harness();
    const platform = await h.adapter.createEntity({ ...NEW('key-entity-0735', 'Israel Global Pay, LLC'), holder: 'platform' });
    h.fake.decide(platform.entityRef);
    h.fake.fund(platform.entityRef, 500_000n);
    const v5 = '0190a0a0-0000-5000-8000-00000000c0de';
    const post = async (path: string, data: unknown) => {
      const r = await h.fake.fetch(`${BASE}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ data }) });
      return { status: r.status, body: (await r.json()) as { message: string; type: string } };
    };
    const pay = await post(`/chapters/${platform.entityRef}/payments`, { type: 'achCounterparty', payments: [{ counterpartyId: 'cp_zuz', amount: Number(10_000n), description: 'ZUZ', addenda: 'ZUZ-7M4QX2HD', sameDay: false, applyFee: true, idempotencyKey: v5 }] });
    expect(pay).toMatchObject({ status: 400, body: { type: 'ValidationError', message: 'Idempotency key must be a valid UUID v4' } });
    const sub = await post(`/chapters/${platform.entityRef}/subaccounts`, { name: 'x', email: 'a@b.example', idempotencyKey: v5 });
    expect(sub).toMatchObject({ status: 400, body: { type: 'ValidationError' } });
  });
});

// ---- hardening (Opus review of T-0648) ---------------------------------------------------------------------------------

type Harness = ReturnType<typeof harness>;
/** A second adapter over the same fake with an empty ledger (a restarted process), with a hook on the wire. */
function restarted(h: Harness, hook?: (url: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>, extra: Partial<CrowdedInstitutionBankingOptions> = {}) {
  const fetch: typeof globalThis.fetch = async (input, init) => (await hook?.(String(input), init)) ?? h.fake.fetch(input, init);
  return new CrowdedInstitutionBankingAdapter({
    client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }),
    ledger: new InMemoryKeyLedger(),
    subAccountEmail: 'ops@zuz.example',
    collectionCounterpartyRef: 'cp_zuz',
    ...extra,
  });
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ach = (entityRef: string, key = 'key-ach-00001', minor = 10_000n) => ({ entityRef, counterpartyRef: 'cp_zuz', amount: money(minor, 'USD'), addenda: 'ZUZ-7M4QX2HD', idempotencyKey: key });
const paid = async (h: Harness, entityRef: string) => {
  const { collectionRef } = await h.adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
  const { intentRef } = await h.adapter.createPaymentPage({ collectionRef, funder: { name: 'Dana Levi', email: 'dana@example.com', mobile: '+12125550123' }, idempotencyKey: 'key-page-0001' });
  h.fake.pay(intentRef);
};
const first = async (it: AsyncIterable<{ amount: { minor: bigint } }>) => {
  for await (const x of it) return x;
  return undefined;
};

describe('transactions read a list row as the sandbox lists it (T-1672; keys observed on the sandbox 2026-12-17, values made up)', () => {
  it('the description is the row\'s `summary` (our memo), the `title` only when the summary is missing or empty', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const at = '2026-11-03T09:00:00.000Z';
    const cents: WireCents = 25;
    const row = (id: string, over: Record<string, unknown>) => ({ id, accountId: '3001', type: 'bookTransaction', direction: 'Debit', amount: cents, title: 'Book payment', summary: 'ZUZ-memo', createdAt: at, transactionTags: [], ...over });
    const rows = [row('9001', {}), row('9002', { summary: '', title: 'Wire in' }), row('9003', { summary: undefined, title: 'Check deposit' })];
    const adapter = restarted(h, (url, init) => (new URL(url).pathname.endsWith(`/chapters/${entityRef}/transactions`) && (init?.method ?? 'GET') === 'GET' ? json(200, { data: rows, meta: { pagination: { total: 3 } } }) : undefined));
    const out: { description: string }[] = [];
    for await (const t of adapter.transactions({ entityRef, from: new Date('2026-01-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') })) out.push(t);
    expect(out.map((t) => t.description)).toEqual(['ZUZ-memo', 'Wire in', 'Check deposit']);
  });

  it('the two rows of one book move share an `id` and stay two transactions with distinct refs; a row listed twice is read once; a row with no counterparty keeps its old ref', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const at = '2026-11-03T09:00:00.000Z';
    const cents: WireCents = 25;
    const row = (over: Record<string, unknown>) => ({ id: '9001', accountId: '3001', type: 'bookTransaction', direction: 'Debit', amount: cents, title: 'Book payment', summary: 'ZUZ-memo', createdAt: at, transactionTags: [], counterparty: { accountId: '4001' }, ...over });
    const debit = row({});
    const credit = row({ accountId: '4001', direction: 'Credit', counterparty: { accountId: '3001' } });
    const { counterparty: _c, ...bare } = row({ id: '9002', summary: 'ACH payment' });
    const rows = [debit, credit, debit, bare, credit];
    const adapter = restarted(h, (url, init) => (new URL(url).pathname.endsWith(`/chapters/${entityRef}/transactions`) && (init?.method ?? 'GET') === 'GET' ? json(200, { data: rows, meta: { pagination: { total: rows.length } } }) : undefined));
    const out: { transactionRef: string; kind: string }[] = [];
    for await (const t of adapter.transactions({ entityRef, from: new Date('2026-01-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') })) out.push(t);
    expect(out.map((t) => t.kind)).toEqual(['debit', 'credit', 'debit']);
    expect(out.map((t) => t.transactionRef)).toEqual([`${entityRef}:9001:3001`, `${entityRef}:9001:4001`, `${entityRef}:9002`]);
  });

  it('the account of a row is its own `accountId`; the home is the open checking account, not another product or a closed one, and none is home without it (T-2320)', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const cents: WireCents = 25;
    const row = (id: string, over: Record<string, unknown>) => ({ id, type: 'purchaseTransaction', direction: 'Debit', amount: cents, title: 'Shop', summary: 'checking 3001', createdAt: '2026-11-03T09:00:00.000Z', transactionTags: [], ...over });
    const rows = [row('9001', { accountId: '3001' }), row('9002', { accountId: 4001, cardId: '77' }), row('9003', { accountId: '2001' }), row('9004', {}), row('9005', { accountId: null })];
    const read = async (checking: string) => {
      const accounts = [{ id: '4001', product: 'perdiem', status: 'Open' }, { id: '2001', product: 'checking', status: 'Closed' }, { id: '3001', product: 'checking', status: checking }];
      const adapter = restarted(h, (url) => {
        const path = new URL(url).pathname;
        const data = path.endsWith(`/chapters/${entityRef}/transactions`) ? rows : path.endsWith(`/chapters/${entityRef}/accounts`) ? accounts : undefined;
        return data && json(200, { data, meta: { pagination: { total: data.length } } });
      });
      const out: unknown[] = [];
      for await (const t of adapter.transactions({ entityRef, from: new Date('2026-01-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') })) out.push(t.account);
      return out;
    };
    const as = (id: string, home: boolean) => ({ ref: `d:${entityRef}:${id}`, home });
    expect(await read('Open')).toEqual([as('3001', true), as('4001', false), as('2001', false), undefined, undefined]);
    expect(await read('Frozen')).toEqual([as('3001', false), as('4001', false), as('2001', false), undefined, undefined]);
  });
});

describe('hardening', () => {
  it('a fee the payer covered comes off the amount; a fee that does not fit the payment is refused', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.collectFee = { fee: 500n, covered: true };
    await paid(h, entityRef);
    expect((await first(h.adapter.collectPayments({ entityRef, since: new Date('2026-01-01') })))?.amount.minor).toBe(44_500n);
    h.fake.collectFee = { fee: 45_000n, covered: true };
    await expect(first(h.adapter.collectPayments({ entityRef, since: new Date('2026-01-01') }))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('a quote with no fee is an error, not a free ACH', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.quoteWithoutFee = true;
    await expect(h.adapter.quoteAch({ entityRef, amount: money(10_000n, 'USD') })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('provider text is masked before it reaches an error message', async () => {
    const text = redact('Account 000123456789 for dana@example.com / +1 (212) 555-0123 is invalid; routing 084106768');
    expect(text).not.toMatch(/\d{5,}|@example|555-0123/);
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith('/quotes/ach') ? json(400, { message: 'Account 000123456789 is closed for dana@example.com' }) : undefined));
    const e = await b.quoteAch({ entityRef, amount: money(10_000n, 'USD') }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((e as Error).message).not.toMatch(/000123456789|dana@/);
  });

  it('the ledger keeps a hash of a request, never the funder or the EIN', async () => {
    const ledger = new InMemoryKeyLedger();
    const h = harness({ ledger });
    const entityRef = await approvedEntity(h);
    const { collectionRef } = await h.adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
    await h.adapter.createPaymentPage({ collectionRef, funder: { name: 'Dana Levi', email: 'dana@example.com', mobile: '+12125550123' }, idempotencyKey: 'key-page-0001' });
    for (const k of ['entity:key-entity-0001', 'intent:key-page-0001']) {
      const body = (await ledger.get(k))?.body ?? '';
      expect(body).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('a reused key with another body is a conflict decided before anything is sent', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    await h.adapter.sendAch(ach(entityRef));
    await h.adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
    const before = h.fake.calls.length;
    await expect(h.adapter.sendAch(ach(entityRef, 'key-ach-00001', 20_000n))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(h.adapter.createCollection({ entityRef, title: 'Other', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('after a restart the same ACH key reaches the same payment: Crowded dedupes our UUID, and the balance fell by the amount and the fee once (T-1631)', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    const a = await h.adapter.sendAch(ach(entityRef));
    expect(await restarted(h).sendAch(ach(entityRef))).toEqual(a);
    expect(h.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/payments')).map((c) => ((c.body as { data: { payments: { idempotencyKey: string }[] } }).data.payments[0]!.idempotencyKey))).toHaveLength(2);
    expect((await h.adapter.account(entityRef)).balance.minor).toBe(90_000n - FAKE_ACH_FEE);
  });

  describe('a 409 DUPLICATE_REQUEST on an ACH create is in flight (T-0695)', () => {
    const creates = (h: Harness) => h.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/payments'));
    const wireKey = (c: { body: unknown }) => (c.body as { data: { payments: { idempotencyKey: string }[] } }).data.payments[0]!.idempotencyKey;
    const withSleep = () => {
      const waits: number[] = [];
      return { waits, sleep: async (ms: number) => void waits.push(ms) };
    };

    it('retries the same key after a wait and returns the payment the first call made: one payment at the fake, debited the amount and the fee once (T-1631)', async () => {
      const s = withSleep();
      const h = harness({ sleep: s.sleep });
      const entityRef = await approvedEntity(h);
      h.fake.fund(entityRef, 100_000n);
      h.fake.inFlightAchCalls = 2;
      const r = await h.adapter.sendAch(ach(entityRef));
      expect(r.status).toBe('pending');
      expect(s.waits).toEqual([1000, 2000]);
      expect(h.fake.count('payments')).toBe(1);
      expect(new Set(creates(h).map(wireKey)).size).toBe(1);
      expect(creates(h)).toHaveLength(3);
      expect((await h.adapter.account(entityRef)).balance.minor).toBe(90_000n - FAKE_ACH_FEE);
      expect(await h.adapter.sendAch(ach(entityRef))).toEqual(r);
    });

    it('a 409 that never clears is OUTCOME_UNKNOWN after 3 retries (waits 1 s, 2 s, 4 s), same key throughout', async () => {
      const s = withSleep();
      const h = harness({ sleep: s.sleep });
      const entityRef = await approvedEntity(h);
      h.fake.fund(entityRef, 100_000n);
      h.fake.inFlightAchCalls = 99;
      const e = await h.adapter.sendAch(ach(entityRef)).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect((e as Error).message).toMatch(/read it back before retrying, and do not resend under a new key/);
      expect(s.waits).toEqual([1000, 2000, 4000]);
      expect(creates(h)).toHaveLength(4);
      expect(new Set(creates(h).map(wireKey)).size).toBe(1);
      expect(h.fake.count('payments')).toBe(1);
    });

    it('a 409 on a payment is never our IDEMPOTENCY_CONFLICT', async () => {
      const s = withSleep();
      const h = harness();
      const entityRef = await approvedEntity(h);
      h.fake.fund(entityRef, 100_000n);
      const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith(`/chapters/${entityRef}/payments`) ? json(409, { message: 'dup', code: 'DUPLICATE_REQUEST' }) : undefined), { sleep: s.sleep });
      const e = await b.sendAch(ach(entityRef)).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect((e as Error).message).toMatch(/read it back/);
    });

    it('a network error or a 5xx is not retried here', async () => {
      const s = withSleep();
      const h = harness();
      const entityRef = await approvedEntity(h);
      h.fake.fund(entityRef, 100_000n);
      let seen = 0;
      const hook = (status: number | 'net') => (url: string, init: RequestInit | undefined) => {
        if (init?.method !== 'POST' || !url.endsWith(`/chapters/${entityRef}/payments`)) return undefined;
        seen++;
        if (status === 'net') throw new TypeError('fetch failed');
        return json(status, { message: 'x' });
      };
      for (const status of [503, 500, 'net'] as const) {
        seen = 0;
        await expect(restarted(h, hook(status), { sleep: s.sleep }).sendAch(ach(entityRef, `key-ach-${status}-0`))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
        expect(seen).toBe(1);
      }
      expect(s.waits).toEqual([]);
    });

    it('an ACH create answering another kind of 409 is not retried', async () => {
      const s = withSleep();
      const h = harness();
      const entityRef = await approvedEntity(h);
      h.fake.fund(entityRef, 100_000n);
      let seen = 0;
      const hook = (url: string, init?: RequestInit): Response | undefined =>
        init?.method === 'POST' && url.endsWith(`/chapters/${entityRef}/payments`) ? (seen++, json(409, { type: 'ResourceConflictError', message: 'The counterparty is being changed' })) : undefined;
      await expect(restarted(h, hook, { sleep: s.sleep }).sendAch(ach(entityRef, 'key-ach-other409'))).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(seen).toBe(1);
      expect(s.waits).toEqual([]);
    });

    it('a book transfer does not retry a 409: the fund call keeps its own handling', async () => {
      const s = withSleep();
      const h = harness();
      const { entityRef } = await h.adapter.createEntity({ ...NEW('key-entity-0409', 'Israel Global Pay, LLC'), holder: 'platform' });
      h.fake.decide(entityRef);
      h.fake.fund(entityRef, 100_000n);
      const { subAccountRef } = await h.adapter.createSubAccount({ entityRef, institutionId: 'inst-0001', idempotencyKey: 'key-sub-00001' });
      let seen = 0;
      const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith('/subaccounts/fund') ? (seen++, json(409, { message: 'dup', code: 'DUPLICATE_REQUEST' })) : undefined), { sleep: s.sleep });
      await expect(b.bookTransfer({ fromRef: entityRef, toRef: subAccountRef, amount: money(5_000n, 'USD'), memo: 'ZUZ-1', idempotencyKey: 'key-book-0409' })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(seen).toBe(1);
      expect(s.waits).toEqual([]);
    });
  });

  it('an item error or a failed item in a payment answer is REJECTED', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    for (const item of [{ status: 'failed', error: 'x' }, { status: 'success', paymentStatus: 'Rejected', paymentId: 'p9' }, { error: 'no' }]) {
      const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith(`/chapters/${entityRef}/payments`) ? json(200, { data: { results: [item] } }) : undefined));
      await expect(b.sendAch(ach(entityRef, `key-ach-${JSON.stringify(item).length}`))).rejects.toMatchObject({ code: 'REJECTED' });
    }
  });

  it('a results-shaped payment answer reads the payment status, not the item status', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith(`/chapters/${entityRef}/payments`) ? json(200, { data: { results: [{ index: 0, status: 'success', paymentId: 'p9', paymentStatus: 'Pending' }] } }) : undefined));
    expect(await b.sendAch(ach(entityRef))).toEqual({ paymentRef: `${entityRef}:p9`, status: 'pending' });
  });

  it('a funding answer we cannot read is an unknown outcome; a failed item is refused; a retry after a restart funds once', async () => {
    const h = harness();
    const platform = await h.adapter.createEntity({ ...NEW('key-entity-0009', 'Israel Global Pay, LLC'), holder: 'platform' });
    h.fake.decide(platform.entityRef);
    h.fake.fund(platform.entityRef, 500_000n);
    const sub = await h.adapter.createSubAccount({ entityRef: platform.entityRef, institutionId: '0190a0a0-0000-7000-8000-000000000101', idempotencyKey: 'key-sub-00001' });
    const move = { fromRef: platform.entityRef, toRef: sub.subAccountRef, amount: money(1_000n, 'USD'), memo: 'ZUZ-7M4QX2HD' };
    const fund = (url: string, init: RequestInit | undefined) => init?.method === 'POST' && url.endsWith('/subaccounts/fund');
    await expect(restarted(h, (u, i) => (fund(u, i) ? json(200, { data: {} }) : undefined)).bookTransfer({ ...move, idempotencyKey: 'key-book-0001' })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await expect(restarted(h, (u, i) => (fund(u, i) ? json(200, { data: [{ id: 'x', status: 'failed', error: 'no' }] }) : undefined)).bookTransfer({ ...move, idempotencyKey: 'key-book-0002' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await h.adapter.bookTransfer({ ...move, idempotencyKey: 'key-book-0003' });
    await restarted(h).bookTransfer({ ...move, idempotencyKey: 'key-book-0003' });
    expect((await h.adapter.account(sub.subAccountRef)).balance.minor).toBe(1_000n);
  });

  it('a payment cancelled by someone else between our read and our call is cancelled, not refused', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    h.fake.fund(entityRef, 100_000n);
    const a = await h.adapter.sendAch(ach(entityRef));
    let raced = false;
    const b = restarted(h, async (url, init) => {
      if (!raced && init?.method === 'POST' && url.endsWith('/cancel')) {
        raced = true;
        await h.fake.fetch(url, init); // someone else cancels first
      }
      return undefined;
    });
    expect(await b.cancelAch(a.paymentRef)).toBe('cancelled');
  });

  it('an account in another currency is refused', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, (url) => (url.includes('/accounts') ? json(200, { data: [{ id: 'a1', product: 'checking', status: 'Open', accountNumber: '000123456789', currency: 'ILS', balance: '100' }], meta: { pagination: { total: 1 } } }) : undefined));
    await expect(b.account(entityRef)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

// ---- sub-account create with an unknown outcome (T-0696) ----------------------------------------------------------------

describe('createSubAccount looks a sub-account up by name (T-0696)', () => {
  const INST = '0190a0a0-0000-7000-8000-000000000101';
  const NAME = `Institution ${INST}`;
  const sub = (entityRef: string, key = 'key-sub-00001', institutionId = INST) => ({ entityRef, institutionId, idempotencyKey: key });
  const platformEntity = async (h: Harness, key = 'key-entity-0009', institutionId = '0190a0a0-0000-7000-8000-000000000001') => {
    const { entityRef } = await h.adapter.createEntity({ ...NEW(key, 'Israel Global Pay, LLC'), holder: 'platform', institutionId });
    h.fake.decide(entityRef);
    return entityRef;
  };
  const subPosts = (h: Harness) => h.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/subaccounts'));
  /** The create reaches the fake (the sub-account exists) but its answer is lost; the wire stays down until `up()`. */
  const lostAnswer = (h: Harness, how: 'http500' | 'network') => {
    let down = false;
    const hook = async (url: string, init: RequestInit | undefined): Promise<Response | undefined> => {
      if (init?.method === 'POST' && url.endsWith('/subaccounts')) {
        await h.fake.fetch(url, init);
        down = true;
      }
      if (!down) return undefined;
      if (how === 'network') throw new TypeError('fetch failed');
      return json(503, { message: 'Unavailable' });
    };
    return { hook, up: () => void (down = false) };
  };

  it.each(['http500', 'network'] as const)('an unknown outcome (%s) then the same key again finds the sub-account and makes no second one', async (how) => {
    const h = harness();
    const entityRef = await platformEntity(h);
    const lost = lostAnswer(h, how);
    const a = restarted(h, lost.hook);
    await expect(a.createSubAccount(sub(entityRef))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(h.fake.subAccountCount()).toBe(1);
    lost.up();
    const found = await a.createSubAccount(sub(entityRef));
    expect(h.fake.subAccountCount()).toBe(1);
    expect(subPosts(h)).toHaveLength(1);
    expect(found).toEqual({ subAccountRef: expect.stringMatching(/^ch/), hasOwnAccountNumber: true });
    // The same answer again, from the ledger now, and a restarted process finds the same one.
    expect(await a.createSubAccount(sub(entityRef))).toEqual(found);
    expect(await restarted(h).createSubAccount(sub(entityRef))).toEqual(found);
    expect(h.fake.names('chapters').filter((n) => n === NAME)).toHaveLength(1);
  });

  it('a post that ends unknown is followed by a lookup, and the first call already answers the sub-account', async () => {
    const h = harness();
    const entityRef = await platformEntity(h);
    const a = restarted(h, async (url, init) => {
      if (init?.method === 'POST' && url.endsWith('/subaccounts')) {
        await h.fake.fetch(url, init);
        return json(500, { type: 'InternalServerErrorException', message: 'boom' });
      }
      return undefined;
    });
    const r = await a.createSubAccount(sub(entityRef));
    expect(h.fake.subAccountCount()).toBe(1);
    expect(subPosts(h)).toHaveLength(1);
    expect(h.fake.names('chapters')).toContain(NAME);
    expect(r.subAccountRef).toMatch(/^ch/);
  });

  it('a clean first create posts once, after one lookup that found nothing', async () => {
    const h = harness();
    const entityRef = await platformEntity(h);
    const r = await h.adapter.createSubAccount(sub(entityRef));
    expect(subPosts(h)).toHaveLength(1);
    expect(h.fake.calls.filter((c) => c.method === 'GET' && c.path === '/chapters' && c.query['search'] === NAME)).toHaveLength(1);
    expect(await h.adapter.createSubAccount(sub(entityRef))).toEqual(r);
    expect(subPosts(h)).toHaveLength(1);
  });

  it('the live shape: the same key twice at the fake answers 500, and the list finds a sub-account by search', async () => {
    const h = harness();
    const entityRef = await platformEntity(h);
    const body = { data: { name: NAME, email: 'ops@zuz.example', idempotencyKey: '0190a0a0-0000-4000-8000-0000000000aa' } };
    const post = () => h.fake.fetch(`${BASE}/chapters/${entityRef}/subaccounts`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(500);
    const list = await h.fake.fetch(`${BASE}/chapters?search=${encodeURIComponent(NAME)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(((await list.json()) as { data: { name: string }[] }).data.map((c) => c.name)).toEqual([NAME]);
  });

  it('a name match claimed by another key is not reused: VALIDATION_FAILED, and nothing is posted', async () => {
    const h = harness();
    const entityRef = await platformEntity(h);
    const ledger = new InMemoryKeyLedger();
    const one = restarted(h, undefined, { ledger });
    await one.createSubAccount(sub(entityRef, 'key-sub-00001'));
    // Another key, the same ledger (so the claim is known): the existing sub-account is not handed to it.
    await expect(restarted(h, undefined, { ledger }).createSubAccount(sub(entityRef, 'key-sub-00002'))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(subPosts(h)).toHaveLength(1);
    expect(h.fake.subAccountCount()).toBe(1);
  });

  it('a same-named chapter under another parent is not reused (the live path: the list names no parent, GET /chapters/{id} gives masterChapterId)', async () => {
    const h = harness();
    const a = await platformEntity(h, 'key-entity-000a', '0190a0a0-0000-7000-8000-00000000000a');
    const b = await platformEntity(h, 'key-entity-000b', '0190a0a0-0000-7000-8000-00000000000b');
    const underA = await h.adapter.createSubAccount(sub(a, 'key-sub-0000a'));
    const underB = await restarted(h).createSubAccount(sub(b, 'key-sub-0000b'));
    expect(underB.subAccountRef).not.toBe(underA.subAccountRef);
    expect(h.fake.subAccountCount()).toBe(2);
    // And each parent still finds its own after a restart.
    expect(await restarted(h).createSubAccount(sub(a, 'key-sub-0000a'))).toEqual(underA);
    expect(await restarted(h).createSubAccount(sub(b, 'key-sub-0000b'))).toEqual(underB);
    expect(h.fake.subAccountCount()).toBe(2);
    expect(h.fake.calls.some((c) => c.method === 'GET' && /^\/chapters\/ch\d+$/.test(c.path))).toBe(true);
  });

  it('a 429 quota answer is surfaced as a quota error, posts once, and is not retried or looped', async () => {
    const h = harness();
    const entityRef = await platformEntity(h);
    h.fake.subAccountQuota = 0;
    const err = await h.adapter.createSubAccount(sub(entityRef)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.stringMatching(/quota/i) });
    expect(subPosts(h)).toHaveLength(1);
    expect(h.fake.subAccountCount()).toBe(0);
    // Quota lifted: the same key now creates it.
    h.fake.subAccountQuota = undefined;
    await h.adapter.createSubAccount(sub(entityRef));
    expect(h.fake.subAccountCount()).toBe(1);
  });
});

describe('ledger failures (T-0735, TST-INS-006)', () => {
  const boom = () => new Error('db down postgres://secret@host/x');
  const flaky = (broken: 'get' | 'put') => {
    const inner = new InMemoryKeyLedger();
    const state = { armed: false };
    const ledger: KeyLedger = {
      get: async (k) => (state.armed && broken === 'get' ? Promise.reject(boom()) : inner.get(k)),
      put: async (k, v) => (state.armed && broken === 'put' ? Promise.reject(boom()) : inner.put(k, v)),
    };
    return { ledger, state };
  };

  it('a ledger that cannot be read or written is PROVIDER_UNAVAILABLE with fixed text, never a bare Error', async () => {
    for (const broken of ['get', 'put'] as const) {
      const { ledger, state } = flaky(broken);
      const h = harness({ ledger });
      state.armed = true;
      const e = await h.adapter.createEntity(NEW('key-ledger-0001')).then(() => undefined, (x: unknown) => x);
      expect(e, broken).toBeInstanceOf(InstitutionBankingError);
      expect(e, broken).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect((e as Error).message, broken).not.toMatch(/postgres|key-ledger-0001/);
    }
  });

  it('an entity made before the ledger write failed is not made again on the replay', async () => {
    const { ledger, state } = flaky('put');
    const h = harness({ ledger });
    state.armed = true;
    await expect(h.adapter.createEntity(NEW('key-ledger-0002'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    state.armed = false;
    await h.adapter.createEntity(NEW('key-ledger-0002'));
    expect([h.fake.count('organizations'), h.fake.count('chapters')]).toEqual([1, 1]);
  });
});

// T-1665: the accounts list of a chapter, observed on the sandbox 2026-12-17: `{ "data": { "data": [...], "meta": ... } }` with no top-level
// `meta`, the wallets of the chapter's contacts before its checking account, every one Open. `account` is the chapter's own account, so it is the
// checking one; before this card the nested list read as empty and `account` answered NOT_APPROVED for an approved chapter. Ids here are made up.
describe('the accounts list answers nested, wallets before checking (T-1665)', () => {
  const acct = (id: string | number, product: string, status: string, bal: string, accountNumber: string) => ({ id, name: product, status, accountNumber, routingNumber: '000000000', currency: 'USD', balance: bal, hold: '0', available: bal, product });
  const wallet1 = acct(1001, 'wallet', 'Open', '500', '9000000011');
  const wallet2 = acct(1002, 'wallet', 'Open', '700', '9000000022');
  const checking = acct('chk-0001', 'checking', 'Open', '123456', '0001234567');
  const nested = (items: unknown[], pageSize = 100) => (url: string): Response | undefined => {
    if (!/\/chapters\/[^/]+\/accounts\?/.test(url)) return undefined;
    const q = new URL(url).searchParams;
    const off = Number(q.get('pagination[offset]') ?? 0);
    const lim = Math.min(Number(q.get('pagination[limit]') ?? 10), pageSize);
    return json(200, { data: { data: items.slice(off, off + lim), meta: { pagination: { total: items.length, limit: lim, offset: off } } } });
  };
  const flat = (items: unknown[]) => (url: string): Response | undefined => (/\/chapters\/[^/]+\/accounts\?/.test(url) ? json(200, { data: items, meta: { pagination: { total: items.length } } }) : undefined);

  it('answers the checking account, not the first open one', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, nested([wallet1, wallet2, checking]));
    const a = await b.account(entityRef);
    expect(a.accountRef).toBe('chk-0001');
    expect(a.balance).toEqual(money(123_456n, 'USD'));
    expect(a.last4).toBe('4567');
  });

  it('finds the checking account on a later page, by the nested total', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, nested([wallet1, wallet2, checking], 2));
    expect((await b.account(entityRef)).accountRef).toBe('chk-0001');
  });

  it('a flat list with the wallets first answers the checking account too', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, flat([wallet1, wallet2, checking]));
    expect((await b.account(entityRef)).accountRef).toBe('chk-0001');
  });

  it('is NOT_APPROVED when no checking account is open: wallets alone, a closed or pending checking, an empty list', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    for (const items of [[wallet1, wallet2], [wallet1, { ...checking, status: 'Closed' }], [wallet1, { ...checking, status: 'Pending' }], []]) {
      await expect(restarted(h, nested(items)).account(entityRef)).rejects.toMatchObject({ code: 'NOT_APPROVED' });
      await expect(restarted(h, flat(items)).account(entityRef)).rejects.toMatchObject({ code: 'NOT_APPROVED' });
    }
  });

  it('the approval gate of a quote needs the checking account too', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    await expect(restarted(h, nested([wallet1, wallet2])).quoteAch({ entityRef, amount: money(10_000n, 'USD') })).rejects.toMatchObject({ code: 'NOT_APPROVED' });
  });
});

describe('a payment page whose answer was lost (T-2002)', () => {
  const dana = { name: 'Dana Ben David Levi', email: 'dana@example.com', mobile: '+12125550123' };
  async function lostPage(respond?: (path: string, method: string) => Response | undefined, rewrite?: (path: string, method: string, res: Response) => Promise<Response>) {
    const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
    let lose = false;
    const posts: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === 'POST') posts.push(path);
      const instead = respond?.(path, String(init?.method));
      if (instead) return instead;
      const res = await fake.fetch(input, init);
      if (lose && init?.method === 'POST' && path.endsWith('/intents')) throw new TypeError('fetch failed');
      return rewrite ? rewrite(path, String(init?.method), res) : res;
    };
    const adapter = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), payer: { ip: '203.0.113.9', consented: true } });
    const entityRef = fake.seedChapter();
    const { collectionRef } = await adapter.createCollection({ entityRef, title: 'Trip', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00001' });
    for (let n = 0; n < 3; n++) await adapter.createPaymentPage({ collectionRef, funder: { name: `Payer ${n}`, email: `p${n}@example.com`, mobile: `+1212555020${n}` }, idempotencyKey: `key-page-000${n}` });
    lose = true;
    await expect(adapter.createPaymentPage({ collectionRef, funder: dana, idempotencyKey: 'key-page-lost' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    lose = false;
    posts.length = 0;
    const find = (funder = dana) => adapter.findPaymentPage({ collectionRef, funder, idempotencyKey: 'key-page-lost', taken: [] });
    return { fake, adapter, collectionRef, find, posts };
  }

  it('is found across pages of the list by the name and the email, whatever their case, and nothing is posted', async () => {
    const h = await lostPage();
    const found = await h.find({ ...dana, email: 'Dana@Example.com' });
    expect(found.page?.paymentUrl).toMatch(/^https:/);
    expect(found.strays).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.fake.count('intents')).toBe(4);
    // A read binds nothing: the key is still free, and the page is a stray for another contact.
    expect((await h.find({ ...dana, name: 'Dana Levi' })).strays).toHaveLength(4);
  });

  it('is a stray for a funder whose name or email differs', async () => {
    const h = await lostPage();
    for (const other of [{ ...dana, name: 'Dana Levi' }, { ...dana, email: 'other@example.com' }]) {
      const found = await h.find(other);
      expect(found.page).toBeUndefined();
      expect(found.strays).toHaveLength(4);
    }
  });

  /** The list route answers as `change` rewrites the fake's answer, page by page (the first page is 0). */
  async function changedList(change: (body: { data: Record<string, unknown>[]; meta: { pagination: { total?: unknown } } }, page: number) => unknown) {
    let on = false;
    let page = 0;
    const h = await lostPage(undefined, async (path, method, res) => (on && method === 'GET' && path.endsWith('/intents') ? new Response(JSON.stringify(change((await res.json()) as never, page++)), { status: 200 }) : res));
    on = true;
    return h;
  }

  it.each([
    ['the first page has another shape', (b: object, n: number) => (n === 0 ? { data: {} } : b)],
    ['the first page has no data', (b: object, n: number) => (n === 0 ? {} : b)],
    ['the second page has another shape', (b: object, n: number) => (n === 1 ? { data: { id: 'x' } } : b)],
    ['the second page is empty', (b: { data: unknown[] }, n: number) => (n === 1 ? { ...b, data: [] } : b)],
    ['a page is given twice', (b: { data: unknown[]; meta: object }, n: number) => (n === 1 ? { ...b, data: b.data.slice(0, 1).concat(b.data.slice(0, 1)) } : b)],
    ['the total counts more than is listed', (b: { data: unknown[] }) => ({ ...b, meta: { pagination: { total: 9 } } })],
    ['there is no total', (b: { data: unknown[] }) => ({ ...b, meta: {} })],
    ['an item has no id', (b: { data: Record<string, unknown>[] }) => ({ ...b, data: b.data.map((i) => ({ ...i, id: undefined })) })],
    ['an item is not an object', (b: { data: unknown[] }) => ({ ...b, data: b.data.map(() => 'x') })],
  ])('a list that is not whole is incomplete, never "none": %s', async (_name, change) => {
    const h = await changedList(change as never);
    const found = await h.find({ ...dana, name: 'Someone Else', email: 'else@example.com' });
    expect(found.page).toBeUndefined();
    expect(found.incomplete).toBe(true);
    expect(h.posts).toEqual([]);
  });

  it('a whole list, flat or nested, is not incomplete; a list whose page address is not https gives no page', async () => {
    const nested = await changedList((b) => ({ data: { data: b.data, meta: b.meta } }));
    expect((await nested.find()).page?.paymentUrl).toMatch(/^https:/);
    const other = await nested.find({ ...dana, email: 'other@example.com' });
    expect([other.strays.length, other.incomplete]).toEqual([4, undefined]);
    const bad = await (await changedList((b) => ({ ...b, data: b.data.map((i) => ({ ...i, paymentUrl: 'http://pay.example/x' })) }))).find();
    expect(bad.page).toBeUndefined();
    expect(bad.strays).toHaveLength(4);
  });

  it('a 409 on a collection or an intent create is PROVIDER_UNAVAILABLE; a key reused with another contact stays IDEMPOTENCY_CONFLICT', async () => {
    let on = false;
    const h = await lostPage((_path, method) => (on && method === 'POST' ? new Response(JSON.stringify({ message: 'Conflict' }), { status: 409 }) : undefined));
    on = true;
    await expect(h.adapter.createPaymentPage({ collectionRef: h.collectionRef, funder: dana, idempotencyKey: 'key-page-0009' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(h.adapter.createCollection({ entityRef: h.collectionRef.split(':')[0]!, title: 'Other', amount: money(45_000n, 'USD'), idempotencyKey: 'key-col-00009' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(h.adapter.createPaymentPage({ collectionRef: h.collectionRef, funder: dana, idempotencyKey: 'key-page-0001' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});

// TST-INS-023 (T-2171): a 409 is read by its reason.
describe('a 409 from Crowded is read by its reason (T-2171, TST-INS-023)', () => {
  /** Each call that reaches the adapter's general reading of a failure, answered 409 with this body. */
  async function answers(body: Record<string, unknown>) {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, (url, init) => (init?.method === 'POST' && (url.endsWith('/applications/form') || url.endsWith('/quotes/ach') || url.endsWith('/organizations')) ? json(409, body) : undefined));
    return [
      () => b.startApplication({ entityRef, applicantIp: '198.51.100.4' }),
      () => b.quoteAch({ entityRef, amount: money(10_000n, 'USD') }),
      () => b.createEntity({ ...NEW('key-entity-2171'), institutionId: '0190a0a0-0000-7000-8000-000000002171' }),
    ];
  }

  it.each([
    ['the code', { code: 'DUPLICATE_REQUEST', message: 'dup' }],
    ['the marker the live sandbox sends in the message', { type: 'ConflictException', message: 'DUPLICATE_REQUEST: A payment with this idempotency key is already being processed' }],
    ['the marker alone', { type: 'ConflictException', message: 'DUPLICATE_REQUEST: already being processed' }],
    ['the message', { message: 'Idempotency key reused' }],
  ])('one that names our key, by %s, is a conflict of the key', async (_form, body) => {
    for (const call of await answers(body)) await expect(call()).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it.each([
    ['a resource conflict', { type: 'ResourceConflictError', statusCode: 409, message: 'An application form is already in progress' }],
    ['a state code', { code: 'APPLICATION_EXIST', message: 'Conflict' }],
    ['a bare message', { message: 'Conflict' }],
    ['no body', {}],
  ])('any other is a refusal of the bank, never another request with the same key: %s', async (_form, body) => {
    for (const call of await answers(body)) await expect(call()).rejects.toMatchObject({ code: 'REJECTED' });
  });
});

describe('only a conflict is read for the key it names (T-2171, TST-INS-023)', () => {
  it('a 400 whose message names the key stays a validation failure', async () => {
    const h = harness();
    const entityRef = await approvedEntity(h);
    const b = restarted(h, (url, init) => (init?.method === 'POST' && url.endsWith('/quotes/ach') ? json(400, { type: 'ValidationError', message: 'Idempotency key must be a valid UUID v4' }) : undefined));
    await expect(b.quoteAch({ entityRef, amount: money(10_000n, 'USD') })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('the search before a create is bounded (T-2236, TST-INS-022)', () => {
  const ID = '0190a0a0-0000-7000-8000-00000000000a';
  const INPUT = { holder: 'institution' as const, institutionId: ID, legalName: 'American Friends of Yeshiva Or', ein: '12-3456789', idempotencyKey: 'key-entity-000A' };
  // The fake answers two items a page, so ten pages hold twenty.
  const ALLOWED = 20;
  const raw = (fake: FakeCrowded) => new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
  const made = async (fake: FakeCrowded, path: string, body: unknown) => String(((await raw(fake).post(path, body)).data as { id: string }).id);
  /** Objects a search on the id lists and that are not ours: the id is in the name, the closing tag is not. */
  const fill = async (fake: FakeCrowded, path: string, n: number, body: Record<string, unknown>, name: (i: number) => string) => {
    for (let i = 0; i < n; i++) await made(fake, path, { ...body, name: name(i) });
  };
  const posts = (fake: FakeCrowded, since: number) => fake.calls.slice(since).filter((c) => c.method === 'POST').map((c) => c.path);
  const unavailable = async (h: ReturnType<typeof harness>, call: () => Promise<unknown>) => {
    const since = h.fake.calls.length;
    await expect(call()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(posts(h.fake, since)).toEqual([]);
  };

  it('a match on the last allowed page of organizations and of chapters is found', async () => {
    const h = harness();
    await fill(h.fake, '/organizations', ALLOWED - 1, {}, (i) => `[${ID}] copy ${i}`);
    const organizationId = await made(h.fake, '/organizations', { name: `Old Name [${ID}]` });
    const chapter = { organizationId, businessVertical: 'EducationalServices' };
    await fill(h.fake, '/chapters', ALLOWED - 1, chapter, (i) => `[${ID}] copy ${i}`);
    const chapterId = await made(h.fake, '/chapters', { ...chapter, name: `Old Name [${ID}]` });
    const since = h.fake.calls.length;
    expect(await h.adapter.createEntity(INPUT)).toEqual({ entityRef: chapterId });
    expect(posts(h.fake, since)).toEqual([]);
  });

  it('organizations listed past the page limit answer PROVIDER_UNAVAILABLE and nothing is created', async () => {
    const h = harness();
    await fill(h.fake, '/organizations', ALLOWED + 1, {}, (i) => `[${ID}] copy ${i}`);
    await unavailable(h, () => h.adapter.createEntity(INPUT));
  });

  it('chapters listed past the page limit answer PROVIDER_UNAVAILABLE and no chapter is created', async () => {
    const h = harness();
    const organizationId = await made(h.fake, '/organizations', { name: `Old Name [${ID}]` });
    await fill(h.fake, '/chapters', ALLOWED + 1, { organizationId, businessVertical: 'EducationalServices' }, (i) => `[${ID}] copy ${i}`);
    await unavailable(h, () => h.adapter.createEntity(INPUT));
  });

  const platform = async (h: ReturnType<typeof harness>) => {
    const { entityRef } = await h.adapter.createEntity({ holder: 'platform', institutionId: 'platform-setup-0001', legalName: 'Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'key-entity-000P' });
    h.fake.decide(entityRef);
    return entityRef;
  };
  const sub = (entityRef: string) => ({ entityRef, institutionId: ID, idempotencyKey: 'key-sub-00001' });
  const subFillers = async (h: ReturnType<typeof harness>, n: number) => {
    const organizationId = await made(h.fake, '/organizations', { name: 'Fillers' });
    await fill(h.fake, '/chapters', n, { organizationId, businessVertical: 'EducationalServices' }, (i) => `Institution ${ID} (${i})`);
  };

  it('a sub-account on the last allowed page is found; one page further the create answers PROVIDER_UNAVAILABLE with no sub-account made', async () => {
    const h = harness();
    const entityRef = await platform(h);
    await subFillers(h, ALLOWED - 1);
    const existing = await made(h.fake, `/chapters/${entityRef}/subaccounts`, { name: `Institution ${ID}`, email: 'ops@zuz.example', idempotencyKey: '7d2f9a4e-1c3b-4e5a-9f10-2a3b4c5d6e7f' });
    const since = h.fake.calls.length;
    expect((await h.adapter.createSubAccount(sub(entityRef))).subAccountRef).toBe(existing);
    expect(posts(h.fake, since)).toEqual([]);

    const past = harness();
    const parent = await platform(past);
    await subFillers(past, ALLOWED + 1);
    await unavailable(past, () => past.adapter.createSubAccount(sub(parent)));
  });

  it.each([
    ['the entity', async (h: ReturnType<typeof harness>) => {
      await fill(h.fake, '/organizations', 8, {}, (i) => `[${ID}] copy ${i}`);
      return (a: CrowdedInstitutionBankingAdapter) => a.createEntity(INPUT);
    }],
    ['the sub-account', async (h: ReturnType<typeof harness>) => {
      const entityRef = await platform(h);
      await subFillers(h, 8);
      return (a: CrowdedInstitutionBankingAdapter) => a.createSubAccount(sub(entityRef));
    }],
  ])('a search for %s that runs past its time answers PROVIDER_UNAVAILABLE and nothing is created', async (_what, setUp) => {
    const h = harness();
    const call = await setUp(h);
    let clock = 0;
    const spy = vi.spyOn(globalThis.performance, 'now').mockImplementation(() => clock);
    // Each search page takes 7 seconds: well under the page limit, past the time one.
    const slow: typeof globalThis.fetch = async (input, init) => {
      const res = await h.fake.fetch(input, init);
      if (String(input).includes('search=')) clock += 7_000;
      return res;
    };
    const adapter = new CrowdedInstitutionBankingAdapter({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: slow }), ledger: new InMemoryKeyLedger(), subAccountEmail: 'ops@zuz.example' });
    const since = h.fake.calls.length;
    await unavailable(h, () => call(adapter));
    expect(h.fake.calls.slice(since).filter((c) => c.query['search'] !== undefined)).toHaveLength(3);
    spy.mockRestore();
  });
});
