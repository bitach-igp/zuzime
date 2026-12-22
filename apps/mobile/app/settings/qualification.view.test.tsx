// @vitest-environment jsdom
// T-1756 view checks through react-native-web: each status's sentence and which button shows, in English and Hebrew.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import type { MyQualification, QualificationApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createQualificationModel } from './qualification.model.ts';
import { QualificationView } from './qualification.tsx';

afterEach(cleanup);

const q = (status: MyQualification['status'], reasonCategory: MyQualification['reasonCategory'] = null): MyQualification => ({ status, reasonCategory, updatedAt: status ? '2026-12-20T10:00:00Z' : null });
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);

async function mount(locale: Locale, api: Partial<QualificationApi>) {
  const router = memoryRouter('/settings/qualification');
  const model = createQualificationModel({ qualification: api as QualificationApi, router });
  render(
    <LocaleProvider value={locale}>
      <QualificationView model={model} />
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return router;
}

const text = () => screen.getByTestId('screen-qualification').textContent ?? '';

describe('QualificationView', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: never asked shows what a review is and "Ask for a review"`, async () => {
      await mount(locale, { mine: async () => q(null), request: async () => q('pending') });
      expect(text()).toContain(COPY[locale]['qualification.none']);
      expect(screen.getByTestId('qualification-ask').textContent).toBe(COPY[locale]['qualification.ask']);
      await act(async () => void fireEvent.click(screen.getByTestId('qualification-ask')));
      expect(text()).toContain(t('qualification.pending.since', locale, { date: new Date('2026-12-20T10:00:00Z').toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' }) }));
      expect(screen.queryByTestId('qualification-ask')).toBeNull();
    });

    it(`${locale}: pending says since when; verified says confirmed; neither has a button`, async () => {
      await mount(locale, { mine: async () => q('pending') });
      expect(text()).toContain('2026');
      expect(screen.queryByTestId('qualification-ask')).toBeNull();
      cleanup();
      await mount(locale, { mine: async () => q('verified') });
      expect(text()).toContain(COPY[locale]['qualification.verified']);
      expect(screen.queryByTestId('qualification-ask')).toBeNull();
    });

    it(`${locale}: needs more says the reason and offers "Ask again"`, async () => {
      await mount(locale, { mine: async () => q('needs_more', 'evidence_unclear') });
      expect(text()).toContain(COPY[locale]['qualification.needsMore']);
      expect(text()).toContain(COPY[locale]['qualification.reason.evidence_unclear']);
      expect(screen.getByTestId('qualification-ask').textContent).toBe(COPY[locale]['qualification.askAgain']);
      expect(text()).not.toContain(COPY[locale]['qualification.support']);
    });

    it(`${locale}: rejected says the reason, points to support and has no button`, async () => {
      await mount(locale, { mine: async () => q('rejected', 'not_eligible') });
      expect(text()).toContain(COPY[locale]['qualification.rejected']);
      expect(text()).toContain(COPY[locale]['qualification.reason.not_eligible']);
      expect(text()).toContain(COPY[locale]['qualification.support']);
      expect(screen.getByTestId('screen-qualification').querySelectorAll('[role="button"], button')).toHaveLength(0);
    });

    it(`${locale}: a missing profile is said and linked to; another failure keeps the button and says so`, async () => {
      const router = await mount(locale, { mine: async () => q(null), request: () => Promise.reject(refusal(422, 'VALIDATION_FAILED', { field: 'profile' })) });
      await act(async () => void fireEvent.click(screen.getByTestId('qualification-ask')));
      expect(text()).toContain(COPY[locale]['qualification.needsProfile']);
      fireEvent.click(screen.getByText(COPY[locale]['qualification.needsProfile.open']));
      expect(router.current()).toBe('/settings/profile');
      cleanup();
      await mount(locale, { mine: async () => q(null), request: () => Promise.reject(new TypeError('offline')) });
      await act(async () => void fireEvent.click(screen.getByTestId('qualification-ask')));
      expect(text()).toContain(COPY[locale]['common.error.generic']);
      expect(screen.getByTestId('qualification-ask')).toBeTruthy();
    });

    it(`${locale}: off says it is not available, with no button`, async () => {
      await mount(locale, { mine: () => Promise.reject(refusal(404, 'FEATURE_OFF')) });
      expect(text()).toContain(COPY[locale]['qualification.unavailable']);
      expect(screen.queryByTestId('qualification-ask')).toBeNull();
    });

    it(`${locale}: a failed read offers to try again`, async () => {
      let tries = 0;
      await mount(locale, { mine: async () => (++tries === 1 ? Promise.reject(new TypeError('offline')) : q('verified')) });
      expect(text()).toContain(COPY[locale]['common.error.generic']);
      await act(async () => void fireEvent.click(screen.getByText(COPY[locale]['common.retry'])));
      expect(text()).toContain(COPY[locale]['qualification.verified']);
    });
  }

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a status this build does not know reads as not available, with no button and no code`, async () => {
      await mount(locale, { mine: async () => q('on_hold' as MyQualification['status']) });
      expect(screen.getByTestId('qualification-status').textContent).toBe(COPY[locale]['qualification.unavailable']);
      expect(screen.queryByTestId('qualification-ask')).toBeNull();
    });
  }

  it('opening the profile takes the "fill in your profile" line away, and the button is there on the way back', async () => {
    const router = await mount('en', { mine: async () => q(null), request: () => Promise.reject(refusal(422, 'VALIDATION_FAILED', { field: 'profile' })) });
    await act(async () => void fireEvent.click(screen.getByTestId('qualification-ask')));
    await act(async () => void fireEvent.click(screen.getByText(COPY.en['qualification.needsProfile.open'])));
    expect(router.current()).toBe('/settings/profile');
    expect(screen.queryByTestId('qualification-needs-profile')).toBeNull();
    expect(screen.getByTestId('qualification-ask')).toBeTruthy();
  });

  it('shows no text the server adds beyond the status, the reason and the date', async () => {
    await mount('en', { mine: async () => ({ ...q('rejected', 'other'), reviewer: 'staff-7', note: 'internal words' }) as MyQualification });
    expect(text()).not.toContain('staff-7');
    expect(text()).not.toContain('internal words');
  });
});
