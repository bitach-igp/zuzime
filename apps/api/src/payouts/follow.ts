// The end of a payout the bank has when no status message tells it (T-2020, REQ-PO-002, REQ-LED-001). The `payout-sweep` job calls `followPayouts`
// after it has taken up what stopped. A payout is read by the reference recorded for the bound provider: nothing is created, and no flag is read, so
// a payout that was sent is followed when payouts are off. A final answer goes the way of a status message (`PayoutService.answer`), under its guards;
// no other answer ends a payout, and one that stays open goes in front of a person once. The rail is never asked while a lock is held.
import { PayoutError } from '@zuz/ports';
import type { Transfer } from '../transfers/service.ts';
import { TERMINAL_STATES } from '../transfers/state-machine.ts';
import { markRefundRead as markRead } from '../wallet/load-closed.ts';
import type { HeldReason, PayoutService } from './service.ts';

/** After this many outages of the rail in a row a sweep asks it for nothing more (T-2005). */
export const OUTAGES_IN_A_ROW = 3;
/** A payout is first read when its row has not changed for this long, and then this often in the hour after its payout journal. */
export const READ_EVERY_MS = 10 * 60_000;
/** After that hour, and how long the hour is. */
export const READ_HOURLY_MS = 60 * 60_000;
/** A reference the provider does not know, or one at a provider that is not bound, goes to a person this long after the payout journal. */
export const UNREAD_AFTER_MS = 24 * 60 * 60_000;
/** A payout not final this long after its payout journal goes to a person: room for a weekend beside a holiday. */
export const FINAL_WITHIN_MS = 5 * 24 * 60 * 60_000;

export interface FollowReport {
  /** Payouts the rail was asked about. */
  read: number;
  /** Payouts that reading brought to their end. */
  ended: number;
  /** Payouts newly put in front of a person. */
  cases: number;
  errors: { transferId: string; error: string }[];
}

/** An open payout the bank has: when its journal was posted, and its reference at the bound provider or, failing that, at another. */
interface Followed {
  transfer: Transfer;
  sentAt: number;
  reference: string | undefined;
  elsewhere: string;
}

/** Why a payout that is still open may go to a person, from how long after its payout journal. */
interface Due {
  reason: HeldReason;
  after: number;
  error?: unknown;
}

/** The open payouts of this market that are due for a read, least recently asked first, then oldest. */
async function followable(payouts: PayoutService, now: Date, limit: number): Promise<Followed[]> {
  const { db, transfers, provider } = payouts.reads();
  const rows = (await db.query<{ id: string; sent_at: string | Date; reference: string | null; elsewhere: string }>(
    `select t.id, j.effective_at as sent_at,
            (select x.external_id from ops.external_ref x where x.entity_type = 'transfer' and x.entity_id = t.id and x.provider = $3) as reference,
            (select x.external_id from ops.external_ref x where x.entity_type = 'transfer' and x.entity_id = t.id order by x.provider limit 1) as elsewhere
       from ops.transfer t
       join ledger.journal j on j.idempotency_key = t.idempotency_key || ':settle'
       left join ops.load_check lc on lc.transfer_id = t.id
      where t.kind = 'payout' and t.market = $1 and t.state in ('submitted', 'pending') and t.updated_at <= $4::timestamptz
        and exists (select 1 from ops.external_ref x where x.entity_type = 'transfer' and x.entity_id = t.id)
        and (lc.last_asked_at is null or lc.last_asked_at <= case when j.effective_at > $5::timestamptz then $4::timestamptz else $5::timestamptz end)
      order by lc.last_asked_at asc nulls first, t.created_at limit $2`,
    [transfers.market, limit, provider, new Date(now.getTime() - READ_EVERY_MS), new Date(now.getTime() - READ_HOURLY_MS)],
  )).rows;
  const byId = new Map((await transfers.getMany(rows.map((r) => r.id))).map((t) => [t.id, t]));
  return rows.map((r) => ({ transfer: byId.get(r.id)!, sentAt: new Date(r.sent_at).getTime(), reference: r.reference ?? undefined, elsewhere: r.elsewhere }));
}

/**
 * Reads the status of the payouts the bank has, each marked before it is read, so one that fails goes behind the others. `outages` is how many in a
 * row the run's sends have met: at `OUTAGES_IN_A_ROW` the reads end, and those left are not marked, so the next run takes them first. An error ends
 * that payout's turn, not the run.
 */
export async function followPayouts(payouts: PayoutService, now: Date, outages = 0, limit = 50): Promise<FollowReport> {
  const { db, port } = payouts.reads();
  const report: FollowReport = { read: 0, ended: 0, cases: 0, errors: [] };
  let inARow = outages;
  for (const { transfer: t, sentAt, reference, elsewhere } of await followable(payouts, now, limit)) {
    if (inARow >= OUTAGES_IN_A_ROW) break;
    const failed = (e: unknown): void => void report.errors.push({ transferId: t.id, error: e instanceof PayoutError ? e.code : (e as Error).message.slice(0, 200) });

    /** One read and what it tells; answers why the payout, when it stays open, is a person's. */
    const readOne = async (): Promise<Due | undefined> => {
      if (reference === undefined) return { reason: 'other_provider', after: UNREAD_AFTER_MS };
      report.read += 1;
      const said = await port.getPayout(reference);
      inARow = 0;
      // The answer counts only when it is about this payout.
      if (said.payoutId !== reference || said.amount.minor !== t.amount.minor || said.amount.currency !== t.amount.currency) return { reason: 'answer_differs', after: 0 };
      const final = said.status === 'settled' || said.status === 'failed'
        ? { status: said.status, ...(said.failureReason ? { failureReason: said.failureReason } : {}) }
        : await payouts.keptOutcome(t, reference);
      if (!final) return { reason: 'not_final', after: FINAL_WITHIN_MS };
      const ended = await payouts.answer(await payouts.recordSent(t, now), { payoutId: reference, ...final }, now);
      if (TERMINAL_STATES.has(ended.state)) report.ended += 1;
      return undefined;
    };

    let due: Due | undefined;
    try {
      await markRead(db, t.id, now);
      due = await readOne();
    } catch (e) {
      const code = e instanceof PayoutError ? e.code : undefined;
      // Only what the rail said counts: an error of ours changes nothing.
      if (code) inARow = code === 'PROVIDER_UNAVAILABLE' ? inARow + 1 : 0;
      if (code !== 'UNKNOWN_PAYOUT') failed(e);
      due = { reason: code === 'UNKNOWN_PAYOUT' ? 'unknown_reference' : 'not_final', after: code === 'UNKNOWN_PAYOUT' ? UNREAD_AFTER_MS : FINAL_WITHIN_MS, error: e };
    }
    if (!due || now.getTime() - sentAt < due.after) continue;
    try {
      // Under the payout's one key, so one that was held has its case already; one that has ended opens none.
      if ((await payouts.openHeldCase(t, due.reason, now, { reference: reference ?? elsewhere, ...(due.error ? { error: due.error } : {}) })) === 'opened') report.cases += 1;
    } catch (e) {
      failed(e);
    }
  }
  return report;
}
