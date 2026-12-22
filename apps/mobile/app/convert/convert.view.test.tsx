// @vitest-environment jsdom
// T-1892: the convert screen says why an amount cannot be used.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FxApi } from '../../src/api.ts';
import { COPY, LocaleProvider } from '../../src/i18n.ts';
import { createFxModel } from './fx.model.ts';
import { ConvertView } from './index.tsx';

afterEach(cleanup);

describe('M11 the amount (TST-FX-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and asks for no quote (%s)', async (locale) => {
    const quoted: unknown[] = [];
    const fx = { quote: async (i: unknown) => void quoted.push(i) } as unknown as FxApi;
    const model = createFxModel({ fx, accounts: async () => ({ items: [] }), newKey: () => 'k-1', now: () => new Date(0), locale });
    render(
      <LocaleProvider value={locale}>
        <ConvertView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('fx-amount'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('fx-quote')));
    expect(screen.getByText(COPY[locale]['fx.amount.invalid'])).toBeTruthy();
    expect(quoted).toEqual([]);
  });
});
