// T-1682 (REQ-LED-003): the owner-run row-to-payment probe, without a network. The pure helpers decide what may be PRINTED: names, booleans and counts, never a
// value (an id, an amount, an email, listed text); the run is driven against FakeCrowded (not changed by this card) behind two wrappers that stand in for the
// two sandbox routes the fake does not have (the saved-recipient list and the payment simulate). All people and ids are made up (example.test, fake ids).
import { describe, expect, it } from 'vitest';
import { FundingAccountError, InstitutionBankingError } from '@zuz/ports';
import { SANDBOX_BASE_URL, CrowdedApiError, CrowdedClient, CrowdedTransportError } from './client.ts';
import type { WireCents } from './book.ts';
import { FakeCrowded } from './fake-crowded.ts';
import {
  classifyAchRows,
  createBudget,
  describeRow,
  equalFieldNames,
  keyNames,
  list,
  pairedFieldNames,
  pollSchedule,
  ProbeStop,
  recordingFetch,
  rowView,
  runRowLinkProbe,
  safeFailure,
  safeMessage,
  type RowView,
} from './row-link-probe.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
type Fetch = typeof globalThis.fetch;

const row = (over: Partial<RowView> = {}): RowView => ({ key: 'r1|a1', id: 'r1', accountId: 'a1', type: 'bookTransaction', direction: 'Debit', keys: ['id', 'type'], title: '', summary: '', second: 1, ...over });

describe('equalFieldNames: the NAMES of the payment fields equal to a row id, never a value', () => {
  const ID = 'row-7788-secret-id';
  it('names a top-level field, an object field, an array element and an array element field; ignores every other value', () => {
    const payment = { id: ID, status: 'sent', size: 100, accounts: { sourceAccountId: 'acct-1', destinationAccountId: ID }, transactions: [ID, 'other'], items: [{ txId: ID, note: 'x' }], deep: { a: { b: ID } }, flag: true, nothing: null };
    expect(equalFieldNames(payment, ID).sort()).toEqual(['accounts.destinationAccountId', 'id', 'items[].txId', 'transactions[]']);
  });

  it('K1 compares a number with the same text, and an id of one kind with nothing of another', () => {
    expect(equalFieldNames({ id: 25000001, other: '25000002' }, '25000001')).toEqual(['id']);
    expect(equalFieldNames({ id: '25000001' }, 25000001)).toEqual(['id']);
    expect(equalFieldNames({ id: 'a' }, 'b')).toEqual([]);
  });

  it('K2 an empty or missing row id matches nothing, even an empty field', () => {
    expect(equalFieldNames({ id: '', x: '' }, '')).toEqual([]);
    expect(equalFieldNames({ id: '' }, undefined)).toEqual([]);
    expect(equalFieldNames({ id: 'x' }, null)).toEqual([]);
    expect(equalFieldNames({ id: true }, 'true')).toEqual([]);
  });

  it('K3 a payment that is not an object has no fields', () => {
    expect(equalFieldNames('x', 'x')).toEqual([]);
    expect(equalFieldNames(null, 'x')).toEqual([]);
    expect(equalFieldNames([ID], ID)).toEqual([]);
  });

  it('K4 never returns the value (the secret id is in no returned name), and a key that is itself data prints as `other`', () => {
    const names = equalFieldNames({ [ID]: ID, id: ID, '12345678': ID }, ID);
    expect(names.join(',')).not.toContain(ID);
    expect(names.sort()).toEqual(['id', 'other']);
  });

  it('pairs: the accountId-scoped forms of a row id (`id-account`, `account:id`, `id_account`) are found by name', () => {
    expect(pairedFieldNames({ ref: 'r1-a1', other: 'r1' }, { id: 'r1', accountId: 'a1' })).toEqual(['ref']);
    expect(pairedFieldNames({ ref: 'a1:r1' }, { id: 'r1', accountId: 'a1' })).toEqual(['ref']);
    expect(pairedFieldNames({ x: { ref: 'r1_a1' } }, { id: 'r1', accountId: 'a1' })).toEqual(['x.ref']);
    expect(pairedFieldNames({ ref: 'r1-a1' }, { id: 'r1' })).toEqual([]);
    expect(pairedFieldNames({ ref: '-' }, { id: '', accountId: '' })).toEqual([]);
  });
});

describe('keyNames and the row printer never emit a value', () => {
  it('lists the top-level keys and one level down, as names', () => {
    expect(keyNames({ id: 'SECRET-VALUE-1', accounts: { sourceAccountId: 'SECRET-VALUE-2' }, transactions: [{ txId: 'SECRET-VALUE-3' }], tags: ['SECRET-VALUE-4'], deep: { a: { b: 1 } } })).toEqual([
      'id', 'accounts', 'accounts.sourceAccountId', 'transactions', 'transactions[].txId', 'tags', 'deep', 'deep.a',
    ]);
    expect(keyNames('SECRET')).toEqual([]);
    expect(keyNames(null)).toEqual([]);
  });

  it('K5 a printed key, row line and list contain no value of the input', () => {
    const raw = { id: 'SECRET-ROW-ID', accountId: 'SECRET-ACCOUNT', type: 'feeTransaction', direction: 'Debit', amount: 249n, title: 'SECRET title text', summary: 'originatedACH fee SECRET summary', createdAt: '2026-12-18T00:00:00Z', transactionTags: [] };
    const view = rowView(raw, 3)!;
    const printed = `${describeRow(view)} ${list(keyNames(raw))} ${list(equalFieldNames({ id: 'SECRET-ROW-ID' }, view.id))}`;
    for (const secret of ['SECRET-ROW-ID', 'SECRET-ACCOUNT', 'SECRET title', 'SECRET summary', '2026-12-18', '249']) expect(printed).not.toContain(secret);
    expect(printed).toContain('type=feeTransaction direction=Debit');
    expect(printed).toContain('summaryHasFee=true firstSeenAtSecond=3');
    expect(printed).toContain('keys=[id,accountId,type,direction,amount,title,summary,createdAt,transactionTags]');
  });

  it('a type or direction that is not a plain word prints as `other`', () => {
    const v = rowView({ id: '1', type: 'SECRET type!', direction: 'a b' }, 1)!;
    expect([v.type, v.direction]).toEqual(['other', 'other']);
    expect(rowView('not a row', 1)).toBeUndefined();
  });
});

