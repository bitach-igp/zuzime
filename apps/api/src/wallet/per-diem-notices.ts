// PerDiemNotices (T-1223, REQ-NOT-001, REQ-CRD-005, ADR-019 decision 2, R4's backfill half): one money SMS per posted row of a student's
// per-diem account, read from the bank's listing, behind `wallet.perDiem`. The sweep BODY only; the worker job is T-1224 and the
// real-time card authorizations are T-1225. It reads what the bank reports and posts NO journal and writes NO ops.transfer.
//
// `sweep(now)`: flag off or no port answers all zeros with NO vendor call. Else the accounts are the `perdiem_account` refs under
// `provider` whose `org.member` row is verified or active and has a party, in pages of 200 by entity_id. For each row of the lookback window,
// h = sha256("{provider}:{transactionRef}"). A marker of kind `perdiem_txn_notice` with claim h means done. Otherwise: send (key
// `perdiem-txn:{h}`), THEN putMarker. A crash between them is a replay the notify key absorbs (a push only to the same token, see T-1910 below),
// never a lost notice; a row already marked is never sent. LIMIT: "never two" holds within ONE process only. The notify key is deduped by each adapter's in-memory IdempotencyStore, so a
// crash between the send and the marker, or two worker replicas (or overlapping runs), can send a row twice. T-1224 must run this job on a
// single worker with no overlapping runs until a durable key store or a claim-before-send exists (owner decision pending). Two sweeps in one
// process (one adapter) that see the same token send once and the marker claim lets one of them count it.
// The SMS carries the amount only, as text in the member's language (`noticeAmount`, T-1848; the pattern of P2pSendService.notify): never the memo (untrusted, may name a person), a ref,
// a name or a balance. The marker's claim is the hash and its value the enrolment id: no phone, name or vendor ref is stored. A member with
// no phone is marked and skipped; an opt-out or a channel refusal ('suppressed') and a delivery reported `failed` (a bounced or unsubscribed
// recipient: permanent, adapters cache it per key) are answers, so they are marked (a failed one is still counted as failed). A quiet-hours
// deferral (of the SMS: a push is sent at any hour, T-1910) is NOT marked: NotifyService holds deferred messages in memory and nothing flushes them, so a later sweep (the 48h lookback
// covers quiet hours) sends the row. A thrown notify error leaves the row unmarked for a later run. Errors never carry a ref or phone: a failed
// listing or send is counted, never kept.
//
// T-2152, the wait (both sources). A send that throws got no answer: it writes one `perdiem_notice_try` marker (subject: the entry id, or for the bank listing
// `noticeSubjectId(h)`; seq: the try's number), and the next try of that notice waits (`../notify/retry-wait.ts`: 5 minutes, 15, 60, then every 4 hours), under
// the same notify keys, while the lookback lasts; no count of tries ends it (the last try can be up to 4 hours before the lookback ends). A row that waits is not read into a page,
// and the report counts it in `waiting`. A quiet-hours deferral is not a try. The waits, not a cap, bound the markers of a row.
//
// T-1447, behind `notify.projectionNotices` (off): the same sweep reads the rows of `ledger.projection_entry` of the per-diem accounts instead of
// calling `MemberAccountPort.transactions` (a second reader of rows the projection already holds); off, the path above is unchanged. The projection
// needs no port: the sweep makes no vendor call. One notice per entry, claimed by sha256("projection-entry:{entryId}"), so a row listed again (the
// same entry) is told once.
// WHICH rows: the card's "high-water mark" is the set of CLAIMS, not a position. Every entry of the account posted inside the lookback (48 h) that holds
// neither its own claim nor the bank path's claim for the same bank row, and does not wait (T-2152), is read, fewest tries first, at most `entryPage` (500) per account per run. A
// position by `recorded_at` is not safe: ProjectionService records the CALLER's `now` (a backfill walks up to 12 windows with the one `now` of its run, a
// retried hint or nightly repair brings its own), not the commit time, so a row can commit behind rows already told, and a mark past it would never tell
// that member. The lookback on `posted_at` has no upper bound (a bank time ahead of ours must not hide a row).
// A row that has tries is read after the rows with fewer, so a poison row, or any number of them, cannot starve the rows behind it in the page.
// Both paths dedupe: a row the bank path already told holds the bank path's claim and is not read here, and a projection notice writes the bank path's claim
// FIRST and its own claim second, so a crash between the two leaves the bank claim (the row then counts as told for both sources: a miss would need the
// reverse order, where a flag turned off would send it again); a crash before either is the replay the notify key absorbs as far as it does on the bank path. The projection
// notice's notify key (`perdiem-txn:{entry hash}`) differs from the bank path's, so the in-memory key store does not dedupe across the two sources: that is
// carried by the claims, and, like the bank path, by the ONE-replica, no-overlap rule for this sweep (two overlapping sweeps can both pass the claim read).
// An entry whose bank key has no `|` cannot be matched to the bank path's claim: it is counted in `failed`, skipped, and never sent (ProjectionService always
// writes `<accountRef>|<transactionRef>`, so this is an invariant breach shown, not hidden).
// The memo is not in the projection and is not in the notice.
//
// T-1613, the channel (both sources, one `tell`): a member with a push token is told by PUSH, and by SMS only when none is registered or the push comes back
// `failed`. The token is the one on the member's most recently seen device that has one (`listDevices`, newest `lastSeenAt`: the pattern of dunning and eSIM
// notices), looked up once per account per run and only when a row needs telling. A push the channel accepted is never followed by an SMS. The push has its own
// notify key (`{noticeKey}:push:{token hash}`, T-1910) and the SMS keeps `{noticeKey}` as before: an adapter caches a delivery per key, so a failed push under the SMS's key would answer
// the fallback with the failed push. The claim marker is written after either channel's answer, so a replay after the fallback sends nothing on either. The
// existing gate (opt-out, per-channel allow-list, quiet hours: NotifyService) runs ahead of the channel, per send and unchanged: quiet hours hold back the SMS only (T-1910), so a
// push goes at night and its row is marked at once; a push answered `failed` at night owes the SMS, which waits for the end of quiet hours while the row stays unmarked
// (a later run asks again for a push: to the same token under the same key, which answers as before while the process lives, or to another token of the member under its own
// key; when none is accepted, the SMS: the member gets one of the two). So the answer for one token is never taken for another's, and only the token that was refused is
// cleared. The other side of it: a marker write that fails after an accepted push can be followed by a second push if the member's token has changed by the next run (the
// receipt record stays the first push's, so its owed SMS also goes if that receipt fails). A push 'suppressed' as opted out is an answer for every channel: marked, no SMS; a push 'suppressed' as
// channel_not_allowed (the member's money allow-list has no push) goes on to the SMS, which meets the same gate, so a list with no SMS either ends suppressed there and the
// row is marked; neither case is counted failed. A push whose send THROWS keeps T-1224's behaviour for a thrown send: counted failed, row unmarked,
// retried after its wait (T-2152); it does not fall back. The push carries what the SMS carries (template, amount, locale, category money) and nothing more.
//
// T-1846, the language. A notice is in its member's language, read by one bounded query per page (of accounts, or of receipts that hold none), when the first of
// its members needs it, and English when that read fails or is late. The receipt record stores it, so the SMS owed for a failed push is in the language of
// the push. A row left unmarked (deferred, or a send that threw) stores no plan: a later run uses the language of that moment. The language is in no key.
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
//
// T-1647 PART B, the SMS fallback and the token clear. A receipt read as `failed` (any failure code) means the push was not delivered, so the notice goes by SMS (T-1613's rule: push
// first, SMS when the push delivery fails), once. The failed marker is the record of an SMS OWED: a receipt with that marker and no answer is read EVERY run, whatever its age
// (RECEIPT_MAX_AGE_MS limits only the receipts not yet read as failed), and `getDelivery` is not asked again. It is answered by the done marker at seq 1 (claim `{h}:fallback`, value
// `fallback` for an SMS that went, `suppressed`, `unreachable`, `no_phone`, `sms_failed`, `unreadable` or `abandoned` for the other answers) or by a `sent` done marker; one with the value `expired` at seq 0 does
// NOT answer it (a slow `failed` read can finish after another run's expiry query listed the same receipt and wrote `expired`; seq 0 and claim `h` are then taken, which is why the
// fallback's own marker is seq 1 under its own claim). An owed receipt is acted on only by the run that wins a `perdiem_push_receipt_try` attempt (seq = the attempts so far; the
// primary key lets one overlapping run win each). The winner re-reads the done marker (a run that listed the receipt before another run finished it must not send again), then, for
// `INVALID_RECIPIENT`, reads the device row by id and hashes the token it holds now: only when that hash equals the receipt marker's `tokenHash` is `clearPushTokenIf(partyId,
// deviceId, token)` called (a registration since the push, or one landing between the read and the clear, is kept; a row with no token is left alone; a read or clear that throws is
// swallowed, as T-1646's: the SMS must still go). Then the SMS goes through the same gate as every notice (opt-out, allow-list, quiet hours) under the notice's own SMS key
// `noticeKey(h)` (an accepted push never used it, and the cache of an adapter is one process's memory, so no key is relied on across runs: the markers are what keep the member to
// one SMS), and only then is the done marker written. A quiet-hours deferral writes no done marker and the receipt stays owed; it does take an attempt (the winner cannot know before
// sending), so the owed SMS has its own bound, FALLBACK_TRIES_RECORDED. A receipt that has used all its attempts and is still owed is given up in the open: the done marker is written with
// the value `abandoned` (seq 1, the fallback's claim, only for an SMS not already answered) and counted in `receiptFallbacksAbandoned`, so it is neither read nor scanned again. A send
// that throws is counted `failed` and left owed. A member the SMS cannot reach (no phone, or an allow-list without SMS) is answered and counted `failed`, as T-1613 counts a failed push
// with no fallback; an opt-out is an answer and is not. Counters: `tokensCleared` for a clear that changed a row, `receiptFallbacks` for an SMS the channel took (counted by the run that
// wrote the done marker).
// TWO DUPLICATE WINDOWS REMAIN, in plain terms. (a) A run that crashes after the SMS went out and before the done marker is written leaves the receipt owed, and the next attempt sends
// again (another process has no cache of the key). (b) A run that starts while another run is in the middle of the same SMS lists the receipt as owed, takes the next attempt number
// (the first run holds the previous one) and re-reads the done marker before the first run has written it, so it sends a second SMS. The job's advisory lock keeps two runs from
// overlapping unless a lock is lost with a dropped connection, a risk the job header already accepts. (a) is the window T-1613 has between its send and its claim marker; closing both
// needs a claim before the send or a store the adapters share.
import { createHash } from 'node:crypto';
import { money, type Currency, type Money } from '@zuz/domain';
import { isMemberAccountPort, type MemberAccountPort, type MemberAccountTransaction, type Delivery, type NoticeLanguage, type NotifyPort, type NotifyService } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { noticeAmount } from '../notify/amount.ts';
import { asLanguage, memberLanguagesWithin } from '../notify/language.ts';
import { lastTry, recordTry, stillWaits, waitingSql } from '../notify/retry-wait.ts';
import { findByClaim, getMarkers, putMarker } from '../ops/workflow-marker.ts';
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
/** The attempts recorded per `sent` receipt: more would only grow the table. */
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
/**
 * The attempts recorded per owed SMS (T-1647 part B). A quiet-hours deferral of that SMS takes an attempt (the run that wins one cannot know the gate's answer before it sends), and the default
 * quiet window is eight hours of a 5-minute cycle, about 100 runs; this leaves room for it and for crashed attempts. A receipt that has used them all is given up with an
 * `abandoned` done marker and counted (`receiptFallbacksAbandoned`), so a poison receipt cannot hold a place in the page for ever and is not dropped without a trace.
 */
