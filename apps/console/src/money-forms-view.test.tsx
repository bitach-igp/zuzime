// @vitest-environment jsdom
// T-2222 (TST-PO-001, TST-INS-009): the withdrawal form, the pull form and the approve and reject buttons when the call to the console's own
// server fails: they say it is not confirmed and the button works again. The actions and the passkey ceremony are controllable stubs.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('../app/payouts/actions.ts', () => ({ createPayout: vi.fn(), approvePayout: vi.fn(), rejectPayout: vi.fn() }));
vi.mock('../app/deposits/actions.ts', () => ({ createAchPull: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));

import { createAchPull } from '../app/deposits/actions.ts';
import { NewPull } from '../app/deposits/Deposits.tsx';
import { approvePayout, createPayout, rejectPayout } from '../app/payouts/actions.ts';
import { Decide, NewPayout } from '../app/payouts/Payouts.tsx';
import { COPY } from './i18n.ts';

const press = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const disabled = (testId: string) => (screen.getByTestId(testId) as HTMLButtonElement).disabled;
const text = (testId: string) => screen.getByTestId(testId).textContent;

beforeEach(() => {
  vi.resetAllMocks();
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-${++n}` });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(['en', 'he'] as const)('money forms when the console server does not answer (%s)', (locale) => {
  it('the withdrawal form says it is not confirmed, frees the button, and the next press is the same request', async () => {
    const create = vi.mocked(createPayout);
    create.mockRejectedValueOnce(new Error('network down'));
    render(<NewPayout available="1000000" locale={locale} />);
    type('payout-amountText', '6,000');
    type('payout-reference', 'roof');
    await press('payout-submit');
    expect(text('payout-unknown')).toBe(COPY[locale]['payouts.unknown']);
    expect(disabled('payout-submit')).toBe(false);
    create.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    await press('payout-submit');
    expect(text('payout-unknown')).toBe(COPY[locale]['payouts.unknown']);
    create.mockResolvedValueOnce({ ok: true, value: {} as never });
    await press('payout-submit');
    expect(create.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-1']);
    expect(router.push).toHaveBeenCalledWith('/payouts');
  });

  it('a refused withdrawal shows its own words', async () => {
    vi.mocked(createPayout).mockResolvedValueOnce({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    render(<NewPayout available="1000000" locale={locale} />);
    type('payout-amountText', '10');
    type('payout-reference', 'r');
    await press('payout-submit');
    expect(text('payout-error')).toBe(COPY[locale]['payouts.insufficient']);
  });

  it('the pull form says it is not confirmed, frees the button, and the next press is the same request', async () => {
    const create = vi.mocked(createAchPull);
    create.mockRejectedValueOnce(new Error('network down'));
    render(<NewPull locale={locale} />);
    type('pull-amount', '10,000');
    await press('pull-submit');
    expect(text('pull-unknown')).toBe(COPY[locale]['deposits.unknown']);
    expect(disabled('pull-submit')).toBe(false);
    create.mockResolvedValueOnce({ ok: true, value: {} as never });
    await press('pull-submit');
    expect(create.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-1']);
    expect(screen.queryByTestId('pull-unknown')).toBeNull();
    expect((screen.getByTestId('pull-amount') as HTMLInputElement).value).toBe('');
  });

  it('approve and reject say it is not confirmed and work again', async () => {
    vi.mocked(approvePayout).mockRejectedValueOnce(new Error('network down'));
    vi.mocked(rejectPayout).mockRejectedValueOnce(new Error('network down'));
    render(<Decide payoutId="p1" locale={locale} />);
    for (const button of ['approve-p1', 'reject-p1']) {
      type('reason-p1', 'why');
      await press(button);
      expect(text('payout-unknown')).toBe(COPY[locale]['payouts.decide.unknown']);
      expect([disabled('approve-p1'), disabled('reject-p1')]).toEqual([false, false]);
    }
    expect([vi.mocked(approvePayout).mock.calls.length, vi.mocked(rejectPayout).mock.calls.length]).toEqual([1, 1]);
  });
});