describe('safeMessage: the cancel message as it may be printed', () => {
  it('masks emails, uuids, long hex and digit runs, keeps ASCII and cuts to 120', () => {
    const m = safeMessage('Cannot cancel 123456789 for dovid@example.test (3f2c9d1e-1111-4222-8333-444455556666), ref deadbeefcafe01 now');
    expect(m).toBe('Cannot cancel <n> for <email> (<id>), ref <id> now');
    expect(safeMessage('g'.repeat(300))).toHaveLength(120);
    expect(safeMessage(`line one\nline\ttwo \u00e9`)).toBe('line one line two ?');
    expect(safeMessage(undefined)).toBe('');
    expect(safeMessage({ message: 'x' })).toBe('');
  });

  it('K6 the cut comes after the masking (an id is never half printed), and a short number stays', () => {
    // 118 characters, then a 10-digit number: cut first, the cut would leave one digit (too short to mask) in the output.
    const cut = safeMessage(`${'x'.repeat(118)} 1234567890`);
    expect(cut).toBe(`${'x'.repeat(118)} <`);
    expect(cut).not.toMatch(/\d/);
    expect(safeMessage('Only 3 allowed')).toBe('Only 3 allowed');
  });
});

describe('classification, schedule and budget', () => {
  it('classifies the fee row by type or by `fee` in its text, and the debit as the first other Debit', () => {
    const debit = row({ key: 'd|a', type: 'bookTransaction' });
    const byType = row({ key: 'f|a', type: 'feeTransaction' });
    const byText = row({ key: 'g|a', type: 'bookTransaction', summary: 'originatedACH fee' });
    expect(classifyAchRows([debit, byType])).toEqual({ debit, fee: byType });
    expect(classifyAchRows([byText, debit])).toEqual({ debit, fee: byText });
    expect(classifyAchRows([debit])).toEqual({ debit, fee: undefined });
    expect(classifyAchRows([])).toEqual({ debit: undefined, fee: undefined });
    const credit = row({ key: 'c|a', direction: 'Credit' });
    expect(classifyAchRows([credit, debit]).debit).toBe(debit);
    expect(classifyAchRows([credit]).debit).toBe(credit);
  });

  it('polls every second for 10 seconds, then every 5, up to the limit', () => {
    expect(pollSchedule(90)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90]);
    expect(pollSchedule(10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(pollSchedule(3)).toEqual([1, 2, 3]);
  });

  it('K7 the budget allows one book move and two ACHes, and refuses a third ACH and a second book move before they are sent', () => {
    const b = createBudget();
    b.take('bookMoves');
    expect(() => b.take('bookMoves')).toThrow(ProbeStop);
    b.take('achs');
    b.take('achs');
    expect(() => b.take('achs')).toThrow(/at most 2 ACHes/);
    expect(b.used()).toEqual({ bookMoves: 1, achs: 2 });
  });
});

describe('recordingFetch keeps the latest failed answer as names and a message, and returns the answer untouched', () => {
  const answer = (status: number, body: unknown): Fetch => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  it('records the status, the key names and the message of a failure', async () => {
    const r = recordingFetch(answer(400, { type: 'BadRequest', message: 'Too late', code: 'CANNOT_CANCEL', requestId: 'SECRET-REQ' }));
    const res = await r.fetch('https://x.invalid/a', { method: 'POST' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'CANNOT_CANCEL' });
    expect(r.last()).toEqual({ status: 400, keys: ['type', 'message', 'code', 'requestId'], message: 'Too late' });
    r.clear();
    expect(r.last()).toBeUndefined();
  });
  it('reads a nested error message, and a body that is not JSON records only the status', async () => {
    const nested = recordingFetch(answer(400, { error: { message: 'Nested text' } }));
    await nested.fetch('https://x.invalid/a');
    expect(nested.last()).toEqual({ status: 400, keys: ['error', 'error.message'], message: 'Nested text' });
    const text = recordingFetch(answer(502, '<html>bad gateway</html>'));
    await text.fetch('https://x.invalid/a');
    expect(text.last()).toEqual({ status: 502, keys: [], message: '' });
  });
  it('records nothing for a success', async () => {
    const ok = recordingFetch(answer(200, { data: {} }));
    await ok.fetch('https://x.invalid/a');
    expect(ok.last()).toBeUndefined();
  });
});

describe('safeFailure: a failed step names the error and its code, never a message, a body or a value (T-1685)', () => {
  const EMAIL = 'dovid.levi@example.test';
  const UUID = '0197a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  const withCode = (name: string, code: unknown, message = `failed for ${EMAIL} ${UUID}`): Error => Object.assign(new Error(message), { name, code });
  const api = (status: number, body: Record<string, unknown> = {}): CrowdedApiError => new CrowdedApiError(status, { message: `Crowded says ${EMAIL} ${UUID} token=abc123`, requestId: UUID, ...body });
  const caused = (cause: unknown, over: Partial<Record<'name' | 'code', unknown>> = {}): Error => Object.assign(new Error(`outer ${EMAIL} ${UUID}`, { cause }), { name: 'FundingAccountError', code: 'PROVIDER_UNAVAILABLE', ...over });

  it('K24 a FundingAccountError prints its name and each of its codes (the incident of 2026-12-18 printed only the name)', () => {
    for (const code of ['VALIDATION_FAILED', 'DUPLICATE_MOBILE', 'UNKNOWN_ACCOUNT', 'IDEMPOTENCY_CONFLICT', 'PARTY_CONFLICT', 'PROVIDER_UNAVAILABLE'] as const) {
      expect(safeFailure(new FundingAccountError(code, `the message holds ${EMAIL}`))).toBe(`FundingAccountError ${code}`);
    }
  });

  it('K25 a code that is not 1 to 40 capitals and underscores prints the name only: lowercase, mixed, too long, empty, a trailing newline, an email, or not a string', () => {
    const bad: unknown[] = ['provider_unavailable', 'Provider_Unavailable', 'A'.repeat(41), '', 'PROVIDER_UNAVAILABLE\n', 'PROVIDER UNAVAILABLE', 'E2', EMAIL, UUID, 503, true, null, undefined, { code: 'PROVIDER_UNAVAILABLE' }, ['PROVIDER_UNAVAILABLE']];
    for (const code of bad) expect(safeFailure(withCode('FundingAccountError', code))).toBe('FundingAccountError');
    expect(safeFailure(withCode('SomeError', 'A'.repeat(40)))).toBe(`SomeError ${'A'.repeat(40)}`);
    expect(safeFailure(withCode('SomeError', 'X'))).toBe('SomeError X');
  });

  it('K26 the message, a body, an id, an email and a token of an error never leak, and a name that is not a plain identifier prints as `other`', () => {
    const outputs = [
      safeFailure(withCode('FundingAccountError', 'PROVIDER_UNAVAILABLE')),
      safeFailure(withCode('FundingAccountError', 'lower', `${EMAIL} ${UUID} Bearer abc.def.ghi`)),
      safeFailure(new Error(`${EMAIL} ${UUID}`)),
      safeFailure(caused(api(503))),
      safeFailure(api(502, { code: 'BAD_GATEWAY' })),
      safeFailure(new InstitutionBankingError('PROVIDER_UNAVAILABLE', `${EMAIL} ${UUID}`)),
      safeFailure(withCode(EMAIL, 'PROVIDER_UNAVAILABLE')),
      safeFailure(withCode(`Error ${UUID}\nBearer abc`, 'PROVIDER_UNAVAILABLE')),
    ];
    for (const out of outputs) for (const secret of [EMAIL, UUID, 'example.test', 'abc123', 'abc.def', 'Bearer', 'token', 'Crowded says', 'failed for', 'outer']) expect(out).not.toContain(secret);
    expect(outputs[6]).toBe('other PROVIDER_UNAVAILABLE');
    expect(outputs[7]).toBe('other PROVIDER_UNAVAILABLE');
    expect(outputs.every((o) => /^[A-Za-z0-9_ ]+$/.test(o))).toBe(true);
  });

  it('K27 a cause chain that holds a CrowdedApiError adds its HTTP status, and its code only when that is a capitals-and-underscores word', () => {
    expect(safeFailure(caused(api(503)))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 503');
    expect(safeFailure(caused(api(429, { code: 'RATE_LIMITED' })))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 429 RATE_LIMITED');
    expect(safeFailure(caused(api(500, { code: 'rate limited ' + EMAIL })))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 500');
    expect(safeFailure(caused(api(500, { errorCode: 'UPSTREAM_DOWN' })))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 500 UPSTREAM_DOWN');
    // The error's own code is not needed: a plain Error with such a cause says so too.
    expect(safeFailure(new Error('x', { cause: api(503) }))).toBe('Error HTTP 503');
    expect(safeFailure(caused(api(503), { code: 'bad' }))).toBe('FundingAccountError HTTP 503');
  });

  it('K28 the cause chain is walked a few levels, once: the first CrowdedApiError found is the one named; a cycle, a non-Error cause, a throwing getter and a chain that never ends are safe', () => {
    // Two levels down.
    expect(safeFailure(caused(new Error('mid', { cause: api(503) })))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 503');
    // The nearest CrowdedApiError wins: a 502 that wraps a 503 is named 502 (a walk that kept going to the deepest match would say 503).
    expect(safeFailure(caused(Object.assign(api(502), { cause: api(503) })))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 502');
    expect(safeFailure(caused(Object.assign(new Error('mid'), { cause: api(502) }) as Error))).toBe('FundingAccountError PROVIDER_UNAVAILABLE HTTP 502');
    // A cycle ends.
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.assign(a, { cause: b });
    expect(safeFailure(a)).toBe('Error');
    // A cause that is not an Error (a string, an object that looks like one, null) adds nothing and prints nothing of itself.
    for (const cause of [`HTTP 503 ${EMAIL}`, { status: 503, name: 'CrowdedApiError' }, null, 503]) expect(safeFailure(caused(cause))).toBe('FundingAccountError PROVIDER_UNAVAILABLE');
    // A getter that throws cannot break the failure line.
    const hostile = Object.defineProperty(new Error('h'), 'cause', { get: () => { throw new Error('boom'); } });
    expect(safeFailure(hostile)).toBe('Error');
    const hostileCode = Object.defineProperty(new Error('h'), 'code', { get: () => { throw new Error('boom'); } });
    expect(safeFailure(hostileCode)).toBe('Error');
    // The same for a `name` that throws (the fallback is `Error`, the code and the cause are still read), and for a CrowdedApiError in the chain whose `code` or `status` throws (the name alone prints).
    const hostileName = Object.defineProperty(withCode('X', 'PROVIDER_UNAVAILABLE'), 'name', { get: () => { throw new Error('boom'); } });
    expect(safeFailure(hostileName)).toBe('Error PROVIDER_UNAVAILABLE');
    expect(safeFailure(Object.defineProperty(new Error('h', { cause: api(503) }), 'name', { get: () => { throw new Error('boom'); } }))).toBe('Error HTTP 503');
    for (const prop of ['code', 'status']) {
      const hostileCause = Object.defineProperty(api(503), prop, { get: () => { throw new Error('boom'); } });
      expect(safeFailure(caused(hostileCause))).toBe('FundingAccountError PROVIDER_UNAVAILABLE');
    }
    // A chain deeper than the limit (5 causes) is not followed to its end.
    const chain = (depth: number): Error => (depth === 0 ? api(503) : new Error(`level ${depth}`, { cause: chain(depth - 1) }));
    expect(safeFailure(chain(5))).toBe('Error HTTP 503');
    expect(safeFailure(chain(6))).toBe('Error');
    expect(safeFailure(chain(40))).toBe('Error');
  });

  it('K29 every output the other users of safeFailure print is unchanged (the T-1651 ACH block, the cancel and the steps)', () => {
    expect(safeFailure(new ProbeStop('no usable recipient; nothing was sent'))).toBe('no usable recipient; nothing was sent');
    expect(safeFailure(api(500))).toBe('HTTP 500');
    expect(safeFailure(api(400, { code: 'CANNOT_CANCEL' }))).toBe('HTTP 400 CANNOT_CANCEL');
    expect(safeFailure(api(400, { code: 'cannot cancel' }))).toBe('HTTP 400');
    expect(safeFailure(api(409, { errorCode: 'DUPLICATE_REQUEST' }))).toBe('HTTP 409 DUPLICATE_REQUEST');
    // An InstitutionBankingError prints its code alone (as before), whatever its cause holds.
    expect(safeFailure(new InstitutionBankingError('NOT_CANCELLABLE', `m ${EMAIL}`))).toBe('NOT_CANCELLABLE');
    expect(safeFailure(Object.assign(new InstitutionBankingError('PROVIDER_UNAVAILABLE', 'm'), { cause: api(503) }))).toBe('PROVIDER_UNAVAILABLE');
    // Errors without a code print their name, as before.
    expect(safeFailure(new Error('x'))).toBe('Error');
    expect(safeFailure(new TypeError('x'))).toBe('TypeError');
    expect(safeFailure(new CrowdedTransportError(`connect failed for ${EMAIL}`))).toBe('CrowdedTransportError');
    // Not an Error at all.
    expect(safeFailure('boom')).toBe('error');
    expect(safeFailure({ code: 'PROVIDER_UNAVAILABLE' })).toBe('error');
    expect(safeFailure(undefined)).toBe('error');
  });
});

// ---- the whole run against the fake ---------------------------------------------------------------------------------------------------------------

interface Call {
  method: string;
  path: string;
  body?: unknown;
}
type Tap = (call: Call) => Response | undefined;

function world(opts: { tap?: Tap; recipients?: string[]; pageSize?: number; hideFee?: (secondsWaited: number) => boolean; shape?: (ctx: { simulated: string[] }, rows: Record<string, unknown>[]) => Record<string, unknown>[] } = {}) {
  const fake = new FakeCrowded({ token: TOKEN, pageSize: opts.pageSize ?? 3, now: () => new Date() });
  let waited = 0;
  const simulated: string[] = [];
  const chapterId = fake.seedChapter();
  fake.fund(chapterId, 100_000n);
  const calls: Call[] = [];
  const json = (data: unknown, status = 200): Response => new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
  const fetch: Fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^.*\/api\/v1/, '');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { data?: unknown }).data : undefined;
    const call: Call = { method, path, ...(body !== undefined ? { body } : {}) };
    calls.push(call);
    const early = opts.tap?.(call);
    if (early) return early;
    // The two sandbox routes the fake does not have: the saved recipients and the payment simulate (a made-up answer; nothing is driven).
    if (method === 'GET' && path === `/chapters/${chapterId}/counterparties`) return json((opts.recipients ?? ['cp_probe_0001']).map((id) => ({ id, type: 'recipient' })));
    if (method === 'POST' && /^\/sandbox\/payments\/[^/]+\/simulate$/.test(path)) simulated.push((body as { status: string }).status);
    if (method === 'POST' && /^\/sandbox\/payments\/[^/]+\/simulate$/.test(path)) return json({ id: path.split('/')[3], method: 'ach', status: (body as { status: string }).status });
    const res = await fake.fetch(input, init);
    // A feed that does not list the fee row yet (a test of the watch): the rows of type `feeTransaction` are cut from the answer.
    if (method === 'GET' && /\/transactions$/.test(path) && (opts.hideFee?.(waited) || opts.shape)) {
      const answer = (await res.json()) as { data: Record<string, unknown>[] };
      const rows = opts.hideFee?.(waited) ? answer.data.filter((t) => t['type'] !== 'feeTransaction') : answer.data;
      return json(opts.shape ? opts.shape({ simulated }, rows) : rows);
    }
    return res;
  };
  const run = (over: Partial<Parameters<typeof runRowLinkProbe>[0]> = {}) =>
    runRowLinkProbe({ baseUrl: SANDBOX_BASE_URL, token: TOKEN, chapterId, fetch, sleep: async (ms) => void (waited += ms / 1000), unique: '1766000000000042', guard: { ran: false }, ...over });
  const posts = (re: RegExp): Call[] => calls.filter((c) => c.method === 'POST' && re.test(c.path));
  /** Every id, account id, title and summary the fake lists, and every payment id: the values the output must never contain. */
  const values = async (): Promise<string[]> => {
    const client = new CrowdedClient({ baseUrl: SANDBOX_BASE_URL, token: TOKEN, fetch: fake.fetch });
    const out = new Set<string>();
    for await (const t of client.list(`/chapters/${chapterId}/transactions`)) for (const k of ['id', 'accountId', 'title', 'summary']) if (typeof (t as Record<string, unknown>)[k] === 'string' || typeof (t as Record<string, unknown>)[k] === 'number') out.add(String((t as Record<string, unknown>)[k]));
    return [...out].filter((v) => v.length >= 5);
  };
  return { fake, chapterId, calls, run, posts, values, fetch, waited: () => waited };
}

describe('runRowLinkProbe against the fake', () => {
  it('K8 sends one 1-cent book move and two $1 ACHes, simulates and reads only ACH 1, cancels only ACH 2, and prints the facts', async () => {
    const w = world();
    const r = await w.run();
    const out = r.lines.join('\n');
    expect(r.failedSteps).toEqual([]);
    expect(r.sent).toEqual({ bookMoves: 1, achs: 2 });
    expect(r.attempted).toEqual({ bookMoves: 1, achs: 2 });
    // The money: exactly three payment creates (1 book, 2 ACH), at most 1 cent and 100 cents each.
    const creates = w.posts(new RegExp(`^/chapters/${w.chapterId}/payments$`));
    expect(creates).toHaveLength(3);
    const amounts = creates.map((c) => ((c.body as { payments: { amount: WireCents }[] }).payments[0]!.amount));
    expect(amounts).toEqual([1, 100, 100]);
    expect(creates.map((c) => (c.body as { type: string }).type)).toEqual(['book', 'achCounterparty', 'achCounterparty']);
    // Simulate: only ACH 1, sent then returned. Cancel: once, on ACH 2.
    const sims = w.posts(/\/simulate$/);
    expect(sims.map((c) => (c.body as { status: string }).status)).toEqual(['sent', 'returned']);
    expect(new Set(sims.map((c) => c.path)).size).toBe(1);
    const cancels = w.posts(/\/cancel$/);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.path).not.toBe(sims[0]!.path.replace('/sandbox/payments/', `/chapters/${w.chapterId}/payments/`).replace('/simulate', '/cancel'));
    // The facts.
    expect(out).toContain('crowded row link probe:');
    expect(out).toContain('book move: status=booked paymentIdAnswered=true');
    expect(out).toMatch(/book move rows: chapter feed rows=2 sharedId=true reference in summary=true checking feed rows=1 wallet feed rows=1 feed read failures=0/);
    expect(out).toMatch(/book move payment: keys=\[id,method,status,amount,description,accounts,accounts\.sourceAccountId,accounts\.destinationAccountId,/);
    expect(out).toMatch(/book move chapter feed row 1: rowIdEqualsPaymentField=\[id\] rowIdAccountPairEqualsPaymentField=\[\]/);
    expect(out).toContain('ach 1: originated status=pending');
    expect(out).toMatch(/ach 1 chapter feed: new rows=2 feeRowAppearedAfterSeconds=1/);
    expect(out).toMatch(/ach 1 checking feed: new rows=2 feeRowAppearedAfterSeconds=1/);
    expect(out).toMatch(/ach 1 chapter feed fee row: type=feeTransaction direction=Debit keys=\[[^\]]+\] summaryHasFee=true firstSeenAtSecond=1/);
    expect(out).toMatch(/ach 1 chapter feed debit row: type=achTransaction direction=Debit .* titleHasAddenda=false summaryHasAddenda=false titleHasDescription=false summaryHasDescription=false/);
    expect(out).toMatch(/simulate sent: HTTP 200 keys=\[id,method,status\] status=sent/);
    expect(out).toMatch(/simulate returned: HTTP 200 .* status=returned/);
    expect(out).toMatch(/ach 2 cancel: HTTP 200 status=canceled keys=\[/);
    expect(out).toContain('sent: bookMoves sent=1 attempted=1 (1 cent each) achs sent=2 attempted=2 ($1 each)');
    expect(out).toContain('ach 1: feeds read until second 1; feed read failures=0');
  });

  it('K9 prints no value: none of the ids, account ids, titles, summaries, the token, the unique part or the recipient id is in the output', async () => {
    const w = world();
    const r = await w.run();
    const out = r.lines.join('\n');
    const forbidden = [...(await w.values()), TOKEN, '1766000000000042', 'cp_probe_0001', 'row-link-', 'example.com'];
    expect(forbidden.length).toBeGreaterThan(8);
    for (const v of forbidden) expect(out, `the output holds a value: ${v.length} characters`).not.toContain(v);
  });

  it('K10 a refused cancel is a printed fact: status, error key names and the message masked and cut to 120; and it is not a failed step', async () => {
    const w = world({
      tap: (c) =>
        /\/cancel$/.test(c.path) ? new Response(JSON.stringify({ message: `Payment 987654321 for dovid@example.test cannot be cancelled ${'because '.repeat(30)}`, code: 'CANNOT_CANCEL', type: 'BadRequestException' }), { status: 400 }) : undefined,
    });
    const r = await w.run();
    const line = r.lines.find((l) => l.startsWith('ach 2 cancel:'))!;
    expect(line).toMatch(/^ach 2 cancel: refused HTTP 400 CANNOT_CANCEL errorKeys=\[message,code,type\] message="Payment <n> for <email> cannot be cancelled because because/);
    expect(line.match(/message="(.*)"$/)![1]!.length).toBeLessThanOrEqual(120);
    expect(line).not.toContain('987654321');
    expect(line).not.toContain('dovid');
    expect(r.failedSteps).toEqual([]);
  });

  it('K11 a second run in the same process sends nothing (the default guard), and so does a run on another host', async () => {
    const w = world();
    const first = await w.run({ guard: undefined as never });
    expect(first.sent).toEqual({ bookMoves: 1, achs: 2 });
    const before = w.calls.length;
    const second = await w.run({ guard: undefined as never });
    expect(second.sent).toEqual({ bookMoves: 0, achs: 0 });
    expect(second.attempted).toEqual({ bookMoves: 0, achs: 0 });
    expect(second.lines.join('\n')).toContain('refused: the probe already ran in this process; nothing was sent');
    expect(second.failedSteps).toEqual(['second run']);
    expect(w.calls.length).toBe(before);
    const other = world();
    const wrongHost = await other.run({ baseUrl: 'https://api.example.invalid/api/v1' });
    expect(wrongHost.lines.join('\n')).toContain('only; nothing was sent');
    expect(other.calls).toHaveLength(0);
  });

  it('K12 with the same guard object, a second run sends nothing either', async () => {
    const w = world();
    const guard = { ran: false };
    await w.run({ guard });
    const before = w.calls.length;
    const again = await w.run({ guard });
    expect(again.sent).toEqual({ bookMoves: 0, achs: 0 });
    expect(w.calls.length).toBe(before);
  });

  it('K13 no usable recipient: the book move still runs, no ACH is sent, and the output says so', async () => {
    const w = world({ recipients: [] });
    const r = await w.run();
    expect(r.sent).toEqual({ bookMoves: 1, achs: 0 });
    expect(r.attempted).toEqual({ bookMoves: 1, achs: 0 });
    expect(r.lines.join('\n')).toContain('ach 1 and ach 2: skipped (no counterparty); nothing was sent');
    expect(w.posts(new RegExp(`^/chapters/${w.chapterId}/payments$`))).toHaveLength(1);
    expect(r.failedSteps).toEqual(['find a counterparty']);
  });

  it('K14 a refused ACH 1 sends nothing more: no simulate, no ACH 2', async () => {
    const w = world({ recipients: ['ach_rejected_201_cp'] });
    const r = await w.run();
    const out = r.lines.join('\n');
    expect(out).toContain('ach 1: nothing was sent');
    expect(out).not.toContain('ach 2');
    expect(w.posts(/\/simulate$/)).toHaveLength(0);
    expect(w.posts(/\/cancel$/)).toHaveLength(0);
    expect(r.sent.achs).toBe(0);
    expect(r.attempted.achs).toBe(1);
    expect(out).toContain('achs sent=0 attempted=1');
  });

  it('K15 an ACH 1 whose send fails with an unknown outcome is not retried and not followed by an ACH 2, and says an ACH may be outstanding', async () => {
    let sends = 0;
    const w = world({
      tap: (c) => {
        if (c.method === 'POST' && /\/payments$/.test(c.path) && (c.body as { type?: string }).type === 'achCounterparty') {
          sends++;
          return new Response(JSON.stringify({ message: 'Unavailable' }), { status: 503 });
        }
        return undefined;
      },
    });
    const r = await w.run();
    expect(sends).toBe(1);
    expect(r.lines.join('\n')).toContain('ach 1: the outcome of the send is unknown and was not retried: an ACH may be outstanding');
    expect(r.lines.join('\n')).not.toContain('ach 2');
    expect(r.failedSteps).toEqual(['send ACH 1']);
    expect(r.sent.achs).toBe(0);
    expect(r.attempted.achs).toBe(1);
  });

  it('K16 degrades: every feed read failing, and a payment read failing, are named and the run still finishes within its limits', async () => {
    const w = world({
      tap: (c) => {
        if (c.method === 'GET' && /\/transactions$/.test(c.path)) return new Response('{}', { status: 503 });
        if (c.method === 'GET' && /\/payments\/[^/]+$/.test(c.path)) return new Response('{}', { status: 500 });
        return undefined;
      },
    });
    const r = await w.run();
    const out = r.lines.join('\n');
    // The mirror reads the booking back through the same failing payment read, so the book move is `unknown` (not counted as sent) and the output says so.
    expect(r.sent).toEqual({ bookMoves: 0, achs: 2 });
    expect(r.attempted).toEqual({ bookMoves: 1, achs: 2 });
    expect(out).toContain('one cent may have moved');
    expect(out).toContain('step "read book move payment" failed: HTTP 500');
    expect(out).toContain('step "read ACH 1 payment" failed: HTTP 500');
    expect(out).toMatch(/ach 1 chapter feed: new rows=0 feeRowAppearedAfterSeconds=never/);
    expect(out).toMatch(/feed read failures=[1-9]/);
    expect(w.posts(new RegExp(`^/chapters/${w.chapterId}/payments$`))).toHaveLength(3);
    expect(r.failedSteps.length).toBeGreaterThan(0);
  });

  it('K17 the fee row is watched for up to 90 seconds: one that shows late is reported with its second and stops the watch; one that never shows is `never` after the whole 90', async () => {
    const late = world({ pageSize: 100, hideFee: (waited) => waited < 30 });
    const lateRun = await late.run();
    const lateOut = lateRun.lines.join('\n');
    expect(lateOut).toMatch(/ach 1 chapter feed: new rows=2 feeRowAppearedAfterSeconds=30\n/);
    expect(lateOut).toMatch(/ach 1 checking feed: new rows=2 feeRowAppearedAfterSeconds=30\n/);
    expect(lateOut).toContain('ach 1: feeds read until second 30;');
    expect(late.waited()).toBeLessThan(90);
    const never = world({ pageSize: 100, hideFee: () => true });
    const neverRun = await never.run();
    const neverOut = neverRun.lines.join('\n');
    expect(neverOut).toMatch(/ach 1 chapter feed: new rows=1 feeRowAppearedAfterSeconds=never\n/);
    expect(neverOut).toMatch(/ach 1 checking feed: new rows=1 feeRowAppearedAfterSeconds=never\n/);
    expect(never.waited()).toBeGreaterThanOrEqual(90);
    // The ACH watch itself ran to the 90th second (the run's other waits are not part of it).
    expect(neverOut).toContain('ach 1: feeds read until second 90;');
    expect(neverRun.failedSteps).toEqual([]);
  });

  it('K18 a return row and a fee row posted with the debit\'s own `id` on the same account are each reported as new (a row is told apart by more than `id` and `accountId`), and idEqualsDebitRowId is true for them', async () => {
    // The shape the sandbox may take: the fee row and the R01 return row carry the debit's `id`. The fee is cut from the fake's own rows and put back with the debit's id.
    const shape = (ctx: { simulated: string[] }, rows: Record<string, unknown>[]): Record<string, unknown>[] => {
      const debit = rows.find((r) => r['type'] === 'achTransaction' && r['direction'] === 'Debit');
      if (!debit) return rows;
      const out = [...rows, { ...debit, type: 'feeTransaction', summary: 'originatedACH fee' }];
      if (ctx.simulated.includes('returned')) out.push({ ...debit, direction: 'Credit', summary: 'ACH return R01' });
      return out;
    };
    const w = world({ pageSize: 100, hideFee: () => true, shape });
    const r = await w.run();
    const out = r.lines.join('\n');
    for (const feed of ['chapter', 'checking']) {
      expect(out).toContain(`ach 1 ${feed} feed: new rows=2 feeRowAppearedAfterSeconds=1\n`);
      expect(out).toMatch(new RegExp(`ach 1 ${feed} feed fee row: type=feeTransaction direction=Debit .* summaryHasFee=true firstSeenAtSecond=1\\n`));
      expect(out).toContain(`ach 1 after returned ${feed} feed: new rows=1\n`);
      expect(out).toMatch(new RegExp(`ach 1 after returned ${feed} feed row: type=achTransaction direction=Credit .* summaryMentionsReturn=true idEqualsDebitRowId=true\\n`));
    }
    expect(r.failedSteps).toEqual([]);
  });

  it('K19 a row that is genuinely listed twice (everything equal) is read once, and a row the baseline already had is never new', async () => {
    const shape = (ctx: { simulated: string[] }, rows: Record<string, unknown>[]): Record<string, unknown>[] => {
      const debit = rows.find((r) => r['type'] === 'achTransaction' && r['direction'] === 'Debit');
      if (!debit || !ctx.simulated.includes('returned')) return rows;
      const ret = { ...debit, direction: 'Credit', summary: 'ACH return R01' };
      return [...rows, ret, { ...ret }];
    };
    const w = world({ pageSize: 100, shape });
    const r = await w.run();
    const out = r.lines.join('\n');
    for (const feed of ['chapter', 'checking']) {
      expect(out).toContain(`ach 1 after returned ${feed} feed: new rows=1\n`);
      // the debit and fee rows of ACH 1 were read once each, and the book move's rows are not new again in the ACH watch
      expect(out).toContain(`ach 1 ${feed} feed: new rows=2 feeRowAppearedAfterSeconds=1\n`);
    }
  });

  it('K20 the returned simulate refused with 400 is tried once more with `returnReason`, exactly once, and the retry sends no payment', async () => {
    const w = world({
      tap: (c) => (/\/simulate$/.test(c.path) && (c.body as { returnCode?: string }).returnCode !== undefined ? new Response(JSON.stringify({ message: 'Unknown field returnCode' }), { status: 400 }) : undefined),
    });
    const r = await w.run();
    const sims = w.posts(/\/simulate$/).map((c) => c.body);
    expect(sims).toEqual([{ status: 'sent' }, { status: 'returned', returnCode: 'R01' }, { status: 'returned', returnReason: 'R01' }]);
    expect(w.posts(new RegExp(`^/chapters/${w.chapterId}/payments$`))).toHaveLength(3);
    expect(w.posts(/\/cancel$/)).toHaveLength(1);
    const out = r.lines.join('\n');
    expect(out).toContain('simulate returned: refused HTTP 400 errorKeys=[message]');
    expect(out).toMatch(/simulate returned \(returnReason\): HTTP 200/);
    expect(r.failedSteps).toEqual([]);
    expect(r.attempted).toEqual({ bookMoves: 1, achs: 2 });
  });

  it('K21 when both field names are refused there is no third try; a refusal that is not a 400 is not retried; a refused `sent` stops the simulate', async () => {
    const both = world({ tap: (c) => (/\/simulate$/.test(c.path) && (c.body as { status: string }).status === 'returned' ? new Response('{}', { status: 400 }) : undefined) });
    const r1 = await both.run();
    expect(both.posts(/\/simulate$/)).toHaveLength(3);
    expect(r1.lines.join('\n')).toContain('simulate returned: refused with both field names');
    expect(both.posts(new RegExp(`^/chapters/${both.chapterId}/payments$`))).toHaveLength(3);
    const other = world({ tap: (c) => (/\/simulate$/.test(c.path) && (c.body as { status: string }).status === 'returned' ? new Response('{}', { status: 500 }) : undefined) });
    await other.run();
    expect(other.posts(/\/simulate$/)).toHaveLength(2);
    const noSent = world({ tap: (c) => (/\/simulate$/.test(c.path) ? new Response('{}', { status: 400 }) : undefined) });
    await noSent.run();
    expect(noSent.posts(/\/simulate$/)).toHaveLength(1);
    expect(noSent.posts(/\/cancel$/)).toHaveLength(1);
  });

  it('K22 a book move whose send ends with an unknown outcome says one cent may have moved and is not retried; the run goes on', async () => {
    let sends = 0;
    const w = world({
      tap: (c) => {
        if (c.method === 'POST' && /\/payments$/.test(c.path) && (c.body as { type?: string }).type === 'book') {
          sends++;
          return new Response(JSON.stringify({ message: 'Unavailable' }), { status: 503 });
        }
        return undefined;
      },
    });
    const r = await w.run();
    expect(sends).toBe(1);
    expect(r.lines.join('\n')).toContain('book move: the outcome of the send is unknown and was not retried: one cent may have moved');
    expect(r.sent.bookMoves).toBe(0);
    expect(r.attempted.bookMoves).toBe(1);
    expect(r.lines.join('\n')).toContain('bookMoves sent=0 attempted=1');
  });

  it('K30 the book move step fails with the error NAME and CODE of the wallet adapter (the 2026-12-18 incident), and no vendor text, id or email', async () => {
    const w = world({
      tap: (c) => (c.method === 'GET' && /\/contacts$/.test(c.path) ? new Response(JSON.stringify({ message: 'Upstream failed for dovid@example.test 0197a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', code: 'UPSTREAM_DOWN', requestId: 'req-secret-1' }), { status: 503 }) : undefined),
    });
    const r = await w.run();
    const out = r.lines.join('\n');
    expect(r.failedSteps).toContain('book move');
    // The exact line: the wallet adapter keeps no cause (see the card), so no HTTP part. A later port change that keeps the cause must update this on purpose.
    expect(r.lines).toContain('step "book move" failed: FundingAccountError PROVIDER_UNAVAILABLE');
    for (const secret of ['dovid@example.test', '0197a1b2', 'Upstream failed', 'req-secret-1', TOKEN]) expect(out).not.toContain(secret);
    expect(w.posts(new RegExp(`^/chapters/${w.chapterId}/payments$`)).filter((c) => (c.body as { type: string }).type === 'book')).toHaveLength(0);
  });

  it('K23 a row is told apart by its whole identity: same id and account with another direction or type is another row; equal everything is one', () => {
    const base = { id: 'r1', accountId: 'a1', type: 'bookTransaction', direction: 'Debit', amount: '100', createdAt: '2026-12-18T10:00:00Z' };
    const key = (o: Record<string, unknown>): string => rowView({ ...base, ...o }, 1)!.key;
    expect(key({})).toBe(key({}));
    for (const other of [{ direction: 'Credit' }, { type: 'feeTransaction' }, { amount: '249' }, { createdAt: '2026-12-18T10:00:01Z' }, { accountId: 'a2' }, { id: 'r2' }]) expect(key(other)).not.toBe(key({}));
  });
});