export const FALLBACK_TRIES_RECORDED = 300;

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
  /** Rows whose SMS is held back by quiet hours this run, left unmarked for a later sweep. */
  deferred: number;
  /** Rows left unmarked for a later run because the notice could not be sent. */
  failed: number;
  /** Rows left alone this run because their last send got no answer and its wait is not over (T-2152). Absent when none. */
  waiting?: number;
  /** Push tokens cleared from their device row this run because the push was answered `INVALID_RECIPIENT` (T-1646). */
  tokensCleared: number;
  /** Push receipts given up this run because they were still unresolved at RECEIPT_MAX_AGE_MS (T-1647). */
  receiptExpired: number;
  /** `getDelivery` calls that threw this run (T-1647): the receipt stays and is read again, so a lookup that never answers (an adapter that does not know the id) shows here, not only as an expiry at 24 hours. It also counts a receipt Expo does not hold yet (the adapter answers `UNKNOWN_MESSAGE` for it), so it cannot tell a receipt not ready from one lost. */
  receiptLookupFailed: number;
  /** SMS sent this run for a push whose receipt came back failed (T-1647 part B), counted by the run that wrote the done marker. */
  receiptFallbacks: number;
  /** Owed SMS given up this run because every attempt was used (FALLBACK_TRIES_RECORDED): the done marker `abandoned` is written and the receipt is not read again (T-1647 part B). */
  receiptFallbacksAbandoned: number;
}

