// @vitest-environment jsdom
// T-1775 (TST-PO-001): the review shows what will be sent, in both languages; with payouts off there is no field.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api } from '../../src/api.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import NewPayoutScreen, { NewPayoutView } from './new.tsx';
import { createPayoutModel } from './payout.model.ts';

afterEach(cleanup);

async function mount(locale: Locale, payouts = 'ok', failures: Error[] = []) {
  const api = {
    status: { get: async () => ({ capabilities: { payouts } }) },
    wallet: { listAccounts: async () => ({ items: [{ currency: 'ILS', available: { minor: '800000', currency: 'ILS' } }] }) },
    payouts: {
      create: async () => {
        const failure = failures.shift();
        if (failure) throw failure;
        return { id: 'p1', state: 'cooling_off', amount: { minor: '125050', currency: 'ILS' }, scheduledFor: '2026-12-23T10:00:00Z' };
      },
    },
  } as unknown as Api;
  render(
    <LocaleProvider value={locale}>
      <ApiProvider value={api}>
        <NewPayoutScreen />
      </ApiProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
}
const type = (field: string, value: string) => act(async () => void fireEvent.change(screen.getByTestId(`payout-${field}`), { target: { value } }));
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const shown = () => document.body.textContent ?? '';
async function fill() {
  await type('name', 'Dana Levi');
  await type('iban', 'IL62 0108 0000 0009 9999 999');
  await type('amount', '1250.50');
  await type('reference', 'Rent');
  await press('payout-next');
}

describe('payout screen (T-1775)', () => {
  it.each(['en', 'he'] as const)('reviews name, IBAN, amount and reference, then shows the receipt (%s)', async (locale) => {
    await mount(locale);
    await fill();
    for (const value of ['Dana Levi', 'IL620108000000099999999', locale === 'en' ? '₪1,250.50' : '1,250.50 ₪', 'Rent', t('payout.review.wait', locale)]) expect(shown()).toContain(value);
    expect(getComputedStyle(screen.getByTestId('payout-review-iban')).direction).toBe('ltr');
    await press('payout-confirm');
    expect(shown()).toContain(t('payout.state.cooling_off', locale));
    expect(shown()).not.toContain('IL620108000000099999999');
    expect(shown()).not.toContain('Dana Levi');
  });

  it('with an outcome unknown, a cancelled passkey keeps the warning and no text says nothing was sent', async () => {
    await mount('en', 'ok', [new TypeError('network'), new PasskeyCancelled()]);
    await fill();
    await press('payout-confirm');
    await press('payout-confirm');
    expect(shown()).toContain(t('payout.unknown', 'en'));
    expect(shown()).toContain(t('payout.stepUp', 'en'));
    expect(shown()).not.toMatch(/nothing (is|was|has been) sent|not (been )?sent yet/i);
  });

  it('closing the screen drops what was typed', async () => {
    const model = createPayoutModel({ payouts: { create: async () => ({}) as never }, status: { get: async () => ({ capabilities: { payouts: 'ok' } }) as never }, wallet: { listAccounts: async () => ({ items: [] }) }, newKey: () => 'key-00000000' });
    const view = render(
      <LocaleProvider value="en">
        <NewPayoutView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    await type('iban', 'IL620108000000099999999');
    view.unmount();
    expect(model.store.get().form.iban).toBe('');
  });

  it('with payouts off shows no field', async () => {
    await mount('en', 'off');
    expect(shown()).toContain(t('payout.off', 'en'));
    expect(document.querySelectorAll('input')).toHaveLength(0);
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});
