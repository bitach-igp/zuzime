// @vitest-environment jsdom
// T-1750 (REQ-PAY-004): the inbox rendered in English and Hebrew. Cancel sits on open rows the member asked for, asks before any call,
// and is not in the history. T-1751 (REQ-PAY-008): a request to pay says who is asking, as plain text.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi, PaymentRequest } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { InboxView } from './inbox.tsx';
import { askLine, createPayModel, formatMoney } from './pay.model.ts';

afterEach(cleanup);
const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const row = (id: string, requester: string, status: PaymentRequest['status'] = 'open'): PaymentRequest => ({ id, requesterPartyId: requester, payerPartyId: requester === ME ? BOB : ME, amount: { minor: '700', currency: 'ILS' }, status, createdAt: '2026-11-10T09:00:00Z', expiresAt: '2026-11-24T09:00:00Z' });

async function mount(locale: Locale, requests: PaymentRequest[] = [row('asked', ME), row('owed', BOB), row('old', ME, 'paid')], over: Partial<PayApi> = {}) {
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
    ...over,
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

describe.each(['en', 'he'] as const)('InboxView who is asking (T-1751, REQ-PAY-008) (%s)', (locale) => {
  const MARKUP = '<b>Avi</b> {amount} $& &amp;';
  const amount = formatMoney({ minor: '700', currency: 'ILS' }, locale);
  const plain = (v: string | null) => (v ?? '').replace(/[\u2068\u2069]/g, '');
  const cardText = () => plain(screen.getByTestId('inbox-owed-owed').textContent);

  it('the owed card names who asks and the amount, or a Zuz member when no name is set', async () => {
    await mount(locale, [{ ...row('owed', BOB), requesterName: 'Avi E.' }]);
    expect(cardText()).toContain(locale === 'en' ? `Avi E. asks for ${amount}` : `בקשה מאת Avi E.: ${amount}`);
    cleanup();
    await mount(locale, [row('owed', BOB)]);
    expect(cardText()).toContain(locale === 'en' ? `A Zuz member asks for ${amount}` : `בקשה מאת חבר בזוז: ${amount}`);
  });

  it('shows a name and a note with markup as written, as text', async () => {
    await mount(locale, [{ ...row('owed', BOB), requesterName: MARKUP, note: '<i>dinner</i>' }]);
    const card = screen.getByTestId('inbox-owed-owed');
    expect(cardText()).toContain(MARKUP);
    expect(cardText()).toContain('<i>dinner</i>');
    expect(cardText()).toContain(amount);
    expect(card.querySelector('b, i')).toBeNull();
  });

  it('a long name is whole and wraps, with the whole amount after it in the same text', async () => {
    const long = `${'א'.repeat(40)} ב.`;
    const r = { ...row('owed', BOB), requesterName: long };
    await mount(locale, [r]);
    const line = screen.getByText(askLine(r, locale), { normalizer: (t) => t });
    expect(plain(line.textContent)).toContain(long);
    expect(plain(line.textContent).endsWith(amount)).toBe(true);
    const style = getComputedStyle(line);
    expect(style.whiteSpace).toBe('pre-wrap');
    expect(style.getPropertyValue('-webkit-line-clamp')).toBe('none');
  });

  it('keeps the name in the history of a request paid or declined, beside the note, and adds none where there is none', async () => {
    const by = COPY[locale]['pay.inbox.askedBy'];
    await mount(locale, [
      { ...row('paid', BOB, 'paid'), requesterName: 'Avi E.', note: 'coffee' },
      { ...row('declined', BOB, 'declined'), requesterName: 'Dana L.' },
      row('mine', ME, 'paid'),
    ]);
    const text = plain(screen.getByTestId('inbox-history').textContent);
    expect(text).toContain(by.replace('{name}', 'Avi E.'));
    expect(plain(screen.getByTestId('inbox-note-paid').textContent)).toBe(COPY[locale]['pay.inbox.note'].replace('{note}', 'coffee'));
    expect(text).toContain(by.replace('{name}', 'Dana L.'));
    expect(text.split(by.replace('{name}', '')).length - 1).toBe(2);
  });
});

describe.each(['en', 'he'] as const)('accept and decline say who and how much (%s, T-1952, TST-UX-001)', (locale) => {
  it('names each button, so two requests are told apart', async () => {
    const big = { ...row('big', BOB), requesterName: 'Dana L.', amount: { minor: '9900', currency: 'ILS' as const } };
    await mount(locale, [{ ...row('owed', BOB), requesterName: 'Avi E.' }, big]);
    for (const [id, r] of [['owed', { ...row('owed', BOB), requesterName: 'Avi E.' }], ['big', big]] as const) {
      const amount = formatMoney(r.amount, locale);
      const name = (kind: string) => screen.getByTestId(`inbox-${kind}-${id}`).getAttribute('aria-label');
      expect(name('pay')).toBe(`${COPY[locale]['pay.inbox.pay'].replace('{amount}', amount)}. ${askLine(r, locale)}`);
      expect(name('decline')).toBe(`${COPY[locale]['pay.inbox.decline']}. ${askLine(r, locale)}`);
      // What is seen stays short.
      expect(screen.getByTestId(`inbox-decline-${id}`).textContent).toBe(COPY[locale]['pay.inbox.decline']);
    }
    expect(screen.getByRole('heading', { name: COPY[locale]['pay.inbox.owed'] })).toBeTruthy();
  });
});

describe.each(['en', 'he'] as const)('InboxView a request whose payment is on its way (T-2101, REQ-PAY-004) (%s)', (locale) => {
  const onItsWay = (id: string, requester: string): PaymentRequest => ({ ...row(id, requester), transferId: 't' });

  it('tells the payer, and offers neither pay nor decline', async () => {
    await mount(locale, [onItsWay('owed', BOB)]);
    expect(screen.getByTestId('inbox-owed-owed').textContent).toContain(COPY[locale]['pay.inbox.onItsWay.owed']);
    expect(screen.queryByTestId('inbox-pay-owed')).toBeNull();
    expect(screen.queryByTestId('inbox-decline-owed')).toBeNull();
    expect(screen.queryByTestId('inbox-history')).toBeNull();
    expect(screen.queryByText(COPY[locale]['pay.inbox.status.paid'])).toBeNull();
  });

  it('tells the requester, and offers no cancel', async () => {
    await mount(locale, [onItsWay('asked', ME)]);
    expect(screen.getByTestId('inbox-asked-asked').textContent).toContain(COPY[locale]['pay.inbox.onItsWay.asked']);
    expect(screen.queryByTestId('inbox-cancel-asked')).toBeNull();
    expect(screen.queryByTestId('inbox-history')).toBeNull();
  });

  it.each(['cancel', 'decline'] as const)('a %s refused because the payment is on its way says that, not that the request is gone', async (verb) => {
    const requester = verb === 'cancel' ? ME : BOB;
    let items = [row('r', requester)];
    const refuse = async (): Promise<never> => {
      items = [onItsWay('r', requester)];
      throw Object.assign(new Error('refused'), { status: 409, problem: { status: 409, code: 'IDEMPOTENCY_CONFLICT', requestStatus: 'open' } });
    };
    await mount(locale, items, { listRequests: async () => ({ items }), cancelRequest: refuse, declineRequest: refuse });
    if (verb === 'cancel') {
      fireEvent.click(screen.getByTestId('inbox-cancel-r'));
      await act(async () => void fireEvent.click(screen.getByTestId('inbox-cancel-yes-r')));
    } else await act(async () => void fireEvent.click(screen.getByTestId('inbox-decline-r')));
    expect(screen.getByTestId(`inbox-${verb === 'cancel' ? 'asked' : 'owed'}-r`).textContent).toContain(COPY[locale][`pay.inbox.onItsWay.${verb === 'cancel' ? 'asked' : 'owed'}`]);
    expect(screen.queryByTestId('inbox-error')).toBeNull();
  });
});

describe.each(['en', 'he'] as const)("InboxView a note stands apart from the app's own lines (T-2206, TST-PAY-004, REQ-PAY-008) (%s)", (locale) => {
  const by = COPY[locale]['pay.inbox.askedBy'].replace('{name}', '\u2068Dana L.\u2069');
  const theirs = COPY[locale]['pay.inbox.expired.theirs'];
  // Line breaks, direction marks and words like the app's own lines.
  const SENT = `lunch\n\u202E\u2069${by}\r\n\u2028${theirs}\u2029\u200F end`;
  const SHOWN = `lunch ${by.replace(/[\u2068\u2069]/g, '')} ${theirs} end`;
  const marked = COPY[locale]['pay.inbox.note'].replace('{note}', `\u2068${SHOWN}\u2069`);
  const ROWS: [string, PaymentRequest][] = [
    ['an owed card', row('r', BOB)],
    ['an asked card', row('r', ME)],
    ['a paid row', row('r', BOB, 'paid')],
    ['an expired row of another', row('r', BOB, 'expired')],
    ['an expired row of mine', row('r', ME, 'expired')],
  ];

  it.each(ROWS)('%s: the note is one marked and isolated line of its own, with a name and without', async (_name, base) => {
    for (const requesterName of ['Avi E.', undefined]) {
      await mount(locale, [{ ...base, ...(requesterName ? { requesterName } : {}), note: SENT }]);
      const note = screen.getByTestId('inbox-note-r');
      expect(note.textContent, requesterName).toBe(marked);
      // Nothing of it is in any other text, nor in what a control is called.
      const rest = Array.from(document.querySelectorAll('*')).filter((el) => el !== note && el.children.length === 0).map((el) => el.textContent ?? '');
      expect(rest.filter((x) => x.includes('lunch')), requesterName).toEqual([]);
      expect(Array.from(document.querySelectorAll('[aria-label]')).filter((el) => el.getAttribute('aria-label')!.includes('lunch'))).toEqual([]);
      cleanup();
    }
  });

  it('a note of marks and line breaks alone shows no line', async () => {
    await mount(locale, [{ ...row('r', BOB), note: '\u200F\n\u202E ' }]);
    expect(screen.queryByTestId('inbox-note-r')).toBeNull();
  });
});
