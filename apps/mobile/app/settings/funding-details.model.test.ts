// T-1759 (TST-WAL-002): the member's own contact details. 404 is an empty form, the checks match the API's, a refusal shows on
// its field with the typed text kept, and nothing is kept or followed once the session ends.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { FundingDetails, FundingDetailsApi, FundingDetailsInput } from '../../src/api.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { checkDetails, createFundingDetailsModel, type DetailsText } from './funding-details.model.ts';

const NOW = new Date('2026-12-24T12:00:00Z');
const refusal = (status: number, code: string, field?: string) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...(field ? { field } : {}) } as never);
const none = refusal(404, 'NOT_FOUND');
const GOOD: DetailsText = { firstName: 'Avi', lastName: 'Example', email: 'avi@example.test', day: '', month: '', year: '' };

function setup(opts: { stored?: FundingDetails; getFails?: unknown; setFails?: unknown; returnTo?: string; hold?: boolean } = {}) {
  const bodies: FundingDetailsInput[] = [];
  const router = memoryRouter('/settings/funding-details');
  let account: string | undefined = 'member-1';
  let release = () => undefined as void;
  const gate = opts.hold ? new Promise<void>((r) => (release = () => r())) : Promise.resolve();
  let getFails = opts.getFails ?? (opts.stored ? undefined : none);
  const api: FundingDetailsApi = {
    async get() {
      if (getFails) throw getFails;
      return opts.stored!;
    },
    async set(body) {
      bodies.push(body);
      await gate;
      if (opts.setFails) throw opts.setFails;
      return { ...body, updatedAt: NOW.toISOString() };
    },
  };
  const model = createFundingDetailsModel({ fundingDetails: api, router, returnTo: opts.returnTo, account: () => account, now: () => NOW });
  const type = (v: Partial<DetailsText>) => {
    for (const [k, x] of Object.entries(v)) model.set(k as keyof DetailsText, x);
  };
  return { model, bodies, router, type, release: () => release(), signOut: () => (account = undefined), mend: () => (getFails = none) };
}
const EMPTY = { firstName: '', lastName: '', email: '', day: '', month: '', year: '' };

