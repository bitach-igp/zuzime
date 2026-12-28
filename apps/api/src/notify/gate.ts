// NoticeGate (T-1851, REQ-NOT-001): the one way a notice goes to a member. It applies the member's preferences by the rule of `NotifyService` (`judgeNotice`),
// keeps a text of the night in `notify.queued_notice` until quiet hours end, and finds the address, the language and the amount's text when it sends.
//
// `send`: a push, and a security or emergency message on any channel, goes at once and is never stored. Every other text is written to the table first. In quiet
// hours it stays there; else the same call sends it, and a text the provider did not take stays queued and goes by `release`. For a stored text the same key
// gets the first outcome, whatever the hour and the process. For what is not stored the key is only passed on, and an adapter may or may not remember it.
//
// The sender can tell three ends apart. `sent`: an address took it. `dropped`: it will not go, because the member has no address or the provider refused it for
// good (VALIDATION_FAILED, UNSUPPORTED_CHANNEL, INVALID_RECIPIENT, UNSUBSCRIBED); this is so for a security message too, and it is an answer and not an error,
// because an error of the provider from here asks for another try. A push or a security message that failed in a way that can pass is that error, PROVIDER_UNAVAILABLE.
//
// `release`: one statement claims one due notice (`for update skip locked`), counts the try and moves `release_at` forward by the wait before the next; no
// transaction is open while the provider is asked. The outcome is written after. So one worker holds a notice while that wait runs.
//
// A released text is asked about again on every try (T-2007), just before the provider is: the member's preferences, the state of the account and, for a
// template in `ASKS_OPT_OUT`, the opt-out list. One read of the account gives its state and the number, so the number asked about is the one the text goes to.
// A closed account or a number on that list drops it, before any move to new quiet hours. When one of these cannot be read nothing is sent and nothing is
// dropped: the notice waits for its next try.
//
// Quiet hours are those of the zone in force (T-2010, zone.ts): a member who chose none has the one of their phone's country, found in that same one read of
// the account. A zone that changes can move a text again at its release, and `give_up_at` never moves, so the moves end there.
//
// A stored text can go twice in these cases:
//  - the provider accepted it and its answer was lost: an adapter forgets the key on any error, so the next try sends again, in the same process too;
//  - the process stopped after the send, or could not write the outcome: the row is due again after its wait, and an adapter remembers keys only for as long
//    as its process lives;
//  - the send took longer than its wait (five minutes at the first try): another worker claims the row meanwhile, and its process does not know the key.
//
// An email of the queue is asked for at most once (T-2097), since a mail provider may have no key to know a repeat by. `asked_at` is written in a
// statement of its own right before the request, and only by the claim that holds the row:
//  - an answer that the mail was not taken (`failed`, or an error with `notTaken`) clears it, and the notice is tried again like a text;
//  - after any other error the mail may have gone, so the notice ends `dropped` and `undelivered`. `release` ends it at once. `send` leaves it for the
//    next release to end, because a release is what counts it;
//  - a claim that finds it set ends the notice the same way with no request: the process stopped, or its send outlived its wait.
// What fails before the request leaves it empty and the notice queued. An email that is not stored (security, emergency) has no such mark.
//
// A finished row holds no data and is kept for 90 days, so that its key is still answered; `purge` then deletes it (T-2175). A queued one is never deleted:
// the database refuses it.
//
// A push goes under a key of its own for each device and token, so a device with a new token is asked anew.
//
// The scan of `amount-scan.test.ts` judges the notices of the gate's callers. What the gate is given it checks here, when it runs: no address, no token and
// no money in `data`, and `amount` becomes text by `noticeAmount` only.
import { DomainError, isNegative, money, uuidv7, type Currency, type Money } from '@zuz/domain';
import { BYPASS_QUIET, judgeNotice, NotifyError, type Category, type Channel, type Notification, type NotifyPort } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { Database } from '../db.ts';
import type { FundingDetailsService } from '../me/funding-details.ts';
import type { PhoneOptOutService } from '../p2p/opt-out.ts';
import { noticeAmount } from './amount.ts';
import { memberLanguage } from './language.ts';
import { PostgresPreferenceStore } from './preferences.ts';
import { MemberPreferences, type AccountRead } from './zone.ts';

