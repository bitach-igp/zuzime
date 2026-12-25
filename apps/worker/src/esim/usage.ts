// eSIM usage polling (T-0712, REQ-ESIM-003): low data (under 20% left) and expiry (3 days)
// trigger one notification each per eSIM, a push through NoticeGate (T-1854), which finds the member's devices and language and asks their preferences.
// Given usage 81%, one push. Polling is per fulfilled order; each threshold fires once.
// A threshold is marked as told after the gate has answered: a push was sent, or it will not go, because the member has no device or turned service messages
// off, or because the provider refused it for good. A push that failed in a way that can pass leaves no mark, so the next poll asks again. The key names the order and the threshold. A process that stops between
// the push and its mark can repeat it from a new process, since an adapter remembers keys only while its process lives.
import { NotifyError, type EsimPort, type Market } from '@zuz/ports';
import { leftPct } from '@zuz/api/addons/esim-usage';
import type { Database } from '@zuz/api/db';
import type { NoticeGate } from '@zuz/api/notify/gate';

export const LOW_DATA_THRESHOLD_PCT = 20;
export const EXPIRY_WARNING_DAYS = 3;

type Threshold = 'low_data' | 'expiring';

export interface UsagePollReport {
  polled: number;
  /** Pushes sent, here and for `expiring`. */
  lowData: number;
  expiring: number;
  /** eSIMs that could not be read, and notices that failed. */
  errors: number;
}

export class EsimUsagePoller {
  private readonly db: Database;
  private readonly esim: (provider: string) => EsimPort;
  private readonly noticeGate: Pick<NoticeGate, 'send'>;
  /** The tries the provider did not take, by key. An adapter keeps a failure it answered for as long as its process lives, so the next try needs a key of its own, as in the gate. */
  private readonly failedTries = new Map<string, number>();
  /** Only this market's orders: another market's worker asks its own provider about its own (T-0028). */
  private readonly market: Market;
  constructor(
    db: Database,
    esim: (provider: string) => EsimPort,
    noticeGate: Pick<NoticeGate, 'send'>,
    market: Market,
  ) {
    this.db = db;
    this.esim = esim;
    this.noticeGate = noticeGate;
    this.market = market;
  }

  async poll(now: Date): Promise<UsagePollReport> {
    const orders = await this.db.query<{ id: string; member_party_id: string; provider: string; fulfilment: { iccid: string; expiresAt?: string } }>(
      `select id, member_party_id, provider, fulfilment from addons.addon_order where kind = 'esim' and state = 'fulfilled' and fulfilment ? 'iccid' and (fulfilment->>'expiresAt' is null or (fulfilment->>'expiresAt')::timestamptz > $1) and market = $2`,
      [new Date(now.getTime() - 86_400_000), this.market],
    );
    const report: UsagePollReport = { polled: 0, lowData: 0, expiring: 0, errors: 0 };
    for (const o of orders.rows) {
      report.polled += 1;
      try {
        const u = await this.esim(o.provider).getUsage(o.fulfilment.iccid);
        const left = leftPct(u.usedMb, u.totalMb);
        const daysLeft = (Date.parse(u.expiresAt) - now.getTime()) / 86_400_000;
        await this.db.query(`update addons.addon_order set fulfilment = fulfilment || $2::jsonb, updated_at = $3 where id = $1`, [o.id, JSON.stringify({ usedMb: u.usedMb, totalMb: u.totalMb, expiresAt: u.expiresAt, leftPct: left, polledAt: now.toISOString() }), now]);
        const iccidLast4 = o.fulfilment.iccid.slice(-4);
        if (left < LOW_DATA_THRESHOLD_PCT && (await this.tell(o, 'low_data', 'esim.low_data', { leftPct: String(left), iccidLast4 }, now, report))) report.lowData += 1;
        if (daysLeft <= EXPIRY_WARNING_DAYS && daysLeft > 0 && (await this.tell(o, 'expiring', 'esim.expiring', { days: String(Math.ceil(daysLeft)), iccidLast4 }, now, report))) report.expiring += 1;
      } catch {
        report.errors += 1; // provider hiccup: next poll retries; never alert the member on our error
      }
    }
    return report;
  }

  /** Tells the member of a threshold once; true when this call sent the push. A notice that fails is counted, and holds back no other. */
  private async tell(order: { id: string; member_party_id: string }, threshold: Threshold, template: string, data: Record<string, string>, now: Date, report: UsagePollReport): Promise<boolean> {
    const key = `esim:${order.id}:${threshold}`;
    const tries = this.failedTries.get(key) ?? 0;
    try {
      if (await this.marked(order.id, threshold)) return false;
      const told = await this.noticeGate.send(order.member_party_id, { channel: 'push', template, data, category: 'service' }, tries === 0 ? key : `${key}:r${tries}`, now);
      await this.mark(order.id, threshold, now);
      this.failedTries.delete(key);
      return told.action === 'sent';
    } catch (e) {
      if (e instanceof NotifyError) this.failedTries.set(key, tries + 1);
      report.errors += 1;
      return false;
    }
  }

  private async marked(orderId: string, threshold: Threshold): Promise<boolean> {
    return (await this.db.query('select 1 from addons.addon_order_event where order_id = $1 and reason = $2', [orderId, `notify:${threshold}`])).rowCount > 0;
  }

  private async mark(orderId: string, threshold: Threshold, now: Date): Promise<void> {
    await this.db.query(`insert into addons.addon_order_event (order_id, from_state, to_state, reason, at) select $1, 'fulfilled', 'fulfilled', $2, $3 where not exists (select 1 from addons.addon_order_event where order_id = $1 and reason = $2)`, [orderId, `notify:${threshold}`, now]);
  }
}
