// @vitest-environment jsdom
// T-1892: auto-reload says why an amount in either of its two fields cannot be used.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AutoReloadApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { createAutoReloadModel } from './auto-reload.model.ts';
import { AutoReloadView } from './auto-reload.tsx';

afterEach(() => {
  cleanup();
  phone.os = 'web';
});

const phone = vi.hoisted(() => ({ os: 'web' }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    Platform: {
      ...real.Platform,
      get OS() {
        return phone.os;
      },
    },
  };
});

describe('P07 the threshold and the target (TST-WAL-004)', () => {
  it.each([
    ['en', '1,50', '2000'],
    ['he', '1,50', '2000'],
    ['en', '10', '1,50'],
    ['he', '10', '1,50'],
  ] as const)('%s: threshold "%s" and target "%s" show the field words and save nothing', async (locale, threshold, target) => {
    const saved: unknown[] = [];
    const reload = {
      set: async (...a: unknown[]) => void saved.push(a),
      paymentMethods: async () => [{ id: 'pm_saved', label: 'Visa 4242' }],
    } as unknown as AutoReloadApi;
    const model = createAutoReloadModel({ reload, accounts: async () => ({ items: [] }), newKey: () => 'k-1' });
    render(
      <LocaleProvider value={locale}>
        <AutoReloadView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('reload-threshold'), { target: { value: threshold } });
    fireEvent.change(screen.getByTestId('reload-target'), { target: { value: target } });
    await act(async () => void fireEvent.click(screen.getByTestId('reload-save')));
    expect(screen.getByText(COPY[locale]['reload.amount.invalid'])).toBeTruthy();
    expect(saved).toEqual([]);
  });
});

describe('P07 the look of auto-reload (T-1953, TST-UX-001)', () => {
  it.each(['en', 'he'] as const)('the purse and the method are segmented controls and a saved method is a row spoken as selected (%s)', async (locale) => {
    const reload = { paymentMethods: async () => [{ id: 'pm_a', label: 'Visa 4242' }, { id: 'pm_b', label: 'Visa 1111' }] } as unknown as AutoReloadApi;
    const model = createAutoReloadModel({ reload, accounts: async () => ({ items: [] }), newKey: () => 'k-1' });
    render(
      <LocaleProvider value={locale}>
        <AutoReloadView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    const radios = screen.getAllByRole('radiogroup').map((g) => Array.from(g.querySelectorAll('[role="radio"]')).map((r) => r.getAttribute('data-testid')));
    expect(radios).toEqual([
      ['reload-purse-USD', 'reload-purse-ILS'],
      ['reload-method-card', 'reload-method-apple_pay', 'reload-method-google_pay'],
    ]);
    const pressed = () => ['pm_a', 'pm_b'].map((id) => screen.getByTestId(`reload-pm-${id}`).getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false']);
    await act(async () => void fireEvent.click(screen.getByTestId('reload-pm-pm_b')));
    expect(pressed()).toEqual(['false', 'true']);
  });

  it('on a phone too, each segment keeps the name its button had', async () => {
    phone.os = 'android';
    const reload = { paymentMethods: async () => [] } as unknown as AutoReloadApi;
    render(<AutoReloadView model={createAutoReloadModel({ reload, accounts: async () => ({ items: [] }), newKey: () => 'k-1' })} />);
    await act(async () => undefined);
    const name = (id: string) => screen.getByTestId(id).getAttribute('aria-label');
    expect(['reload-purse-ILS', 'reload-method-card'].map(name)).toEqual([COPY.en['fund.purse.ILS'], COPY.en['fund.method.card']]);
  });
});