describe('funding details (T-1759, REQ-WAL-002)', () => {
  it('404 is an empty form, not an error', async () => {
    const { model } = setup();
    await model.load();
    expect(model.store.get()).toMatchObject({ status: 'ready', ...EMPTY, problems: [], error: undefined });
  });

  it('any other failure is an error with a retry', async () => {
    const s = setup({ getFails: refusal(503, 'PROVIDER_UNAVAILABLE') });
    await s.model.load();
    expect(s.model.store.get()).toMatchObject({ status: 'error', error: 'common.error.generic' });
    s.mend();
    await s.model.retry();
    expect(s.model.store.get()).toMatchObject({ status: 'ready', error: undefined });
  });

  it('stored values fill the form; an invitation email alone fills only the email', async () => {
    const full = setup({ stored: { firstName: 'Avi', lastName: 'Example', email: 'avi@example.test', dateOfBirth: '2000-02-09', updatedAt: NOW.toISOString() } });
    await full.model.load();
    expect(full.model.store.get()).toMatchObject({ firstName: 'Avi', lastName: 'Example', email: 'avi@example.test', day: '09', month: '02', year: '2000' });
    const invited = setup({ stored: { inviteEmail: 'who@example.test', updatedAt: NOW.toISOString() } });
    await invited.model.load();
    expect(invited.model.store.get()).toMatchObject({ status: 'ready', ...EMPTY, email: 'who@example.test' });
  });

  it('sends the four fields, tidied, and never inviteEmail', async () => {
    const { model, bodies, type } = setup({ stored: { inviteEmail: 'who@example.test', updatedAt: NOW.toISOString() } });
    await model.load();
    type({ firstName: '  Avi ', lastName: 'Example', email: ' avi@example.test ', day: '9', month: '2', year: '2000' });
    await model.save();
    expect(bodies).toEqual([{ firstName: 'Avi', lastName: 'Example', email: 'avi@example.test', dateOfBirth: '2000-02-09' }]);
    expect(bodies[0]).not.toHaveProperty('inviteEmail');
    expect(model.store.get()).toMatchObject({ saving: false, notice: 'fundingDetails.saved' });
    model.set('lastName', 'Other');
    expect(model.store.get().notice).toBeUndefined();
  });

  it('no date of birth sends no key', async () => {
    const { model, bodies, type } = setup();
    await model.load();
    type(GOOD);
    await model.save();
    expect(Object.keys(bodies[0]!).sort()).toEqual(['email', 'firstName', 'lastName']);
  });

  it('checks dates: a real day from 1900 to today', () => {
    const dob = (day: string, month: string, year: string) => checkDetails({ ...GOOD, day, month, year }, NOW);
    expect(dob('29', '2', '2000')).toEqual([]);
    expect(dob('29', '2', '2001')).toEqual(['dateOfBirth']);
    expect(dob('24', '12', '2026')).toEqual([]);
    expect(dob('25', '12', '2026')).toEqual(['dateOfBirth']);
    expect(dob('1', '1', '1900')).toEqual([]);
    expect(dob('31', '12', '1899')).toEqual(['dateOfBirth']);
    expect(dob('1', '13', '2000')).toEqual(['dateOfBirth']);
    expect(dob('1', '', '2000')).toEqual(['dateOfBirth']);
    expect(dob('1', '1', '99')).toEqual(['dateOfBirth']);
    expect(dob('1e1', '1', '2000')).toEqual(['dateOfBirth']);
  });

  it('checks names and email as the API does', () => {
    for (const name of ['נועה', "O'Neil", 'Ben-David', 'כ״ץ', 'a'.repeat(80)]) expect(checkDetails({ ...GOOD, firstName: name, lastName: name }, NOW), name).toEqual([]);
    for (const name of ['', '   ', 'a'.repeat(81), 'A\u0007', 'A\u202eB', 'A\nB']) {
      expect(checkDetails({ ...GOOD, firstName: name }, NOW), JSON.stringify(name)).toEqual(['firstName']);
      expect(checkDetails({ ...GOOD, lastName: name }, NOW), JSON.stringify(name)).toEqual(['lastName']);
    }
    const long = (n: number) => `${'a'.repeat(n - '@example.test'.length)}@example.test`;
    expect(checkDetails({ ...GOOD, email: long(254) }, NOW)).toEqual([]);
    for (const email of ['', 'avi', 'a@b@example.test', 'a b@example.test', 'avi@host', long(255)]) expect(checkDetails({ ...GOOD, email }, NOW), email).toEqual(['email']);
  });

  it('a failed check never leaves the phone and keeps what was typed', async () => {
    const { model, bodies, type } = setup();
    await model.load();
    type({ ...GOOD, email: 'avi', day: '29', month: '2', year: '2001' });
    await model.save();
    expect(bodies).toEqual([]);
    expect(model.store.get()).toMatchObject({ problems: ['email', 'dateOfBirth'], email: 'avi', day: '29' });
    model.set('month', '3');
    expect(model.store.get().problems).toEqual(['email']);
  });

  it.each(['firstName', 'lastName', 'email', 'dateOfBirth'] as const)('a refused %s goes beside its field with the typed text kept', async (field) => {
    const { model, type } = setup({ setFails: refusal(422, 'VALIDATION_FAILED', field) });
    await model.load();
    type(GOOD);
    await model.save();
    expect(model.store.get()).toMatchObject({ ...GOOD, saving: false, problems: [field], error: undefined, notice: undefined });
  });

  it('a refusal naming no field, or any other failure, is said and can be retried', async () => {
    for (const fails of [refusal(422, 'VALIDATION_FAILED', 'inviteEmail'), new TypeError('offline')]) {
      const { model, bodies, type } = setup({ setFails: fails });
      await model.load();
      type(GOOD);
      await model.save();
      expect(model.store.get()).toMatchObject({ ...GOOD, saving: false, problems: [], error: 'fundingDetails.saveFailed' });
      await model.retry();
      expect(bodies).toHaveLength(2);
    }
  });

  it('a second tap while busy sends nothing', async () => {
    const s = setup({ hold: true });
    await s.model.load();
    s.type(GOOD);
    const first = s.model.save();
    await s.model.save();
    expect(s.bodies).toHaveLength(1);
    s.release();
    await first;
  });

  it('follows a returnTo inside the app, with its parameters', async () => {
    const s = setup({ returnTo: '/fund/add-money?amount=10' });
    await s.model.load();
    s.type(GOOD);
    await s.model.save();
    expect(s.router.history).toEqual(['/fund/add-money?amount=10']);
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', 'fund/add-money', ''])('does not follow %j, and stays with "Saved"', async (returnTo) => {
    const s = setup({ returnTo });
    await s.model.load();
    s.type(GOOD);
    await s.model.save();
    expect(s.router.history).toEqual(['/settings/funding-details']);
    expect(s.model.store.get().notice).toBe('fundingDetails.saved');
  });

  it('clear() empties the form, and an answer that comes later puts nothing back and routes nowhere', async () => {
    const s = setup({ hold: true, returnTo: '/fund/add-money' });
    await s.model.load();
    s.type(GOOD);
    const out = s.model.save();
    s.model.clear();
    s.release();
    await out;
    expect(s.model.store.get()).toMatchObject({ status: 'idle', ...EMPTY, saving: false });
    expect(s.model.store.get().notice).toBeUndefined();
    expect(s.router.history).toEqual(['/settings/funding-details']);
  });

  it('the form is cleared when the session ended while an answer was on its way', async () => {
    const s = setup({ hold: true, returnTo: '/fund/add-money' });
    await s.model.load();
    s.type(GOOD);
    const out = s.model.save();
    s.signOut();
    s.release();
    await out;
    expect(s.model.store.get()).toMatchObject({ status: 'idle', ...EMPTY });
    expect(s.router.history).toEqual(['/settings/funding-details']);
    const read = setup({ stored: { inviteEmail: 'who@example.test', updatedAt: NOW.toISOString() } });
    const loading = read.model.load();
    read.signOut();
    await loading;
    expect(read.model.store.get()).toMatchObject({ status: 'idle', ...EMPTY });
  });
});
