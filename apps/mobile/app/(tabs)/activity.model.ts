// T-1947 (REQ-UX-001, REQ-WAL-008): what an activity row shows, on Home and in the wallet: its icon, when it happened, its signed
// amount, and the two purses together. The icon comes from the server's kind, direction and merchant category code; the words a
// merchant or a member wrote are shown as text and never choose it.
import type { Account, Transaction } from '../../src/api.ts';
import type { IconName } from '../../src/components/Icon.tsx';
import type { TileTint } from '../../src/components/IconTile.tsx';
import { intlLocale, t, type Locale } from '../../src/i18n.ts';
import { byNewest, daysAgo, fmt, purseRows, rowText, signedAmount } from './home.model.ts';

export interface RowIcon {
  name: IconName;
  tint: TileTint;
}

const icon = (name: IconName, tint: TileTint): RowIcon => ({ name, tint });

const MCC = new Map<string, RowIcon>(
  (
    [
      [['5814'], icon('coffee', 'orange')],
      [['5811', '5812', '5813'], icon('utensils', 'orange')],
      [['4111', '4112', '4121', '4131'], icon('train-front', 'blue')],
      [['5411', '5422', '5441', '5451', '5462', '5499'], icon('shopping-cart', 'orange')],
    ] as const
  ).flatMap(([codes, i]) => codes.map((code): [string, RowIcon] => [code, i])),
);

/** By kind, for the rows that neither the merchant code nor the direction changes. A kind this build does not know is a receipt. */
const KIND = new Map<string, RowIcon>([
  ['load', icon('arrow-down-left', 'green')],
  ['allowance', icon('arrow-down-left', 'green')],
  ['fx', icon('arrow-left-right', 'blue')],
  ['payout', icon('landmark', 'blue')],
  ['fee', icon('receipt', 'blue')],
  ['addon', icon('gift', 'blue')],
  ['reversal', icon('undo-2', 'blue')],
]);

export function rowIcon(tx: Transaction): RowIcon {
  if (tx.kind === 'card') return MCC.get(tx.mcc ?? '') ?? icon('shopping-bag', 'orange');
  if (tx.kind === 'p2p') return tx.direction === 'out' ? icon('arrow-up-right', 'pink') : icon('arrow-down-left', 'green');
  return KIND.get(tx.kind) ?? icon('receipt', 'blue');
}

/** "9:12", by the phone's clock; empty for a time this build cannot read. */
export function timeText(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "Today, 9:12", "Yesterday", a weekday for the five days before that, then the date; empty for a time this build cannot read. */
export function whenText(at: string, now: Date, locale: Locale): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const ago = daysAgo(d, now);
  if (ago === 0) return `${t('wallet.day.today', locale)}, ${timeText(at)}`;
  if (ago === 1) return t('wallet.day.yesterday', locale);
  if (ago > 1 && ago <= 6) return d.toLocaleDateString(intlLocale(locale), { weekday: 'long' });
  return d.toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/**
 * The amount with its sign, held left to right (U+2066 to U+2069) so that in Hebrew the sign stays in front of the number.
 * Undefined for an amount this build cannot read: the row then shows none, and the list still shows.
 */
export function amountText(tx: Transaction, locale: Locale): string | undefined {
  try {
    const text = fmt(signedAmount(tx), locale);
    return `\u2066${tx.direction === 'in' ? '+' : ''}${text}\u2069`;
  } catch {
    return undefined;
  }
}

/** What `ListRow` takes for one transaction. The spoken name has the amount and its sign. */
export function activityRow(tx: Transaction, locale: Locale, when: string): { title: string; subtitle: string; icon: RowIcon; trailing?: string; amountTone?: 'in'; accessibilityLabel: string } {
  const { title, subtitle } = rowText(tx, locale, when);
  const trailing = amountText(tx, locale);
  return {
    title,
    subtitle,
    icon: rowIcon(tx),
    ...(trailing === undefined ? {} : { trailing }),
    ...(trailing !== undefined && tx.direction === 'in' ? { amountTone: 'in' as const } : {}),
    accessibilityLabel: [title, subtitle, trailing].filter(Boolean).join('. '),
  };
}

export interface PurseTransaction {
  accountId: string;
  tx: Transaction;
}

/** The newest rows of all purses together. Rows of one instant keep the order of the purses, shekels first, then the server's. */
export function recentRows(accounts: readonly Account[], transactions: Readonly<Record<string, readonly Transaction[]>>, limit: number): PurseTransaction[] {
  // The currency alone orders them: a balance this build cannot read is not this list's business.
  return purseRows(accounts)
    .flatMap((p) => (transactions[p.accountId] ?? []).map((tx) => ({ accountId: p.accountId, tx })))
    .sort((a, b) => byNewest(a.tx, b.tx))
    .slice(0, limit);
}
