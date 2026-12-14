// Founding-code alert (T-1503, REQ-AUTH-009, ADR-020 section 6): the bootstrap issues founding admin codes and audits them (T-1486) but has
// no e-mail port, so every minute this job mails STAFF_ALERT_EMAIL once per founding invite and sets `announced_at`.
// - One transaction claims the oldest 50 unannounced founding invites `for update skip locked`; the lock is held across the sends, so two
//   workers never mail the same invite. Delivery is at-least-once: a crash after a send and before the commit re-sends on the next run, and the
//   notify key `zuz_staff.founding_issued:<inviteId>` lets the port return the first delivery instead of a second message.
// - A failed send leaves `announced_at` null (the next run retries). After 10 failed runs for one invite (counted in this process) the job logs
//   `founding_alert_undelivered` by invite id on every further failure (RUN-14, T-1498).
// - The mail carries the invite id, the display name and the expiry: never the code, its hash, or the address. A display name that looks like
//   an address is masked as the bootstrap masks one.
// - With no STAFF_ALERT_EMAIL the invite is marked announced and one line is logged by invite id (the audit row stands alone).
// - An invite revoked, consumed or expired before the run is still alerted: the issuance happened.
import { claimUnannouncedFoundingInvites, markFoundingAnnounced } from '@zuz/api/admin/staff-repository';
import { maskEmail } from '@zuz/api/bootstrap/bootstrap';
import type { Database } from '@zuz/api/db';
import type { NotifyPort } from '@zuz/ports';

export const FOUNDING_ALERT_CYCLE_MS = 60_000;
export const FOUNDING_ALERT_BATCH = 50;
export const FOUNDING_ALERT_UNDELIVERED_AFTER = 10;
export const FOUNDING_ALERT_TEMPLATE = 'zuz_staff.founding_issued';

export interface FoundingAlertReport {
  ranAt: string;
  announced: number;
  failed: number;
}

export class FoundingAlertJob {
  private readonly db: Database;
  private readonly notify: NotifyPort;
  private readonly alertTo: () => string | undefined;
  private readonly clock: () => Date;
  private readonly log: (line: Record<string, unknown>) => void;
  private readonly failures = new Map<string, number>();
  constructor(deps: { db: Database; notify: NotifyPort; alertTo: () => string | undefined; clock?: () => Date; log?: (line: Record<string, unknown>) => void }) {
    this.db = deps.db;
    this.notify = deps.notify;
    this.alertTo = deps.alertTo;
    this.clock = deps.clock ?? (() => new Date());
    this.log = deps.log ?? ((line) => console.warn(JSON.stringify(line)));
  }

  async run(): Promise<FoundingAlertReport> {
    const now = this.clock();
    const to = this.alertTo();
    let announced = 0;
    let failed = 0;
    await this.db.transaction(async (tx) => {
      for (const invite of await claimUnannouncedFoundingInvites(tx, FOUNDING_ALERT_BATCH)) {
        if (!to) {
          this.log({ level: 'warn', event: 'founding_alert_skipped', reason: 'no_staff_alert_email', inviteId: invite.id });
        } else {
          try {
            await this.notify.send(
              {
                channel: 'email',
                to,
                template: FOUNDING_ALERT_TEMPLATE,
                locale: 'en',
                data: { inviteId: invite.id, displayName: invite.displayName.includes('@') ? maskEmail(invite.displayName) : invite.displayName, expiresAt: invite.expiresAt.toISOString() },
                category: 'service',
              },
              `${FOUNDING_ALERT_TEMPLATE}:${invite.id}`,
            );
          } catch {
            failed += 1;
            const n = (this.failures.get(invite.id) ?? 0) + 1;
            this.failures.set(invite.id, n);
            if (n >= FOUNDING_ALERT_UNDELIVERED_AFTER) this.log({ level: 'error', event: 'founding_alert_undelivered', inviteId: invite.id, failedRuns: n });
            continue;
          }
        }
        this.failures.delete(invite.id);
        if (await markFoundingAnnounced(tx, invite.id, now)) announced += 1;
      }
    });
    return { ranAt: now.toISOString(), announced, failed };
  }
}
