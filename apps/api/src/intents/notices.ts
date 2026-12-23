// Proposal notices (T-1872, REQ-AGT-006, REQ-AGT-007, REQ-NOT-001): a member with a waiting assistant proposal is told that
// one is waiting, by push, or by SMS when no push goes through. The message is fixed words with empty data: nothing an
// assistant or a merchant wrote, no amount, no name, no link.
//
// In the member's quiet hours a push goes at once and no SMS goes. A member with no usable push waits for the end of them,
// and so does a member with a waiting proposal whose attempt failed, with every other proposal waiting for them.
//
// The notice belongs to the member: one notice covers every proposal waiting when it is sent. Records, all write-once
// `ops.workflow_marker` rows whose times come from the job's clock:
//   agent_notice_try         (member, slot)   an attempt, claimed before it sends; the value is its time
//   agent_intent_notice_try  (intent, slot)   the proposals that attempt covers
//   agent_notice_failed      (member, slot)   the attempt definitely sent nothing: its proposals may be tried again
//   agent_notice_sms         (member, slot)   an SMS, claimed before it is sent
//   agent_intent_notice      (intent)         finished: told, or never to be told
// A covering attempt with no failed marker keeps its proposals out for good, so an attempt with no recorded end is never
// repeated. Limits and claims are read and written under one advisory lock per member.
// A send ends three ways: taken, definitely not sent (answered `failed`, or refused as VALIDATION_FAILED or
// UNSUPPORTED_CHANNEL), or unknown (any other error: the message may have gone). Unknown gets no SMS and no failed marker,
// and a few in a row end the run, so a channel that is down does not use up every waiting member's attempt.
// The worker hosts this job (`agent-notify-intents`).
import { createHash } from 'node:crypto';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { memberLanguage } from '../notify/language.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { MemberPreferences } from '../notify/zone.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { NotifyError, NotifyService, quietWindow, type Channel, type NotifyPort } from '@zuz/ports';

export const NOTIFY_INTENTS_CYCLE_MS = 60_000;
export const AGENT_INTENT_TEMPLATE = 'agent.intent';

const DAY_MS = 86_400_000;
const SLOT_MS = 10 * 60_000; // also the least time between two attempts
const ATTEMPTS_PER_DAY = 10;
const SMS_PER_DAY = 3;
const ATTEMPTS_PER_PROPOSAL = 3;
const UNKNOWN_IN_A_ROW = 5;
const PUSH_DEVICE_MAX_AGE_MS = 90 * DAY_MS;
const FLAGS = ['mcp.write.enabled', 'mcp.money.propose', 'card.agentic'] as const;

/** Proposals that can still be approved and may still be told; `$1` is now. A card purchase has no grant row. */
const WAITING = `from agent.pending_intent i
  left join agent.grant g on g.id = i.grant_id
  left join agent.client c on c.client_id = g.client_id
 where i.status = 'pending' and i.expires_at > $1
   and ((g.status = 'active' and c.status = 'active') or (g.id is null and i.payload->>'action' = 'agent_purchase'))
   and not exists (select 1 from ops.workflow_marker d where d.kind = 'agent_intent_notice' and d.subject_id = i.id)
   and not exists (select 1 from ops.workflow_marker t where t.kind = 'agent_intent_notice_try' and t.subject_id = i.id
         and not exists (select 1 from ops.workflow_marker f where f.kind = 'agent_notice_failed' and f.subject_id = i.party_id and f.seq = t.seq))
   and (select count(*) from ops.workflow_marker t where t.kind = 'agent_intent_notice_try' and t.subject_id = i.id) < ${ATTEMPTS_PER_PROPOSAL}`;

export interface NotifyIntentsReport {
  /** Notices a channel accepted. */
  sent: number;
  /** Members whose waiting proposals were finished because their preferences leave no way to tell them. */
  suppressed: number;
  /** Attempts that sent nothing or did not end, and members that could not be handled. */
  failed: number;
  /** Proposals that reached their last failed attempt. */
  gaveUp: number;
  /** Members a per-member limit held this run. */
  limited: number;
}

export interface NotifyIntentsJobDeps {
  db: Database;
  flags: Pick<FeatureFlags, 'isOn'>;
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices'>;
  /** The market's notify binding, or `undefined` when none is bound. */
  port: () => NotifyPort | undefined;
  clock?: () => Date;
}

interface Waiting {
  id: string;
  tries: number;
}

