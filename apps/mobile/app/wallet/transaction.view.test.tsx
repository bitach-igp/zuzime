// @vitest-environment jsdom
// T-1749 (REQ-PAY-003, REQ-PAY-008, REQ-WAL-008): the transaction screen in English and Hebrew. A held payment shows until when it waits and
// can be taken back after one question; the other member's name and note are text; every other row is as it was.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import { ApiProvider, type Account, type Api, type Transaction, type Transfer } from '../../src/api.ts';
import { NowProvider } from '../../src/clock.ts';
import { COPY, intlLocale, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { createHomeModel } from '../(tabs)/home.model.ts';
import { WalletView } from './index.tsx';
import TransactionScreen from './transaction.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  unansweredAsks.clear();
});

const UNTIL = '2026-11-10T11:00:00.000Z';
const NOTE = '<b>dinner</b> {until} $& &amp; אבג';
const HELD: Transaction = { id: 'row', kind: 'p2p', direction: 'out', amount: { minor: '60000', currency: 'ILS' }, at: '2026-11-10T09:00:00Z', state: 'pending', transferId: 't-1', holdReleasesAt: UNTIL, counterparty: '<i>Avi</i> E.', untrusted: { note: NOTE } };
const { holdReleasesAt: _until, ...ENDED } = HELD;
const CARD: Transaction = { id: 'row', kind: 'card', direction: 'out', amount: { minor: '1200', currency: 'ILS' }, at: '2026-11-10T08:00:00Z', state: 'settled', counterparty: 'Café Nimrod', untrusted: { merchant: 'Nimrod', note: 'table 4' } };
const plain = (v: string | null) => (v ?? '').replace(/[\u2068\u2069]/g, '');
const purse = (available: string, holds: string): Account => ({ id: 'a1', currency: 'ILS', settled: { minor: '60000', currency: 'ILS' }, holds: { minor: holds, currency: 'ILS' }, available: { minor: available, currency: 'ILS' } });

/** `rows`: what each load of the purse answers in turn, the last one from then on. */
async function mount(locale: Locale, rows: Transaction[], cancel: () => Promise<Transfer> = async () => ({ id: 't-1', state: 'cancelled' }) as unknown as Transfer) {
  const calls: [string, string][] = [];
  const clock = { at: new Date('2026-11-10T09:30:00Z') };
  let loads = 0;
  const off = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
  const offAll = new Proxy({}, { get: () => off });
  const api = new Proxy(
    {
      wallet: { listAccounts: async () => ({ items: [purse('0', '60000')] }), listTransactions: async () => ({ items: [rows[Math.min((loads += 1), rows.length) - 1]!] }) },
      kyc: { status: async () => ({ status: 'approved', approvedTier: 'T2' }) },
      cards: { listCards: async () => ({ items: [] }) },
      pay: {
        cancelTransfer: (id: string, key: string) => {
          calls.push([id, key]);
          return cancel();
        },
      },
    } as Record<string, unknown>,
    { get: (target, name) => target[name as string] ?? offAll },
  ) as unknown as Api;
  render(
    <ApiProvider value={api}>
      <SessionProvider value={memorySession('d')}>
        <NowProvider value={() => clock.at}>
          <RouterProvider value={memoryRouter()}>
            <LocaleProvider value={locale}>
              <ParamsProvider value={{ id: 'row', account: 'a1' }}>
                <TransactionScreen />
              </ParamsProvider>
            </LocaleProvider>
          </RouterProvider>
        </NowProvider>
      </SessionProvider>
    </ApiProvider>,
  );
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return { calls, clock, loads: () => loads };
}
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