/** A provider is asked at most this often for one notice. */
export const MAX_TRIES = 8;
/** After the first try; it doubles with each, and it is also the time one send may take before another worker may claim the notice. */
export const FIRST_WAIT_MS = 5 * 60_000;
const GIVE_UP_MS = 48 * 3_600_000;
/** A run starts no notice after this long. */
const RUN_MS = 60_000;
/** How long a finished notice is kept after it ended. */
const KEPT_MS = 90 * 86_400_000;
/** The most rows one purge deletes. */
const PURGE_BATCH = 500;
const MAX_DATA_BYTES = 2_048;
const MAX_KEY = 300;
/** The templates whose sender asks the opt-out list (`PaymentRequestNotices.received`). A text about the member's own money is not one. */
const ASKS_OPT_OUT: ReadonlySet<string> = new Set(['p2p.request_received']);

/** A notice names no address and no language. `data` holds no money: that is `amount`. */
export interface GateNotice {
  channel: Channel;
  template: string;
  category: Category;
  data: Record<string, string>;
  amount?: Money;
}

export type GateOutcome = { action: 'sent' } | { action: 'queued'; releaseAt: string } | { action: 'dropped' } | { action: 'suppressed'; reason: 'opted_out' | 'channel_not_allowed' };

/** One notice a run took: what a log line may name. */
export interface Released {
  id: string;
  template: string;
  /** `moved`: into new quiet hours. `failed`: still queued, for a later try. */
  outcome: 'sent' | 'dropped' | 'moved' | 'failed';
  /** Set on a `dropped` the member did not choose: its tries or its time ran out, or the provider refused it for good. */
  undelivered?: true;
}

export interface GateDeps {
  db: Database;
  identity: Pick<IdentityRepository, 'findUser' | 'listDevices'>;
  port: NotifyPort;
  /** Asked whatever `phase1.phoneOptOut` says: that flag governs the staff route. */
  optOuts: Pick<PhoneOptOutService, 'isOptedOut'>;
  /** The email address a member gave as their own. Without it no email has an address. */
  emails?: Pick<FundingDetailsService, 'emailOf'>;
  /** The present time. A `now` behind it is not used, see `present`. */
  clock: () => Date;
  /** A clock that only runs forward, for the length of a run. */
  elapsedMs?: () => number;
}

interface Address {
  to: string;
  /** What the key gets for it. */
  suffix: string;
}

interface Row {
  id: string;
  party_id: string;
  channel: Channel;
  template: string;
  category: Category;
  data: Record<string, string>;
  amount_minor: string | null;
  currency: Currency | null;
  idempotency_key: string;
  attempts: number;
  give_up_at: Date | string;
  /** When the provider was asked for this email, if it may have taken it. */
  asked_at: Date | string | null;
}

const ROW = 'q.id, q.party_id, q.channel, q.template, q.category, q.data, q.amount_minor::text as amount_minor, q.currency::text as currency, q.idempotency_key, q.attempts, q.give_up_at, q.asked_at';

const refuse = (what: string): never => {
  throw new DomainError('VALIDATION_FAILED', `A notice is refused: ${what}`);
};

