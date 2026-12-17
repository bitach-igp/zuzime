// PerDiemNotices (T-1223, REQ-NOT-001, REQ-CRD-005, ADR-019 decision 2, R4's backfill half): one money SMS per posted row of a student's
// per-diem account, read from the bank's listing, behind `wallet.perDiem`. The sweep BODY only; the worker job is T-1224 and the
// real-time card authorizations are T-1225. It reads what the bank reports and posts NO journal and writes NO ops.transfer.
//
// `sweep(now)`: flag off or no port answers all zeros with NO vendor call. Else the accounts are the `perdiem_account` refs under
// `provider` whose `org.member` row is verified or active and has a party, in pages of 200 by entity_id. For each row of the lookback window,
// h = sha256("{provider}:{transactionRef}"). A marker of kind `perdiem_txn_notice` with claim h means done. Otherwise: send (key
// `perdiem-txn:{h}`), THEN putMarker. A crash between them is a replay the notify key absorbs, never a lost notice; a row already marked is
// never sent. LIMIT: "never two" holds within ONE process only. The notify key is deduped by each adapter's in-memory IdempotencyStore, so a
// crash between the send and the marker, or two worker replicas (or overlapping runs), can send a row twice. T-1224 must run this job on a
// single worker with no overlapping runs until a durable key store or a claim-before-send exists (owner decision pending). Two sweeps in one
// process (one adapter) send once and the marker claim lets one of them count it.
// The SMS carries the amount and currency only (the pattern of P2pSendService.notify): never the memo (untrusted, may name a person), a ref,
// a name or a balance. The marker's claim is the hash and its value the enrolment id: no phone, name or vendor ref is stored. A member with
// no phone is marked and skipped; an opt-out or a channel refusal ('suppressed') and a delivery reported `failed` (a bounced or unsubscribed
// recipient: permanent, adapters cache it per key) are answers, so they are marked (a failed one is still counted as failed). A quiet-hours
// deferral is NOT marked: NotifyService holds deferred messages in memory and nothing flushes them, so a later sweep (the 48h lookback
// covers quiet hours) sends the row. A thrown notify error leaves the row unmarked for the next run. Errors never carry a ref or phone: a failed
// listing or send is counted, never kept.
//
// T-1447, behind `notify.projectionNotices` (off): the same sweep reads the rows of `ledger.projection_entry` of the per-diem accounts instead of
// calling `MemberAccountPort.transactions` (a second reader of rows the projection already holds); off, the path above is unchanged. The projection
// needs no port: the sweep makes no vendor call. One notice per entry, claimed by sha256("projection-entry:{entryId}"), so a row listed again (the
// same entry) is told once.
// WHICH rows: the card's "high-water mark" is the set of CLAIMS, not a position. Every entry of the account posted inside the lookback (48 h) that holds
// neither its own claim nor the bank path's claim for the same bank row is read, oldest-failures-last, at most `entryPage` (500) per account per run. A
// position by `recorded_at` is not safe: ProjectionService records the CALLER's `now` (a backfill walks up to 12 windows with the one `now` of its run, a
// retried hint or nightly repair brings its own), not the commit time, so a row can commit behind rows already told, and a mark past it would never tell
// that member. The lookback on `posted_at` has no upper bound (a bank time ahead of ours must not hide a row).
// A row whose send THROWS gets one `perdiem_notice_try` marker per attempt (subject: the entry id, seq: the attempt, capped at TRIES_RECORDED) and is read
// after the rows with fewer attempts, so a poison row, or any number of them, cannot starve the rows behind it in the page; it is retried every run until the
// lookback ends and is never given up early (a channel outage must not drop notices). A quiet-hours deferral is not an attempt.
// Both paths dedupe: a row the bank path already told holds the bank path's claim and is not read here, and a projection notice writes the bank path's claim
// FIRST and its own claim second, so a crash between the two leaves the bank claim (the row then counts as told for both sources: a miss would need the
// reverse order, where a flag turned off would send it again); a crash before either is the replay the notify key absorbs, as on the bank path. The projection
// notice's notify key (`perdiem-txn:{entry hash}`) differs from the bank path's, so the in-memory key store does not dedupe across the two sources: that is
// carried by the claims, and, like the bank path, by the ONE-replica, no-overlap rule for this sweep (two overlapping sweeps can both pass the claim read).
// An entry whose bank key has no `|` cannot be matched to the bank path's claim: it is counted in `failed`, skipped, and never sent (ProjectionService always
// writes `<accountRef>|<transactionRef>`, so this is an invariant breach shown, not hidden).
// The memo is not in the projection and is not in the notice.
//
// T-1613, the channel (both sources, one `tell`): a member with a push token is told by PUSH, and by SMS only when none is registered or the push comes back
// `failed`. The token is the one on the member's most recently seen device that has one (`listDevices`, newest `lastSeenAt`: the pattern of dunning and eSIM
// notices), looked up once per account per run and only when a row needs telling. A push the channel accepted is never followed by an SMS. The push has its own
// notify key (`{noticeKey}:push`) and the SMS keeps `{noticeKey}` as before: an adapter caches a delivery per key, so a failed push under the SMS's key would answer
// the fallback with the failed push. The claim marker is written after either channel's answer, so a replay after the fallback sends nothing on either. The
// existing gate (opt-out, per-channel allow-list, quiet hours: NotifyService) runs ahead of the channel, per send and unchanged: a push deferred by quiet hours
// leaves the row unmarked as an SMS does; a push 'suppressed' as opted out is an answer for every channel: marked, no SMS; a push 'suppressed' as
// channel_not_allowed (the member's money allow-list has no push) goes on to the SMS, which meets the same gate, so a list with no SMS either ends suppressed there and the
// row is marked; neither case is counted failed. A push whose send THROWS keeps T-1224's behaviour for a thrown send: counted failed, row unmarked,
// retried next run; it does not fall back. The push carries what the SMS carries (template, amount and currency, locale en, category money) and nothing more.
//
// T-1646, push token hygiene at send time. (1) A device is a candidate only when its `lastSeenAt` is within PUSH_DEVICE_MAX_AGE_DAYS of the run's `now`
// (inclusive); a member whose only tokens are older goes by SMS as a member with no token does, and nothing is cleared for age. (2) A push answered `failed`
// with `INVALID_RECIPIENT` (the Expo adapter's ticket-time `DeviceNotRegistered`) clears that token from the device row it came from, through
// `IdentityRepository.clearPushTokenIf(partyId, deviceId, token)`, a compare-and-clear: a newer registration on the same device is left alone, and no other
// party's row is touched. The clear comes BEFORE the SMS fallback, which goes as for any failed push, so the notice is told once and `failed` is not counted when
// the SMS is accepted. The cached reach drops the push for the rest of the run, so the member's later rows go by SMS with no push attempt. A clear that throws is
// swallowed (the notice must still reach the member; the token is tried and cleared on a later notice). Any other failure code clears nothing. `tokensCleared`
// counts clears that changed a row. Nothing here logs or returns a token, a phone or a device id. A push-only allow-list whose push fails sends no SMS (the SMS
// ends `suppressed` as `channel_not_allowed` at the gate) and is counted `failed` once.
//
// T-1647 PART A, the push receipt, record and read. A push the channel ACCEPTED as `queued` (an Expo ticket) is not yet delivered: the receipt comes later. At send time
// the sweep writes one `perdiem_push_receipt` marker (subject `noticeSubjectId(h)`, claim `h`, seq 0) whose value is a small JSON text: the push's message id, the device id,
// the party id, the sha256 of the token it went to (never the token), the amount (minor units, a string), the currency and the template the SMS would carry (no phone). A
// receipt arrives without a device id, so this record is what a later run needs to know which row the token came from. A failed write of it is swallowed: the push went, the
// notice is told, and only the receipt follow-up is lost. At the start of each run (flag on, either source) the sweep reads the receipt markers created between
// RECEIPT_MIN_AGE_MS and RECEIPT_MAX_AGE_MS before `now` that have neither a done nor a failed marker, at most RECEIPT_PAGE oldest first, and asks `getDelivery`:
// `sent` takes attempt n of the `perdiem_push_receipt_try` marker (primary key (kind, subject, seq): one overlapping run wins each attempt, a run that lost skips) and writes the
// `perdiem_push_receipt_done` marker (value `sent`, claim `h`: written once); `queued` still, or a lookup that throws (counted `receiptLookupFailed`), writes nothing and is read again next run; `failed` writes the
// `perdiem_push_receipt_failed` marker (value: the failure code) and nothing else, and that marker is never read by `getDelivery` again. A receipt still unresolved at
// RECEIPT_MAX_AGE_MS is no longer read: the done marker is written with the value `expired` (claim `h`, so it is counted once, `receiptExpired`). A receipt with the failed marker is
// not expired by age.
// PART A SENDS NOTHING NEW: a failed receipt writes the failed marker, but part B (the same card) is what clears the token and sends the SMS for it, in that order, behind the try
// marker; until then the failed marker is just a record, and no token is cleared and no SMS goes out.
import { createHash } from 'node:crypto';
import { isMemberAccountPort, type MemberAccountPort, type MemberAccountTransaction, type Delivery, type NotifyPort, type NotifyService } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { findByClaim, putMarker } from '../ops/workflow-marker.ts';
import { PROJECTION_ACCOUNT_REF, PROJECTION_ENTRY_REF } from '../ledger/projection.ts';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF } from './member-accounts.ts';

