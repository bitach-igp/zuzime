// @vitest-environment jsdom
// T-1136 view checks through react-native-web: the request-link screen (make, share, list, cancel), its FEATURE_OFF state with no
// control, Hebrew, the invite button on the recipient screen (hidden unless the surface answers) and a confirmation that promises no
// text; and the source rules of rtl.test.tsx for the screen.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { ApiProvider, type Api, type PayApi } from '../../src/api.ts';
import { createConsentGate } from '../../src/consent.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createPayModel } from './pay.model.ts';
import { createRequestLinkModel, type RequestLinkApi, type RequestLinkItem } from './request-link.model.ts';
import RequestLinkScreen, { RequestLinkView } from './request-link.tsx';
import { RecipientView } from './recipient.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});
const BASE = 'https://app.example.test';
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const link = (over: Partial<RequestLinkItem> = {}): RequestLinkItem => ({ id: 'link-1', status: 'open', amount: { minor: '25000', currency: 'ILS' }, expiresAt: '2026-12-14T09:00:00Z', ...over });

function mountLinks(locale: Locale, opts: { off?: boolean; existing?: RequestLinkItem[] } = {}) {
  const items = [...(opts.existing ?? [])];
  const made: { amount: unknown; note?: string }[] = [];
  const shared: string[] = [];
  const cancelled: string[] = [];
  const off = () => Promise.reject(problem('FEATURE_OFF', 404));
  const api: RequestLinkApi = {
    create: opts.off ? off : async (i) => (made.push(i), items.push(link({ id: 'link-9', amount: i.amount })), { ...link({ id: 'link-9', amount: i.amount }), token: TOKEN }),
    list: opts.off ? off : async () => ({ items }),
    cancel: async (id) => (cancelled.push(id), items.splice(0, items.length, ...items.filter((l) => l.id !== id)), link({ id, status: 'cancelled' })),
    claim: async () => Promise.reject(problem('NOT_FOUND', 404)),
  };
  const model = createRequestLinkModel({ links: api, router: memoryRouter('/pay/request-link'), linkBase: BASE, share: async (m) => void shared.push(m), locale });
  render(
    <LocaleProvider value={locale}>
      <RequestLinkView model={model} />
    </LocaleProvider>,
  );
  return { made, shared, cancelled };
}