/** The hex SHA-256 of `{provider}:{transactionRef}`: the notice's claim and the base of its notify key. */
export const noticeHash = (provider: string, transactionRef: string): string => createHash('sha256').update(`${provider}:${transactionRef}`).digest('hex');
export const noticeKey = (h: string): string => `perdiem-txn:${h}`;
/**
 * The notify key of the push (T-1613): the SMS keeps `noticeKey`, so a failed push's cached answer never meets the fallback SMS. It names the token by a short hash
 * (T-1910), never the token itself: an adapter answers a repeated key from its store, and that answer belongs to one token.
 */
export const pushNoticeKey = (h: string, token: string): string => `${noticeKey(h)}:push:${sha256Hex(token).slice(0, 16)}`;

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

/** The ids of one account's entries whose notice waits (T-2152): $1 the account id, $2 the start of the lookback, $3 the try-marker kind, $4 the run's time. */
const WAITING_ENTRIES_SQL = `select e.id from ledger.projection_entry e where e.account_id = $1 and e.posted_at >= $2 and ${waitingSql('e.id', '$3', '$4')}`;

/** How to reach a member: the phone, and the push token (with its device row) of the most recently seen device that has one and was seen within the age limit. */
interface Reach {
  phone: string | undefined;
  push: { token: string; deviceId: string } | undefined;
}

