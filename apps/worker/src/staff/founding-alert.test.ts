// T-1503 TST-AUTH-009 (a) to (e): the founding-code alert job (REQ-AUTH-009, ADR-020 section 6) on PGlite.
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import type { Delivery, Notification, NotifyPort } from '@zuz/ports';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FOUNDING_ALERT_CYCLE_MS, FOUNDING_ALERT_UNDELIVERED_AFTER_MS, FoundingAlertJob } from './founding-alert.ts';

const NOW = new Date('2026-12-14T09:00:00Z');
const TO = 'staff-alerts@zuz.example';
const SECRET_CODE = 'FOUND-9X7Q-SECRET-CODE';
const CODE_HASH = 'hash-of-the-founding-code-0001';
const ADDRESS = 'dana.cohen@invitee-corp.example';
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query('delete from identity.staff_invite');
  await db.query('delete from identity.staff_account');
});

class FakeNotify implements NotifyPort {
  sent: { n: Notification; key: string }[] = [];
  failing = false;
  /** When set, a send waits for it: lets a test hold one worker mid-claim while another starts. */
  gate: Promise<void> | undefined;
  entered: (() => void) | undefined;
  async send(n: Notification, key: string): Promise<Delivery> {
    this.entered?.();
    await this.gate;
    if (this.failing) throw new Error('provider down');
    this.sent.push({ n, key });
    return { messageId: `m-${this.sent.length}`, channel: 'email', status: 'queued' };
  }
  getDelivery(): Promise<Delivery> {
    throw new Error('unused');
  }
}