describe('RequestLinkView', () => {
  it('marks the chosen currency as selected, with no character for it (T-1952)', async () => {
    mountLinks('en');
    await act(async () => undefined);
    const pressed = () => ['ILS', 'USD'].map((c) => screen.getByTestId(`request-link-currency-${c}`).getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false']);
    fireEvent.click(screen.getByTestId('request-link-currency-USD'));
    expect(pressed()).toEqual(['false', 'true']);
    expect(screen.getByTestId('request-link-currency').textContent).not.toContain('✓');
  });

  it('makes a link from an amount and a note, shares amount and link (never the note), lists it and cancels it', async () => {
    const m = mountLinks('en');
    await act(async () => undefined);
    expect(screen.queryByTestId('request-link-list')).toBeNull();
    fireEvent.click(screen.getByTestId('request-link-currency-USD'));
    fireEvent.change(screen.getByTestId('request-link-amount'), { target: { value: '12.50' } });
    fireEvent.change(screen.getByTestId('request-link-note'), { target: { value: 'private lunch note' } });
    await act(async () => void fireEvent.click(screen.getByTestId('request-link-create')));
    expect(m.made).toEqual([{ amount: { minor: '1250', currency: 'USD' }, note: 'private lunch note' }]);
    expect(m.shared).toEqual([`Please pay me $12.50. Open this link: ${BASE}/r#${TOKEN}`]);
    expect(m.shared[0]).not.toContain('lunch');
    expect(screen.getByTestId('request-link-notice').textContent).toBe(COPY.en['pay.link.created']);
    expect(screen.getByTestId('request-link-again')).toBeTruthy();
    expect(screen.getByTestId('request-link-list')).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByTestId('request-link-cancel-link-9')));
    expect(m.cancelled).toEqual(['link-9']);
    expect(screen.queryByTestId('request-link-list')).toBeNull();
    expect(screen.getByTestId('request-link-notice').textContent).toBe(COPY.en['pay.link.cancelled']);
  });

  it('lists only open links, each with a cancel', async () => {
    mountLinks('en', { existing: [link(), link({ id: 'link-2', status: 'claimed' }), link({ id: 'link-3', status: 'expired' })] });
    await act(async () => undefined);
    expect(screen.getByTestId('request-link-cancel-link-1')).toBeTruthy();
    expect(screen.queryByTestId('request-link-cancel-link-2')).toBeNull();
    expect(screen.queryByTestId('request-link-cancel-link-3')).toBeNull();
  });

  it('with the feature off shows one notice and no control at all', async () => {
    mountLinks('en', { off: true });
    await act(async () => undefined);
    expect(screen.getByTestId('request-link-unavailable').textContent).toBe(COPY.en['pay.link.unavailable']);
    for (const id of ['request-link-create', 'request-link-amount', 'request-link-note', 'request-link-currency', 'request-link-again', 'request-link-list']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('T-1394: before the first list read answers, only the title and a skeleton show: no form, no footer', async () => {
    const api: RequestLinkApi = { create: async () => ({ ...link(), token: TOKEN }), list: () => new Promise(() => undefined), cancel: async () => link(), claim: async () => Promise.reject(problem('NOT_FOUND', 404)) };
    const model = createRequestLinkModel({ links: api, router: memoryRouter('/'), linkBase: BASE, share: async () => undefined });
    render(
      <LocaleProvider value="en">
        <RequestLinkView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByText(COPY.en['pay.link.title'])).toBeTruthy();
    for (const id of ['request-link-create', 'request-link-amount', 'request-link-note', 'request-link-currency', 'request-link-unavailable']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('T-1394: FEATURE_OFF shows only the off line, in Hebrew too; a list shows the form', async () => {
    mountLinks('he', { off: true });
    await act(async () => undefined);
    expect(screen.getByTestId('request-link-unavailable').textContent).toBe(COPY.he['pay.link.unavailable']);
    expect(screen.queryByTestId('request-link-create')).toBeNull();
    cleanup();
    mountLinks('en');
    await act(async () => undefined);
    for (const id of ['request-link-create', 'request-link-amount', 'request-link-note', 'request-link-currency']) expect(screen.getByTestId(id), id).toBeTruthy();
    expect(screen.queryByTestId('request-link-unavailable')).toBeNull();
  });

  it('T-1394: a build with no web base URL shows the same off line as an info banner, not a danger alert', async () => {
    vi.stubEnv('EXPO_PUBLIC_LEGAL_BASE_URL', '');
    render(
      <LocaleProvider value="en">
        <ApiProvider value={{} as unknown as Api}>
          <RouterProvider value={memoryRouter('/')}>
            <RequestLinkScreen />
          </RouterProvider>
        </ApiProvider>
      </LocaleProvider>,
    );
    const banner = screen.getByTestId('request-link-unavailable');
    expect(banner.textContent).toBe(COPY.en['pay.link.unavailable']);
    expect(banner.getAttribute('role')).not.toBe('alert');
    expect(screen.queryByTestId('request-link-create')).toBeNull();
  });

  it('a too-many-links answer is a plain error and keeps the form', async () => {
    const api: RequestLinkApi = { create: async () => Promise.reject(problem('RATE_LIMITED', 429)), list: async () => ({ items: [] }), cancel: async () => link(), claim: async () => Promise.reject(problem('NOT_FOUND', 404)) };
    const model = createRequestLinkModel({ links: api, router: memoryRouter('/'), linkBase: BASE, share: async () => undefined });
    render(
      <LocaleProvider value="en">
        <RequestLinkView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('request-link-amount'), { target: { value: '5' } });
    await act(async () => void fireEvent.click(screen.getByTestId('request-link-create')));
    expect(screen.getByTestId('request-link-error').textContent).toBe(COPY.en['pay.link.tooMany']);
    expect((screen.getByTestId('request-link-amount') as HTMLInputElement).value).toBe('5');
  });

  it.each(['en', 'he'] as const)('TST-PAY-004 a consent refusal or a recovery hold that comes after the screen was left opens no other screen (%s, T-2206)', async (locale) => {
    for (const code of ['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const) {
      let refuse: () => void = () => undefined;
      const api: RequestLinkApi = {
        create: () => new Promise((_, no) => (refuse = () => no(new ApiError(403, { type: 'about:blank', title: code, status: 403, code } as ApiProblem)))),
        list: async () => ({ items: [] }),
        cancel: async () => link(),
        claim: async () => Promise.reject(problem('NOT_FOUND', 404)),
      };
      const router = memoryRouter('/pay/request-link');
      const gate = createConsentGate();
      const model = createRequestLinkModel({ links: api, router, gate, linkBase: BASE, share: async () => undefined, locale });
      const view = render(
        <LocaleProvider value={locale}>
          <RequestLinkView model={model} />
        </LocaleProvider>,
      );
      await act(async () => undefined);
      fireEvent.change(screen.getByTestId('request-link-amount'), { target: { value: '5' } });
      fireEvent.click(screen.getByTestId('request-link-create'));
      view.unmount();
      await act(async () => refuse());
      expect([router.current(), gate.get()], code).toEqual(['/pay/request-link', { pending: false }]);
    }
  });

  it('renders Hebrew copy', async () => {
    mountLinks('he', { existing: [link()] });
    await act(async () => undefined);
    expect(screen.getByText(COPY.he['pay.link.title'])).toBeTruthy();
    expect(screen.getByText(COPY.he['pay.link.intro'])).toBeTruthy();
    expect(screen.getByTestId('request-link-create').textContent).toContain(COPY.he['pay.link.create']);
    expect(screen.getByTestId('request-link-cancel-link-1').textContent).toContain(COPY.he['common.cancel']);
  });
});

describe('RecipientView invite button', () => {
  function mountRecipient(inviteAvailable: () => Promise<boolean>, locale: Locale = 'en') {
    const invites: { phone: string }[] = [];
    const notAMember = async () => Promise.reject(problem('NOT_FOUND', 404));
    const pay = { resolveRecipient: notAMember, listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }) } as unknown as PayApi;
    const model = createPayModel({ pay, router: memoryRouter('/pay/recipient'), newKey: () => 'k', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', inviteRecipient: async (i) => void invites.push(i), inviteAvailable, locale });
    render(
      <LocaleProvider value={locale}>
        <RecipientView model={model} />
      </LocaleProvider>,
    );
    return invites;
  }
  const typeAndContinue = async () => {
    fireEvent.change(screen.getByTestId('recipient-input'), { target: { value: '+972500000099' } });
    await act(async () => void fireEvent.click(screen.getByTestId('recipient-continue')));
  };

  it('appears after "not a member" when the surface answers, and the confirmation does not say a text was sent', async () => {
    const invites = mountRecipient(async () => true);
    expect(screen.queryByTestId('recipient-invite')).toBeNull();
    await typeAndContinue();
    expect(screen.getByTestId('recipient-invite').textContent).toContain(COPY.en['pay.invite.cta']);
    await act(async () => void fireEvent.click(screen.getByTestId('recipient-invite')));
    expect(invites).toEqual([{ phone: '+972500000099' }]);
    expect(screen.getByTestId('recipient-notice').textContent).toBe(COPY.en['pay.invite.sent']);
    expect(screen.getByTestId('recipient-notice').textContent).not.toMatch(/text/i);
    expect(screen.queryByTestId('recipient-invite')).toBeNull();
  });

  it('stays hidden while the invite surface is off or fails', async () => {
    mountRecipient(async () => false);
    await typeAndContinue();
    expect(screen.getByTestId('recipient-error')).toBeTruthy();
    expect(screen.queryByTestId('recipient-invite')).toBeNull();
  });

  it('shows the Hebrew button', async () => {
    mountRecipient(async () => true, 'he');
    await typeAndContinue();
    expect(screen.getByTestId('recipient-invite').textContent).toContain(COPY.he['pay.invite.cta']);
  });
});

describe('the link screen follows the component rules', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  it('uses start and end edges only, no fixed sizes, no raw Text or TextInput', () => {
    const text = fs.readFileSync(path.join(ROOT, 'app/pay/request-link.tsx'), 'utf8');
    expect(text).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
    expect(text).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
    expect(text).not.toMatch(/<(Text|TextInput)\b/);
  });
});

describe('the request link amount (T-1892, TST-PAY-001)', () => {
  it.each(['en', 'he'] as const)('"1,50" shows the field words and makes no link (%s)', async (locale) => {
    const f = mountLinks(locale);
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('request-link-amount'), { target: { value: '1,50' } });
    await act(async () => void fireEvent.click(screen.getByTestId('request-link-create')));
    expect(screen.getByText(COPY[locale]['pay.amount.invalid'])).toBeTruthy();
    expect(f.made).toEqual([]);
  });
});
