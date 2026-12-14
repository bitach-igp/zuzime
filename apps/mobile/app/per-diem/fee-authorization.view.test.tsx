// @vitest-environment jsdom
// T-1528 M8 and M9: the monthly fee authorization screen in English and Hebrew (every key present, the agreement body shown as plain text),
// and the per-diem screen's entry row only while billing.monthlyFee is on.
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FeeAuthorizationApi, FeeAuthorizationWithdrawOnly, PerDiemApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type CopyKey, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createFeeAuthorizationModel } from './fee-authorization.model.ts';
import { FeeAuthorizationView } from './fee-authorization.tsx';
import { createPerDiemModel } from './per-diem.model.ts';
import { PerDiemView } from './index.tsx';
import { fmt } from '../(tabs)/home.model.ts';

afterEach(cleanup);
const settle = () => act(async () => undefined);
const BODY = 'I authorize <b>Zuz</b> https://x.example';

function mountFee(locale: Locale, opts: { live?: boolean; fee?: string; placeholder?: boolean; withdrawOnly?: boolean } = {}) {
  const calls: string[] = [];
  let revoked = false;
  const api: FeeAuthorizationApi = {
    async get() {
      if (opts.withdrawOnly) {
        if (revoked) throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' });
        return { enabled: false as const, agreement: { version: 2, title: { en: 'Monthly fee', he: 'דמי חודש' }, fee: { minor: '500', currency: 'USD' } }, live: { id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: 2, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z' } } satisfies FeeAuthorizationWithdrawOnly;
      }
      return {
        enabled: true as const,
        agreement: { version: 2, title: { en: 'Monthly fee', he: 'דמי חודש' }, body: { en: BODY, he: 'גוף ההסכם' }, fee: { minor: opts.fee ?? '500', currency: 'USD' }, hash: 'c'.repeat(64), placeholder: opts.placeholder ?? false, effectiveAt: '2026-12-01T00:00:00Z' },
        live: opts.live ? { id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: 2, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z' } : null,
      };
    },
    async grant(_id, body) {
      calls.push(`grant:${body.locale}`);
      return { id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: 2, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z' };
    },
    async revoke() {
      calls.push('revoke');
      revoked = true;
      return { id: '0190aaaa-0000-7000-8000-0000000000a1', agreementVersion: 2, fee: { minor: '500', currency: 'USD' }, grantedAt: '2026-12-10T08:00:00Z', revokedAt: '2026-12-11T08:00:00Z' };
    },
  };
  const model = createFeeAuthorizationModel({ feeAuthorization: api, enrolmentId: 'e1', locale, newKey: () => 'key-0123456789' });
  render(
    <LocaleProvider value={locale}>
      <FeeAuthorizationView model={model} />
    </LocaleProvider>,
  );
  return { calls };
}

describe('WM6 and WM7 withdraw-only (T-1538)', () => {
  it.each(['en', 'he'] as const)('%s: WM6 withdrawOnly shows the title, fee, date and Withdraw, with no Authorize, toggle or agreement body', async (locale) => {
    const { calls } = mountFee(locale, { withdrawOnly: true });
    await settle();
    expect(document.body.textContent).not.toMatch(/\bfeeAuth\./);
    expect(screen.getByTestId('screen-fee-auth')).toBeTruthy();
    expect(screen.getByText(locale === 'en' ? 'Monthly fee' : 'דמי חודש')).toBeTruthy();
    expect(screen.getByTestId('fee-auth-fee').textContent).toContain(fmt({ minor: 500n, currency: 'USD' }, locale));
    expect(screen.getByTestId('fee-auth-live').textContent).toMatch(locale === 'en' ? /Authorized on/ : /אושר ב/);
    expect(screen.getByText(COPY[locale]['feeAuth.withdrawOnlyIntro'])).toBeTruthy();
    expect(screen.queryByTestId('fee-auth-authorize')).toBeNull();
    expect(screen.queryByTestId('fee-auth-agree')).toBeNull();
    expect(screen.queryByTestId('fee-auth-body')).toBeNull();
    expect(screen.queryByTestId('fee-auth-language')).toBeNull();
    fireEvent.click(screen.getByTestId('fee-auth-revoke'));
    await settle();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByTestId('fee-auth-revoke-confirm'));
    await settle();
    expect(calls).toEqual(['revoke']);
  });

  it.each(['en', 'he'] as const)('%s: WM7 withdrawn shows the confirmation and nothing to tap', async (locale) => {
    mountFee(locale, { withdrawOnly: true });
    await settle();
    fireEvent.click(screen.getByTestId('fee-auth-revoke'));
    await settle();
    fireEvent.click(screen.getByTestId('fee-auth-revoke-confirm'));
    await settle();
    expect(screen.getByTestId('screen-fee-auth-withdrawn')).toBeTruthy();
    expect(screen.getByText(COPY[locale]['feeAuth.withdrawn'])).toBeTruthy();
    expect(screen.queryByTestId('fee-auth-revoke')).toBeNull();
    expect(screen.queryByTestId('fee-auth-authorize')).toBeNull();
  });
});

describe('M8 FeeAuthorizationView', () => {
  it.each(['en', 'he'] as const)('%s: copy resolves to real text, the body is verbatim, nothing starts agreed', async (locale) => {
    const { calls } = mountFee(locale);
    await settle();
    expect(document.body.textContent).not.toMatch(/\bfeeAuth\./);
    expect(screen.getByText(COPY[locale]['feeAuth.title'] as string)).toBeTruthy();
    const body = screen.getByTestId('fee-auth-body').textContent;
    expect(body).toBe(locale === 'en' ? BODY : 'גוף ההסכם');
    expect(document.querySelector('b')).toBeNull();
    expect(document.querySelector('a')).toBeNull();
    const agreed = () => screen.getByTestId('fee-auth-agree').querySelector<HTMLInputElement>('input')?.checked;
    expect(agreed()).toBe(false);
    expect(screen.getByText(COPY[locale]['feeAuth.none'] as string)).toBeTruthy();
    fireEvent.click(screen.getByTestId('fee-auth-authorize'));
    await settle();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByTestId('fee-auth-agree'));
    await settle();
    expect(agreed()).toBe(true);
    fireEvent.click(screen.getByTestId('fee-auth-authorize'));
    await settle();
    expect(calls).toEqual([`grant:${locale}`]);
  });

  it('Hebrew runs right to left', async () => {
    mountFee('he');
    await settle();
    expect(getComputedStyle(screen.getByTestId('fee-auth-body')).direction).toBe('rtl');
  });

  it('every feeAuth key is mirrored with the same placeholders', () => {
    const keys = (Object.keys(COPY.en) as CopyKey[]).filter((k) => k.startsWith('feeAuth.'));
    expect(keys.length).toBeGreaterThanOrEqual(18);
    for (const k of keys) {
      expect(COPY.he[k], k).toBeTruthy();
      expect(COPY.he[k].match(/\{\w+\}/g)?.sort(), k).toEqual(COPY.en[k].match(/\{\w+\}/g)?.sort());
    }
  });

  it('zero fee shows the no-fee line; a placeholder shows the draft banner; live shows revoke and its confirm', async () => {
    mountFee('en', { fee: '0', placeholder: true, live: true });
    await settle();
    expect(screen.getByText(COPY.en['feeAuth.noFee'])).toBeTruthy();
    expect(screen.getByTestId('fee-auth-draft')).toBeTruthy();
    expect(screen.getByTestId('fee-auth-live').textContent).toContain('Authorized on');
    expect(screen.queryByTestId('fee-auth-authorize')).toBeNull();
  });

  it('revoke is always offered while live, asks first, then calls', async () => {
    const { calls } = mountFee('en', { live: true });
    await settle();
    fireEvent.click(screen.getByTestId('fee-auth-revoke'));
    await settle();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByTestId('fee-auth-revoke-confirm'));
    await settle();
    expect(calls).toEqual(['revoke']);
  });
});

function mountPerDiem(features: Record<string, boolean> | 'fails', withdrawOnly = false) {
  const api = {
    async list() {
      return { items: [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: false }] };
    },
    async report(_id: string, month: string) {
      return { month, account: { status: 'open', balance: { minor: '100', currency: 'USD' }, available: { minor: '100', currency: 'USD' } }, totals: { in: { minor: '0', currency: 'USD' }, out: { minor: '0', currency: 'USD' }, count: 0 }, rows: [] };
    },
    async funder() {
      return { candidates: [] };
    },
  } as unknown as PerDiemApi;
  const router = memoryRouter('/per-diem?enrolment=e1');
  const feeAuthorization = { async get() { if (withdrawOnly) return { enabled: false, agreement: { version: 2, title: { en: 'x', he: 'x' }, fee: { minor: '500', currency: 'USD' } }, live: {} }; throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' }); } } as unknown as FeeAuthorizationApi;
  const flagOn = async () => (features === 'fails' ? Promise.reject(new Error('down')) : features['billing.monthlyFee'] === true);
  const model = createPerDiemModel({ perDiem: api, router, now: () => new Date('2026-12-09T10:00:00Z'), newKey: () => 'key-0123456789', enrolmentId: 'e1', fee: { feeAuthorization, flagOn } });
  render(
    <LocaleProvider value="en">
      <RouterProvider value={router}>
        <PerDiemView model={model} enrolmentId="e1" />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { router };
}

describe('M9 per-diem entry row', () => {
  it('shown only while billing.monthlyFee is on, and it opens the screen for this enrolment', async () => {
    const on = mountPerDiem({ 'billing.monthlyFee': true });
    await settle();
    fireEvent.click(screen.getByTestId('per-diem-fee-auth'));
    expect(on.router.current()).toBe('/per-diem/fee-authorization?id=e1');
    expect(screen.getByText(COPY.en['feeAuth.title'])).toBeTruthy();
  });
  it.each([{ 'billing.monthlyFee': false }, {}, 'fails' as const])('hidden when the flag is off, missing or unreadable (%o)', async (features) => {
    mountPerDiem(features);
    await settle();
    expect(screen.getByTestId('screen-per-diem')).toBeTruthy();
    expect(screen.queryByTestId('per-diem-fee-auth')).toBeNull();
  });
  it('flag off with a live authorization: the row shows the withdraw-only subtitle and opens the screen', async () => {
    const m = mountPerDiem({ 'billing.monthlyFee': false }, true);
    await settle();
    expect(screen.getByTestId('per-diem-fee-auth').textContent).toContain(COPY.en['feeAuth.withdrawOnlyRow']);
    fireEvent.click(screen.getByTestId('per-diem-fee-auth'));
    expect(m.router.current()).toBe('/per-diem/fee-authorization?id=e1');
  });
});
