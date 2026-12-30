// T-2294 on real Postgres (TST-ADM-002; REQ-ADM-001, REQ-ADM-002): what `club_app` may do with a sign-off, and sign-offs at once. One side is
// held inside its transaction after a marked statement until the other's own backend is seen waiting for it (T-1433), then both go on.
// PGlite is one connection and cannot overlap them. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (`club_app`) name a migrated Postgres.
import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService, entryHash } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { FlagService } from './service.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-30T09:00:00Z');
/** Flags no other suite on this database changes. */
const [FLAG, OTHER] = ['esim.airalo', 'insurance.coverGenius'];
const FLAG_LOCK = "hashtextextended('flag-state:";
const MARKER = 'insert into ops.workflow_marker';
const MET = { gate: 'security', outcome: 'met', note: 'CI run 4711' };
const newKey = () => `t2294-${randomBytes(8).toString('hex')}`;

// The limit is above the wait of a race, so a wait that is not seen ends the test itself and the clean-up follows it.
run('the sign-offs of a checklist on real Postgres (T-2294)', { timeout: 20_000 }, () => {
  let owner: PgDatabase;
  let app: PgDatabase;
  const ada = { partyId: uuidv7(NOW), role: 'admin' };
  const ben = { partyId: uuidv7(NOW), role: 'admin' };

  const resetFlag = () => owner.query('delete from ops.flag_state where key = $1', [FLAG]);

  beforeAll(async () => {
    owner = createPgDatabase(url!, { max: 2 });
    app = createPgDatabase(appUrl!, { max: 6 });
    await resetFlag();
    for (const [p, name] of [[ada, 'Ada'], [ben, 'Ben']] as const) await owner.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, $2, '\\x00', $3, 'active', 'founding', $4, $4)`, [p.partyId, name, randomBytes(16), NOW]);
  });
  afterAll(async () => {
    await resetFlag();
    await app.close();
    await owner.close();
  });

  const mine = async () => (await owner.query<{ id: string; flag_key: string; audit_id: string }>('select id, flag_key, audit_id from ops.flag_gate_signoff where signed_by = any($1::uuid[])', [[ada.partyId, ben.partyId]])).rows;

  /** A flag service whose transactions carry `name`; with a marker, one is held after that statement until released. */
  function side(name: string, marker?: string) {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const db: Database = {
      query: (t, p) => app.query(t, p),
      transaction: (fn) =>
        app.transaction(async (raw) => {
          await tagTransaction(raw, name);
          const tx: SqlClient = {
            query: async (t, p) => {
              const r = await raw.query(t, p);
              if (marker && t.includes(marker)) {
                enter();
                await gate;
              }
              return r as never;
            },
          };
          return fn(tx);
        }),
    };
    return { flags: new FlagService(db, new ApprovalService(db), new AuditService(db), 'test'), entered, release };
  }

  /** A holds after `marker`; B is seen blocked by it in a statement containing `like`; then A goes on. */
  async function race<A, B>(marker: string, like: string, first: (f: FlagService) => Promise<A>, second: (f: FlagService) => Promise<B>) {
    const names = roundNames('t2294', 'a', 'b');
    const a = side(names.a, marker);
    const b = side(names.b);
    const pa = Promise.allSettled([first(a.flags)]);
    let pb: Promise<[PromiseSettledResult<B>]> | undefined;
    try {
      await Promise.race([a.entered, pa]);
      pb = Promise.allSettled([second(b.flags)]) as Promise<[PromiseSettledResult<B>]>;
      await waitForLockWait(owner, { like: `%${like}%`, waiter: names.b, holder: names.a });
    } finally {
      a.release();
      await Promise.all([pa, pb]); // both ended before the clean-up, also when the wait was not seen
    }
    return [(await pa)[0], (await pb)[0]] as const;
  }

  /** Each of these entries follows the row before it and matches its own hash. */
  async function chained(ids: string[]): Promise<void> {
    const rows = (await owner.query<{ id: string; actor_id: string; actor_role: string; action: string; subject: string; reason: string; before_hash: string | null; after_hash: string | null; payload: Record<string, unknown>; at: Date; prev_hash: string; hash: string; before: string }>(
      `select e.*, coalesce((select p.hash from audit.entry p where p.seq < e.seq order by p.seq desc limit 1), 'genesis') as before from audit.entry e where e.id = any($1::uuid[])`, [ids])).rows;
    expect(rows).toHaveLength(ids.length);
    for (const r of rows) {
      expect(r.prev_hash).toBe(r.before);
      expect(entryHash({ id: r.id, actorId: r.actor_id, actorRole: r.actor_role, action: r.action, subject: r.subject, reason: r.reason, ...(r.before_hash ? { beforeHash: r.before_hash } : {}), ...(r.after_hash ? { afterHash: r.after_hash } : {}), payload: r.payload, at: new Date(r.at).toISOString(), prevHash: r.prev_hash })).toBe(r.hash);
    }
  }

  it('club_app inserts and selects and does nothing else; no other service role reaches the table', async () => {
    const held = async (role: string) => (await owner.query<{ p: string }>(`select p from unnest(array['DELETE','INSERT','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']) p where has_table_privilege($1, 'ops.flag_gate_signoff', p) order by p`, [role])).rows.map((r) => r.p);
    expect(await held('club_app')).toEqual(['INSERT', 'SELECT']);
    for (const role of ['club_jit', 'club_readonly']) expect(await held(role)).toEqual([]);
    const { flags } = side('t2294-grants');
    expect(await flags.signGate(FLAG, MET, ada, newKey(), NOW)).toEqual({ ...MET, by: 'Ada', at: NOW.toISOString() });
    for (const sql of [`update ops.flag_gate_signoff set outcome = 'met'`, 'delete from ops.flag_gate_signoff', 'truncate ops.flag_gate_signoff']) await expect(app.query(sql)).rejects.toMatchObject({ code: '42501' });
  });

  it('the table refuses an outcome, a note, a person or an audit entry outside the rule', async () => {
    const used = (await mine())[0]!.audit_id;
    const { id: unused } = await new AuditService(app).record({ actorId: ada.partyId, actorRole: 'admin', action: 'test.entry', subject: FLAG, reason: 'T-2294' }, NOW);
    const insert = (o: { outcome?: string; note?: string; by?: string; audit?: string }) =>
      app.query(`insert into ops.flag_gate_signoff (id, flag_key, gate_id, outcome, note, signed_by, signed_at, audit_id) values ($1, $2, 'security', $3, $4, $5, $6, $7)`, [uuidv7(), FLAG, o.outcome ?? 'met', o.note ?? 'x', o.by ?? ada.partyId, NOW, o.audit ?? unused]);
    for (const o of [{ outcome: 'signed' }, { note: '' }, { note: 'x'.repeat(501) }]) await expect(insert(o)).rejects.toMatchObject({ code: '23514' });
    for (const o of [{ by: uuidv7() }, { audit: uuidv7() }]) await expect(insert(o)).rejects.toMatchObject({ code: '23503' });
    await expect(insert({ audit: used })).rejects.toMatchObject({ code: '23505' }); // one sign-off for an audit entry
  });

  it('two sign-offs at once, of one flag and of two, are both stored and keep the audit chain whole', async () => {
    for (const [second, marker, like] of [[FLAG, FLAG_LOCK, FLAG_LOCK], [OTHER, 'insert into audit.entry', 'pg_advisory_xact_lock($1::int, $2::int)']] as const) {
      const before = (await mine()).map((r) => r.id);
      const [a, b] = await race(marker, like, (f) => f.signGate(FLAG, MET, ada, newKey(), NOW), (f) => f.signGate(second, { ...MET, outcome: 'withdrawn' }, ben, newKey(), NOW));
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);
      const added = (await mine()).filter((r) => !before.includes(r.id));
      expect(added.map((r) => r.flag_key).sort()).toEqual([FLAG, second].sort());
      await chained(added.map((r) => r.audit_id));
      expect((await side('t2294-read').flags.signoffs()).get(second)?.find((s) => s.gate === 'security')).toMatchObject({ outcome: 'withdrawn', by: 'Ben' });
    }
  });

  it('one key used twice at once stores one row, and both are answered with it', async () => {
    const before = (await mine()).length;
    const key = newKey();
    const sign = (f: FlagService) => f.signGate(OTHER, MET, ada, key, NOW);
    const [a, b] = await race(MARKER, MARKER, sign, sign);
    expect(a).toMatchObject({ status: 'fulfilled', value: MET });
    expect(b).toEqual(a);
    expect((await mine()).length).toBe(before + 1);
  });

  it('a sign-off that waited for a change of its flag is of the new checklist, and the ones before it are not', async () => {
    const quiet = side('t2294-flip').flags;
    // A flag request names its day: a day of its own meets no request of an earlier run on the same database.
    const day = new Date(NOW.getTime() + randomInt(1, 36_500) * 86_400_000);
    const req = await quiet.propose(FLAG, true, ada, 'cohort', day);
    const [flip, signed] = await race(FLAG_LOCK, FLAG_LOCK, (f) => f.approve(req.id, ben, day), (f) => f.signGate(FLAG, { ...MET, gate: 'runbook' }, ada, newKey(), NOW));
    expect([flip.status, signed.status]).toEqual(['fulfilled', 'fulfilled']);
    expect((await quiet.signoffs()).get(FLAG)?.map((s) => s.gate)).toEqual(['runbook']);
  });
});
