// T-1775 (TST-PO-001): the payout form sends exactly what the member reviewed, once, under one key per content.
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { Account, Payout, PayoutRequest } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import { createPayoutModel, forgetUnanswered, unanswered, type Field, type PayoutForm } from './payout.model.ts';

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