export const NOTICE_MARKER_KIND = 'perdiem_txn_notice';
export const DEBIT_TEMPLATE = 'wallet.perdiem.debit';
export const CREDIT_TEMPLATE = 'wallet.perdiem.credit';
export const DEFAULT_LOOKBACK_MS = 48 * 3_600_000;
export const PAGE = 200;
/** A device unseen for longer than this (days, against the run's `now`) is not chosen for the push (T-1646). A builder default, not a product decision: changing it is this line. */
export const PUSH_DEVICE_MAX_AGE_DAYS = 90;
const DAY_MS = 86_400_000;
export const PROJECTION_NOTICES_FLAG = 'notify.projectionNotices';
export const TRY_MARKER_KIND = 'perdiem_notice_try';
/** The attempts recorded per row: more would only grow the table; a row past it keeps its place at the back. */
export const TRIES_RECORDED = 20;
export const ENTRY_PAGE = 500;
/** T-1647: the receipt record of an accepted (`queued`) push, and the markers of reading it back. */
export const RECEIPT_MARKER_KIND = 'perdiem_push_receipt';
export const RECEIPT_TRY_KIND = 'perdiem_push_receipt_try';
export const RECEIPT_DONE_KIND = 'perdiem_push_receipt_done';
export const RECEIPT_FAILED_KIND = 'perdiem_push_receipt_failed';
/** A receipt is read once its push is this old (the push service has tried the delivery by then) and until RECEIPT_MAX_AGE_MS. Builder defaults, not product decisions. */
export const RECEIPT_MIN_AGE_MS = 15 * 60_000;
export const RECEIPT_MAX_AGE_MS = 24 * 3_600_000;
/** The receipts read, and the unresolved ones expired, per run. */
export const RECEIPT_PAGE = 200;

