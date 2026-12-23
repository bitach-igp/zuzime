// NotifyService (T-0801, REQ-NOT-001): per-user channel preferences and quiet hours
// (23:00–07:00 Asia/Jerusalem) applied before any adapter sends. Security and emergency messages
// bypass both. Quiet hours hold back texts and e-mail (`sms`, `email`, `whatsapp`) only: a push is
// sent at any hour. A deferred message is queued with its release time and sent by `flush()`.
import type { Category, Channel, Delivery, Notification, NotifyPort } from './notify.ts';

export type NoticeLanguage = Notification['locale'];

export interface Preferences {
  /** Channels the user allows per category; absent category = all channels allowed. */
  channels: Partial<Record<Category, readonly Channel[]>>;
  /** Marketing opt-out etc. Security and emergency cannot be opted out of. */
  optOut: readonly Exclude<Category, 'security' | 'emergency'>[];
  timeZone: string;
  quietHours?: { start: string; end: string };
  /** The language the member chose for notices. Absent: never chosen. Setting null clears it. */
  language?: NoticeLanguage | null;
}

export const DEFAULT_PREFERENCES: Preferences = { channels: {}, optOut: [], timeZone: 'Asia/Jerusalem', quietHours: { start: '23:00', end: '07:00' } };
export const BYPASS_QUIET: ReadonlySet<Category> = new Set(['security', 'emergency']);

export type Outcome = { action: 'sent'; delivery: Delivery } | { action: 'deferred'; releaseAt: string } | { action: 'suppressed'; reason: 'opted_out' | 'channel_not_allowed' };

export interface PreferenceStore {
  get(partyId: string): Promise<Preferences | undefined>;
}

interface Deferred {
  partyId: string;
  notification: Notification;
  idempotencyKey: string;
  releaseAt: number;
}

/** Local wall-clock minutes since midnight in `timeZone`, for `at`. */
export function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return h * 60 + m;
}

const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/** Whether `at` falls inside quiet hours, and when they end (next release instant): the end on the member's own clock, also on a night it is changed. */
export function quietWindow(at: Date, prefs: Preferences): { quiet: boolean; releaseAt?: Date } {
  if (!prefs.quietHours) return { quiet: false };
  const start = toMinutes(prefs.quietHours.start);
  const end = toMinutes(prefs.quietHours.end);
  const isQuiet = (minutes: number) => (start > end ? minutes >= start || minutes < end : minutes >= start && minutes < end);
  const now = localMinutes(at, prefs.timeZone);
  if (!isQuiet(now)) return { quiet: false };
  const minutesUntilEnd = ((end - now) % 1440 + 1440) % 1440;
  const counted = new Date(at.getTime() + minutesUntilEnd * 60_000);
  // A clock changed on the way leaves the count off by the change. When the clock skips the end itself, the count stands.
  const off = ((end - localMinutes(counted, prefs.timeZone) + 720 + 1440) % 1440) - 720;
  const corrected = new Date(counted.getTime() + off * 60_000);
  return { quiet: true, releaseAt: corrected > at && !isQuiet(localMinutes(corrected, prefs.timeZone)) ? corrected : counted };
}

/**
 * Whether a message has to wait for the end of the member's quiet hours: the instant it may go, or `undefined` when it goes now. A push never waits, and neither
 * does a security or emergency message on any channel. Opt-outs and allowed channels are not decided here.
 */
export function waitsForQuietHours(channel: Channel, category: Category, at: Date, prefs: Preferences): Date | undefined {
  if (channel === 'push' || BYPASS_QUIET.has(category)) return undefined;
  return quietWindow(at, prefs).releaseAt;
}

export type NoticeVerdict = { action: 'send' } | { action: 'wait'; releaseAt: Date } | { action: 'suppress'; reason: 'opted_out' | 'channel_not_allowed' };

/** What a member's preferences say of a notice at `at`: the one rule, used by `NotifyService` and by the gate of the stored queue (T-1851). */
export function judgeNotice(channel: Channel, category: Category, at: Date, prefs: Preferences): NoticeVerdict {
  if (!BYPASS_QUIET.has(category)) {
    if ((prefs.optOut as readonly Category[]).includes(category)) return { action: 'suppress', reason: 'opted_out' };
    const allowed = prefs.channels[category];
    if (allowed && !allowed.includes(channel)) return { action: 'suppress', reason: 'channel_not_allowed' };
  }
  const releaseAt = waitsForQuietHours(channel, category, at, prefs);
  return releaseAt ? { action: 'wait', releaseAt } : { action: 'send' };
}

export class NotifyService {
  private readonly deferred: Deferred[] = [];

  private readonly port: NotifyPort;
  private readonly prefs: PreferenceStore;
  private readonly clock: () => Date;
  constructor(
    port: NotifyPort,
    prefs: PreferenceStore,
    clock: () => Date = () => new Date(),
  ) {
    this.port = port;
    this.prefs = prefs;
    this.clock = clock;
  }

  async send(partyId: string, n: Notification, idempotencyKey: string): Promise<Outcome> {
    const prefs = (await this.prefs.get(partyId)) ?? DEFAULT_PREFERENCES;
    const verdict = judgeNotice(n.channel, n.category, this.clock(), prefs);
    if (verdict.action === 'suppress') return { action: 'suppressed', reason: verdict.reason };
    if (verdict.action === 'wait') {
      this.deferred.push({ partyId, notification: n, idempotencyKey, releaseAt: verdict.releaseAt.getTime() });
      return { action: 'deferred', releaseAt: verdict.releaseAt.toISOString() };
    }
    return { action: 'sent', delivery: await this.port.send(n, idempotencyKey) };
  }

  /** Sends deferred messages whose release time has passed. Returns how many went out. */
  async flush(): Promise<number> {
    const now = this.clock().getTime();
    let sent = 0;
    for (const d of [...this.deferred]) {
      if (d.releaseAt > now) continue;
      this.deferred.splice(this.deferred.indexOf(d), 1);
      await this.port.send(d.notification, d.idempotencyKey);
      sent += 1;
    }
    return sent;
  }

  pending(): number {
    return this.deferred.length;
  }
}