/** `skipped`: nothing for this member. `finished`: ended without asking the port. `answered`: the port said. `unknown`: a claimed attempt did not end. */
type Handled = 'skipped' | 'finished' | 'answered' | 'unknown';

export class NotifyIntentsJob {
  private readonly d: NotifyIntentsJobDeps;
  private readonly preferences: MemberPreferences;
  private readonly maxMembers: number;
  private readonly clock: () => Date;
  constructor(deps: NotifyIntentsJobDeps, maxMembers = 200) {
    this.d = deps;
    this.preferences = new MemberPreferences(new PostgresPreferenceStore(deps.db), deps.identity);
    this.maxMembers = maxMembers;
    this.clock = deps.clock ?? (() => new Date());
  }

  async run(): Promise<NotifyIntentsReport> {
    const out: NotifyIntentsReport = { sent: 0, suppressed: 0, failed: 0, gaveUp: 0, limited: 0 };
    if (!(await this.anyFlagOn())) return out;
    const port = this.d.port();
    if (!port) return out;
    const now = this.clock();
    let served = 0;
    let unknown = 0;
    let after: { first: string; party: string } | undefined;
    // Pages of members, soonest deadline first. A member who gets nothing this time does not use up the run's cap.
    for (;;) {
      const page = await this.d.db.query<{ party_id: string; first: string }>(
        `select i.party_id, min(i.expires_at)::text as first ${WAITING}
          group by i.party_id
         having $2::timestamptz is null or (min(i.expires_at), i.party_id) > ($2::timestamptz, $3::uuid)
          order by min(i.expires_at), i.party_id limit $4`,
        [now, after?.first ?? null, after?.party ?? null, this.maxMembers],
      );
      for (const row of page.rows) {
        let handled: Handled = 'skipped';
        try {
          handled = await this.member(port, row.party_id, out);
        } catch {
          out.failed += 1; // this member only; never kept, the message may carry a recipient
        }
        if (handled !== 'skipped') served += 1;
        if (handled === 'unknown') unknown += 1;
        else if (handled === 'answered') unknown = 0;
        if (served >= this.maxMembers || unknown >= UNKNOWN_IN_A_ROW) return out;
      }
      const last = page.rows.at(-1);
      if (!last || page.rows.length < this.maxMembers) return out;
      after = { first: last.first, party: last.party_id };
    }
  }

  private async anyFlagOn(): Promise<boolean> {
    for (const flag of FLAGS) if (await this.d.flags.isOn(flag)) return true;
    return false;
  }