async function founding(over: { kind?: string; revoked?: boolean; consumed?: boolean; issuedAt?: Date; name?: string } = {}): Promise<string> {
  const staff = uuidv7();
  const kind = over.kind ?? 'founding';
  await db.query(
    `insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, $2, $3, $4, 'invited', $5, $6, $6)`,
    [staff, over.name ?? 'dana.cohen', Buffer.from(ADDRESS), Buffer.from(uuidv7()), kind === 'founding' ? 'founding' : 'invite', NOW],
  );
  const id = uuidv7();
  const issued = over.issuedAt ?? NOW;
  await db.query(
    `insert into identity.staff_invite (id, staff_id, kind, code_hash, approval_id, issued_at, expires_at, revoked_at, consumed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, staff, kind, `${CODE_HASH}-${id}`, kind === 'founding' ? null : uuidv7(), issued, new Date(issued.getTime() + 86_400_000), over.revoked ? NOW : null, over.consumed ? NOW : null],
  );
  return id;
}
const announced = async (id: string) => (await db.query<{ announced_at: Date | null }>('select announced_at from identity.staff_invite where id = $1', [id])).rows[0]?.announced_at ?? null;
const job = (notify: FakeNotify, alertTo: string | null = TO, log: (l: Record<string, unknown>) => void = () => undefined, at: Date = NOW) => new FoundingAlertJob({ db, notify, alertTo: () => alertTo ?? undefined, clock: () => at, log });

describe('FoundingAlertJob (T-1503)', () => {
  it('(a) mails once per unannounced founding invite, sets announced_at, and a second run sends nothing', async () => {
    expect(FOUNDING_ALERT_CYCLE_MS).toBe(60_000);
    const n = new FakeNotify();
    const id = await founding();
    expect(await job(n).run()).toEqual({ ranAt: NOW.toISOString(), announced: 1, failed: 0 });
    expect(n.sent).toHaveLength(1);
    expect(n.sent[0]?.n.to).toBe(TO);
    expect(n.sent[0]?.key).toBe(`zuz_staff.founding_issued:${id}`);
    expect(await announced(id)).toEqual(NOW);
    expect(await job(n).run()).toEqual({ ranAt: NOW.toISOString(), announced: 0, failed: 0 });
    expect(n.sent).toHaveLength(1);
  });

  it('(b) an invite or a reenrolment invite is never mailed by this job', async () => {
    const n = new FakeNotify();
    const a = await founding({ kind: 'invite' });
    const b = await founding({ kind: 'reenrolment' });
    expect((await job(n).run()).announced).toBe(0);
    expect(n.sent).toHaveLength(0);
    expect(await announced(a)).toBeNull();
    expect(await announced(b)).toBeNull();
  });

  it('(c) a founding invite revoked or consumed before the job ran is still mailed', async () => {
    const n = new FakeNotify();
    const r = await founding({ revoked: true });
    const c = await founding({ consumed: true });
    expect((await job(n).run()).announced).toBe(2);
    expect(n.sent).toHaveLength(2);
    expect(await announced(r)).toEqual(NOW);
    expect(await announced(c)).toEqual(NOW);
  });

  it('(d) two workers running the job at once mail each invite once', async () => {
    const n = new FakeNotify();
    const ids = [await founding(), await founding(), await founding()];
    let release!: () => void;
    n.gate = new Promise<void>((r) => (release = r));
    const entered = new Promise<void>((r) => (n.entered = r));
    const first = job(n).run();
    await entered; // worker one holds its claim and is inside a send
    const second = job(n).run(); // worker two starts while the claim is held
    await new Promise((r) => setTimeout(r, 50));
    release();
    const reports = await Promise.all([first, second]);
    expect(reports.reduce((s, r) => s + r.announced, 0)).toBe(3);
    expect(n.sent).toHaveLength(3);
    expect(new Set(n.sent.map((s) => s.key)).size).toBe(3);
    for (const id of ids) expect(await announced(id)).toEqual(NOW);
  });

  it('(e) the mail carries no code, code hash or address; a failed send leaves announced_at null and the next run sends it', async () => {
    const n = new FakeNotify();
    const id = await founding();
    n.failing = true;
    expect(await job(n).run()).toEqual({ ranAt: NOW.toISOString(), announced: 0, failed: 1 });
    expect(await announced(id)).toBeNull();
    n.failing = false;
    expect((await job(n).run()).announced).toBe(1);
    expect(await announced(id)).toEqual(NOW);
    const body = JSON.stringify({ ...n.sent[0]?.n, to: undefined });
    expect(body).toContain('dana.cohen');
    expect(body).toContain('2026-12-15T09:00:00.000Z');
    for (const secret of [SECRET_CODE, CODE_HASH, ADDRESS, 'invitee-corp', '@']) expect(body).not.toContain(secret);
  });

  it('a display name that looks like an address is masked in the mail', async () => {
    const n = new FakeNotify();
    await founding({ name: ADDRESS });
    await job(n).run();
    const body = JSON.stringify({ ...n.sent[0]?.n, to: undefined });
    expect(body).not.toContain('dana.cohen');
    expect(body).toContain('d***@i***.example');
  });

  it('with no STAFF_ALERT_EMAIL it sets announced_at, sends nothing and logs one line by invite id', async () => {
    const n = new FakeNotify();
    const id = await founding();
    const lines: Record<string, unknown>[] = [];
    expect((await job(n, null, (l) => lines.push(l)).run()).announced).toBe(1);
    expect(n.sent).toHaveLength(0);
    expect(await announced(id)).toEqual(NOW);
    expect(lines).toEqual([{ level: 'warn', event: 'founding_alert_skipped', reason: 'no_staff_alert_email', inviteId: id }]);
  });

  it('a failed send logs founding_alert_undelivered by invite id once the invite is 10 cycles old, and not before', async () => {
    const n = new FakeNotify();
    n.failing = true;
    const id = await founding(); // issued at NOW
    const lines: Record<string, unknown>[] = [];
    await job(n, TO, (l) => lines.push(l), new Date(NOW.getTime() + FOUNDING_ALERT_UNDELIVERED_AFTER_MS - 1)).run();
    expect(lines).toEqual([]);
    await job(n, TO, (l) => lines.push(l), new Date(NOW.getTime() + FOUNDING_ALERT_UNDELIVERED_AFTER_MS)).run();
    expect(lines).toEqual([{ level: 'error', event: 'founding_alert_undelivered', inviteId: id }]);
    expect(await announced(id)).toBeNull();
  });

  it('a fresh job instance (a restart) still logs for an old unannounced invite, and a successful send logs nothing', async () => {
    const n = new FakeNotify();
    n.failing = true;
    const id = await founding();
    const later = new Date(NOW.getTime() + 3 * FOUNDING_ALERT_UNDELIVERED_AFTER_MS);
    const lines: Record<string, unknown>[] = [];
    await job(n, TO, (l) => lines.push(l), later).run(); // the first instance is dropped here
    await job(n, TO, (l) => lines.push(l), later).run(); // the "restarted" worker
    expect(lines).toEqual([
      { level: 'error', event: 'founding_alert_undelivered', inviteId: id },
      { level: 'error', event: 'founding_alert_undelivered', inviteId: id },
    ]);
    n.failing = false;
    lines.length = 0;
    expect((await job(n, TO, (l) => lines.push(l), later).run()).announced).toBe(1);
    expect(lines).toEqual([]);
  });

  it('works the oldest 50 first', async () => {
    const n = new FakeNotify();
    const old = await founding({ issuedAt: new Date(NOW.getTime() - 3_600_000) });
    for (let i = 0; i < 50; i += 1) await founding();
    expect((await job(n).run()).announced).toBe(50);
    expect(await announced(old)).toEqual(NOW);
    expect((await job(n).run()).announced).toBe(1);
  });
});
