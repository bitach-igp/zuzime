// T-1775 (TST-PO-001): the payout form sends exactly what the member reviewed, once, under one key per content.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { Account, Payout, PayoutRequest } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import { createPayoutModel, type Field, type PayoutForm } from './payout.model.ts';

const IBAN = 'IL620108000000099999999';
const FORM: PayoutForm = { name: 'Dana  Levi ', iban: 'il62 0108 0000 0009 9999 999', amount: '1,250.50', reference: ' Rent ' };
const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
const account = { id: 'a', currency: 'ILS', settled: ils('900000'), holds: ils('0'), available: ils('800000') } as Account;
const paid: Payout = { id: 'p1', state: 'cooling_off', amount: ils('125050'), scheduledFor: '2026-12-23T10:00:00Z' };
const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiError['problem']);

async function setup(opts: { answers?: unknown[]; payouts?: string; form?: Partial<PayoutForm> } = {}) {
  const sent: { body: PayoutRequest; key: string }[] = [];
  const answers = [...(opts.answers ?? [])];
  let keys = 0;
  const model = createPayoutModel({
    status: { get: async () => ({ capabilities: { wallet: 'ok', p2p: 'off', fx: 'off', card: 'off', payouts: (opts.payouts ?? 'ok') as 'ok' } }) as never },
    wallet: { listAccounts: async () => ({ items: [account] }) },
    payouts: {
      create: async (body, key) => {
        sent.push({ body, key });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return paid;
      },
    },
    newKey: () => `key-${++keys}-000000`,
  });
  await model.load();
  for (const [k, v] of Object.entries({ ...FORM, ...opts.form })) model.set(k as Field, v);
  return { model, sent, state: () => model.store.get(), keys: () => sent.map((s) => s.key) };
}
const confirmed = async (opts: Parameters<typeof setup>[0] = {}) => {
  const h = await setup(opts);
  h.model.next();
  await h.model.confirm();
  return h;
};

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
  ])('%s is an unknown outcome and Confirm again sends the same key', async (_, error, copy) => {
    const h = await confirmed({ answers: [error] });
    expect(h.state().unanswered).toBe(copy);
    expect(h.state().review).toBeDefined();
    h.model.edit();
    expect(h.state().unanswered).toBe(copy);
    h.model.set('name', 'Dana Levi');
    h.model.next();
    await h.model.confirm();
    expect(h.keys()).toEqual(['key-1-000000', 'key-1-000000']);
    expect(h.state().unanswered).toBeUndefined();
  });

  it.each([
    ['a refusal', problem(403, 'RECOVERY_HOLD')],
    ['a field problem', problem(422, 'VALIDATION_FAILED', { problems: ['NAME_MISMATCH'] })],
    ['a cancelled passkey', new PasskeyCancelled()],
    ['FEATURE_OFF', problem(404, 'FEATURE_OFF')],
  ])('the unknown warning stays through %s', async (_, error) => {
    const h = await confirmed({ answers: [new TypeError('network'), error] });
    await h.model.confirm();
    expect(h.sent).toHaveLength(2);
    expect(h.state().unanswered).toBe('payout.unknown');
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
    expect(h.state().unanswered).toBeUndefined();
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
    expect(h.state().unanswered).toBeUndefined();
    expect(COPY.en[h.state().problem!.key]).toBeDefined();
  });

  it('FEATURE_OFF, on load or on Confirm, leaves no form', async () => {
    expect((await setup({ payouts: 'off' })).state().mode).toBe('off');
    const h = await confirmed({ answers: [problem(404, 'FEATURE_OFF')] });
    expect(h.state()).toMatchObject({ mode: 'off', form: { iban: '', name: '' } });
    expect(h.state().review).toBeUndefined();
  });
});
