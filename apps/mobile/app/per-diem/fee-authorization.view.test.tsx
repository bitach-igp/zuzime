// @vitest-environment jsdom
// T-1528 M8 and M9: the monthly fee authorization screen in English and Hebrew (every key present, the agreement body shown as plain text),
// and the per-diem screen's entry row only while billing.monthlyFee is on.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FeeAuthorizationApi, PerDiemApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type CopyKey, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createFeeAuthorizationModel } from './fee-authorization.model.ts';
import { FeeAuthorizationView } from './fee-authorization.tsx';
import { createPerDiemModel } from './per-diem.model.ts';
import { PerDiemView } from './index.tsx';

afterEach(cleanup);
const settle = () => act(async () => undefined);
const BODY = 'I authorize <b>Zuz</b> https://x.example';

function mountFee(locale: Locale, opts: { live?: boolean; fee?: string; placeholder?: boolean } = {}) {
  const calls: string[] = [];
  const api: FeeAuthorizationApi = {
    async get() {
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

function mountPerDiem(features: Record<string, boolean> | 'fails') {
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
  const model = createPerDiemModel({ perDiem: api, router, now: () => new Date('2026-12-09T10:00:00Z'), newKey: () => 'key-0123456789', enrolmentId: 'e1' });
  const capabilities = async () => (features === 'fails' ? Promise.reject(new Error('down')) : ({ features }) as never);
  render(
    <LocaleProvider value="en">
      <RouterProvider value={router}>
        <PerDiemView model={model} capabilities={capabilities} enrolmentId="e1" />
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
});