/** The claim of a projection entry's notice (T-1447): its own namespace, so it never meets a bank-path hash. */
export const entryNoticeHash = (entryId: string): string => createHash('sha256').update(`projection-entry:${entryId}`).digest('hex');

/** The claim of the done marker an owed SMS is answered with (seq 1): its own, because a receipt expired by a racing run holds seq 0 and claim `h`. */
const fallbackClaim = (h: string): string => `${h}:fallback`;
const sha256Hex = (v: string): string => createHash('sha256').update(v).digest('hex');

/** What a receipt marker's value holds (T-1647 part A wrote it): no token and no phone. */
interface ReceiptRecord {
  messageId: string;
  deviceId: string;
  partyId: string;
  tokenHash: string;
  /** Minor units: a record is never text, so it reads the same whenever it was written. */
  amount: string;
  currency: Currency;
  template: 'wallet.perdiem.debit' | 'wallet.perdiem.credit';
  /** Absent in a record written before T-1846. */
  locale?: NoticeLanguage;
}

/** The language of one of a page's members. */
type LanguageOf = (partyId: string) => Promise<NoticeLanguage>;

/** The record, or `undefined` for a value this code did not write. */
function parseReceipt(value: string): ReceiptRecord | undefined {
  try {
    const v = JSON.parse(value) as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return undefined;
    const { messageId, deviceId, partyId, tokenHash, amount, currency, template } = v;
    if (typeof messageId !== 'string' || typeof deviceId !== 'string' || typeof partyId !== 'string' || typeof tokenHash !== 'string' || (currency !== 'USD' && currency !== 'ILS')) return undefined;
    if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return undefined;
    if (template !== DEBIT_TEMPLATE && template !== CREDIT_TEMPLATE) return undefined;
    const locale = asLanguage(v.locale);
    return { messageId, deviceId, partyId, tokenHash, amount, currency, template, ...(locale ? { locale } : {}) };
  } catch {
    return undefined;
  }
}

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
    const out: PerDiemNoticeSweep = { scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 };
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
      const languageOf = this.languages(page.rows.map((a) => a.member_party_id));
      for (const a of page.rows) await this.account(port, a.entity_id, a.external_id, a.member_party_id, from, to, now, out, languageOf);
      if (page.rows.length < PAGE) return out;
      after = page.rows[page.rows.length - 1]!.entity_id;
    }
  }

  private async account(port: MemberAccountPort, enrolmentId: string, accountRef: string, partyId: string, from: string, to: string, now: Date, out: PerDiemNoticeSweep, languageOf: LanguageOf): Promise<void> {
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
      const last = await lastTry(this.d.db, TRY_MARKER_KIND, noticeSubjectId(h));
      if (last && stillWaits(last.tries, last.at, now)) {
        out.waiting = (out.waiting ?? 0) + 1;
        continue;
      }
      reach ??= await this.reachOf(partyId, now);
      const told = await this.tell(out, partyId, reach, row.kind, row.amount, h, await languageOf(partyId));
      if (told === 'threw') await recordTry(this.d.db, TRY_MARKER_KIND, noticeSubjectId(h), last?.tries ?? 0, enrolmentId, now);
      if (typeof told === 'string') continue;
      const won = await putMarker(this.d.db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(h), value: enrolmentId, claim: h });
      if (won && told.delivered) out.sent += 1;
    }
  }

  /** One query for all of `partyIds`, made when the first of them is asked for; none when nobody is. */
  private languages(partyIds: readonly string[]): LanguageOf {
    let read: Promise<Map<string, NoticeLanguage>> | undefined;
    return async (partyId) => (await (read ??= memberLanguagesWithin(this.d.db, [...new Set(partyIds)]))).get(partyId) ?? 'en';
  }

  /** `languages` for the members of the receipts that store none. */
  private receiptLanguages(rows: readonly { value: string }[]): LanguageOf {
    return this.languages(rows.flatMap((r) => {
      const receipt = parseReceipt(r.value);
      return receipt && !receipt.locale ? [receipt.partyId] : [];
    }));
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
   * (T-1613). `'deferred'` (the SMS waits for quiet hours to end; a push never does) and `'threw'` (a send threw, counted as failed): leave the row unmarked for a later run; otherwise the row is answered and
   * the caller marks it, `delivered` saying whether a channel took it (a permanent failure is counted, once).
   */
  private async tell(out: PerDiemNoticeSweep, partyId: string, reach: Reach, kind: 'credit' | 'debit', amount: Money, h: string, locale: NoticeLanguage): Promise<{ delivered: boolean } | 'deferred' | 'threw'> {
    const template = kind === 'debit' ? DEBIT_TEMPLATE : CREDIT_TEMPLATE;
    let pushFailed = false;
    if (reach.push) {
      try {
        const o = await this.d.notify.send(partyId, { channel: 'push', to: reach.push.token, template, locale, data: { amount: noticeAmount(amount, locale) }, category: 'money' }, pushNoticeKey(h, reach.push.token));
        if (o.action === 'deferred') {
          out.deferred += 1;
          return 'deferred';
        }
        if (o.action === 'suppressed' && o.reason === 'opted_out') return { delivered: false }; // an answer for every channel: marked, no SMS
        // 'channel_not_allowed': the member's allow-list leaves push out, which is no push to use; the SMS below goes through the same gate (an allow-list without SMS ends suppressed there).
        if (o.action === 'sent' && o.delivery.status !== 'failed') {
          // Accepted: never followed by an SMS. A `queued` ticket is accepted, not delivered: its receipt is recorded for a later run (T-1647).
          if (o.delivery.status === 'queued') await this.recordReceipt(partyId, reach.push, o.delivery.messageId, template, amount, h, locale);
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
        const o = await this.d.notify.send(partyId, { channel: 'sms', to: reach.phone, template, locale, data: { amount: noticeAmount(amount, locale) }, category: 'money' }, noticeKey(h));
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
  private async recordReceipt(partyId: string, push: { token: string; deviceId: string }, messageId: string, template: string, amount: Money, h: string, locale: NoticeLanguage): Promise<void> {
    const value = JSON.stringify({ messageId, deviceId: push.deviceId, partyId, tokenHash: sha256Hex(push.token), amount: amount.minor.toString(), currency: amount.currency, template, locale });
    try {
      await putMarker(this.d.db, { kind: RECEIPT_MARKER_KIND, subjectId: noticeSubjectId(h), value, claim: h });
    } catch {
      // Never keep the error: it may carry the value.
    }
  }

  /**
   * T-1647 part A, read: see the header. The unresolved receipts at least RECEIPT_MIN_AGE_MS old are asked of `getDelivery`; those at RECEIPT_MAX_AGE_MS are expired.
   * A receipt with a failed marker is not read by `getDelivery` again and no age gives it up: its SMS is owed and goes through `fallback` (part B), first, whatever its age.
   */
  private async readReceipts(now: Date, out: PerDiemNoticeSweep): Promise<void> {
    await this.owedFallbacks(out);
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
    const languageOf = this.receiptLanguages(due.rows);
    for (const r of due.rows) await this.readReceipt(r.subject_id, r.value, r.claim, out, languageOf);

    // Past the maximum age and still unresolved: not read again. The done marker (value `expired`, claim `h`) is what makes it counted once.
    const stale = await this.d.db.query<{ subject_id: string; value: string; claim: string }>(
      `${unresolved} and r.created_at <= $4 order by r.created_at, r.subject_id limit ${RECEIPT_PAGE}`,
      [...kinds, oldest],
    );
    for (const r of stale.rows) if (await putMarker(this.d.db, { kind: RECEIPT_DONE_KIND, subjectId: r.subject_id, value: 'expired', claim: r.claim })) out.receiptExpired += 1;
  }

  private async readReceipt(subjectId: string, value: string, h: string, out: PerDiemNoticeSweep, languageOf: LanguageOf): Promise<void> {
    const receipt = parseReceipt(value);
    if (!receipt) return; // not a receipt this code wrote: left alone until its age expires it
    let delivery: Delivery;
    try {
      delivery = await this.d.notify.getDelivery(receipt.messageId);
    } catch {
      out.receiptLookupFailed += 1; // the push service did not answer, or has no receipt for the id yet, or the adapter does not hold it: nothing written, read again next run (the error is not kept)
      return;
    }
    if (delivery.status === 'queued') return;
    // A failed receipt is recorded first (the SMS it owes is read from that marker, whatever happens next), then answered now.
    if (delivery.status === 'failed') {
      const code = delivery.failureCode ?? 'UNKNOWN';
      await putMarker(this.d.db, { kind: RECEIPT_FAILED_KIND, subjectId, value: code });
      await this.fallback(subjectId, value, h, code, out, languageOf);
      return;
    }
    // `sent`: one overlapping run wins this attempt (primary key (kind, subject, seq)); the done marker is written once (claim `h`).
    const tries = Number((await this.d.db.query<{ n: string | number }>('select count(*) as n from ops.workflow_marker where kind = $1 and subject_id = $2', [RECEIPT_TRY_KIND, subjectId])).rows[0]?.n ?? 0);
    if (tries >= TRIES_RECORDED) return;
    if (!(await putMarker(this.d.db, { kind: RECEIPT_TRY_KIND, subjectId, seq: tries, value: receipt.partyId }))) return;
    await putMarker(this.d.db, { kind: RECEIPT_DONE_KIND, subjectId, value: 'sent', claim: h });
  }

  /**
   * T-1647 part B: the receipts whose push failed and whose SMS is not answered, whatever their age. Owed means a failed marker and neither the fallback's done marker (seq 1) nor a `sent`
   * done marker; an `expired` one at seq 0 does not answer it. Fewest attempts first, so a receipt that keeps failing cannot hold the page against the ones behind it; one past
   * FALLBACK_TRIES_RECORDED is last in the page and is given up by `fallback` (the `abandoned` done marker takes it out of the query). `getDelivery` is not asked again: the failed marker's value is the failure code.
   */
  private async owedFallbacks(out: PerDiemNoticeSweep): Promise<void> {
    const owed = await this.d.db.query<{ subject_id: string; value: string; claim: string; code: string }>(
      `select subject_id, value, claim, code from (
         select r.subject_id, r.value, r.claim, r.created_at, f.value as code,
                (select count(*) from ops.workflow_marker t where t.kind = $4 and t.subject_id = r.subject_id) as tries
           from ops.workflow_marker r
           join ops.workflow_marker f on f.kind = $2 and f.subject_id = r.subject_id and f.seq = 0
          where r.kind = $1 and r.claim is not null
            and not exists (select 1 from ops.workflow_marker d where d.kind = $3 and d.subject_id = r.subject_id and (d.seq = 1 or (d.seq = 0 and d.value = 'sent')))
       ) owed order by tries, created_at, subject_id limit ${RECEIPT_PAGE}`,
      [RECEIPT_MARKER_KIND, RECEIPT_FAILED_KIND, RECEIPT_DONE_KIND, RECEIPT_TRY_KIND],
    );
    const languageOf = this.receiptLanguages(owed.rows);
    for (const r of owed.rows) await this.fallback(r.subject_id, r.value, r.claim, r.code, out, languageOf);
  }

  /** Whether the owed SMS of this receipt is answered: the fallback's done marker, or a `sent` one. */
  private async fallbackAnswered(subjectId: string): Promise<boolean> {
    const done = await getMarkers(this.d.db, RECEIPT_DONE_KIND, subjectId, [0, 1]);
    return done.has(1) || done.get(0) === 'sent';
  }

  /**
   * T-1647 part B: one owed SMS, see the header. Only the run that wins an attempt acts; it re-reads the answer first, clears the refused token, sends under `noticeKey(h)` and writes the
   * done marker AFTER the SMS is answered. A deferral or a throw writes none, so a later run tries again.
   */
  private async fallback(subjectId: string, value: string, h: string, code: string, out: PerDiemNoticeSweep, languageOf: LanguageOf): Promise<void> {
    const receipt = parseReceipt(value);
    const answer = (v: string) => putMarker(this.d.db, { kind: RECEIPT_DONE_KIND, subjectId, seq: 1, value: v, claim: fallbackClaim(h) });
    if (!receipt) {
      await answer('unreadable'); // a value this code did not write: nothing to send, and not read again
      return;
    }
    const tries = Number((await this.d.db.query<{ n: string | number }>('select count(*) as n from ops.workflow_marker where kind = $1 and subject_id = $2', [RECEIPT_TRY_KIND, subjectId])).rows[0]?.n ?? 0);
    if (tries >= FALLBACK_TRIES_RECORDED) {
      // Every attempt is used and the SMS is still owed: given up in the open, counted once (the done marker's key lets one run write it), never for an SMS already answered.
      if (!(await this.fallbackAnswered(subjectId)) && (await answer('abandoned'))) out.receiptFallbacksAbandoned += 1;
      return;
    }
    if (!(await putMarker(this.d.db, { kind: RECEIPT_TRY_KIND, subjectId, seq: tries, value: receipt.partyId }))) return; // another run has this attempt
    if (await this.fallbackAnswered(subjectId)) return; // another run listed this receipt before it was finished and finished it first

    if (code === 'INVALID_RECIPIENT') await this.clearReceiptToken(out, receipt);

    let outcome: 'fallback' | 'suppressed' | 'unreachable' | 'no_phone' | 'sms_failed';
    try {
      const phone = (await this.d.identity.findUser(receipt.partyId))?.phone;
      if (!phone) {
        outcome = 'no_phone';
      } else {
        const locale = receipt.locale ?? (await languageOf(receipt.partyId));
        const o = await this.d.notify.send(receipt.partyId, { channel: 'sms', to: phone, template: receipt.template, locale, data: { amount: noticeAmount(money(BigInt(receipt.amount), receipt.currency), locale) }, category: 'money' }, noticeKey(h));
        if (o.action === 'deferred') {
          out.deferred += 1; // quiet hours: no done marker, the receipt stays owed and a later run tries again
          return;
        }
        outcome = o.action === 'suppressed' ? (o.reason === 'opted_out' ? 'suppressed' : 'unreachable') : o.delivery.status === 'failed' ? 'sms_failed' : 'fallback';
      }
    } catch {
      out.failed += 1; // nothing went out that we know of: owed, tried again by a later attempt (the error is not kept)
      return;
    }
    // The SMS is answered: the done marker is written now and only now (a crash between the two is the one duplicate window, see the header).
    const won = await answer(outcome);
    if (!won) return;
    if (outcome === 'fallback') out.receiptFallbacks += 1;
    else if (outcome !== 'suppressed') out.failed += 1; // the notice reached nobody (no phone, an allow-list without SMS, or an SMS the channel failed): counted once, as T-1613 counts a failed push with no fallback
  }

  /**
   * T-1647 part B: clears the token a receipt refused, from the device row it came from and only while the row still holds THAT token: the row is read by device id, the token it holds
   * now is hashed, and only a hash equal to the receipt marker's `tokenHash` is passed to the compare-and-clear. A row with no token, or another token (registered since the push), is left alone.
   */
  private async clearReceiptToken(out: PerDiemNoticeSweep, receipt: ReceiptRecord): Promise<void> {
    try {
      const token = (await this.d.identity.listDevices(receipt.partyId)).find((dv) => dv.deviceId === receipt.deviceId)?.pushToken;
      if (!token || sha256Hex(token) !== receipt.tokenHash) return;
      if (await this.d.identity.clearPushTokenIf(receipt.partyId, receipt.deviceId, token)) out.tokensCleared += 1;
    } catch {
      // Never keep the error: it may carry a device or token. The SMS must still go.
    }
  }

  /** The projection source (T-1447): see the header. No port, no vendor call. */
  private async sweepProjection(now: Date, out: PerDiemNoticeSweep): Promise<PerDiemNoticeSweep> {
    const from = new Date(now.getTime() - (this.d.lookbackMs ?? DEFAULT_LOOKBACK_MS));
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.d.db.query<{ id: string; subject_id: string; member_party_id: string }>(projectionAccountsSql(PAGE), [PROJECTION_ACCOUNT_REF, this.d.provider, after]);
      const languageOf = this.languages(page.rows.map((a) => a.member_party_id));
      for (const a of page.rows) await this.projectedAccount(a.id, a.subject_id, a.member_party_id, from, now, out, languageOf);
      if (page.rows.length < PAGE) return out;
      after = page.rows[page.rows.length - 1]!.id;
    }
  }

  private async projectedAccount(accountId: string, enrolmentId: string, partyId: string, from: Date, now: Date, out: PerDiemNoticeSweep, languageOf: LanguageOf): Promise<void> {
    // The claims are computed in SQL (sha256 is built in) so that an entry already claimed, by either source, never takes a place in the page. An entry that
    // waits (T-2152) takes none either: the read is that much longer than the page, and the waiting ones are left out of it.
    const waits = new Set((await this.d.db.query<{ id: string }>(WAITING_ENTRIES_SQL, [accountId, from, TRY_MARKER_KIND, now])).rows.map((r) => r.id));
    if (waits.size > 0) out.waiting = (out.waiting ?? 0) + waits.size;
    const size = this.d.entryPage ?? ENTRY_PAGE;
    const rows = (
      await this.d.db.query<{ id: string; direction: 'credit' | 'debit'; amount_minor: string | bigint; currency: Currency; external_id: string; malformed: boolean; tries: string | number }>(
        projectionEntriesSql(size + waits.size),
        [accountId, PROJECTION_ENTRY_REF, this.d.provider, from, TRY_MARKER_KIND, NOTICE_MARKER_KIND],
      )
    ).rows.filter((r) => !waits.has(r.id)).slice(0, size);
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
      const told = await this.tell(out, partyId, reach, row.direction, money(BigInt(row.amount_minor), row.currency), h, await languageOf(partyId));
      if (told === 'threw') {
        await recordTry(this.d.db, TRY_MARKER_KIND, row.id, Number(row.tries), enrolmentId, now);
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
