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

describe('TST-WAL-004 no dead ends on auto-reload (T-1278)', () => {
  const view = async (locale: 'en' | 'he', reload: Partial<AutoReloadApi>) => {
    const model = createAutoReloadModel({ reload: reload as AutoReloadApi, accounts: async () => ({ items: [] }), newKey: () => 'k-1' });
    render(
      <LocaleProvider value={locale}>
        <AutoReloadView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
  };

  it.each(['en', 'he'] as const)('a rule that could not be read says so, with Try again and no form (%s)', async (locale) => {
    let reads = 0;
    await view(locale, {
      paymentMethods: async () => {
        if ((reads += 1) === 1) throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
        return [{ id: 'pm_a', label: 'Visa 4242' }];
      },
    });
    expect(screen.getByTestId('reload-error').textContent).toBe(COPY[locale]['common.error.unavailable']);
    for (const id of ['reload-threshold', 'reload-save', 'reload-no-method']) expect(screen.queryByTestId(id), id).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('reload-retry')));
    expect(screen.getByTestId('reload-threshold')).toBeTruthy();
    expect(screen.queryByTestId('reload-retry')).toBeNull();
  });

  it.each(['en', 'he'] as const)('a rule that is on with no saved method listed has Turn off and no Save (%s)', async (locale) => {
    const usd = (minor: string) => ({ minor, currency: 'USD' as const });
    let rule = { accountId: 'a', currency: 'USD' as const, enabled: true, method: 'card' as const, paymentMethodId: 'pm_gone', threshold: usd('5000'), target: usd('20000') };
    const saved: { enabled: boolean; paymentMethodId: string }[] = [];
    const reload: AutoReloadApi = {
      paymentMethods: async () => [],
      get: async () => rule,
      set: async (_, next) => {
        saved.push(next);
        return (rule = { ...rule, enabled: next.enabled });
      },
    };
    const model = createAutoReloadModel({ reload, accounts: async () => ({ items: [{ id: 'a', currency: 'USD', settled: usd('0'), holds: usd('0'), available: usd('0') }] }), newKey: () => 'k-1' });
    render(
      <LocaleProvider value={locale}>
        <AutoReloadView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('reload-save')).toBeNull();
    expect(screen.queryByTestId('reload-no-method')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('reload-turn-off')));
    expect(saved.map((s) => [s.enabled, s.paymentMethodId])).toEqual([[false, 'pm_gone']]);
    // Off, with nothing saved to turn it on with: no button, and the line says why.
    for (const id of ['reload-save', 'reload-turn-off']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(screen.getByTestId('reload-no-method').textContent).toBe(COPY[locale]['reload.method.none']);
  });

  it.each(['en', 'he'] as const)('with no saved method the screen says so and has no Save (%s)', async (locale) => {
    await view(locale, { paymentMethods: async () => [] });
    expect(screen.getByTestId('reload-no-method').textContent).toBe(COPY[locale]['reload.method.none']);
    expect(screen.queryByTestId('reload-save')).toBeNull();
  });
});
