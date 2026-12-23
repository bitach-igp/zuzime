// T-1131 on real Postgres (REQ-AUTH-008): two SSO link completions for ONE IdP subject, one through an invite (accept, then link) and one by
// active staff (link only), race each other. Before T-1131 the invite path took the audit chain lock (the grant's audit row) before the link
// row, and the staff path the link row before the audit lock: 40P01 on some rounds. PGlite is one connection and cannot show it. Runs only when
// TEST_PG_URL names a migrated Postgres 16 (CI's pg suite; see handoff/desktop/T-1131-sso-lock-order.md); elsewhere it is skipped.
// It also measures how long a link transaction holds the audit chain lock while link completions and sign-ins run concurrently (item 3).
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, uuidv7 } from '@zuz/domain';
import type { OrgIdPPort } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { MemoryAuthEvents } from '../auth/auth-events.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';
import { StaffSso, type StaffSsoDeps } from './staff-sso.ts';
import { InstitutionTeam, type TeamDeps } from './team.ts';

const url = process.env['TEST_PG_URL'];
const run = url ? describe : describe.skip;

const NOW = new Date('2026-12-07T10:00:00Z');
const INST = uuidv7(NOW);
const ADMIN = uuidv7(NOW);
const CONSOLE = 'https://console.zuz.example/sso';
const ROUNDS = 120;
const PARALLEL = 4;
const SIGN_INS_PER_BATCH = 4;
const AUDIT_LOCK_SQL = 'pg_advisory_xact_lock($1::int, $2::int)';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const pair = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const quantile = (xs: number[], q: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] ?? 0;

