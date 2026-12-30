// MemberMails (T-2098, REQ-NOT-003, REQ-NOT-001): the two emails a member gets from Zuz, behind `notify.memberMail`. One when their per-diem account is
// open, one when a payment of theirs on a hosted page is collected. The sweep BODY only: the worker's `per-diem-notices` job runs it. It reads what other
// services recorded, moves no money and asks no bank.
//
// Opened: an enrolment of an institution of `markets` (T-2298) whose account ref is stored under the provider in use in that institution's market and whose
// newest open attempt is within 48 hours.
// Receipt: a load of this market paid on a hosted page whose FIRST step to `pending_hold` or `settled` is within 48 hours, so a held payment is told
// when it is collected and not again when it is released. It goes to the payer, with the load's own amount.
//
// `NoticeGate` finds the address, applies the member's preferences and quiet hours, and answers a key it has seen with its first outcome. The marker is
// written after any answer, so a stop between the two asks the gate again under the same key and no second mail goes. A row that throws gets no
// marker: a later run asks again, until its 48 hours end. The log line names the row by its enrolment or transfer id, never the member.
import { money, type Currency } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_ATTEMPT } from '../wallet/member-accounts.ts';
import type { GateOutcome, NoticeGate } from './gate.ts';

export const MEMBER_MAIL_FLAG = 'notify.memberMail';
export const MEMBER_MAIL_LOOKBACK_MS = 48 * 3_600_000;
/** The most rows of each kind one run takes up. */
export const MEMBER_MAIL_LIMIT = 200;

export interface MemberMailsDeps {
  db: Database;
  flags: Pick<FeatureFlags, 'isOn'>;
  /** The market of the process: a load is read by its own market. */
  market: Market;
  /** The markets whose institutions' members are told that their account is open; `market` alone when left out. */
  markets?: readonly Market[];
  /** The `ops.external_ref` provider name of the per-diem binding in use in an institution's market; `undefined` when none is bound. */
  provider: (market: Market) => string | undefined;
  noticeGate: Pick<NoticeGate, 'send'>;
}

/** The rows taken up of each kind, then what became of them: the gate's answers this run marked, and the rows that threw. */
export interface MemberMailSweep extends Record<GateOutcome['action'], number> {
  opened: number;
  receipts: number;
  failed: number;
}

interface Row {
  id: string;
  party_id: string;
}

export class MemberMails {
  private readonly d: MemberMailsDeps;
  constructor(deps: MemberMailsDeps) {
    this.d = deps;
  }

  async sweep(now: Date): Promise<MemberMailSweep> {
    const out: MemberMailSweep = { opened: 0, receipts: 0, sent: 0, queued: 0, dropped: 0, suppressed: 0, failed: 0 };
    if (!(await this.d.flags.isOn(MEMBER_MAIL_FLAG))) return out;
    const { db, noticeGate } = this.d;
    const since = new Date(now.getTime() - MEMBER_MAIL_LOOKBACK_MS);

    const markets = this.d.markets ?? [this.d.market];
    const opened = await db.query<Row>(
      `select m.id, m.member_party_id as party_id
         from org.member m
         join org.institution i on i.id = m.institution_id
         join unnest($1::text[], $3::text[]) b(market, provider) on b.market = i.market
         join ops.external_ref r on r.entity_type = $2 and r.entity_id = m.id and r.provider = b.provider
        cross join lateral (select max(a.created_at) as at from ops.workflow_marker a where a.kind = $4 and a.subject_id = m.id) o
        where m.status in ('verified', 'active') and m.member_party_id is not null and o.at >= $5
          and not exists (select 1 from ops.workflow_marker k where k.kind = 'member_mail_opened' and k.subject_id = m.id and k.seq = 0)
        order by o.at, m.id limit $6`,
      [markets, PERDIEM_ACCOUNT_REF, markets.map((m) => this.d.provider(m) ?? null), PERDIEM_OPEN_ATTEMPT, since, MEMBER_MAIL_LIMIT],
    );
    out.opened = opened.rows.length;
    for (const row of opened.rows) {
      await this.one('opened', row, out, () => noticeGate.send(row.party_id, { channel: 'email', template: 'account.per_diem_opened', data: {}, category: 'service' }, `member-mail:opened:${row.id}`, now));
    }

    const collected = await db.query<Row & { amount_minor: string; currency: Currency }>(
      `select t.id, t.from_party_id as party_id, t.amount_minor::text as amount_minor, t.currency::text as currency
         from ops.transfer t
         join ops.workflow_marker f on f.kind = 'load_method_family' and f.subject_id = t.id and f.seq = 0 and f.value = 'hosted'
        cross join lateral (select e.at from ops.transfer_event e where e.transfer_id = t.id and e.to_state in ('pending_hold', 'settled') order by e.id limit 1) c
        where t.kind = 'load' and t.market = $1 and t.state <> 'failed' and t.from_party_id is not null and t.updated_at >= $2 and c.at >= $2
          and not exists (select 1 from ops.workflow_marker k where k.kind = 'member_mail_receipt' and k.subject_id = t.id and k.seq = 0)
        order by c.at, t.id limit $3`,
      [this.d.market, since, MEMBER_MAIL_LIMIT],
    );
    out.receipts = collected.rows.length;
    for (const row of collected.rows) {
      const amount = money(BigInt(row.amount_minor), row.currency);
      await this.one('receipt', row, out, () => noticeGate.send(row.party_id, { channel: 'email', template: 'wallet.load.receipt', data: { transferId: row.id }, amount, category: 'money' }, `member-mail:receipt:${row.id}`, now));
    }
    return out;
  }

  /** One row: hand it to the gate, then mark it with the answer, whatever it was. A throw is this row's alone. */
  private async one(mail: 'opened' | 'receipt', row: Row, out: MemberMailSweep, send: () => Promise<GateOutcome>): Promise<void> {
    try {
      const { action } = await send();
      if (await putMarker(this.d.db, { kind: `member_mail_${mail}`, subjectId: row.id, value: action })) out[action] += 1;
    } catch (e) {
      out.failed += 1;
      // The class alone: a message can carry an address.
      console.warn(JSON.stringify({ level: 'warn', event: 'member_mail.failed', mail, id: row.id, error: e instanceof Error ? e.name : typeof e }));
    }
  }
}