  /** One member's notice. */
  private async member(port: NotifyPort, party: string, out: NotifyIntentsReport): Promise<Handled> {
    const now = this.clock();
    const user = await this.d.identity.findUser(party);
    const prefs = await this.preferences.get(party, async () => user);
    const allows = (channel: Channel) => prefs.channels.money?.includes(channel) ?? true;
    const off = prefs.optOut.includes('money') || (!allows('push') && !allows('sms'));
    if (user?.status === 'closed') return 'skipped';
    if (off) {
      await this.finish(await this.waiting(this.d.db, party, now), 'turned_off');
      out.suppressed += 1;
      return 'finished';
    }
    const locale = await memberLanguage(this.d.db, party); // outside any transaction
    const devices = await this.d.identity.listDevices(party);
    const oldest = now.getTime() - PUSH_DEVICE_MAX_AGE_MS;
    const push = allows('push')
      ? devices.filter((d) => d.pushToken && Date.parse(d.lastSeenAt) >= oldest).sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))[0]?.pushToken
      : undefined;
    const quiet = quietWindow(now, prefs).quiet; // holds back the SMS, never the push
    if (quiet && !push) return 'skipped';
    const phone = allows('sms') && !quiet ? user?.phone : undefined;

    const slot = Math.floor(now.getTime() / SLOT_MS);
    const claim = await this.claim(party, slot, now, quiet);
    if (claim === 'limited') out.limited += 1;
    if (typeof claim === 'string') return 'skipped';

    // From here the attempt is claimed: whatever is thrown leaves it without an end, so it is never repeated.
    try {
      // The preferences and the clock are the ones judged above, and no SMS is asked for in quiet hours, so the service defers and suppresses nothing.
      const service = new NotifyService(port, { get: async () => prefs }, () => now);
      const ref = createHash('sha256').update(party).digest('hex');
      const send = async (channel: 'push' | 'sms', to: string): Promise<boolean> => {
        try {
          const o = await service.send(party, { channel, to, template: AGENT_INTENT_TEMPLATE, locale, data: {}, category: 'money' }, `agent-notice:${ref}:${slot}:${channel}`);
          return o.action === 'sent' && o.delivery.status !== 'failed';
        } catch (e) {
          if (e instanceof NotifyError && (e.code === 'VALIDATION_FAILED' || e.code === 'UNSUPPORTED_CHANNEL')) return false;
          throw e; // unknown: it may have gone, so nothing follows it
        }
      };
      let delivered = push ? await send('push', push) : false;
      // The clock is read again: the push may have run into quiet hours, and then no SMS goes, as after one refused at night.
      const sms = phone && !quietWindow(this.clock(), prefs).quiet ? phone : undefined;
      if (!delivered && sms) {
        if (await this.claimSms(party, slot, now)) delivered = await send('sms', sms);
        else if (!push) {
          await this.finish(claim, 'sms_limit');
          out.limited += 1;
          return 'finished';
        }
      }
      if (delivered) {
        await this.finish(claim, 'told');
        out.sent += 1;
      } else {
        await putMarker(this.d.db, { kind: 'agent_notice_failed', subjectId: party, seq: slot, value: String(now.getTime()) });
        out.failed += 1;
        out.gaveUp += claim.filter((i) => i.tries + 1 >= ATTEMPTS_PER_PROPOSAL).length;
      }
      return push || sms ? 'answered' : 'finished';
    } catch {
      out.failed += 1;
      return 'unknown';
    }
  }

  private async waiting(db: SqlClient, party: string, now: Date): Promise<Waiting[]> {
    const r = await db.query<Waiting>(
      `select i.id, (select count(*)::int from ops.workflow_marker t where t.kind = 'agent_intent_notice_try' and t.subject_id = i.id) as tries ${WAITING} and i.party_id = $2`,
      [now, party],
    );
    return r.rows;
  }

  private async finish(intents: readonly Waiting[], why: 'told' | 'turned_off' | 'sms_limit'): Promise<void> {
    for (const i of intents) await putMarker(this.d.db, { kind: 'agent_intent_notice', subjectId: i.id, value: why });
  }

  /**
   * Claims the attempt and every proposal waiting, unless a limit stands or another run took them. In quiet hours nothing is
   * claimed while one of them was already tried (that attempt failed): a failed one ends the night for the member.
   */
  private claim(party: string, slot: number, now: Date, quiet: boolean): Promise<Waiting[] | 'limited' | 'none'> {
    return this.locked(party, async (tx) => {
      const covered = await this.waiting(tx, party, now);
      if (covered.length === 0 || (quiet && covered.some((i) => i.tries > 0))) return 'none';
      const recent = await this.times(tx, 'agent_notice_try', party, now);
      if (recent.count >= ATTEMPTS_PER_DAY || (recent.last !== undefined && now.getTime() - recent.last < SLOT_MS)) return 'limited';
      if (!(await putMarker(tx, { kind: 'agent_notice_try', subjectId: party, seq: slot, value: String(now.getTime()) }))) return 'none';
      for (const i of covered) await putMarker(tx, { kind: 'agent_intent_notice_try', subjectId: i.id, seq: slot, value: party });
      return covered;
    });
  }

  private claimSms(party: string, slot: number, now: Date): Promise<boolean> {
    return this.locked(party, async (tx) => {
      if ((await this.times(tx, 'agent_notice_sms', party, now)).count >= SMS_PER_DAY) return false;
      return putMarker(tx, { kind: 'agent_notice_sms', subjectId: party, seq: slot, value: String(now.getTime()) });
    });
  }

  private locked<T>(party: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('agent-notice:' || $1::text, 0))`, [party]);
      return fn(tx);
    });
  }

  /** The member's markers of one kind in the 24 hours up to `now`: how many, and the latest. */
  private async times(tx: SqlClient, kind: string, party: string, now: Date): Promise<{ count: number; last: number | undefined }> {
    const r = await tx.query<{ n: number; last: string | null }>(
      `select count(*)::int as n, max(value::bigint)::text as last from ops.workflow_marker where kind = $1 and subject_id = $2 and value::bigint > $3`,
      [kind, party, now.getTime() - DAY_MS],
    );
    const row = r.rows[0]!;
    return { count: row.n, last: row.last === null ? undefined : Number(row.last) };
  }
}
