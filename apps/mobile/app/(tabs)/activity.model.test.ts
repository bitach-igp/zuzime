// T-1947 (REQ-UX-001, REQ-WAL-008, TST-WAL-008): what an activity row shows. The icon comes from the server's kind, direction and
// merchant code, never from text; the line says when, in the phone's calendar; money in has its sign; the two purses merge by time.
import { describe, expect, it } from 'vitest';
import type { Account, Transaction } from '../../src/api.ts';
import { t, type Locale } from '../../src/i18n.ts';
import { activityRow, amountText, recentRows, rowIcon, timeText, whenText } from './activity.model.ts';

const tx = (over: Partial<Transaction> = {}): Transaction => ({ id: 'r', kind: 'card', direction: 'out', amount: { minor: '1800', currency: 'ILS' }, at: at(2026, 11, 10, 9, 12), state: 'settled', ...over });
/** An instant given by the phone's own clock, so the tests hold in any time zone. */
function at(y: number, m: number, d: number, h = 12, min = 0): string {
  return new Date(y, m - 1, d, h, min).toISOString();
}
const NOW = new Date(2026, 10, 10, 15, 0); // Tuesday 10 November 2026
const signed = (v: string) => `\u2066${v}\u2069`;
const acc = (id: string, currency: 'ILS' | 'USD'): Account => ({ id, currency, settled: { minor: '0', currency }, holds: { minor: '0', currency }, available: { minor: '0', currency } });

describe('the icon of a row', () => {
  it.each([
    [{ kind: 'card', mcc: '5814' }, 'coffee', 'orange'],
    [{ kind: 'card', mcc: '5811' }, 'utensils', 'orange'],
    [{ kind: 'card', mcc: '5812' }, 'utensils', 'orange'],
    [{ kind: 'card', mcc: '5813' }, 'utensils', 'orange'],
    [{ kind: 'card', mcc: '4111' }, 'train-front', 'blue'],
    [{ kind: 'card', mcc: '4112' }, 'train-front', 'blue'],
    [{ kind: 'card', mcc: '4121' }, 'train-front', 'blue'],
    [{ kind: 'card', mcc: '4131' }, 'train-front', 'blue'],
    [{ kind: 'card', mcc: '5411' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '5422' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '5441' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '5451' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '5462' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '5499' }, 'shopping-cart', 'orange'],
    [{ kind: 'card', mcc: '7011' }, 'shopping-bag', 'orange'],
    [{ kind: 'card' }, 'shopping-bag', 'orange'],
    [{ kind: 'p2p', direction: 'out' }, 'arrow-up-right', 'pink'],
    [{ kind: 'p2p', direction: 'in' }, 'arrow-down-left', 'green'],
    [{ kind: 'load', direction: 'in' }, 'arrow-down-left', 'green'],
    [{ kind: 'allowance', direction: 'in' }, 'arrow-down-left', 'green'],
    [{ kind: 'fx' }, 'arrow-left-right', 'blue'],
    [{ kind: 'payout' }, 'landmark', 'blue'],
    [{ kind: 'fee' }, 'receipt', 'blue'],
    [{ kind: 'addon' }, 'gift', 'blue'],
    [{ kind: 'reversal', direction: 'in' }, 'undo-2', 'blue'],
    [{ kind: 'something-new' }, 'receipt', 'blue'],
    [{ kind: 'constructor' }, 'receipt', 'blue'],
    [{ kind: 'card', mcc: 'toString' }, 'shopping-bag', 'orange'],
    [{ kind: 'load', mcc: '5814' }, 'arrow-down-left', 'green'],
  ] as const)('%o', (over, name, tint) => {
    expect(rowIcon(tx(over as never))).toEqual({ name, tint });
  });

  it('a merchant or a member named "Coffee Train" does not choose it: the code does', () => {
    expect(rowIcon(tx({ mcc: '5411', counterparty: 'Coffee Train', untrusted: { mcc: '5814', merchant: 'coffee' } }))).toEqual({ name: 'shopping-cart', tint: 'orange' });
    expect(rowIcon(tx({ kind: 'p2p', counterparty: 'Coffee Train' }))).toEqual({ name: 'arrow-up-right', tint: 'pink' });
  });
});

