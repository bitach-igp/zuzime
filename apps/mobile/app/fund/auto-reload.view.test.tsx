// @vitest-environment jsdom
// T-1892: auto-reload says why an amount in either of its two fields cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AutoReloadApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { createAutoReloadModel } from './auto-reload.model.ts';
import { AutoReloadView } from './auto-reload.tsx';

afterEach(cleanup);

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
