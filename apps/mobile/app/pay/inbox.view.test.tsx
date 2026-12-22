// @vitest-environment jsdom
// T-1750 (REQ-PAY-004): the inbox rendered in English and Hebrew. Cancel sits on open rows the member asked for, asks before any call,
// and is not in the history.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi, PaymentRequest } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { InboxView } from './inbox.tsx';
import { createPayModel, formatMoney } from './pay.model.ts';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const row = (id: string, requester: string, status: PaymentRequest['status'] = 'open'): PaymentRequest => ({ id, requesterPartyId: requester, payerPartyId: requester === ME ? BOB : ME, amount: { minor: '700', currency: 'ILS' }, status, createdAt: '2026-11-10T09:00:00Z', expiresAt: '2026-11-24T09:00:00Z' });

async function mount(locale: Locale, requests: PaymentRequest[] = [row('asked', ME), row('owed', BOB), row('old', ME, 'paid')]) {
  const calls: string[] = [];
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    lastRecipientContext: unused,
    organizations: unused,
    listAccounts: async () => ({ items: [] }),
    listRequests: async () => ({ items: requests }),
    resolveRecipient: unused,
    preview: unused,
    send: unused,
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
    cancelRequest: async (id, key) => {
      calls.push(`${id}:${key}`);
      return row(id, ME, 'cancelled');
    },
  };
  const model = createPayModel({ pay: api, router: memoryRouter('/pay/inbox'), newKey: () => 'k', now: () => new Date(), me: ME, locale });
  render(
    <LocaleProvider value={locale}>
      <InboxView model={model} me={ME} />
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return calls;
}

describe.each(['en', 'he'] as const)('InboxView cancel request (%s)', (locale) => {
  it('offers the action on open asked rows only', async () => {
    await mount(locale);
    expect(screen.getByTestId('inbox-cancel-asked').textContent).toBe(COPY[locale]['pay.inbox.cancel']);
    expect(screen.queryByTestId('inbox-cancel-owed')).toBeNull();
    expect(screen.queryByTestId('inbox-cancel-old')).toBeNull();
    expect(screen.getByTestId('inbox-history').textContent).not.toContain(COPY[locale]['pay.inbox.cancel']);
    expect(screen.getByTestId('inbox-pay-owed')).toBeTruthy();
    expect(screen.getByTestId('inbox-decline-owed')).toBeTruthy();
  });

  it('shows each history row with its own status, once', async () => {
    await mount(locale, [row('new', ME, 'paid'), { ...row('older', ME, 'cancelled'), createdAt: '2026-11-01T09:00:00Z' }]);
    expect(screen.getAllByText(COPY[locale]['pay.inbox.status.paid'])).toHaveLength(1);
    expect(screen.getAllByText(COPY[locale]['pay.inbox.status.cancelled'])).toHaveLength(1);
    // The Hebrew status is the feminine form; the masculine one is nowhere on the screen.
    if (locale === 'he') expect(screen.queryByText('שולם')).toBeNull();
  });

  it('names the amount in each cancel button label, so rows are told apart', async () => {
    await mount(locale, [row('small', ME), { ...row('big', ME), amount: { minor: '9900', currency: 'ILS' } }]);
    for (const [id, minor] of [['small', '700'], ['big', '9900']] as const) {
      const amount = formatMoney({ minor, currency: 'ILS' }, locale);
      expect(screen.getByTestId(`inbox-cancel-${id}`).getAttribute('aria-label')).toBe(COPY[locale]['pay.inbox.cancel.label'].replace('{amount}', amount));
    }
  });

  it('asks in place before any call, keeps on request, and shows Cancelled in the history once confirmed', async () => {
    const calls = await mount(locale);
    fireEvent.click(screen.getByTestId('inbox-cancel-asked'));
    expect(screen.getByTestId('inbox-cancel-confirm-asked').textContent).toContain(COPY[locale]['pay.inbox.cancel.confirm']);
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByTestId('inbox-cancel-keep-asked'));
    expect(screen.queryByTestId('inbox-cancel-confirm-asked')).toBeNull();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByTestId('inbox-cancel-asked'));
    await act(async () => void fireEvent.click(screen.getByTestId('inbox-cancel-yes-asked')));
    expect(calls).toEqual(['asked:cancel-request-asked']);
    expect(screen.queryByTestId('inbox-asked')).toBeNull();
    expect(screen.getByTestId('inbox-history').textContent).toContain(COPY[locale]['pay.inbox.status.cancelled']);
    expect(screen.queryByTestId('inbox-cancel-asked')).toBeNull();
  });
});