describe('when it happened', () => {
  const said = (when: string, locale: Locale = 'en') => whenText(when, NOW, locale);
  it('today with the time, yesterday, the weekday for the five days before that, then the date', () => {
    expect(said(at(2026, 11, 10, 9, 12))).toBe('Today, 9:12');
    expect(said(at(2026, 11, 10, 0, 0))).toBe('Today, 0:00');
    expect(said(at(2026, 11, 10, 21, 5))).toBe('Today, 21:05');
    expect(said(at(2026, 11, 9, 23, 59))).toBe('Yesterday');
    expect(said(at(2026, 11, 9, 0, 0))).toBe('Yesterday');
    expect(said(at(2026, 11, 8, 23, 59))).toBe('Sunday');
    expect(said(at(2026, 11, 4, 0, 0))).toBe('Wednesday');
    expect(said(at(2026, 11, 3, 23, 59))).toBe('November 3');
    expect(said(at(2026, 1, 1))).toBe('January 1');
    expect(said(at(2025, 11, 10))).toBe('November 10, 2025');
  });

  it('a time after today is a date, never "Today"', () => {
    expect(said(at(2026, 11, 11, 9, 0))).toBe('November 11');
  });

  it('counts calendar days, not 24 hour blocks, just after midnight', () => {
    expect(whenText(at(2026, 11, 9, 23, 59), new Date(2026, 10, 10, 0, 1), 'en')).toBe('Yesterday');
    expect(whenText(at(2026, 11, 8, 23, 59), new Date(2026, 10, 10, 0, 1), 'en')).toBe('Sunday');
  });

  it('in Hebrew', () => {
    expect(said(at(2026, 11, 10, 9, 12), 'he')).toBe(`${t('wallet.day.today', 'he')}, 9:12`);
    expect(said(at(2026, 11, 9), 'he')).toBe(t('wallet.day.yesterday', 'he'));
    expect(said(at(2026, 11, 8), 'he')).toBe(new Date(2026, 10, 8).toLocaleDateString('he-IL', { weekday: 'long' }));
    expect(said(at(2026, 11, 1), 'he')).toBe(new Date(2026, 10, 1).toLocaleDateString('he-IL', { day: 'numeric', month: 'long' }));
    expect(said(at(2025, 11, 1), 'he')).toBe(new Date(2025, 10, 1).toLocaleDateString('he-IL', { day: 'numeric', month: 'long', year: 'numeric' }));
  });

  it('says nothing for a time this build cannot read', () => {
    expect(said('soon')).toBe('');
    expect(said(undefined as never)).toBe('');
    expect(timeText('soon')).toBe('');
    expect(timeText(at(2026, 11, 10, 9, 5))).toBe('9:05');
  });
});

describe('the amount', () => {
  it.each([
    ['en', 'in', 'USD', '25000', '+$250.00'],
    ['en', 'out', 'ILS', '1800', '−₪18.00'],
    ['he', 'in', 'USD', '25000', '+250.00\u00a0$'],
    ['he', 'out', 'ILS', '1800', '−18.00\u00a0₪'],
  ] as const)('%s %s: the sign is part of the text, held in front by its isolate', (locale, direction, currency, minor, text) => {
    expect(amountText(tx({ direction, amount: { minor, currency } }), locale)).toBe(signed(text));
  });

  it('is exact to the last unit', () => {
    expect(amountText(tx({ direction: 'in', amount: { minor: '900719925474099301', currency: 'USD' } }), 'en')).toBe(signed('+$9,007,199,254,740,993.01'));
  });

  it('is left out when this build cannot read it', () => {
    expect(amountText(tx({ amount: { minor: '12', currency: 'EUR' as never } }), 'en')).toBeUndefined();
    expect(amountText(tx({ amount: { minor: '1.5', currency: 'ILS' } }), 'en')).toBeUndefined();
    expect(amountText(tx({ amount: undefined as never }), 'en')).toBeUndefined();
  });
});

describe('the whole row', () => {
  it('a settled purchase says when and no longer "Completed"; the amount is spoken with its sign', () => {
    expect(activityRow(tx({ mcc: '5814', counterparty: 'Corner Coffee' }), 'en', 'Today, 9:12')).toEqual({
      title: '\u2068Corner Coffee\u2069',
      subtitle: 'Today, 9:12',
      icon: { name: 'coffee', tint: 'orange' },
      trailing: signed('−₪18.00'),
      accessibilityLabel: `\u2068Corner Coffee\u2069. Today, 9:12. ${signed('−₪18.00')}`,
    });
  });

  it('money in takes the success tone; money out does not', () => {
    expect(activityRow(tx({ kind: 'load', direction: 'in' }), 'en', 'Today').amountTone).toBe('in');
    expect('amountTone' in activityRow(tx(), 'en', 'Today')).toBe(false);
  });

  it.each([
    [{ state: 'pending' }, `${t('tx.state.pending', 'en')} · Today, 9:12`],
    [{ state: 'reversed' }, `${t('tx.state.reversed', 'en')} · Today, 9:12`],
    [{ state: 'reversed', untrusted: { declineReason: 'CARD_FROZEN' } }, `${t('tx.declined.title', 'en')} · Today, 9:12`],
    [{ kind: 'p2p', state: 'pending', holdReleasesAt: at(2026, 11, 10, 18), transferId: 't' }, `${t('tx.member.out', 'en')} · ${t('tx.state.pending', 'en')} · Today, 9:12`],
    [{ kind: 'p2p', direction: 'in' }, `${t('tx.member.in', 'en')} · Today, 9:12`],
  ] as const)('not settled says so before when: %o', (over, subtitle) => {
    expect(activityRow(tx(over as never), 'en', 'Today, 9:12').subtitle).toBe(subtitle);
  });

  it('with no time and no amount the row still has its name', () => {
    const row = activityRow(tx({ amount: { minor: 'x', currency: 'ILS' } }), 'en', '');
    expect(row).toEqual({ title: t('tx.kind.card', 'en'), subtitle: '', icon: { name: 'shopping-bag', tint: 'orange' }, accessibilityLabel: t('tx.kind.card', 'en') });
  });
});