run('staff SSO link completion on real Postgres: one lock order, no deadlock (T-1131)', () => {
  let pool: PgDatabase;
  let sso: StaffSso;
  let links: StaffIdpLinks;
  /** Every Postgres error code a transaction ended with, and how long each transaction that took the audit chain lock held it (lock granted to commit or rollback). */
  const txErrors: string[] = [];
  const holds: number[] = [];
  const sessions = new Map<string, string>();
  const roles = new Map<string, string[]>();
  const log: string[] = [];

  /** The pool, with each transaction observed: the moment the audit chain lock is granted, the end, and the error code it failed with. */
  const observed = (base: PgDatabase): Database => ({
    query: (t, p) => base.query(t, p),
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      let granted: number | undefined;
      try {
        return await base.transaction((raw) =>
          fn({
            query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
              const r = await raw.query<R>(t, p);
              if (granted === undefined && t.includes(AUDIT_LOCK_SQL)) granted = performance.now();
              return r;
            },
          }),
        );
      } catch (e) {
        txErrors.push(String((e as { code?: unknown }).code ?? 'none'));
        throw e;
      } finally {
        if (granted !== undefined) holds.push(performance.now() - granted);
      }
    },
  });

  const identity: StaffSsoDeps['identity'] & TeamDeps['identity'] = {
    findSession: async (id) => (sessions.has(id) ? ({ sessionId: id, partyId: sessions.get(id)!, revokedAt: undefined } as never) : undefined),
    findUser: async (partyId) => ({ partyId, status: 'active', roles: roles.get(partyId) ?? ['member'] }) as never,
    setUserRoles: async (partyId, r) => void roles.set(partyId, [...r]),
    listDevices: async () => [],
    upsertDevice: async () => ({ isNew: false }),
  };
  // A stand-in IdP: the code is the subject, always of this institution.
  const port = {
    startSso: async (_org: string, o: { state: string }) => ({ url: `https://idp.example/authorize?state=${o.state}` }),
    handleCallback: async (q: { code: string }) => ({ orgId: INST, subject: q.code, email: '', displayName: '', groups: [] }),
  } as unknown as OrgIdPPort;

  const session = (party: string): string => {
    const id = uuidv7();
    sessions.set(id, party);
    return id;
  };
  const invitee = async (): Promise<{ party: string; token: string }> => {
    const party = uuidv7();
    const token = randomBytes(24).toString('base64url');
    const id = uuidv7(NOW);
    await pool.query(
      `insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ($1, $2, $3, 'staff', 'email', $4, $5, $6, $7, $8)`,
      [id, INST, `t1131-${id}`, sha(party), sha(token), ADMIN, NOW, new Date(NOW.getTime() + 86_400_000)],
    );
    return { party, token };
  };
  const staffer = async (): Promise<string> => {
    const party = uuidv7();
    await pool.query(`insert into org.staff (party_id, institution_id, role, active) values ($1, $2, 'staff', true)`, [party, INST]);
    roles.set(party, ['member', 'org_staff']);
    return party;
  };
  const linkStart = async (svc: StaffSso, party: string, inviteToken?: string) => {
    const s = await svc.startLink({ partyId: party, sessionId: session(party), deviceId: 'web' }, INST, { challenge: pair().challenge, ...(inviteToken ? { inviteToken } : {}) }, NOW);
    return { state: s.body.state, cookie: s.setCookie.split(';')[0]! };
  };
  const callback = async (svc: StaffSso, subject: string, s: { state: string; cookie: string }): Promise<string> => (await svc.callback({ code: subject, state: s.state }, s.cookie, NOW)).location.split('#')[1]!;
  const liveLinks = async (subject: string): Promise<string[]> => (await pool.query<{ party_id: string }>('select party_id from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and unlinked_at is null', [INST, subject])).rows.map((r) => r.party_id);

  const build = (over: Partial<StaffSsoDeps> = {}): StaffSso => {
    const db = observed(pool);
    const audit = new AuditService(db);
    links = new StaffIdpLinks({ db, audit });
    // Only `staff` invites here: approvals and notify are never reached.
    const team = new InstitutionTeam({ db, identity, approvals: undefined as never, audit, notify: undefined as never, webLinks: undefined as never });
    return new StaffSso({ db, flags: { isOn: async () => true, keys: () => [] }, identity, events: new MemoryAuthEvents(), tokens: { issue: async () => ({}) as never }, links, team, port: () => port, configured: () => true, orgs: { [INST]: {} }, consoleUrl: CONSOLE, callbackUrl: 'https://api.zuz.example/v1/sso/callback', metrics: createMetrics({ write: () => undefined }), log: (l) => log.push(l), floorMs: 0, ...over });
  };

  beforeAll(async () => {
    pool = createPgDatabase(url!, { max: 24 });
    await pool.query(`insert into org.institution (id, name, market) values ($1, 'T-1131 Yeshiva', 'IL')`, [INST]);
    sso = build();
  });
  afterAll(async () => pool.close());

  it(`${ROUNDS} rounds of an invite link and a staff link racing for one subject (with sign-ins alongside): zero 40P01, one winner and one uniform refusal each round`, async () => {
    // A linked staff member whose sign-ins run alongside every batch.
    const signer = await staffer();
    await links.link(INST, 'idp-t1131-signer', signer, { actorId: ADMIN, actorRole: 'system' }, NOW);
    txErrors.length = 0;
    holds.length = 0;
    const outcomes: string[][] = [];
    for (let b = 0; b < ROUNDS / PARALLEL; b += 1) {
      const rounds = await Promise.all(
        Array.from({ length: PARALLEL }, async (_, i) => {
          const subject = `idp-t1131-race-${b}-${i}-${randomBytes(6).toString('hex')}`;
          const inv = await invitee();
          const stf = await staffer();
          return { subject, inv, stf, a: await linkStart(sso, inv.party, inv.token), s: await linkStart(sso, stf) };
        }),
      );
      const signIns = await Promise.all(
        Array.from({ length: SIGN_INS_PER_BATCH }, async () => {
          const s = await sso.startSignIn(INST, { deviceId: 'web-signer', challenge: pair().challenge }, NOW);
          return { state: s.body.state, cookie: s.setCookie.split(';')[0]! };
        }),
      );
      const [races, signed] = await Promise.all([
        Promise.all(rounds.map(async (r) => ({ r, out: await Promise.all([callback(sso, r.subject, r.a), callback(sso, r.subject, r.s)]) }))),
        Promise.all(signIns.map((s) => callback(sso, 'idp-t1131-signer', s))),
      ]);
      for (const f of signed) expect(f).toMatch(/^code=/);
      for (const { r, out } of races) {
        outcomes.push(out);
        // Exactly one of the two linked, and the live link points at the winner; the loser got the uniform refusal, never `unavailable`.
        expect(out.filter((f) => f.startsWith('code=')), JSON.stringify(out)).toHaveLength(1);
        expect(out.filter((f) => f === 'error=refused'), JSON.stringify(out)).toHaveLength(1);
        expect(await liveLinks(r.subject)).toEqual([out[0]!.startsWith('code=') ? r.inv.party : r.stf]);
      }
    }
    expect(outcomes).toHaveLength(ROUNDS);
    expect(txErrors.filter((c) => c === '40P01')).toEqual([]);
    expect(log.filter((l) => l.includes('staff.sso_callback_internal'))).toEqual([]);
    // Item 3: the audit chain lock's hold time in a link transaction under this load. Reported, and bounded loosely so a shared CI box cannot flake it.
    const p50 = quantile(holds, 0.5);
    const p95 = quantile(holds, 0.95);
    const max = Math.max(...holds);
    console.info(`T-1131 audit chain lock hold (ms) over ${holds.length} link transactions: p50 ${p50.toFixed(2)}, p95 ${p95.toFixed(2)}, max ${max.toFixed(2)}`);
    expect(holds.length).toBeGreaterThanOrEqual(ROUNDS);
    expect(p95).toBeLessThan(500);
  }, 300_000);

  it('a real not-null violation (23502) inside the link transaction is an internal error (`unavailable`), not the refusal, and nothing is written', async () => {
    const inv = await invitee();
    const subject = `idp-t1131-23502-${randomBytes(6).toString('hex')}`;
    const broken = build({
      links: {
        find: (...a) => links.find(...a),
        link: async (...a) => {
          await a[5]!.query(`insert into org.staff_idp_link (id, institution_id, idp_subject, party_id, linked_at) values ($1, $2, null, $3, $4)`, [uuidv7(), INST, a[2], NOW]);
          return links.link(...a);
        },
      },
    });
    const s = await linkStart(broken, inv.party, inv.token);
    txErrors.length = 0;
    expect(await callback(broken, subject, s)).toBe('error=unavailable');
    expect(txErrors).toEqual(['23502']);
    expect(await liveLinks(subject)).toEqual([]);
    expect((await pool.query('select 1 from org.staff where party_id = $1', [inv.party])).rowCount).toBe(0);
    expect((await pool.query('select 1 from org.staff_invite_acceptance where party_id = $1', [inv.party])).rowCount).toBe(0);
  });
});
