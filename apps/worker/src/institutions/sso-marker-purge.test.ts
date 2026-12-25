// T-1125 the SSO marker purge sweep (REQ-AUTH-008): expired SSO markers go, live ones and every other kind stay, bounded per run, idempotent.
// T-2131 (REQ-MKT-001, TST-MKT-001): the same sweep removes the markers of help messages after 12 months, the two of a message together.
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { SSO_MARKER_KINDS } from '@zuz/api/ops/workflow-marker';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SSO_PURGE_CYCLE_MS, SsoMarkerPurgeJob } from './sso-marker-purge.ts';

const NOW = new Date('2026-11-26T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

const put = (kind: string, createdAt: Date, id = uuidv7(createdAt)) => db.query(`insert into ops.workflow_marker (kind, subject_id, value, created_at) values ($1, $2, 'v', $3)`, [kind, id, createdAt]);
const kinds = async () => (await db.query<{ kind: string; n: number }>('select kind, count(*)::int as n from ops.workflow_marker group by kind order by kind')).rows;

describe('SsoMarkerPurgeJob (T-1125)', () => {
  it('runs every 15 minutes, deletes SSO markers older than 70 minutes of every SSO kind, keeps younger ones and every other kind, and a repeat finds nothing', async () => {
    expect(SSO_PURGE_CYCLE_MS).toBe(900_000);
    for (const k of SSO_MARKER_KINDS) {
      await put(k, ago(71));
      await put(k, ago(69));
    }
    for (const k of ['credit_outcome', 'payout_payee', 'membership_lost_key', 'subaccount_purpose:crowded']) await put(k, ago(24 * 60));
    await put('subaccount_owner:crowded', ago(24 * 60));
    const job = new SsoMarkerPurgeJob(db, () => NOW);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: SSO_MARKER_KINDS.length, helpPurged: 0 });
    const left = await kinds();
    for (const k of SSO_MARKER_KINDS) expect(left.find((r) => r.kind === k)?.n, k).toBe(1);
    for (const k of ['credit_outcome', 'payout_payee', 'membership_lost_key', 'subaccount_purpose:crowded', 'subaccount_owner:crowded']) expect(left.find((r) => r.kind === k)?.n, k).toBe(1);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: 0, helpPurged: 0 });
  });

  it('works a backlog off in bounded batches over several runs', async () => {
    for (let i = 0; i < 7; i += 1) await put('sso_link_start', ago(120 + i));
    const job = new SsoMarkerPurgeJob(db, () => NOW, 3, 2);
    expect((await job.run()).purged).toBe(6);
    expect((await job.run()).purged).toBe(1);
    expect((await job.run()).purged).toBe(0);
  });
});

/** `days` days past 12 months before NOW (negative: that many days short of it). */
const yearPlus = (days: number) => new Date(Date.UTC(2025, 10, 26, 12) - days * 24 * 60 * 60_000);
const marker = (kind: 'help_message' | 'help_message_sent', member: string, seq: number, createdAt: Date) =>
  db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, $3, 'v', $4)`, [kind, member, seq, createdAt]);
/** One message of a member: its own marker and, when the partner has it, the second one. */
async function message(member: string, seq: number, writtenAt: Date, sentAt?: Date): Promise<void> {
  await marker('help_message', member, seq, writtenAt);
  if (sentAt) await marker('help_message_sent', member, seq, sentAt);
}
const held = async (member: string) =>
  (await db.query<{ m: string }>(`select kind || ':' || seq as m from ops.workflow_marker where subject_id = $1 order by seq, kind`, [member])).rows.map((r) => r.m);
/** Messages whose second marker outlived the first. */
const split = async () =>
  (await db.query(`select 1 from ops.workflow_marker s where s.kind = 'help_message_sent' and s.seq < 100 and not exists (select 1 from ops.workflow_marker m where m.kind = 'help_message' and m.subject_id = s.subject_id and m.seq = s.seq)`)).rowCount;

describe('SsoMarkerPurgeJob: the markers of help messages (T-2131)', () => {
  beforeEach(async () => {
    await db.transaction(async (tx) => {
      await tx.query('set local session_replication_role = replica');
      await tx.query('delete from ops.workflow_marker');
    });
  });

  it('one run removes what is over 12 months old, counted apart; a pair goes only when both are, and a repeat finds nothing', async () => {
    const member = uuidv7();
    await message(member, 0, yearPlus(2), yearPlus(2));
    await message(member, 1, yearPlus(1));
    await message(member, 2, yearPlus(30), yearPlus(-1));
    await message(member, 3, yearPlus(-1), yearPlus(-1));
    await message(member, 4, yearPlus(-1));
    // A second marker on its own goes by its own age.
    await marker('help_message_sent', member, 100, yearPlus(1));
    await put('sso_code', ago(71));
    await put('sso_code', ago(69));
    await put('credit_outcome', yearPlus(365));
    const job = new SsoMarkerPurgeJob(db, () => NOW);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: 1, helpPurged: 4 });
    expect(await held(member)).toEqual(['help_message:2', 'help_message_sent:2', 'help_message:3', 'help_message_sent:3', 'help_message:4']);
    expect(await kinds()).toEqual([{ kind: 'credit_outcome', n: 1 }, { kind: 'help_message', n: 3 }, { kind: 'help_message_sent', n: 2 }, { kind: 'sso_code', n: 1 }]);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: 0, helpPurged: 0 });
  });

  it('works in bounded batches, oldest first, and no batch leaves a second marker without its message', async () => {
    const member = uuidv7();
    // Every message is written before any of the second markers, so age alone would put all four messages first.
    for (let i = 0; i < 4; i += 1) await message(member, i, yearPlus(20 - i), yearPlus(10 - i));
    const job = new SsoMarkerPurgeJob(db, () => NOW, 3, 1);
    expect((await job.run()).helpPurged).toBe(3);
    expect(await split()).toBe(0);
    expect(await held(member)).toEqual(['help_message:1', 'help_message:2', 'help_message_sent:2', 'help_message:3', 'help_message_sent:3']);
    expect((await job.run()).helpPurged).toBe(3);
    expect(await split()).toBe(0);
    expect((await job.run()).helpPurged).toBe(2);
    expect((await job.run()).helpPurged).toBe(0);
    expect(await held(member)).toEqual([]);
  });

  it('the number of batches bounds a run', async () => {
    const member = uuidv7();
    for (let i = 0; i < 7; i += 1) await message(member, i, yearPlus(20 - i));
    const job = new SsoMarkerPurgeJob(db, () => NOW, 3, 2);
    expect((await job.run()).helpPurged).toBe(6);
    expect((await job.run()).helpPurged).toBe(1);
  });

  it('messages still waiting on a young second marker never hold back the ones behind them', async () => {
    const member = uuidv7();
    for (let i = 0; i < 3; i += 1) await message(member, i, yearPlus(100), yearPlus(-1));
    await message(member, 3, yearPlus(1), yearPlus(1));
    const job = new SsoMarkerPurgeJob(db, () => NOW, 2, 1);
    expect((await job.run()).helpPurged).toBe(2);
    expect(await held(member)).toHaveLength(6);
  });
});
