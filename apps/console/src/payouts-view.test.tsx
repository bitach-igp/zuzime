// @vitest-environment jsdom
// T-2227 (TST-INS-004): the new-withdrawal form sends one request at a time. Its fields and button are disabled while a request waits, and
// after an answer that the withdrawal was made the button stays disabled. The action and the passkey ceremony are controllable stubs.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('../app/payouts/actions.ts', () => ({ createPayout: vi.fn(), approvePayout: vi.fn(), rejectPayout: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));

import { createPayout } from '../app/payouts/actions.ts';
import { NewPayout } from '../app/payouts/Payouts.tsx';

type Answer = Awaited<ReturnType<typeof createPayout>>;

const press = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('payout-submit'));
  });
};
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const disabled = () => ['payout-amountText', 'payout-reference', 'payout-submit'].map((id) => (screen.getByTestId(id) as HTMLInputElement | HTMLButtonElement).disabled);
/** The next request waits until the returned function answers it. */
const waiting = () => {
  let answer!: (a: Answer) => void;
  vi.mocked(createPayout).mockReturnValueOnce(new Promise<Answer>((resolve) => (answer = resolve)));
  return (a: Answer) =>
    act(async () => {
      answer(a);
    });
};
const fill = () => {
  render(<NewPayout available="1000000" locale="en" />);
  type('payout-amountText', '100');
  type('payout-reference', 'roof');
};

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
});

describe('TST-INS-004 the new-withdrawal form', () => {
  it('sends one request for a withdrawal answered as made, however often it is pressed', async () => {
    vi.mocked(createPayout).mockResolvedValue({ ok: true, value: {} as never });
    fill();
    await press();
    expect(router.push).toHaveBeenCalledWith('/payouts');
    expect(disabled()[2]).toBe(true);
    await press();
    expect(createPayout).toHaveBeenCalledTimes(1);
  });

  it('disables its fields and button while a request waits, and enables them after any other answer', async () => {
    fill();
    expect(disabled()).toEqual([false, false, false]);
    for (const answer of [{ ok: false, code: 'INSUFFICIENT_FUNDS' }, { ok: false, code: 'UNCONFIRMED' }] as const) {
      const give = waiting();
      await press();
      expect(disabled()).toEqual([true, true, true]);
      await give(answer);
      expect(disabled()).toEqual([false, false, false]);
    }
    expect(createPayout).toHaveBeenCalledTimes(2);
  });
});