describe.each(['en', 'he'] as const)('TransactionView held payment (T-1749) (%s)', (locale) => {
  const copy = COPY[locale];

  it('shows until when it is on hold and the button, asks before the call, and shows what the server then says', async () => {
    const { calls, loads } = await mount(locale, [HELD, { ...ENDED, state: 'reversed' }]);
    const before = loads();
    expect(screen.getByTestId('tx-hold').textContent).toBe(t('pay.hold.banner', locale, { until: new Date(UNTIL).toLocaleString(intlLocale(locale)) }));
    expect(screen.getByTestId('tx-cancel').textContent).toBe(copy['pay.hold.cancel']);
    expect(screen.queryByTestId('tx-cancel-confirm')).toBeNull();
    await press('tx-cancel');
    expect(screen.getByTestId('tx-cancel-confirm').textContent).toBe(copy['tx.hold.confirm']);
    expect(calls).toEqual([]);
    await press('tx-cancel-keep');
    expect(screen.queryByTestId('tx-cancel-confirm')).toBeNull();
    await press('tx-cancel');
    await press('tx-cancel-yes');
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('t-1');
    expect(loads()).toBe(before + 1);
    expect(screen.getByTestId('tx-word').textContent).toBe(copy['pay.hold.cancelled']);
    const text = screen.getByTestId('screen-tx').textContent;
    expect(text).toContain(copy['tx.state.reversed']);
    expect(text).not.toContain(copy['tx.state.pending']);
    for (const id of ['tx-hold', 'tx-cancel', 'tx-cancel-confirm']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('a payment released meanwhile is said to have gone through', async () => {
    const conflict = new ApiError(409, { type: 'about:blank', title: 'Idempotency conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', traceId: 't' });
    await mount(locale, [HELD, { ...ENDED, state: 'settled' }], () => Promise.reject(conflict));
    await press('tx-cancel');
    await press('tx-cancel-yes');
    expect(screen.getByTestId('tx-word').textContent).toBe(copy['tx.hold.gone']);
    expect(screen.getByTestId('screen-tx').textContent).toContain(copy['tx.state.settled']);
    expect(screen.queryByTestId('tx-cancel')).toBeNull();
  });

  it('with no answer it says so and keeps the button for the same call', async () => {
    const { calls } = await mount(locale, [HELD], () => Promise.reject(new TypeError('Network request failed')));
    await press('tx-cancel');
    await press('tx-cancel-yes');
    expect(screen.getByTestId('tx-cancel-failed').textContent).toBe(copy['tx.hold.failed']);
    await press('tx-cancel-yes');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('rows that cannot be loaded again are said to be out of date, without their state, and load on request', async () => {
    const rows = [HELD, undefined as unknown as Transaction, { ...ENDED, state: 'reversed' as const }];
    // A page without the row is one the screen cannot use.
    rows[1] = { ...CARD, id: 'other' };
    await mount(locale, rows);
    await press('tx-cancel');
    await press('tx-cancel-yes');
    expect(screen.getByTestId('tx-word').textContent).toBe(copy['pay.hold.cancelled']);
    expect(screen.getByTestId('tx-stale').textContent).toContain(copy['tx.hold.stale']);
    expect(screen.getByTestId('screen-tx').textContent).not.toContain(copy['tx.state.pending']);
    await act(async () => void fireEvent.click(screen.getByText(copy['common.retry'])));
    expect(screen.queryByTestId('tx-stale')).toBeNull();
    expect(screen.getByTestId('screen-tx').textContent).toContain(copy['tx.state.reversed']);
  });

  it('names the other member and the note under their labels, as text in their own direction', async () => {
    await mount(locale, [HELD]);
    const all = screen.getByTestId('screen-tx');
    expect(all.textContent).toContain(copy['tx.member.out']);
    expect(all.textContent).toContain(copy['tx.counterparty']);
    expect(screen.getByTestId('tx-counterparty').textContent).toBe('\u2068<i>Avi</i> E.\u2069');
    expect(screen.getByTestId('tx-note').textContent).toBe(`${copy['tx.note']}\u2068${NOTE}\u2069`);
    expect(screen.queryByTestId('tx-untrusted')).toBeNull();
    expect(all.querySelector('b, i')).toBeNull();
  });

  it('a long note is whole and wraps, and each of its lines keeps its own direction', async () => {
    const lines = ['א'.repeat(90), 'b'.repeat(49)];
    await mount(locale, [{ ...HELD, untrusted: { note: lines.join('\n') } }]);
    const note = screen.getByTestId('tx-note').lastElementChild!;
    expect(note.textContent).toBe(lines.map((l) => `\u2068${l}\u2069`).join('\n'));
    expect(getComputedStyle(note).whiteSpace).toBe('pre-wrap');
    expect(getComputedStyle(note).getPropertyValue('-webkit-line-clamp')).toBe('none');
  });

  it('a payment that came in has no banner and no button, whatever it carries', async () => {
    await mount(locale, [{ ...HELD, direction: 'in' }]);
    expect(screen.getByTestId('screen-tx').textContent).toContain(copy['tx.member.in']);
    for (const id of ['tx-hold', 'tx-cancel']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('a card row is as it was: its kind as the title and everything the merchant sent under the merchant heading', async () => {
    await mount(locale, [CARD]);
    expect(screen.getByRole('heading').textContent).toBe(copy['tx.kind.card']);
    expect(screen.getByTestId('tx-counterparty').textContent).toBe('Café Nimrod');
    expect(screen.getByTestId('tx-untrusted').textContent).toBe(`${copy['tx.details']}merchant: Nimrodnote: table 4`);
    for (const id of ['tx-hold', 'tx-cancel', 'tx-note', 'tx-word', 'tx-stale']) expect(screen.queryByTestId(id), id).toBeNull();
  });
});

describe('TransactionView release time (T-1749)', () => {
  it('when it passes with the screen open, the button goes and the rows load again once', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { clock, loads } = await mount('en', [HELD, { ...ENDED, state: 'settled' }]);
    const before = loads();
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    await pass(5000);
    expect(screen.getByTestId('tx-cancel')).toBeTruthy();
    expect(loads()).toBe(before);
    clock.at = new Date(UNTIL);
    await pass(5000);
    expect(screen.queryByTestId('tx-cancel')).toBeNull();
    expect(screen.queryByTestId('tx-hold')).toBeNull();
    expect(loads()).toBe(before + 1);
    expect(screen.getByTestId('screen-tx').textContent).toContain(COPY.en['tx.state.settled']);
  });
});

describe.each(['en', 'he'] as const)('WalletView rows (T-1749) (%s)', (locale) => {
  it.each(['in', 'out'] as const)('a payment %s says it is between members beside the name, on the row and in what is spoken', async (direction) => {
    const wallet = { listAccounts: async () => ({ items: [purse('0', '60000')] }), listTransactions: async () => ({ items: [{ ...HELD, direction }] }) };
    const model = createHomeModel({ wallet, kyc: { status: async () => ({ status: 'none' }), start: async () => Promise.reject(new Error('not here')) }, cards: { listCards: async () => ({ items: [] }) } as unknown as Api['cards'], router: memoryRouter(), now: () => new Date('2026-11-10T09:30:00Z'), locale });
    render(
      <RouterProvider value={memoryRouter()}>
        <LocaleProvider value={locale}>
          <WalletView model={model} accountId="a1" />
        </LocaleProvider>
      </RouterProvider>,
    );
    await act(async () => undefined);
    const row = screen.getByTestId('wallet-tx-row');
    for (const said of [row.textContent, row.getAttribute('aria-label')]) {
      expect(plain(said)).toContain('<i>Avi</i> E.');
      expect(said).toContain(COPY[locale][`tx.member.${direction}`]);
    }
    expect(row.querySelector('i')).toBeNull();
  });
});
