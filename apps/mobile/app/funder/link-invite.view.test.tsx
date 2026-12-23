// @vitest-environment jsdom
// T-1375 TST-WAL-015: the free invite screen over the model and a fake FundingLinkApi, in English and Hebrew.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FundingLinkApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createLinkInviteModel } from './link-invite.model.ts';
import { LinkInviteView } from './link-invite.tsx';

afterEach(cleanup);
const settle = () => act(async () => undefined);
type Inv = Awaited<ReturnType<FundingLinkApi['invites']>>['items'][number];

function mount(locale: Locale, opts: { fail?: Error } = {}) {
  let items: Inv[] = [
    { id: 'i1', memberName: '<b>Dana</b>', contactKind: 'phone', contact: '•••• 0101', status: 'open', createdAt: '2026-12-10T09:00:00Z', expiresAt: '2026-12-17T09:00:00Z' },
    { id: 'i2', memberName: 'Old', contactKind: 'email', contact: 'o•••@example.com', status: 'expired', createdAt: '2026-11-01T09:00:00Z', expiresAt: '2026-11-08T09:00:00Z' },
  ];
  const links: Pick<FundingLinkApi, 'invite' | 'invites' | 'cancel'> = {
    async invite(body) {
      if (opts.fail) throw opts.fail;
      const row: Inv = { id: 'i3', memberName: body.memberName, contactKind: 'phone', contact: '•••• 0102', status: 'open', createdAt: '2026-12-10T10:00:00Z', expiresAt: '2026-12-17T10:00:00Z' };
      items = [row, ...items];
      return row;
    },
    invites: async () => ({ items }),
    async cancel(id) {
      items = items.map((i) => (i.id === id ? { ...i, status: 'cancelled' as const } : i));
      return items.find((i) => i.id === id)!;
    },
  };
  const router = memoryRouter('/funder/link-invite');
  const model = createLinkInviteModel({ links, router, newKey: () => 'key-0123456789' });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <LinkInviteView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { router };
}

describe('LinkInviteView (T-1375, TST-WAL-015)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: the form, the sent line, and open rows with masked contacts only`, async () => {
      mount(locale);
      await settle();
      const c = COPY[locale];
      expect(screen.getByText(c['linkInvite.title'])).toBeTruthy();
      expect(screen.getByLabelText(c['linkInvite.name'])).toBeTruthy();
      expect(screen.getByLabelText(c['linkInvite.phone'])).toBeTruthy();
      expect(screen.getByTestId('link-invite-row-i1').textContent).toContain('•••• 0101');
      expect(screen.getByTestId('link-invite-row-i1').textContent).toContain('<b>Dana</b>');
      expect(document.querySelector('b')).toBeNull();
      expect(screen.queryByTestId('link-invite-row-i2')).toBeNull();
      fireEvent.change(screen.getByLabelText(c['linkInvite.name']), { target: { value: 'Eli' } });
      fireEvent.change(screen.getByLabelText(c['linkInvite.phone']), { target: { value: '+15555550102' } });
      fireEvent.click(screen.getByTestId('link-invite-send'));
      await settle();
      expect(screen.getByTestId('link-invite-notice').textContent).toContain(c['linkInvite.sent']);
      expect(screen.getByTestId('link-invite-row-i3').textContent).toContain('•••• 0102');
      expect(document.body.textContent).not.toMatch(/\blinkInvite\./);
      fireEvent.click(screen.getByTestId('link-invite-cancel-i3'));
      await settle();
      expect(screen.queryByTestId('link-invite-row-i3')).toBeNull();
    });
  }

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: the plain note, the expiry label on an open row, and the open-invite line on a 409`, async () => {
      mount(locale, { fail: Object.assign(new Error('x'), { code: 'IDEMPOTENCY_CONFLICT', status: 409 }) });
      await settle();
      const c = COPY[locale];
      expect(screen.getByText(c['linkInvite.about'])).toBeTruthy();
      const date = new Date('2026-12-17T09:00:00Z').toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short' });
      expect(screen.getByTestId('link-invite-row-i1').textContent).toContain(t('linkInvite.expires', locale, { date }));
      fireEvent.change(screen.getByLabelText(c['linkInvite.name']), { target: { value: 'Eli' } });
      fireEvent.change(screen.getByLabelText(c['linkInvite.phone']), { target: { value: '+15555550102' } });
      fireEvent.click(screen.getByTestId('link-invite-send'));
      await settle();
      expect(screen.getByTestId('link-invite-error').textContent).toContain(c['linkInvite.openExists']);
      expect(document.body.textContent).not.toMatch(/\blinkInvite\./);
    });
  }

  it('403 shows the verify sentence and a button to /kyc, keeping the form', async () => {
    const { router } = mount('en', { fail: Object.assign(new Error('x'), { code: 'FORBIDDEN', status: 403 }) });
    await settle();
    fireEvent.change(screen.getByLabelText(COPY.en['linkInvite.name']), { target: { value: 'Eli' } });
    fireEvent.change(screen.getByLabelText(COPY.en['linkInvite.phone']), { target: { value: '+15555550102' } });
    fireEvent.click(screen.getByTestId('link-invite-send'));
    await settle();
    expect(screen.getByTestId('link-invite-error').textContent).toContain(COPY.en['linkInvite.verify']);
    expect((screen.getByLabelText(COPY.en['linkInvite.name']) as HTMLInputElement).value).toBe('Eli');
    fireEvent.click(screen.getByTestId('link-invite-verify'));
    expect(router.current()).toBe('/kyc');
  });
});

describe('the new look (T-1955, TST-UX-001)', () => {
  it('an open invite is an avatar and a name, and the way to reach them is one choice of two', async () => {
    mount('en');
    await settle();
    expect(screen.getByTestId('link-invite-row-i1-avatar')).toBeTruthy();
    const phone = screen.getByTestId('link-invite-kind-phone');
    const email = screen.getByTestId('link-invite-kind-email');
    expect([phone.getAttribute('role'), phone.getAttribute('aria-checked'), email.getAttribute('aria-checked')]).toEqual(['radio', 'true', 'false']);
    expect(email.getAttribute('aria-label')).toBe(COPY.en['funder.invite.kind.email']);
    fireEvent.click(email);
    await settle();
    expect(email.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('link-invite-email')).toBeTruthy();
  });
});