/** `send` through the gate (opt-out, allow-list, quiet hours) and `getDelivery` of the port behind it, for a push receipt (T-1647). Never `flush`: see the job. */
export type PerDiemNotify = Pick<NotifyService, 'send'> & Pick<NotifyPort, 'getDelivery'>;

export interface PerDiemNoticesDeps {
  db: Database;
  flags: FeatureFlags;
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices' | 'clearPushTokenIf'>;
  notify: PerDiemNotify;
  lookbackMs?: number;
  /** Entries read per account per run on the projection source (default 500). */
  entryPage?: number;
}

export interface PerDiemNoticeSweep {
  /** Rows read from the listings. */
  scanned: number;
  /** Notices delivered by the run that wrote the marker. */
  sent: number;
  /** Accounts skipped this run because the listing failed (PROVIDER_UNAVAILABLE or any other refusal). */
  unavailable: number;
  /** The error codes (never messages) of those listing failures, so a persistent bug shows; `UNKNOWN` for an error with no code. */
  unavailableCodes: Record<string, number>;
  /** Rows held back by quiet hours this run, left unmarked for a later sweep. */
  deferred: number;
  /** Rows left unmarked for the next run because the notice could not be sent. */
  failed: number;
  /** Push tokens cleared from their device row this run because the push was answered `INVALID_RECIPIENT` (T-1646). */
  tokensCleared: number;
  /** Push receipts given up this run because they were still unresolved at RECEIPT_MAX_AGE_MS (T-1647). */
  receiptExpired: number;
  /** `getDelivery` calls that threw this run (T-1647): the receipt stays and is read again, so a lookup that never answers (an adapter that does not know the id) shows here, not only as an expiry at 24 hours. */
  receiptLookupFailed: number;
}

