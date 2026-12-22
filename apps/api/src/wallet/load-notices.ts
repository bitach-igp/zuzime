// LoadNotices (T-1782, REQ-WAL-003, REQ-NOT-001): one money notice when a bank or payment-page load is released, returned or fails. The sweep BODY only; the
// worker's `load-sweep` job calls it (T-1783). It reads loads that have already ended, so the money steps hold no channel and a send lost in a crash is made again.
// It posts NO journal and writes NO ops.transfer.
//
// `sweep(now)`: `wallet.enabled` off answers all zeros with no query. Else this market's transfers of kind `load` whose method family is bank or hosted, changed in
// the last 48 hours, with no `load_notice` marker, oldest first, in pages of `page` (200) read on from the last row seen, at most LOAD_NOTICE_MAX_PAGES a run, so
// rows left unmarked (deferred or thrown) do not hide the rows behind them. `released` is a settled load that was held, told to the purse owner;
// `returned` is a failed load that was held and `failed` a failed load that was not, both told to the payer alone. A load that settled with no hold, an expired
// page (PAGE_EXPIRED), a refusal for a closed account (MEMBER_CLOSED, or a `:closed` booking, whatever later failed the load), a card load and an institution's own funding (kind `deposit`) are never told.
// The notice holds an amount, its currency and the transfer id (`released`: what reached the purse, so the received side of a converted load; else what was paid): no name, failure code, provider or balance.
//
// The channel is the per-diem notices' (T-1613, T-1646): push to the most recently seen device with a token seen within PUSH_DEVICE_MAX_AGE_DAYS, else SMS; a
// push answered `failed` goes by SMS, and a refused token is cleared by compare-and-clear. The gate (opt-out, allowed channels, quiet hours) is NotifyService's:
// quiet hours hold back the SMS only (T-1910), so a push goes at any hour, and after a failed push at night the SMS goes when they end.
// The notify key is `load-notice:{transferId}:{event}`; the push adds `:push:{token hash}` (T-1910), so its cached answer never meets the SMS, nor another token. The write-once marker `load_notice`
// follows an answer; a quiet-hours deferral (of the SMS) or a throw writes none and a later run sends. Keys are deduped in one process only, so, as with the per-diem notices,
// a crash between the send and the marker can repeat a notice from a new process (and, from the same one, a push to a token the member changed to since). Overlapping runs are kept apart by the caller (T-1783), which also never
// `flush`es the NotifyService.
// Limits (T-1783): `mayStart` is asked before each load, and LOAD_NOTICE_MAX_THROWS loads in a row whose send or read threw end the run; any answer starts
// that count again. A load not reached has no marker, so a later run tells it, and the report says `stopped`.
import { createHash } from 'node:crypto';
import type { NotifyService, Notification } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { PAGE_EXPIRED } from './load-cases.ts';
import { WALLET_FLAG } from './flag.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { PUSH_DEVICE_MAX_AGE_DAYS } from './per-diem-notices.ts';

export const LOAD_NOTICE_MARKER_KIND = 'load_notice';
export const LOAD_NOTICE_LOOKBACK_MS = 48 * 3_600_000;
export const LOAD_NOTICE_PAGE = 200;
export const LOAD_NOTICE_MAX_PAGES = 10;
// Not small: a few loads that always throw are the oldest every run, and must not keep the loads behind them from their notice.
export const LOAD_NOTICE_MAX_THROWS = 50;
const DAY_MS = 86_400_000;

export type LoadNoticeEvent = 'released' | 'returned' | 'failed';

/** The locale of one member's notice. `en`, as the other member notices are; a shared locale choice replaces this function and nothing else. */
export function noticeLocale(partyId: string): Notification['locale'] {
  void partyId;
  return 'en';
}

export interface LoadNoticesDeps {
  db: Database;
  flags: Pick<FeatureFlags, 'isOn'>;
  market: string;
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices' | 'clearPushTokenIf'>;
  notify: Pick<NotifyService, 'send'>;
  /** Loads read per page (default 200); a run reads at most LOAD_NOTICE_MAX_PAGES pages. */
  page?: number;
}

export interface LoadNoticeSweep {
  /** Loads read that owe a notice. */
  scanned: number;
  /** Notices a channel took, counted by the run that wrote the marker. */
  sent: number;
  /** SMS held back by quiet hours, left unmarked. */
  deferred: number;
  /** Answered with no message: opted out, no allowed channel, or nobody to reach. Marked. */
  suppressed: number;
  /** A send or read that threw (left unmarked), or a delivery answered `failed` with no other channel (marked). */
  failed: number;
  /** Set when the run ended with loads it did not start: `mayStart` answered false, or too many throws in a row. */
  stopped?: 'budget' | 'errors';
}

interface Row {
  id: string;
  state: 'settled' | 'failed';
  held: boolean;
  from_party_id: string;
  to_party_id: string;
  amount_minor: string;
  currency: string;
  /** The purse's side of a converted load; both null when it did not convert. */
  received_minor: string | null;
  received_currency: string | null;
  updated_at: Date | string;
}

type Answer = 'sent' | 'deferred' | 'suppressed' | 'failed';

export class LoadNotices {
  private readonly d: LoadNoticesDeps;
  constructor(deps: LoadNoticesDeps) {
    this.d = deps;
  }

