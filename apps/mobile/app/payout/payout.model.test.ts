// T-1775 (TST-PO-001): the payout form sends exactly what the member reviewed, once, under one key per content.
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { Account, MemberPayout, Payout, PayoutRequest, PayoutsApi } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import { createPayoutDetailModel, createPayoutListModel, createPayoutModel, failureKey, outcomeKeys, forgetUnanswered, stateKey, unanswered, type Field, type PayoutForm } from './payout.model.ts';

const IBAN = 'IL620108000000099999999';
const FORM: PayoutForm = { name: 'Dana  Levi ', iban: 'il62 0108 0000 0009 9999 999', amount: '1,250.50', reference: ' Rent ' };
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const account = { id: 'a', currency: 'ILS', settled: ils('900000'), holds: ils('0'), available: ils('800000') } as Account;
const paid: Payout = { id: 'p1', state: 'cooling_off', amount: ils('125050'), scheduledFor: '2026-12-23T10:00:00Z' };
const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiError['problem']);

// One counter for every screen in a test, as real keys never repeat.
let minted = 0;

async function setup(opts: { answers?: unknown[]; payouts?: string; form?: Partial<PayoutForm> } = {}) {
  const sent: { body: PayoutRequest; key: string }[] = [];
  const answers = [...(opts.answers ?? [])];
  const model = createPayoutModel({
    status: { get: async () => ({ capabilities: { wallet: 'ok', p2p: 'off', fx: 'off', card: 'off', payouts: (opts.payouts ?? 'ok') as 'ok' } }) as never },
    wallet: { listAccounts: async () => ({ items: [account] }) },
    payouts: {
      create: async (body, key) => {
        sent.push({ body, key });
        const a = await answers.shift();
        if (a instanceof Error) throw a;
        return paid;
      },
    },
    newKey: () => `key-${++minted}-000000`,
  });
  await model.load();
  for (const [k, v] of Object.entries({ ...FORM, ...opts.form })) model.set(k as Field, v);
  return { model, sent, state: () => model.store.get(), keys: () => sent.map((s) => s.key), warnings: () => model.warnings().map((w) => w.key) };
}
const confirmed = async (opts: Parameters<typeof setup>[0] = {}) => {
  const h = await setup(opts);
  h.model.next();
  await h.model.confirm();
  return h;
};

/** An answer that has not come yet. */
function pending() {
  let answer!: (a?: Error) => void;
  const promise = new Promise<Error | undefined>((resolve) => (answer = resolve));
  return { promise, answer };
}

beforeEach(() => {
  minted = 0;
  forgetUnanswered();
});