/** The hex SHA-256 of `{provider}:{transactionRef}`: the notice's claim and the base of its notify key. */
export const noticeHash = (provider: string, transactionRef: string): string => createHash('sha256').update(`${provider}:${transactionRef}`).digest('hex');
export const noticeKey = (h: string): string => `perdiem-txn:${h}`;
/** The notify key of the push (T-1613): the SMS keeps `noticeKey`, so a failed push's cached answer never meets the fallback SMS. */
export const pushNoticeKey = (h: string): string => `${noticeKey(h)}:push`;

/**
 * The page of per-diem projection accounts the projection sweep reads (T-1447, T-1648): $1 the `projection_account` ref type, $2 the provider, $3 the last
 * account id of the previous page. The text the sweep runs; `per-diem-notices-plan.test.ts` ties the desktop request's explained copy to it.
 */
export const projectionAccountsSql = (page: number): string =>
  `select a.id, a.subject_id, m.member_party_id from ledger.projection_account a
           join ops.external_ref r on r.entity_type = $1 and r.entity_id = a.id and r.provider = $2
           join org.member m on m.id = a.subject_id
         where a.kind = 'per_diem' and m.status in ('verified', 'active') and m.member_party_id is not null and a.id > $3
         order by a.id limit ${page}`;

/**
 * The entries of one account the projection sweep reads (T-1648): $1 the account id, $2 the `projection_entry` ref type, $3 the provider, $4 the start of the
 * lookback, $5 the try-marker kind, $6 the notice-marker kind. The text the sweep runs; `per-diem-notices-plan.test.ts` ties the desktop request's explained copy to it.
 */
export const projectionEntriesSql = (entryPage: number): string =>
  `select e.id, e.direction, e.amount_minor, e.currency::text as currency, x.external_id, strpos(x.external_id, '|') = 0 as malformed,
                (select count(*) from ops.workflow_marker t where t.kind = $5 and t.subject_id = e.id) as tries
           from ledger.projection_entry e
           join ops.external_ref x on x.entity_type = $2 and x.entity_id = e.id and x.provider = $3
          where e.account_id = $1 and e.posted_at >= $4
            and not exists (
              select 1 from ops.workflow_marker m where m.kind = $6 and m.claim in (
                encode(sha256(convert_to('projection-entry:' || e.id::text, 'UTF8')), 'hex'),
                encode(sha256(convert_to($3::text || ':' || substr(x.external_id, strpos(x.external_id, '|') + 1), 'UTF8')), 'hex')))
          order by malformed, tries, e.posted_at, e.id limit ${entryPage}`;