  async sweep(now: Date, limits: { mayStart?: () => boolean } = {}): Promise<LoadNoticeSweep> {
    const out: LoadNoticeSweep = { scanned: 0, sent: 0, deferred: 0, suppressed: 0, failed: 0 };
    if (!(await this.d.flags.isOn(WALLET_FLAG))) return out;
    const size = this.d.page ?? LOAD_NOTICE_PAGE;
    let after: [Date | string, string] = [new Date(now.getTime() - LOAD_NOTICE_LOOKBACK_MS), '00000000-0000-0000-0000-000000000000'];
    let throwsInARow = 0;
    for (let page = 0; page < LOAD_NOTICE_MAX_PAGES; page += 1) {
      // A settled load with no hold owes nothing, so it is left out here and never takes a place in a page.
      const r = await this.d.db.query<Row>(
        `select t.id, t.state, h.held, t.from_party_id, t.to_party_id, t.amount_minor::text as amount_minor, t.currency::text as currency,
                t.received_minor::text as received_minor, t.received_currency::text as received_currency, t.updated_at
           from ops.transfer t
           join ops.workflow_marker f on f.kind = 'load_method_family' and f.subject_id = t.id and f.seq = 0 and f.value in ('bank', 'hosted')
           cross join lateral (select exists (select 1 from ops.transfer_event e where e.transfer_id = t.id and e.to_state = 'pending_hold') as held) h
          where t.kind = 'load' and t.market = $1 and (t.updated_at, t.id) > ($2, $3)
            and ((t.state = 'settled' and h.held) or (t.state = 'failed' and coalesce(t.failure_code, '') not in ($4, $5)))
            and not exists (select 1 from ledger.journal z where z.idempotency_key = t.idempotency_key || ':closed')
            and not exists (select 1 from ops.workflow_marker m where m.kind = $6 and m.subject_id = t.id and m.seq = 0)
          order by t.updated_at, t.id limit $7`,
        [this.d.market, ...after, PAGE_EXPIRED, MEMBER_CLOSED, LOAD_NOTICE_MARKER_KIND, size],
      );
      out.scanned += r.rows.length;
      for (const row of r.rows) {
        if (throwsInARow >= LOAD_NOTICE_MAX_THROWS) return { ...out, stopped: 'errors' };
        if (limits.mayStart && !limits.mayStart()) return { ...out, stopped: 'budget' };
        throwsInARow = (await this.one(row, now, out)) ? 0 : throwsInARow + 1;
      }
      const last = r.rows[r.rows.length - 1];
      if (r.rows.length < size || !last) break;
      after = [last.updated_at, last.id];
    }
    return out;
  }

  /** One row: tell, then mark. A throw is this row's alone; false when there was one. */
  private async one(row: Row, now: Date, out: LoadNoticeSweep): Promise<boolean> {
    try {
      const event: LoadNoticeEvent = row.state === 'settled' ? 'released' : row.held ? 'returned' : 'failed';
      const answer = await this.tell(row, event, now);
      if (answer === 'deferred') out.deferred += 1;
      else if (await putMarker(this.d.db, { kind: LOAD_NOTICE_MARKER_KIND, subjectId: row.id, value: event })) out[answer] += 1;
      return true;
    } catch {
      // Unmarked, so a later run sends it. The error is not kept: it may carry a phone or a token.
      out.failed += 1;
      return false;
    }
  }

  private async tell(row: Row, event: LoadNoticeEvent, now: Date): Promise<Answer> {
    const partyId = event === 'released' ? row.to_party_id : row.from_party_id;
    // The amount and its currency come from the same side.
    const [amount, currency] = event === 'released' && row.received_minor !== null ? [row.received_minor, row.received_currency!] : [row.amount_minor, row.currency];
    const notice = {
      template: `wallet.load.${event}`,
      locale: noticeLocale(partyId),
      data: { amount, currency, transferId: row.id },
      category: 'money' as const,
    };
    const key = `load-notice:${row.id}:${event}`;

    // Only a device seen within the age limit (T-1646); an unparsable `lastSeenAt` is not within it.
    const oldest = now.getTime() - PUSH_DEVICE_MAX_AGE_DAYS * DAY_MS;
    const device = (await this.d.identity.listDevices(partyId))
      .filter((d) => d.pushToken && Date.parse(d.lastSeenAt) >= oldest)
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))[0];

    let pushFailed = false;
    if (device?.pushToken) {
      const o = await this.d.notify.send(partyId, { channel: 'push', to: device.pushToken, ...notice }, `${key}:push:${createHash('sha256').update(device.pushToken).digest('hex').slice(0, 16)}`);
      if (o.action === 'deferred') return 'deferred';
      if (o.action === 'sent') {
        if (o.delivery.status !== 'failed') return 'sent';
        pushFailed = true;
        if (o.delivery.failureCode === 'INVALID_RECIPIENT') {
          try {
            await this.d.identity.clearPushTokenIf(partyId, device.deviceId, device.pushToken);
          } catch {
            // The SMS must still go; the token is cleared on a later notice.
          }
        }
      }
    }
    const phone = (await this.d.identity.findUser(partyId))?.phone;
    if (!phone) return pushFailed ? 'failed' : 'suppressed';
    const o = await this.d.notify.send(partyId, { channel: 'sms', to: phone, ...notice }, key);
    if (o.action === 'deferred') return 'deferred';
    if (o.action === 'suppressed') return pushFailed ? 'failed' : 'suppressed';
    return o.delivery.status === 'failed' ? 'failed' : 'sent';
  }
}