/** An email address, a number with its country code, a push token or a signed token. */
const ADDRESS = /\S@\S|\+\d{7}|PushToken\[|\beyJ[\w-]+\./i;
/** Ids and times, taken out before the looser shapes are looked for: a phone number as it is written locally, an opaque token, a link. */
const PLAIN = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:\d\d))?/gi;
const LOOSE = /(?<!\w)\d(?:[\s().-]*\d){8,}(?!\w)|[\w-]{32,}|:\/\//;
const MONEY = /minor|amount|currency/i;
/** Money written out: a currency sign, code or word beside a number, in either order, with what `noticeAmount` and a person put between them. */
const UNIT = String.raw`(?:\p{Sc}|(?<!\p{L})(?:USD|ILS|NIS|EUR|GBP|dollars?|shekels?|\u05e9\u05e7\u05dc(?:\u05d9\u05dd)?|\u05d3\u05d5\u05dc\u05e8(?:\u05d9\u05dd)?)(?!\p{L})|\u05e9(?:["\u05f4\u201d]|''|\u05f3\u05f3)\u05d7)`;
const BESIDE = String.raw`[\s\p{Cf}.,'+\-\u2212]*`;
const PRICE = new RegExp(`${UNIT}${BESIDE}\\p{Nd}|\\p{Nd}${BESIDE}${UNIT}`, 'iu');

/** Throws on what a row must never hold. The error names the field, never its value. */
function check(n: GateNotice, key: string): void {
  if (n.amount && isNegative(n.amount)) refuse('its amount is negative');
  if (!/^[\w.-]{1,80}$/.test(n.template)) refuse('its template is not a name');
  if (key.length === 0 || key.length > MAX_KEY || ADDRESS.test(key)) refuse('its key');
  if (Buffer.byteLength(JSON.stringify(n.data)) > MAX_DATA_BYTES) refuse('its data is too long');
  for (const [name, value] of Object.entries(n.data)) {
    if (MONEY.test(name) || PRICE.test(value)) refuse('money in its data');
    for (const s of [name, value]) if (ADDRESS.test(s) || LOOSE.test(s.replace(PLAIN, ' '))) refuse('its data looks like an address or a token');
  }
}

const TRANSIENT: readonly (string | undefined)[] = ['RATE_LIMITED', 'PROVIDER_UNAVAILABLE'];

/** What the provider's answers for one notice come to. `unknown`: an email that may have gone. */
type Delivered = 'sent' | 'dropped' | 'unsubscribed' | 'transient' | 'unknown';
/** What one claim did with its notice. */
type Attempted = Pick<Released, 'outcome' | 'undelivered'>;

export class NoticeGate {
  private readonly d: GateDeps;
  private readonly preferences: MemberPreferences;
  private readonly elapsedMs: () => number;
  constructor(deps: GateDeps) {
    this.d = deps;
    this.preferences = new MemberPreferences(new PostgresPreferenceStore(deps.db), deps.identity);
    this.elapsedMs = deps.elapsedMs ?? (() => performance.now());
  }

  /** The later of `now` and the clock. The waits are counted from it, so a caller's old `now` never leaves a row due while its own send runs. */
  private present(now: Date): Date {
    const clock = this.d.clock();
    return clock > now ? clock : now;
  }