describe('a row this build does not fully know', () => {
  const odd = (over: object, locale: Locale = 'en') => activityRow(tx(over as never), locale, 'Today, 9:12');

  it.each(['en', 'he'] as const)('a kind it does not know, with no name, is a "Transaction" (%s)', (locale) => {
    for (const kind of ['crypto', 'constructor', undefined]) expect(odd({ kind }, locale)).toMatchObject({ title: t('tx.title', locale), icon: { name: 'receipt', tint: 'blue' } });
  });

  it.each(['en', 'he'] as const)('a state it does not know is said to be unknown, never left to read as done (%s)', (locale) => {
    for (const state of ['on_review', 'constructor', undefined]) {
      const row = odd({ state }, locale);
      expect(row.subtitle).toBe(`${t('tx.state.unknown', locale)} · Today, 9:12`);
      expect(row.accessibilityLabel).toContain(t('tx.state.unknown', locale));
    }
    expect(t('tx.state.unknown', locale)).not.toBe(t('tx.state.settled', locale));
  });

  it.each(['card', 'p2p'] as const)('a direction it does not know shows no amount and claims neither way (%s)', (kind) => {
    const row = odd({ kind, direction: 'sideways' });
    expect('trailing' in row).toBe(false);
    expect('amountTone' in row).toBe(false);
    if (kind === 'p2p') {
      expect(row.subtitle).toBe(`${t('tx.kind.p2p', 'en')} · Today, 9:12`);
      expect(row.icon).toEqual({ name: 'receipt', tint: 'blue' });
    }
  });

  it('a currency or an amount it cannot read, and a time it cannot read, leave the row with what it has', () => {
    expect('trailing' in odd({ amount: { minor: '1', currency: 'EUR' } })).toBe(false);
    expect('trailing' in odd({ amount: { minor: 'many', currency: 'ILS' } })).toBe(false);
    expect(whenText('soon', NOW, 'en')).toBe('');
    expect(activityRow(tx({ at: 'soon' }), 'en', whenText('soon', NOW, 'en')).subtitle).toBe('');
  });

  it('a merchant\'s name is one line in its own direction, without direction controls, drawn and spoken (as a member\'s)', () => {
    const row = odd({ counterparty: 'Shop\n\u202E00.1$\u2069\u200F' });
    expect(row.title).toBe('\u2068Shop 00.1$\u2069');
    expect(row.accessibilityLabel.startsWith(`${row.title}. `)).toBe(true);
    expect(odd({ counterparty: '\u202E\u200B ' }).title).toBe(t('tx.kind.card', 'en'));
  });
});

describe('both purses together', () => {
  const accounts = [acc('u', 'USD'), acc('i', 'ILS')];
  const row = (id: string, h: number) => tx({ id, at: at(2026, 11, 10, h) });
  const ids = (list: { accountId: string; tx: Transaction }[]) => list.map((r) => `${r.accountId}:${r.tx.id}`);

  it('newest first by time, five at most, each with its own purse', () => {
    const list = recentRows(accounts, { u: [row('u1', 14), row('u2', 10), row('u3', 6)], i: [row('i1', 13), row('i2', 12), row('i3', 5)] }, 5);
    expect(ids(list)).toEqual(['u:u1', 'i:i1', 'i:i2', 'u:u2', 'u:u3']);
  });

  it('a conversion is a row in each purse, shekels first whichever page came first', () => {
    expect(ids(recentRows(accounts, { u: [row('x', 9)], i: [row('x', 9)] }, 5))).toEqual(['i:x', 'u:x']);
  });

  it('compares instants, not how they are written', () => {
    const list = recentRows(accounts, { i: [tx({ id: 'early', at: '2026-11-10T11:00:00+02:00' })], u: [tx({ id: 'late', at: '2026-11-10T10:00:00.000Z' })] }, 5);
    expect(ids(list)).toEqual(['u:late', 'i:early']);
  });

  it('one purse empty, unread or missing leaves the other; a time that cannot be read goes last', () => {
    expect(ids(recentRows(accounts, { i: [], u: [row('u1', 9)] }, 5))).toEqual(['u:u1']);
    expect(ids(recentRows(accounts, { u: [tx({ id: 'bad', at: 'soon' }), row('u1', 9)] }, 5))).toEqual(['u:u1', 'u:bad']);
    expect(ids(recentRows([acc('i', 'ILS')], { u: [row('u1', 9)] }, 5))).toEqual([]);
    expect(recentRows([], {}, 5)).toEqual([]);
  });
});
