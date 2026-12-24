// What the server lists of the member's own sends to one person for one amount in the last 24 hours (T-1960, REQ-PAY-001,
// REQ-PAY-005), read before every new send. The device's record of a payment (T-1937) lives on one device and, in part, in one
// run; this does not. A list that cannot be read is named, never taken as empty.
import { errorIs, problemOf, SEND_CALL_TIMEOUT_MS, type Account, type MoneyWire, type PayApi, type PerDiemApi, type PerDiemSendApi, type WalletApi } from './api.ts';

/** How far back a send of the same amount to the same person is shown before another is made. */
export const RECENT_SEND_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A `sends` read answers this many of the newest at most and has no cursor. */
const SENDS_READ_MAX = 50;

export interface RecentLists {
  perDiem: Pick<PerDiemApi & PerDiemSendApi, 'list' | 'sends'>;
  pay: Pick<PayApi, 'listAccounts'>;
  wallet: Pick<WalletApi, 'listTransactions'>;
}

export interface RecentSend {
  id: string;
  source: 'per_diem' | 'purse';
  /** The send's own state; `unknown` when a purse row gives none. */
  state: string;
  at: string;
  amount: MoneyWire;
}

/** A list that could not be read, or not to the end of the window. */
export type Unread = { list: 'per_diems' } | { list: 'per_diem'; enrolmentId: string; institutionName: string } | { list: 'purses' } | { list: 'purse'; currency: Account['currency'] };
export const unreadKey = (u: Unread): string => (u.list === 'per_diem' ? `per_diem ${u.enrolmentId}` : u.list === 'purse' ? `purse ${u.currency}` : u.list);

/** The sends that could be read, newest first, and the lists that could not. */
export interface RecentSends {
  sends: RecentSend[];
  unread: Unread[];
}

export interface RecentQuery {
  toPartyId: string;
  amount: MoneyWire;
}

async function inTime<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The read took too long')), SEND_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read, limit]);
  } finally {
    clearTimeout(timer);
  }
}

const unreadable = (): Error => new Error('The answer could not be read');
type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields => {
  if (typeof v !== 'object' || v === null) throw unreadable();
  return v as Fields;
};
const text = (v: unknown): string => {
  if (typeof v !== 'string' || v === '') throw unreadable();
  return v;
};
const itemsOf = (answer: unknown): Fields[] => {
  const { items } = fields(answer);
  if (!Array.isArray(items)) throw unreadable();
  return items.map(fields);
};
const moneyOf = (v: unknown): MoneyWire => {
  const m = fields(v);
  return { minor: text(m['minor']), currency: text(m['currency']) } as MoneyWire;
};
/** How long ago, in milliseconds. */
const ageOf = (at: string, now: Date): number => {
  const then = Date.parse(at);
  if (Number.isNaN(then)) throw unreadable();
  return now.getTime() - then;
};

export async function readRecentSends(lists: RecentLists, query: RecentQuery, now: Date): Promise<RecentSends> {
  const to = query.toPartyId.toLowerCase();
  const found = new Map<string, RecentSend>();
  const unread: Unread[] = [];
  /** `toParty` and `amount` of one send inside the window. */
  const match = (send: Omit<RecentSend, 'amount'>, toParty: unknown, amount: unknown) => {
    // A recent send that does not say to whom cannot be told apart from a repeat.
    const party = text(toParty).toLowerCase();
    const paid = moneyOf(amount);
    if (party === to && paid.minor === query.amount.minor && paid.currency === query.amount.currency) found.set(send.id, { ...send, amount: paid });
  };

  const fromPerDiems = async (): Promise<void> => {
    let held: { enrolmentId: string; institutionName: string }[];
    try {
      held = itemsOf(await inTime(lists.perDiem.list())).map((i) => ({ enrolmentId: text(i['enrolmentId']), institutionName: String(i['institutionName'] ?? '') }));
    } catch (e) {
      // Off, and the server says nothing recent was sent from one: there is nothing to check.
      if (errorIs(e, { code: 'FEATURE_OFF' }) && problemOf(e)?.['recentPerDiemSends'] === false) return;
      unread.push({ list: 'per_diems' });
      return;
    }
    await Promise.all(
      held.map(async (p) => {
        try {
          const sends = itemsOf(await inTime(lists.perDiem.sends(p.enrolmentId)));
          let inside = 0;
          for (const s of sends) {
            const at = text(s['createdAt']);
            if (ageOf(at, now) > RECENT_SEND_WINDOW_MS) continue;
            inside += 1;
            match({ id: text(s['id']), source: 'per_diem', state: text(s['state']), at }, s['toPartyId'], s['amount']);
          }
          // A full answer that stays inside the window: there may be more of them than it holds.
          if (inside >= SENDS_READ_MAX) unread.push({ list: 'per_diem', ...p });
        } catch {
          unread.push({ list: 'per_diem', ...p });
        }
      }),
    );
  };

  /** Newest first, page after page, until a row older than the window. */
  const fromPurse = async (accountId: string): Promise<void> => {
    const seen = new Set<string>();
    for (let cursor: string | undefined; ; ) {
      const page = await inTime(lists.wallet.listTransactions(accountId, cursor));
      let older = false;
      for (const row of itemsOf(page)) {
        const at = text(row['at']);
        if (ageOf(at, now) > RECENT_SEND_WINDOW_MS) older = true;
        else if (text(row['kind']) === 'p2p' && text(row['direction']) === 'out') {
          match({ id: text(row['id']), source: 'purse', state: typeof row['sendState'] === 'string' ? row['sendState'] : 'unknown', at }, row['counterpartyPartyId'], row['amount']);
        }
      }
      const next = fields(page)['nextCursor'];
      if (older || next === undefined) return;
      cursor = text(next);
      if (seen.has(cursor)) throw unreadable();
      seen.add(cursor);
    }
  };
  const fromPurses = async (): Promise<void> => {
    let purses: { id: string; currency: Account['currency'] }[];
    try {
      purses = itemsOf(await inTime(lists.pay.listAccounts())).map((a) => ({ id: text(a['id']), currency: text(a['currency']) as Account['currency'] }));
    } catch {
      unread.push({ list: 'purses' });
      return;
    }
    await Promise.all(purses.map((p) => fromPurse(p.id).catch(() => void unread.push({ list: 'purse', currency: p.currency }))));
  };

  await Promise.all([fromPerDiems(), fromPurses()]);
  const order = (u: Unread) => `${u.list.startsWith('per') ? 0 : 1} ${unreadKey(u)}`;
  return { sends: [...found.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), unread: unread.sort((a, b) => order(a).localeCompare(order(b))) };
}