  /** `asOf` is the present time. Not inside a transaction: it asks the provider. */
  async send(partyId: string, n: GateNotice, key: string, asOf: Date): Promise<GateOutcome> {
    check(n, key);
    const now = this.present(asOf);
    const stored = n.channel !== 'push' && !BYPASS_QUIET.has(n.category);
    const first = stored ? await this.answered(key) : undefined;
    if (first) return first;
    const account = this.account(partyId);
    // What never waits needs no zone, so no account is read for one. A text that cannot be judged now is kept unsent, and `release` asks again.
    const verdict = await this.judge(partyId, n, now, stored ? account : async () => undefined).catch((e: unknown) => {
      if (!stored) throw e;
      return undefined;
    });
    if (verdict?.action === 'suppress') return { action: 'suppressed', reason: verdict.reason };
    if (!stored) {
      const result = await this.deliver(partyId, n, key, 1, account);
      if (result === 'sent') return { action: 'sent' };
      if (result === 'dropped' || result === 'unsubscribed') return { action: 'dropped' };
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'The provider did not take the notice');
    }
    const waits = verdict?.action === 'wait';
    // A text for now is written as claimed by this call, its first try.
    const releaseAt = waits ? verdict.releaseAt : new Date(now.getTime() + FIRST_WAIT_MS);
    const giveUpAt = new Date((waits ? releaseAt : now).getTime() + GIVE_UP_MS);
    const made = await this.d.db.query<Row>(
      `insert into notify.queued_notice as q (id, party_id, channel, template, category, data, amount_minor, currency, idempotency_key, release_at, give_up_at, attempts, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) on conflict (idempotency_key) do nothing returning ${ROW}`,
      [uuidv7(now), partyId, n.channel, n.template, n.category, JSON.stringify(n.data), n.amount?.minor.toString() ?? null, n.amount?.currency ?? null, key, releaseAt, giveUpAt, waits ? 0 : 1, now],
    );
    const row = made.rows[0];
    if (row && verdict?.action === 'send') await this.attempt(row, now, account);
    return (await this.answered(key))!;
  }

  /**
   * Sends what is due at `asOf`, the present time: at most `limit` notices, oldest first. `told` gets each outcome before the next notice is taken,
   * so a run that stops part way has told what it did; what `told` throws does not stop the run.
   */
  async release(asOf: Date, limit: number, told?: (released: Released) => void): Promise<Released[]> {
    const out: Released[] = [];
    const started = this.elapsedMs();
    while (out.length < limit && this.elapsedMs() - started < RUN_MS) {
      const now = this.present(asOf);
      const row = await this.claim(now);
      if (!row) break;
      const released: Released = { id: row.id, template: row.template, ...(await this.attempt(row, now)) };
      out.push(released);
      try {
        told?.(released);
      } catch {
        // Telling is the caller's: the notice has had its outcome either way.
      }
    }
    return out;
  }

  /** Deletes finished notices that ended more than 90 days before `asOf`, the oldest first and at most 500: how many. */
  async purge(asOf: Date): Promise<number> {
    const r = await this.d.db.query(
      `with old as materialized (select id from notify.queued_notice where state <> 'queued' and done_at < $1 order by done_at limit $2 for update skip locked)
       delete from notify.queued_notice q using old where q.id = old.id`,
      [new Date(this.present(asOf).getTime() - KEPT_MS), PURGE_BATCH],
    );
    return r.rowCount;
  }

  private async claim(now: Date): Promise<Row | undefined> {
    const r = await this.d.db.query<Row>(
      `update notify.queued_notice q set attempts = q.attempts + 1, release_at = $1::timestamptz + $2::int * power(2, q.attempts) * interval '1 millisecond'
        where q.id = (select id from notify.queued_notice where state = 'queued' and release_at <= $1 order by release_at, id limit 1 for update skip locked)
        returning ${ROW}`,
      [now, FIRST_WAIT_MS],
    );
    return r.rows[0];
  }

  /**
   * One claimed notice: `sending` is the account as `send` reads it, and without it this is a release, which asks again. Whatever throws leaves it queued, due
   * after the wait its claim wrote; the error is not kept, since it can carry an address.
   */
  private async attempt(row: Row, now: Date, sending?: AccountRead): Promise<Attempted> {
    try {
      if (row.asked_at !== null) return await this.giveUp(row, now);
      if (row.attempts > MAX_TRIES || now.getTime() >= new Date(row.give_up_at).getTime()) return await this.giveUp(row, now);
      const account = sending ?? this.account(row.party_id);
      let to: Address[] | undefined;
      if (!sending) {
        const verdict = await this.judge(row.party_id, row, now, account);
        if (verdict.action === 'suppress') return { outcome: await this.settle(row, 'dropped', now) };
        // Before any move, so a notice for a closed or erased member, or for a number on the list, ends at its first release.
        to = await this.addresses(row.party_id, row.channel, account, row.template);
        if (to.length === 0) return { outcome: await this.settle(row, 'dropped', now) };
        if (verdict.action === 'wait') {
          const moved = await this.d.db.query(`update notify.queued_notice set release_at = $3, attempts = attempts - 1 where id = $1 and state = 'queued' and attempts = $2`, [row.id, row.attempts, verdict.releaseAt]);
          return { outcome: moved.rowCount > 0 ? 'moved' : await this.stands(row) };
        }
      }
      const notice = { ...row, ...(row.amount_minor !== null && row.currency !== null ? { amount: money(BigInt(row.amount_minor), row.currency) } : {}) };
      const result = await this.deliver(row.party_id, notice, row.idempotency_key, row.attempts, account, to, row.channel === 'email' ? () => this.mark(row, now) : undefined);
      if (result === 'overtaken') return { outcome: await this.stands(row) };
      if (result === 'sent') return { outcome: await this.settle(row, 'sent', now) };
      if (result === 'unsubscribed') return { outcome: await this.settle(row, 'dropped', now) };
      if (result === 'unknown') return sending ? { outcome: 'failed' } : await this.giveUp(row, now);
      if (result === 'transient' && row.channel === 'email') await this.unmark(row);
      return result === 'dropped' || row.attempts >= MAX_TRIES ? await this.giveUp(row, now) : { outcome: 'failed' };
    } catch {
      return { outcome: 'failed' };
    }
  }

  /** Writes that the provider is about to be asked for this email: false when a later claim holds the row, or it has ended. */
  private async mark(row: Row, now: Date): Promise<boolean> {
    const r = await this.d.db.query(`update notify.queued_notice set asked_at = $3 where id = $1 and state = 'queued' and attempts = $2 and asked_at is null`, [row.id, row.attempts, now]);
    return r.rowCount > 0;
  }

  /** The provider did not take the email this claim asked for, so it may be asked again. */
  private async unmark(row: Row): Promise<void> {
    await this.d.db.query(`update notify.queued_notice set asked_at = null where id = $1 and state = 'queued' and attempts = $2`, [row.id, row.attempts]);
  }

  /** Drops a notice that could not be delivered, and says so only when this claim is the one that ended it. */
  private async giveUp(row: Row, now: Date): Promise<Attempted> {
    return (await this.end(row, 'dropped', now)) ? { outcome: 'dropped', undelivered: true } : { outcome: await this.stands(row) };
  }

  /** How the notice stands after this claim asked for it to end as `state`. */
  private async settle(row: Row, state: 'sent' | 'dropped', now: Date): Promise<Released['outcome']> {
    return (await this.end(row, state, now)) ? state : await this.stands(row);
  }

  /**
   * Ends the notice and clears what it held: whether this call did it. A send is recorded whoever claimed the row since; a drop only by the claim
   * that decided it.
   */
  private async end(row: Row, state: 'sent' | 'dropped', now: Date): Promise<boolean> {
    const ended = await this.d.db.query(
      `update notify.queued_notice set state = $3::notify.notice_state, data = '{}', amount_minor = null, currency = null, done_at = $4
        where id = $1 and state = 'queued' and ($3 = 'sent' or attempts = $2)`,
      [row.id, row.attempts, state, now],
    );
    return ended.rowCount > 0;
  }

  /** What the row says when a later claim has taken it: how that one ended it, or `failed` while it is still queued. */
  private async stands(row: Row): Promise<Released['outcome']> {
    const r = await this.d.db.query<{ state: 'queued' | 'sent' | 'dropped' }>('select state from notify.queued_notice where id = $1', [row.id]);
    const state = r.rows[0]?.state ?? 'queued';
    return state === 'queued' ? 'failed' : state;
  }

  /** What the key was answered first, if it was. */
  private async answered(key: string): Promise<GateOutcome | undefined> {
    const r = await this.d.db.query<{ state: 'queued' | 'sent' | 'dropped'; release_at: Date | string }>('select state, release_at from notify.queued_notice where idempotency_key = $1', [key]);
    const row = r.rows[0];
    if (!row) return undefined;
    return row.state === 'queued' ? { action: 'queued', releaseAt: new Date(row.release_at).toISOString() } : { action: row.state };
  }

  /** The member's account, read at most once: when it is first asked for. */
  private account(partyId: string): AccountRead {
    let read: ReturnType<AccountRead> | undefined;
    return () => (read ??= this.d.identity.findUser(partyId));
  }

  private async judge(partyId: string, n: Pick<GateNotice, 'channel' | 'category'>, now: Date, account: AccountRead) {
    return judgeNotice(n.channel, n.category, now, await this.preferences.get(partyId, account));
  }

  /**
   * Where a member is reached now: every device with a token, each with its id and its token's hash for the key, the phone, or the email they gave as their own.
   * A closed account has no email address, by day either. For a text `send` asks no more than that: a closed member who is not erased still gets a text by day, and a refund after the closure is such a case. A stored text
   * that is released (`released`, its template) goes nowhere when the account is closed or the number is on the list its sender asks.
   */
  private async addresses(partyId: string, channel: Channel, account: AccountRead, released?: string): Promise<Address[]> {
    if (channel === 'push') return (await this.d.identity.listDevices(partyId)).flatMap((d) => (d.pushToken ? [{ to: d.pushToken, suffix: `:${d.deviceId}:${sha256Url(d.pushToken).slice(0, 16)}` }] : []));
    if (channel === 'email') {
      if (!this.d.emails) return [];
      const holder = await account();
      const email = holder && holder.status !== 'closed' ? await this.d.emails.emailOf(partyId) : undefined;
      return email ? [{ to: email, suffix: '' }] : [];
    }
    const user = await account();
    if (!user?.phone) return [];
    if (released !== undefined && (user.status === 'closed' || (ASKS_OPT_OUT.has(released) && (await this.d.optOuts.isOptedOut(user.phone))))) return [];
    return [{ to: user.phone, suffix: '' }];
  }

  /**
   * Asks the provider for every address at the same time, so several devices take one time limit of the provider: `sent` when one took it, `dropped` when
   * there is none or each refused for good, `unsubscribed` when each was refused because the member turned it off there. `asking` comes last before the
   * request; when it answers false nobody is asked, and the answer is `overtaken`.
   */
  private async deliver(partyId: string, n: GateNotice, key: string, tries: number, account: AccountRead, to?: Address[], asking?: () => Promise<boolean>): Promise<Delivered | 'overtaken'> {
    const addresses = to ?? (await this.addresses(partyId, n.channel, account));
    if (addresses.length === 0) return 'dropped';
    const locale = await memberLanguage(this.d.db, partyId);
    const message = { channel: n.channel, template: n.template, locale, category: n.category };
    const data = { ...n.data, ...(n.amount ? { amount: noticeAmount(n.amount, locale) } : {}) };
    if (asking && !(await asking())) return 'overtaken';
    const results = await Promise.all(addresses.map((a) => this.ask({ ...message, to: a.to, data }, `${key}${a.suffix}`, tries)));
    if (results.includes('sent')) return 'sent';
    if (results.includes('unknown')) return 'unknown';
    if (results.includes('transient')) return 'transient';
    return results.every((r) => r === 'unsubscribed') ? 'unsubscribed' : 'dropped';
  }

  /**
   * The key itself comes first on every try, so a send whose answer was lost is asked for under the key it had. An adapter keeps a failure it answered, so
   * after one the next key is `:r1`, then `:r2`, up to the tries made, as in `AuthEventDelivery`.
   */
  private async ask(message: Notification, key: string, tries: number): Promise<Delivered> {
    try {
      for (let i = 0; i < tries; i += 1) {
        const d = await this.d.port.send(message, i === 0 ? key : `${key}:r${i}`);
        if (d.status !== 'failed') return 'sent';
        if (!TRANSIENT.includes(d.failureCode)) return d.failureCode === 'UNSUBSCRIBED' ? 'unsubscribed' : 'dropped';
      }
      return 'transient';
    } catch (e) {
      if (e instanceof NotifyError && (e.code === 'VALIDATION_FAILED' || e.code === 'UNSUPPORTED_CHANNEL')) return 'dropped';
      return message.channel === 'email' && !(e instanceof NotifyError && e.notTaken) ? 'unknown' : 'transient';
    }
  }
}