/** How to reach a member: the phone, and the push token (with its device row) of the most recently seen device that has one and was seen within the age limit. */
interface Reach {
  phone: string | undefined;
  push: { token: string; deviceId: string } | undefined;
}

/** The claim of a projection entry's notice (T-1447): its own namespace, so it never meets a bank-path hash. */
export const entryNoticeHash = (entryId: string): string => createHash('sha256').update(`projection-entry:${entryId}`).digest('hex');

/** A name-based UUID from the hash: its first 32 hex digits, version nibble 8, variant bits 10. */
export function noticeSubjectId(h: string): string {
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class PerDiemNotices {
  private readonly d: PerDiemNoticesDeps;
  constructor(deps: PerDiemNoticesDeps) {
    this.d = deps;
  }

  async sweep(now: Date): Promise<PerDiemNoticeSweep> {
    const out: PerDiemNoticeSweep = { scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0 };
    const port = this.d.port;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG))) return out;
    await this.readReceipts(now, out); // T-1647: the receipts of earlier pushes, whichever source this run reads
    if (await this.d.flags.isOn(PROJECTION_NOTICES_FLAG)) return this.sweepProjection(now, out);
    if (!isMemberAccountPort(port)) return out;
    const from = new Date(now.getTime() - (this.d.lookbackMs ?? DEFAULT_LOOKBACK_MS)).toISOString();
    const to = now.toISOString();

    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.d.db.query<{ entity_id: string; external_id: string; member_party_id: string }>(
        `select r.entity_id, r.external_id, m.member_party_id from ops.external_ref r join org.member m on m.id = r.entity_id
         where r.entity_type = $1 and r.provider = $2 and m.status in ('verified', 'active') and m.member_party_id is not null and r.entity_id > $3
         order by r.entity_id limit ${PAGE}`,
        [PERDIEM_ACCOUNT_REF, this.d.provider, after],
      );
      for (const a of page.rows) await this.account(port, a.entity_id, a.external_id, a.member_party_id, from, to, now, out);
      if (page.rows.length < PAGE) return out;
      after = page.rows[page.rows.length - 1]!.entity_id;
    }
  }

  private async account(port: MemberAccountPort, enrolmentId: string, accountRef: string, partyId: string, from: string, to: string, now: Date, out: PerDiemNoticeSweep): Promise<void> {
    const rows: MemberAccountTransaction[] = [];
    try {
      for await (const row of port.transactions({ accountRef, from, to })) rows.push(row);
    } catch (e) {
      // This account only; the others go on. Only the error's code is kept, never its message (it may carry a ref).
      const code = typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : 'UNKNOWN';
      out.unavailable += 1;
      out.unavailableCodes[code] = (out.unavailableCodes[code] ?? 0) + 1;
      return;
    }
    out.scanned += rows.length;

    let reach: Reach | undefined; // not looked up yet
    for (const row of rows) {
      const h = noticeHash(this.d.provider, row.transactionRef);
      if ((await findByClaim(this.d.db, NOTICE_MARKER_KIND, h)) !== undefined) continue;
      reach ??= await this.reachOf(partyId, now);
      const told = await this.tell(out, partyId, reach, row.kind, row.amount.minor.toString(), row.amount.currency, h);
      if (typeof told === 'string') continue;
      const won = await putMarker(this.d.db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(h), value: enrolmentId, claim: h });
      if (won && told.delivered) out.sent += 1;
    }
  }

  private async reachOf(partyId: string, now: Date): Promise<Reach> {
    const phone = (await this.d.identity.findUser(partyId))?.phone;
    const devices = await this.d.identity.listDevices(partyId);
    // Only a device seen within the age limit (T-1646); an unparsable `lastSeenAt` is not within it.
    const oldest = now.getTime() - PUSH_DEVICE_MAX_AGE_DAYS * DAY_MS;
    const newest = devices.filter((d) => d.pushToken && Date.parse(d.lastSeenAt) >= oldest).sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))[0];
    return { phone, push: newest?.pushToken ? { token: newest.pushToken, deviceId: newest.deviceId } : undefined };
  }

  /**
   * One money notice through NotifyService, the same for both sources: by push when the member has a token, by SMS when not or when the push is answered `failed`
   * (T-1613). `'deferred'` (quiet hours) and `'threw'` (a send threw, counted as failed): leave the row unmarked for a later run; otherwise the row is answered and
   * the caller marks it, `delivered` saying whether a channel took it (a permanent failure is counted, once).
   */
  private async tell(out: PerDiemNoticeSweep, partyId: string, reach: Reach, kind: 'credit' | 'debit', amount: string, currency: string, h: string): Promise<{ delivered: boolean } | 'deferred' | 'threw'> {
    const template = kind === 'debit' ? DEBIT_TEMPLATE : CREDIT_TEMPLATE;
    let pushFailed = false;
    if (reach.push) {
      try {
        const o = await this.d.notify.send(partyId, { channel: 'push', to: reach.push.token, template, locale: 'en', data: { amount, currency }, category: 'money' }, pushNoticeKey(h));
        if (o.action === 'deferred') {
          out.deferred += 1;
          return 'deferred';
        }
        if (o.action === 'suppressed' && o.reason === 'opted_out') return { delivered: false }; // an answer for every channel: marked, no SMS
        // 'channel_not_allowed': the member's allow-list leaves push out, which is no push to use; the SMS below goes through the same gate (an allow-list without SMS ends suppressed there).
        if (o.action === 'sent' && o.delivery.status !== 'failed') {
          // Accepted: never followed by an SMS. A `queued` ticket is accepted, not delivered: its receipt is recorded for a later run (T-1647).
          if (o.delivery.status === 'queued') await this.recordReceipt(partyId, reach.push, o.delivery.messageId, template, amount, currency, h);
          return { delivered: true };
        }
        if (o.action === 'sent') {
          pushFailed = true; // permanent for the push: the SMS below is the fallback
          if (o.delivery.failureCode === 'INVALID_RECIPIENT') await this.clearRefused(out, partyId, reach); // T-1646: the token is refused, so it is not tried again
        }
      } catch {
        out.failed += 1;
        return 'threw';
      }
    }
    let delivered = false;
    let smsFailed = false;
    if (reach.phone) {
      try {
        const o = await this.d.notify.send(partyId, { channel: 'sms', to: reach.phone, template, locale: 'en', data: { amount, currency }, category: 'money' }, noticeKey(h));
        if (o.action === 'deferred') {
          out.deferred += 1;
          return 'deferred';
        }
        if (o.action === 'sent' && o.delivery.status === 'failed') smsFailed = true; // permanent: marked by the caller
        else delivered = o.action === 'sent';
      } catch {
        out.failed += 1;
        return 'threw';
      }
    }
    // A notice no channel took, after a failed push or a failed SMS, is counted once; a member with no phone and no push, or an opt-out, is not a failure.
    if (!delivered && (smsFailed || pushFailed)) out.failed += 1;
    return { delivered };
  }

  /**
   * T-1646: clears the token a push was just refused with, from its own device row and only while the row still holds it. The reach drops the push either way (the
   * token is refused for this run's later rows), and a clear that throws is swallowed: the SMS fallback must still go, and the token is cleared on a later notice.
   */
  private async clearRefused(out: PerDiemNoticeSweep, partyId: string, reach: Reach): Promise<void> {
    const push = reach.push;
    if (!push) return;
    reach.push = undefined;
    try {
      if (await this.d.identity.clearPushTokenIf(partyId, push.deviceId, push.token)) out.tokensCleared += 1;
    } catch {
      // Never keep the error: it may carry a device or token.
    }
  }

  /**
   * T-1647: the record a later run reads the push's receipt by. Written right after the push was accepted and before the notice marker. A write that throws is swallowed, so
   * the notice is still told and marked: the push went, and only its receipt follow-up is lost. No token, no phone and no error text is kept.
   */
  private async recordReceipt(partyId: string, push: { token: string; deviceId: string }, messageId: string, template: string, amount: string, currency: string, h: string): Promise<void> {
    const value = JSON.stringify({ messageId, deviceId: push.deviceId, partyId, tokenHash: createHash('sha256').update(push.token).digest('hex'), amount, currency, template });
    try {
      await putMarker(this.d.db, { kind: RECEIPT_MARKER_KIND, subjectId: noticeSubjectId(h), value, claim: h });
    } catch {
      // Never keep the error: it may carry the value.
    }
  }

  /**
   * T-1647 part A, read: see the header. The unresolved receipts at least RECEIPT_MIN_AGE_MS old are asked of `getDelivery`; those at RECEIPT_MAX_AGE_MS are expired.
   * A receipt with a failed marker is not read here (it is not read by `getDelivery` again, and no age gives it up): part B sends its SMS. This run sends nothing.
   */
  private async readReceipts(now: Date, out: PerDiemNoticeSweep): Promise<void> {
    const youngest = new Date(now.getTime() - RECEIPT_MIN_AGE_MS);
    const oldest = new Date(now.getTime() - RECEIPT_MAX_AGE_MS);
    // $1 the receipt kind, $2 the done kind, $3 the failed kind; the age bounds follow as $4 (and $5).
    const unresolved = `select r.subject_id, r.value, r.claim from ops.workflow_marker r
         where r.kind = $1 and r.claim is not null
           and not exists (select 1 from ops.workflow_marker d where d.kind = $2 and d.subject_id = r.subject_id and d.seq = 0)
           and not exists (select 1 from ops.workflow_marker f where f.kind = $3 and f.subject_id = r.subject_id and f.seq = 0)`;
    const kinds = [RECEIPT_MARKER_KIND, RECEIPT_DONE_KIND, RECEIPT_FAILED_KIND];

    const due = await this.d.db.query<{ subject_id: string; value: string; claim: string }>(
      `${unresolved} and r.created_at > $4 and r.created_at <= $5 order by r.created_at, r.subject_id limit ${RECEIPT_PAGE}`,
      [...kinds, oldest, youngest],
    );
    for (const r of due.rows) await this.readReceipt(r.subject_id, r.value, r.claim, out);

    // Past the maximum age and still unresolved: not read again. The done marker (value `expired`, claim `h`) is what makes it counted once.
    const stale = await this.d.db.query<{ subject_id: string; value: string; claim: string }>(
      `${unresolved} and r.created_at <= $4 order by r.created_at, r.subject_id limit ${RECEIPT_PAGE}`,
      [...kinds, oldest],
    );
    for (const r of stale.rows) if (await putMarker(this.d.db, { kind: RECEIPT_DONE_KIND, subjectId: r.subject_id, value: 'expired', claim: r.claim })) out.receiptExpired += 1;
  }

  private async readReceipt(subjectId: string, value: string, h: string, out: PerDiemNoticeSweep): Promise<void> {
    let receipt: { messageId: string; partyId: string };
    try {
      const v = JSON.parse(value) as { messageId?: unknown; partyId?: unknown };
      if (typeof v.messageId !== 'string' || typeof v.partyId !== 'string') return;
      receipt = { messageId: v.messageId, partyId: v.partyId };
    } catch {
      return; // not a receipt this code wrote: left alone until its age expires it
    }
    let delivery: Delivery;
    try {
      delivery = await this.d.notify.getDelivery(receipt.messageId);
    } catch {
      out.receiptLookupFailed += 1; // the push service did not answer, or the adapter does not hold the id: nothing written, read again next run (the error is not kept)
      return;
    }
    if (delivery.status === 'queued') return;
    // A failed receipt is recorded and nothing else (part A sends nothing new): the SMS owed is part B's.
    if (delivery.status === 'failed') {
      await putMarker(this.d.db, { kind: RECEIPT_FAILED_KIND, subjectId, value: delivery.failureCode ?? 'UNKNOWN' });
      return;
    }
    // `sent`: one overlapping run wins this attempt (primary key (kind, subject, seq)); the done marker is written once (claim `h`).
    const tries = Number((await this.d.db.query<{ n: string | number }>('select count(*) as n from ops.workflow_marker where kind = $1 and subject_id = $2', [RECEIPT_TRY_KIND, subjectId])).rows[0]?.n ?? 0);
    if (tries >= TRIES_RECORDED) return;
    if (!(await putMarker(this.d.db, { kind: RECEIPT_TRY_KIND, subjectId, seq: tries, value: receipt.partyId }))) return;
    await putMarker(this.d.db, { kind: RECEIPT_DONE_KIND, subjectId, value: 'sent', claim: h });
  }

  /** The projection source (T-1447): see the header. No port, no vendor call. */
  private async sweepProjection(now: Date, out: PerDiemNoticeSweep): Promise<PerDiemNoticeSweep> {
    const from = new Date(now.getTime() - (this.d.lookbackMs ?? DEFAULT_LOOKBACK_MS));
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.d.db.query<{ id: string; subject_id: string; member_party_id: string }>(projectionAccountsSql(PAGE), [PROJECTION_ACCOUNT_REF, this.d.provider, after]);
      for (const a of page.rows) await this.projectedAccount(a.id, a.subject_id, a.member_party_id, from, now, out);
      if (page.rows.length < PAGE) return out;
      after = page.rows[page.rows.length - 1]!.id;
    }
  }

  private async projectedAccount(accountId: string, enrolmentId: string, partyId: string, from: Date, now: Date, out: PerDiemNoticeSweep): Promise<void> {
    // The claims are computed in SQL (sha256 is built in) so that an entry already claimed, by either source, never takes a place in the page.
    const rows = (
      await this.d.db.query<{ id: string; direction: 'credit' | 'debit'; amount_minor: string | bigint; currency: string; external_id: string; malformed: boolean; tries: string | number }>(
        projectionEntriesSql(this.d.entryPage ?? ENTRY_PAGE),
        [accountId, PROJECTION_ENTRY_REF, this.d.provider, from, TRY_MARKER_KIND, NOTICE_MARKER_KIND],
      )
    ).rows;
    out.scanned += rows.length;

    let reach: Reach | undefined; // not looked up yet
    for (const row of rows) {
      if (row.malformed) {
        out.failed += 1; // counted, never sent: the bank path's claim cannot be derived from this key
        continue;
      }
      const h = entryNoticeHash(row.id);
      // The bank path's claim for the same bank row: the entry's key is '<accountRef>|<transactionRef>' and an account ref never holds '|'.
      const legacy = noticeHash(this.d.provider, row.external_id.slice(row.external_id.indexOf('|') + 1));
      reach ??= await this.reachOf(partyId, now);
      const told = await this.tell(out, partyId, reach, row.direction, BigInt(row.amount_minor).toString(), row.currency, h);
      if (told === 'threw') {
        const tries = Number(row.tries);
        if (tries < TRIES_RECORDED) await putMarker(this.d.db, { kind: TRY_MARKER_KIND, subjectId: row.id, seq: tries, value: enrolmentId });
        continue;
      }
      if (told === 'deferred') continue;
      // The bank path's claim FIRST (see the header for the crash order), then this source's own.
      await putMarker(this.d.db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(legacy), value: enrolmentId, claim: legacy });
      const won = await putMarker(this.d.db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(h), value: enrolmentId, claim: h });
      if (won && told.delivered) out.sent += 1;
    }
  }
}