describe('payout form (T-1775)', () => {
  it.each([
    ['valid', IBAN, undefined],
    ['spaced and lower case', 'il62 0108 0000 0009 9999 999', undefined],
    ['wrong check number', 'IL630108000000099999999', 'payout.iban.checksum'],
    ['foreign', 'GB82WEST12345698765432', 'payout.iban.foreign'],
    ['short', 'IL62010800000009999999', 'payout.iban.format'],
    ['empty', '', 'payout.iban.format'],
  ])('IBAN %s', async (_, iban, error) => {
    const h = await setup({ form: { iban } });
    h.model.next();
    expect(h.state().errors.iban).toBe(error);
    expect(h.state().review?.iban).toBe(error ? undefined : IBAN);
  });

  it.each([
    ['amount', '0', 'payout.amount.zero'],
    ['amount', '8000.01', 'payout.amount.over'],
    ['amount', '1.005', 'payout.amount.invalid'],
    ['amount', '1,50', 'payout.amount.invalid'],
    ['amount', '92233720368547758.08', 'payout.amount.invalid'],
    ['amount', '-5', 'payout.amount.invalid'],
    ['name', '  ', 'payout.name.required'],
    ['reference', ' ', 'payout.reference.required'],
    ['reference', 'x'.repeat(65), 'payout.reference.long'],
  ] as const)('%s %j is refused before anything is sent', async (field, value, error) => {
    const h = await setup({ form: { [field]: value } });
    h.model.next();
    await h.model.confirm();
    expect(h.state().errors[field]).toBe(error);
    expect(h.state().review).toBeUndefined();
    expect(h.sent).toEqual([]);
  });

  it('takes the whole balance and a 64 character reference', async () => {
    const h = await setup({ form: { amount: '8000', reference: 'x'.repeat(64) } });
    h.model.next();
    expect(h.state().review?.amount.minor).toBe(800000n);
  });

  it('sends nothing before Confirm, then exactly what was reviewed', async () => {
    const h = await setup();
    h.model.next();
    expect(h.sent).toEqual([]);
    expect(h.state().review).toMatchObject({ name: 'Dana Levi', iban: IBAN, reference: 'Rent' });
    await h.model.confirm();
    expect(h.sent.map((s) => s.body)).toEqual([{ payee: { iban: IBAN, name: 'Dana Levi' }, amount: ils('125050'), reference: 'Rent' }]);
  });

  it('a double Confirm sends one request', async () => {
    const h = await setup();
    h.model.next();
    await Promise.all([h.model.confirm(), h.model.confirm()]);
    await h.model.confirm();
    expect(h.sent).toHaveLength(1);
  });

  it('on success keeps the receipt and drops the name and IBAN', async () => {
    const h = await confirmed();
    expect(h.state().receipt).toEqual(paid);
    expect(JSON.stringify(h.state(), (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/IL62|il62|Dana/);
  });

  it('closing the screen drops the name and IBAN', async () => {
    const h = await setup();
    h.model.next();
    h.model.close();
    expect(h.state().review).toBeUndefined();
    expect(h.state().form).toEqual({ name: '', iban: '', amount: '', reference: '' });
  });

  it.each([
    ['a thrown fetch', new TypeError('network'), 'payout.unknown'],
    ['a server error', problem(500, 'INTERNAL'), 'payout.unknown'],
    ['a state conflict', problem(409, 'IDEMPOTENCY_CONFLICT'), 'payout.unknown'],
    ['PROVIDER_UNAVAILABLE', problem(503, 'PROVIDER_UNAVAILABLE'), 'payout.unavailable'],
  ])('%s may have been made and Confirm again sends the same key', async (_, error, copy) => {
    const h = await confirmed({ answers: [error] });
    expect(h.warnings()).toEqual([copy]);
    expect(h.state().review).toBeDefined();
    h.model.edit();
    expect(h.warnings()).toEqual([copy]);
    h.model.set('name', 'Dana Levi');
    h.model.next();
    await h.model.confirm();
    expect(h.keys()).toEqual(['key-1-000000', 'key-1-000000']);
    expect(h.warnings()).toEqual([]);
  });

  it.each([
    ['amount', '1300'],
    ['iban', 'IL89 0108 0000 0009 9999 998'],
    ['name', 'Dana Cohen'],
    ['reference', 'Deposit'],
    ['amount', 'abc'],
  ] as const)('once the %s differs (%s) the warning says Confirm sends another payout, and names the earlier amount', async (field, value) => {
    const h = await confirmed({ answers: [new TypeError('network')] });
    h.model.edit();
    h.model.set(field, value);
    expect(h.model.warnings()).toEqual([{ key: 'payout.earlier', vars: { amount: '₪1,250.50' } }]);
    h.model.next();
    expect(h.warnings()).toEqual(['payout.earlier']);
    h.model.set(field, FORM[field]);
    h.model.edit();
    expect(h.warnings()).toEqual(['payout.unknown']);
  });

  it.each([
    ['unknown then unavailable', [new TypeError('network'), problem(503, 'PROVIDER_UNAVAILABLE')], 'payout.unknown'],
    ['unavailable then unknown', [problem(503, 'PROVIDER_UNAVAILABLE'), new TypeError('network')], 'payout.unknown'],
  ])('%s stays unknown', async (_, answers, copy) => {
    const h = await confirmed({ answers });
    await h.model.confirm();
    expect(h.warnings()).toEqual([copy]);
  });

  it.each([
    ['a refusal', problem(403, 'RECOVERY_HOLD')],
    ['a field problem', problem(422, 'VALIDATION_FAILED', { problems: ['NAME_MISMATCH'] })],
    ['a cancelled passkey', new PasskeyCancelled()],
    ['FEATURE_OFF', problem(404, 'FEATURE_OFF')],
    ['CONSENT_REQUIRED', problem(422, 'CONSENT_REQUIRED')],
  ])('the warning stays through %s, and is not raised by it alone', async (_, error) => {
    expect((await confirmed({ answers: [error] })).warnings()).toEqual([]);
    const h = await confirmed({ answers: [new TypeError('network'), error] });
    await h.model.confirm();
    expect(h.sent).toHaveLength(2);
    expect(h.model.warnings()).toHaveLength(1);
  });

  it('the success of another payout keeps the warning about an earlier one', async () => {
    const h = await confirmed({ answers: [new TypeError('network')] });
    h.model.edit();
    h.model.set('amount', '20');
    h.model.next();
    await h.model.confirm();
    expect(h.state().receipt).toBeDefined();
    expect(h.model.warnings()).toEqual([{ key: 'payout.earlier', vars: { amount: '₪1,250.50' } }]);
  });

  it('keeps one line for each unanswered payout, and a success clears only its own', async () => {
    const h = await confirmed({ answers: [new TypeError('network'), new TypeError('network')] });
    h.model.edit();
    h.model.set('amount', '20');
    h.model.next();
    await h.model.confirm();
    expect(h.warnings()).toEqual(['payout.earlier', 'payout.unknown']);
    await h.model.confirm();
    expect(h.model.warnings()).toEqual([{ key: 'payout.earlier', vars: { amount: '₪1,250.50' } }]);
  });

  it.each([
    ['is made', undefined, 1],
    ['gets no answer', new TypeError('network'), 1],
    ['is refused', problem(403, 'RECOVERY_HOLD'), 0],
  ])('a screen left while a request runs that then %s', async (_, answer, lines) => {
    const request = pending();
    const h = await setup({ answers: [request.promise] });
    h.model.next();
    const confirming = h.model.confirm();
    expect(h.warnings()).toEqual([]);
    h.model.close();
    const reopened = await setup({ form: { name: '', iban: '', amount: '', reference: '' } });
    expect(reopened.warnings()).toEqual(['payout.earlier']);
    request.answer(answer);
    await confirming;
    expect(reopened.warnings()).toHaveLength(lines);
  });

  it('a reopened form still says an earlier payout may have been made, and holds only its amount', async () => {
    const h = await confirmed({ answers: [new TypeError('network')] });
    h.model.close();
    const reopened = await setup();
    expect(reopened.model.warnings()).toEqual([{ key: 'payout.earlier', vars: { amount: '₪1,250.50' } }]);
    expect(unanswered.get().items.map((e) => Object.keys(e).sort())).toEqual([['amount', 'id', 'outcome']]);
    reopened.model.next();
    await reopened.model.confirm();
    expect(reopened.warnings()).toEqual(['payout.earlier']);
  });

  it.each(['1 500', '₪1,500.50', '1500 ₪', '₪ 1500', '1\u00a0500', '1,234,567', '12'])('reads the amount %j', async (text) => {
    const h = await setup({ form: { amount: text } });
    h.model.next();
    const [whole, frac = ''] = text.replace(/[^\d.]/g, '').split('.');
    expect(h.state().errors.amount).toBe(whole === '1234567' ? 'payout.amount.over' : undefined);
    if (whole !== '1234567') expect(h.state().review?.amount.minor).toBe(BigInt(whole!) * 100n + BigInt(frac.padEnd(2, '0')));
  });

  it.each(['1 50', '1₪50', '1,50', '1,500 000', '1 500,000', '₪1500₪', '1500 0', '1  500', '0,500', '0 500', '05,000', '\u0661\u0665\u0660', '\u200f1500', '1\u200e500', '1500\u2069', '1\t500'])('refuses the amount %j', async (text) => {
    const h = await setup({ form: { amount: text } });
    h.model.next();
    expect(h.state().errors.amount).toBe('payout.amount.invalid');
    expect(h.state().review).toBeUndefined();
  });

  it('CONSENT_REQUIRED has its own words and keeps the review', async () => {
    const h = await confirmed({ answers: [problem(422, 'CONSENT_REQUIRED')] });
    expect(h.state().problem).toEqual({ key: 'payout.error.consent' });
    expect(h.state().review).toBeDefined();
  });

  it.each([[[]], [['SOMETHING']]])('problems %j still says the details were not accepted', async (problems) => {
    const h = await confirmed({ answers: [problem(422, 'VALIDATION_FAILED', { problems })] });
    expect(h.state().problem?.key).toBe('payout.error.refused');
  });

  it.each([
    ['success', []],
    ['close', [new TypeError('network')]],
  ])('after %s the same details get a new key', async (how, answers) => {
    const h = await confirmed({ answers });
    if (how === 'close') h.model.close();
    for (const [k, v] of Object.entries(FORM)) h.model.set(k as Field, v);
    // A receipt ends this form, so the details are confirmed on a cleared one.
    h.model.store.patch({ receipt: undefined });
    h.model.next();
    await h.model.confirm();
    expect(h.keys()).toEqual(['key-1-000000', 'key-2-000000']);
  });

  it.each([
    ['amount', '1250.51'],
    ['iban', 'IL89 0108 0000 0009 9999 998'],
    ['name', 'Dana Cohen'],
    ['reference', 'Deposit'],
  ] as const)('an edit of the %s then Confirm sends a new key', async (field, value) => {
    const h = await confirmed({ answers: [new TypeError('network')] });
    h.model.edit();
    h.model.set(field, value);
    h.model.next();
    await h.model.confirm();
    expect(h.keys()).toEqual(['key-1-000000', 'key-2-000000']);
  });

  it('a cancelled passkey keeps the review and sends nothing further', async () => {
    const h = await confirmed({ answers: [new PasskeyCancelled()] });
    expect(h.state()).toMatchObject({ needsStepUp: true, busy: false, review: { iban: IBAN } });
    expect(h.warnings()).toEqual([]);
    expect(h.sent).toHaveLength(1);
    await h.model.confirm();
    expect(h.keys()).toEqual(['key-1-000000', 'key-1-000000']);
  });

  it.each(['IBAN_CHECKSUM', 'NAME_MISMATCH'])('the server problem %s shows next to its field', async (code) => {
    const h = await confirmed({ answers: [problem(422, 'VALIDATION_FAILED', { problems: [code] })] });
    const field = code === 'IBAN_CHECKSUM' ? 'iban' : 'name';
    expect(h.state().errors[field]).toBe(code === 'IBAN_CHECKSUM' ? 'payout.iban.checksum' : 'payout.name.mismatch');
    expect(h.state().review).toBeUndefined();
  });

  it('shows every problem, and a plain refusal for one it does not know', async () => {
    const h = await confirmed({ answers: [problem(422, 'VALIDATION_FAILED', { problems: ['NAME_INVALID', 'NOT_ISRAELI', 'SOMETHING'] })] });
    expect(h.state().errors).toEqual({ name: 'payout.name.invalid', iban: 'payout.iban.foreign' });
    expect(h.state().problem?.key).toBe('payout.error.refused');
  });

  it.each([
    [problem(422, 'INSUFFICIENT_FUNDS', { available: '1234', currency: 'ILS' }), 'payout.error.funds', { amount: '₪12.34' }],
    [problem(422, 'VALIDATION_FAILED', { limit: { minor: '500000', currency: 'ILS' } }), 'payout.error.limit', { amount: '₪5,000.00' }],
    [problem(422, 'LIMIT_EXCEEDED'), 'payout.error.limitNoAmount', undefined],
    [problem(403, 'RECOVERY_HOLD'), 'payout.error.recovery', undefined],
    [problem(422, 'VALIDATION_FAILED'), 'payout.error.refused', undefined],
    [problem(429, 'RATE_LIMITED'), 'common.error.generic', undefined],
  ])('%o is said in plain words', async (error, key, vars) => {
    const h = await confirmed({ answers: [error] });
    expect(h.state().problem).toEqual({ key, ...(vars ? { vars } : {}) });
    expect(h.warnings()).toEqual([]);
    expect(COPY.en[h.state().problem!.key]).toBeDefined();
  });

  it('FEATURE_OFF, on load or on Confirm, leaves no form', async () => {
    expect((await setup({ payouts: 'off' })).state().mode).toBe('off');
    const h = await confirmed({ answers: [problem(404, 'FEATURE_OFF')] });
    expect(h.state()).toMatchObject({ mode: 'off', form: { iban: '', name: '' } });
    expect(h.state().review).toBeUndefined();
  });
});

const row = (over: Partial<MemberPayout> = {}): MemberPayout => ({ id: 'p1', state: 'cooling_off', amount: ils('125050'), payee: { name: 'Dana Levi', ibanLast4: '9999' }, reference: 'Rent', createdAt: '2026-12-22T10:00:00Z', scheduledFor: '2026-12-23T10:00:00Z', cancellable: true, ...over });
const off = () => problem(404, 'FEATURE_OFF');

/** Each call takes the next answer; an Error is thrown. */
function api(answers: { list?: unknown[]; get?: unknown[]; cancel?: unknown[] }) {
  const calls: string[] = [];
  const next = async (name: keyof typeof answers, call: string) => {
    calls.push(call);
    const a = await answers[name]?.shift();
    if (a === undefined) throw new Error(`unexpected ${call}`);
    if (a instanceof Error) throw a;
    return a as never;
  };
  const payouts: Pick<PayoutsApi, 'list' | 'get' | 'cancel'> = {
    list: (cursor) => next('list', `list:${cursor ?? ''}`),
    get: (id) => next('get', `get:${id}`),
    cancel: (id, key) => next('cancel', `cancel:${id}:${key}`),
  };
  return { payouts, calls };
}
async function detail(answers: Parameters<typeof api>[0]) {
  const h = api(answers);
  const model = createPayoutDetailModel({ payouts: h.payouts, id: 'p1', newKey: () => `key-${++minted}-000000` });
  await model.load();
  return { ...h, model, state: () => model.store.get() };
}
const cancelNow = async (model: ReturnType<typeof createPayoutDetailModel>) => {
  model.ask();
  await model.cancel();
};

describe('payout list and detail (T-1776)', () => {
  it('pages with the cursor until there is no next page', async () => {
    const h = api({ list: [{ items: [row()], nextCursor: 'c1' }, { items: [row({ id: 'p2' })] }] });
    const model = createPayoutListModel({ payouts: h.payouts });
    await model.load();
    expect(model.store.get().next).toBe('c1');
    await Promise.all([model.more(), model.more()]);
    await model.more();
    expect(h.calls).toEqual(['list:', 'list:c1']);
    expect(model.store.get().items.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(model.store.get().next).toBeUndefined();
  });

  it('an empty list is ready and empty; a failed read is an error that Retry clears; off says off', async () => {
    const h = api({ list: [new TypeError('network'), { items: [] }, off()] });
    const model = createPayoutListModel({ payouts: h.payouts });
    await model.load();
    expect(model.store.get().mode).toBe('error');
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', items: [] });
    await model.load();
    expect(model.store.get().mode).toBe('off');
  });

  it('a failed next page keeps what is shown and can be asked again', async () => {
    const h = api({ list: [{ items: [row()], nextCursor: 'c1' }, new TypeError('network'), { items: [] }] });
    const model = createPayoutListModel({ payouts: h.payouts });
    await model.load();
    await model.more();
    expect(model.store.get()).toMatchObject({ mode: 'ready', next: 'c1', moreFailed: true });
    await model.more();
    expect(model.store.get()).toMatchObject({ moreFailed: false });
  });

  it('the detail tells a missing payout, an error and off apart', async () => {
    expect((await detail({ get: [problem(404, 'NOT_FOUND')] })).state().mode).toBe('missing');
    expect((await detail({ get: [new TypeError('network')] })).state().mode).toBe('error');
    expect((await detail({ get: [off()] })).state().mode).toBe('off');
  });

  it('every state and each known failure code has its own words, in both languages', () => {
    const states = ['cooling_off', 'awaiting_second_approval', 'submitted', 'processing', 'settled', 'failed', 'reversed', 'cancelled'] as const;
    const codes = ['INVALID_PAYEE', 'ACCOUNT_CLOSED', 'INSUFFICIENT_FUNDS', 'PROVIDER_UNAVAILABLE', 'APPROVAL_EXPIRED', 'REJECTED'];
    const keys = [...states.map(stateKey), ...codes.map(failureKey), failureKey('PAYOUT_FAILED')];
    for (const locale of ['en', 'he'] as const) {
      const words = keys.map((k) => COPY[locale][k]);
      expect(words.every(Boolean)).toBe(true);
      expect(new Set(words).size).toBe(keys.length);
    }
    expect(stateKey('rejected')).toBe('payout.state.failed');
  });

  it('a state the app does not know gets the general words, in both languages', () => {
    for (const state of ['on_review_at_bank', 'toString', '']) expect(stateKey(state)).toBe('payout.state.other');
    for (const locale of ['en', 'he'] as const) expect(COPY[locale]['payout.state.other']).toBeTruthy();
  });

  it('an unknown or absent failure code gets the general line', () => {
    for (const code of ['SOME_NEW_CODE', 'toString', '', undefined]) expect(failureKey(code)).toBe('payout.failure.other');
  });

  it('does not cancel what is not cancellable, or before the member is asked', async () => {
    const no = await detail({ get: [row({ state: 'processing', cancellable: false })] });
    await cancelNow(no.model);
    const yes = await detail({ get: [row()] });
    await yes.model.cancel();
    expect([...no.calls, ...yes.calls]).toEqual(['get:p1', 'get:p1']);
    expect(no.state().asking).toBe(false);
  });

  it('a double press sends one cancel and shows the state the server answers', async () => {
    const h = await detail({ get: [row()], cancel: [{ id: 'p1', state: 'cancelled', amount: ils('125050') }] });
    h.model.ask();
    await Promise.all([h.model.cancel(), h.model.cancel()]);
    await cancelNow(h.model);
    expect(h.calls).toEqual(['get:p1', 'cancel:p1:key-1-000000']);
    expect(h.state().payout).toMatchObject({ state: 'cancelled', payee: { ibanLast4: '9999' } });
    expect(h.state().payout?.cancellable).toBeUndefined();
    expect(h.state().problem).toBeUndefined();
  });

  it('a state conflict reads the payout again and shows the new state', async () => {
    const h = await detail({ get: [row(), row({ state: 'processing', cancellable: false })], cancel: [problem(409, 'IDEMPOTENCY_CONFLICT')] });
    await cancelNow(h.model);
    expect(h.calls).toEqual(['get:p1', 'cancel:p1:key-1-000000', 'get:p1']);
    expect(h.state()).toMatchObject({ payout: { state: 'processing' }, problem: 'payout.cancel.moved', stale: false, busy: false });
  });

  it.each([['no answer', new TypeError('network')], ['a server error', problem(500, 'INTERNAL')], ['a 503', problem(503, 'PROVIDER_UNAVAILABLE')]])('%s reads as unknown, keeps the key and reads the payout again', async (_, failure) => {
    const h = await detail({ get: [row(), row(), row()], cancel: [failure, failure] });
    await cancelNow(h.model);
    expect(h.state()).toMatchObject({ payout: { state: 'cooling_off' }, problem: 'payout.cancel.unknown', stale: false });
    await cancelNow(h.model);
    expect(h.calls.filter((c) => c.startsWith('cancel'))).toEqual(['cancel:p1:key-1-000000', 'cancel:p1:key-1-000000']);
    expect(h.calls.at(-1)).toBe('get:p1');
  });

  it('after no answer, a payout the server calls cancelled is shown so and nothing is unknown', async () => {
    const h = await detail({ get: [row(), row({ state: 'cancelled', cancellable: false })], cancel: [new TypeError('network')] });
    await cancelNow(h.model);
    expect(h.state().payout?.state).toBe('cancelled');
    expect(h.state().problem).toBeUndefined();
  });

  it('when the read fails too, the state is not claimed and Retry reads it', async () => {
    const h = await detail({ get: [row(), new TypeError('network'), row({ state: 'cancelled', cancellable: false })], cancel: [new TypeError('network')] });
    await cancelNow(h.model);
    expect(h.state()).toMatchObject({ mode: 'ready', payout: { state: 'cooling_off' }, problem: 'payout.cancel.unknown', stale: true, busy: false });
    await h.model.load();
    expect(h.state()).toMatchObject({ payout: { state: 'cancelled' }, stale: false });
    expect(h.state().problem).toBeUndefined();
  });
});

describe('payout detail, further (T-1776)', () => {
  it('a payout waiting to reach the bank is not said to await an approval', () => {
    expect(COPY.en['payout.state.awaiting_second_approval']).toBe('Waiting to be sent');
    expect(COPY.he['payout.state.awaiting_second_approval']).toBe('ממתינה לשליחה');
  });

  it('the state decides before the reason: a reversed payout says the money is back and never that it was spent', () => {
    expect(outcomeKeys(row({ state: 'reversed', failureCode: 'INSUFFICIENT_FUNDS' }))).toEqual(['payout.failure.other', 'payout.detail.returned']);
    expect(outcomeKeys(row({ state: 'reversed', failureCode: 'ACCOUNT_CLOSED' }))).toEqual(['payout.failure.ACCOUNT_CLOSED', 'payout.detail.returned']);
    expect(outcomeKeys(row({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' }))).toEqual(['payout.failure.INSUFFICIENT_FUNDS']);
    expect(outcomeKeys(row({ state: 'failed', failureCode: 'INVALID_PAYEE' }))).toEqual(['payout.failure.INVALID_PAYEE', 'payout.detail.returned']);
    expect(outcomeKeys(row({ state: 'settled', failureCode: 'INVALID_PAYEE' }))).toEqual([]);
  });

  it.each(['awaiting_second_approval', 'processing', 'settled', 'failed', 'reversed'] as const)('after no answer, a payout read as %s has moved on', async (state) => {
    const h = await detail({ get: [row(), row({ state, cancellable: false })], cancel: [new TypeError('network')] });
    await cancelNow(h.model);
    expect(h.state()).toMatchObject({ payout: { state }, problem: 'payout.cancel.moved' });
  });

  it('nothing is read while a cancel is in flight', async () => {
    const wait = pending();
    const h = await detail({ get: [row()], cancel: [wait.promise.then(() => ({ id: 'p1', state: 'cancelled', amount: ils('125050') }))] });
    h.model.ask();
    const cancelling = h.model.cancel();
    await h.model.load();
    wait.answer();
    await cancelling;
    expect(h.calls.filter((c) => c.startsWith('get'))).toHaveLength(1);
    expect(h.state().payout?.state).toBe('cancelled');
  });

  it.each([['an older answer', row()], ['an older failure', new TypeError('network')]])('%s does not replace a newer read', async (_, older) => {
    const wait = pending();
    const h = api({ get: [wait.promise.then(() => (older instanceof Error ? Promise.reject(older) : older)), row({ state: 'settled', cancellable: false })] });
    const model = createPayoutDetailModel({ payouts: h.payouts, id: 'p1', newKey: () => 'key-00000000' });
    const first = model.load();
    await model.load();
    wait.answer();
    await first;
    expect(model.store.get()).toMatchObject({ mode: 'ready', payout: { state: 'settled' } });
  });

  it('no cancel is sent while the payout is being read', async () => {
    const wait = pending();
    const h = await detail({ get: [row(), wait.promise.then(() => row())] });
    h.model.ask();
    const reading = h.model.load();
    h.model.ask();
    await h.model.cancel();
    wait.answer();
    await reading;
    expect(h.calls).toEqual(['get:p1', 'get:p1']);
  });
});

describe('TST-PO-001 no cancel on an earlier read (T-2206, REQ-PO-001)', () => {
  const stale = () => detail({ get: [row(), new TypeError('network'), row()], cancel: [new TypeError('network')] });

  it('opens no question and sends no cancel while what is shown could not be read again; a good read brings the cancel back', async () => {
    const h = await stale();
    await cancelNow(h.model);
    expect(h.state()).toMatchObject({ stale: true, asking: false });
    await cancelNow(h.model);
    expect(h.state().asking).toBe(false);
    // Also with a question left open.
    h.model.store.patch({ asking: true });
    await h.model.cancel();
    expect(h.calls.filter((c) => c.startsWith('cancel'))).toHaveLength(1);
    await h.model.load();
    expect(h.state()).toMatchObject({ stale: false, asking: false });
    h.model.ask();
    expect(h.state().asking).toBe(true);
  });

  it('a question open when the read fails is closed', async () => {
    const wait = pending();
    const h = await detail({ get: [row(), new TypeError('network')], cancel: [wait.promise.then(() => Promise.reject(new TypeError('network')))] });
    h.model.ask();
    const cancelling = h.model.cancel();
    h.model.store.patch({ asking: true });
    wait.answer();
    await cancelling;
    expect(h.state()).toMatchObject({ stale: true, asking: false });
  });
});
