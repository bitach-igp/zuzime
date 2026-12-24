// What the server lists of the member's own sends to one person for one amount in the last 24 hours (T-1960, REQ-PAY-001,
// REQ-PAY-005), read before every new send. The device's record of a payment (T-1937) lives on one device and, in part, in one
// run; this does not. A list that cannot be read is named, never taken as empty.
import { errorIs, problemOf, SEND_CALL_TIMEOUT_MS, type MoneyWire, type OwnSendsApi, type PerDiemApi, type PerDiemSendApi } from './api.ts';

/** How far back a send of the same amount to the same person is shown before another is made. */
export const RECENT_SEND_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A `sends` read answers this many of the newest at most and has no cursor. */
const SENDS_READ_MAX = 50;

export interface RecentLists {
  perDiem: Pick<PerDiemApi & PerDiemSendApi, 'list' | 'sends'>;
  pay: OwnSendsApi;
}

export interface RecentSend {
  id: string;
  source: 'per_diem' | 'purse';
  /** The send's own state. */
  state: string;
  at: string;
  amount: MoneyWire;
}

/** A list that could not be read, or not to the end of the window. */
export type Unread = { list: 'per_diems' } | { list: 'per_diem'; enrolmentId: string; institutionName: string } | { list: 'purses' };
export const unreadKey = (u: Unread): string => (u.list === 'per_diem' ? `per_diem ${u.enrolmentId}` : u.list);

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
const timeOf = (at: string): number => {
  const then = Date.parse(at);
  if (Number.isNaN(then)) throw unreadable();
  return then;
};

/** No device time is taken: how long ago a send was is the server's to say (T-2049). */
export async function readRecentSends(lists: RecentLists, query: RecentQuery): Promise<RecentSends> {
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

  const enrolmentOf = (i: Fields) => ({ enrolmentId: text(i['enrolmentId']), institutionName: String(i['institutionName'] ?? '') });

  const fromPerDiems = async (): Promise<void> => {
    let answer: unknown;
    let held: ReturnType<typeof enrolmentOf>[];
    try {
      answer = await inTime(lists.perDiem.list());
      held = itemsOf(answer).map(enrolmentOf);
    } catch (e) {
      // Off, and the server says nothing recent was sent from one: there is nothing to check.
      if (errorIs(e, { code: 'FEATURE_OFF' }) && problemOf(e)?.['recentPerDiemSends'] === false) return;
      unread.push({ list: 'per_diems' });
      return;
    }
    // The other enrolments sent from lately, one that has since ended included (T-2048). An answer that does not say is not checked.
    try {
      const also = fields(answer)['alsoSentFrom'];
      if (!Array.isArray(also)) throw unreadable();
      held.push(...also.map(fields).map(enrolmentOf));
    } catch {
      unread.push({ list: 'per_diems' });
    }
    await Promise.all(
      [...new Map(held.map((p) => [p.enrolmentId, p])).values()].map(async (p) => {
        try {
          const answer = await inTime(lists.perDiem.sends(p.enrolmentId));
          const sends = itemsOf(answer);
          // The server's time of this answer. With none to go by, every send it answers counts as inside the window (T-2049).
          const stated = fields(answer)['serverTime'];
          const serverNow = typeof stated === 'string' ? Date.parse(stated) : Number.NaN;
          let inside = 0;
          for (const s of sends) {
            const at = text(s['createdAt']);
            const then = timeOf(at);
            // False when `serverNow` is not a number, so nothing is left out then.
            if (serverNow - then > RECENT_SEND_WINDOW_MS) continue;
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

  /**
   * Every send from the caller's purses, as recorded (T-2047): a journal or none, any state. The server holds the window by its
   * own clock, so what it answers counts, whatever the device's clock says. Read to the last page.
   */
  const fromPurses = async (): Promise<void> => {
    const seen = new Set<string>();
    try {
      for (let cursor: string | undefined; ; ) {
        const page = await inTime(lists.pay.listSends(cursor));
        for (const s of itemsOf(page)) {
          const at = text(s['createdAt']);
          timeOf(at);
          match({ id: text(s['id']), source: 'purse', state: text(s['state']), at }, s['toPartyId'], s['amount']);
        }
        const next = fields(page)['nextCursor'];
        if (next === undefined) return;
        cursor = text(next);
        if (seen.has(cursor)) throw unreadable();
        seen.add(cursor);
      }
    } catch {
      unread.push({ list: 'purses' });
    }
  };

  await Promise.all([fromPerDiems(), fromPurses()]);
  const order = (u: Unread) => `${u.list.startsWith('per') ? 0 : 1} ${unreadKey(u)}`;
  return { sends: [...found.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), unread: unread.sort((a, b) => order(a).localeCompare(order(b))) };
}
