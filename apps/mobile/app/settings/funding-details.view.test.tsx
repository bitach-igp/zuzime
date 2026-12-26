// @vitest-environment jsdom
// T-1759 (TST-WAL-002): the funding details form in English and Hebrew.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import type { FundingDetailsApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createFundingDetailsModel } from './funding-details.model.ts';
import { FundingDetailsView } from './funding-details.tsx';

afterEach(cleanup);

const problem = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as never);

async function mount(locale: Locale, getFails: unknown = problem(404, 'NOT_FOUND')) {
  const fundingDetails: FundingDetailsApi = {
    get: async () => Promise.reject(getFails),
    set: async (b) => ({ ...b, updatedAt: '2026-12-24T00:00:00Z' }),
  };
  const model = createFundingDetailsModel({ fundingDetails, router: memoryRouter('/settings/funding-details'), account: () => 'member-1' });
  const out = render(
    <LocaleProvider value={locale}>
      <FundingDetailsView model={model} />
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { ...out, model };
}
const input = (id: string) => screen.getByTestId(id) as HTMLInputElement;
const direction = (id: string) => getComputedStyle(screen.getByTestId(id)).direction;

for (const locale of ['en', 'he'] as const) {
  describe(`Funding details (${locale})`, () => {
    const c = COPY[locale];

    it('labels every field, marks the date of birth optional and says why and that it is private', async () => {
      await mount(locale);
      const page = screen.getByTestId('screen-funding-details').textContent;
      for (const key of ['fundingDetails.title', 'fundingDetails.why', 'fundingDetails.dob', 'fundingDetails.save'] as const) expect(page).toContain(c[key]);
      for (const [id, key] of [['funding-details-first', 'fundingDetails.first'], ['funding-details-last', 'fundingDetails.last'], ['funding-details-email', 'fundingDetails.email'], ['funding-details-day', 'fundingDetails.day'], ['funding-details-month', 'fundingDetails.month'], ['funding-details-year', 'fundingDetails.year']] as const) {
        expect(input(id).getAttribute('aria-label'), id).toBe(c[key]);
      }
      expect(c['fundingDetails.dob']).toMatch(locale === 'en' ? /optional/i : /לא חובה/);
    });

    it('puts each message beside its field', async () => {
      await mount(locale);
      await act(async () => void fireEvent.change(input('funding-details-day'), { target: { value: '40' } }));
      await act(async () => void fireEvent.click(screen.getByTestId('funding-details-save')));
      for (const [id, key] of [['funding-details-first', 'fundingDetails.problem.firstName'], ['funding-details-last', 'fundingDetails.problem.lastName'], ['funding-details-email', 'fundingDetails.problem.email']] as const) {
        expect(input(id).parentElement!.textContent, id).toContain(c[key]);
      }
      expect(screen.getByTestId('funding-details-dob').textContent).toContain(c['fundingDetails.problem.dateOfBirth']);
    });

    it('mirrors in Hebrew, and the email stays left to right', async () => {
      await mount(locale);
      expect(direction('funding-details-first')).toBe(locale === 'he' ? 'rtl' : 'ltr');
      expect(direction('funding-details-email')).toBe('ltr');
      expect(screen.getByTestId('funding-details-date').getAttribute('dir')).toBe(locale === 'he' ? 'rtl' : 'ltr');
    });
  });
}

describe('Funding details', () => {
  it('shows a failed read with a retry and no fields', async () => {
    await mount('en', problem(503, 'PROVIDER_UNAVAILABLE'));
    expect(screen.getByTestId('funding-details-error').textContent).toContain(COPY.en['common.retry']);
    expect(screen.queryByTestId('funding-details-first')).toBeNull();
  });

  it('forgets what was typed when the screen is left, as it is when the session ends', async () => {
    const m = await mount('en');
    await act(async () => void fireEvent.change(input('funding-details-first'), { target: { value: 'Avi' } }));
    expect(m.model.store.get().firstName).toBe('Avi');
    m.unmount();
    expect(m.model.store.get()).toMatchObject({ status: 'idle', firstName: '' });
  });
});
