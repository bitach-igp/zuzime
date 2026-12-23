// T-1388 (TST-WAL-015, TST-INS-030; REQ-WAL-015, REQ-INS-030): the locks that decide who may see a member's money, on two real Postgres connections as
// `club_app`. PGlite runs one transaction at a time, so `funding-link-accept.test.ts`, `per-diem-funder.test.ts` and `funder-link-cancel.test.ts` can only
// drive the two sides of each race one after the other; here a row lock orders them. R1: two accepts of one invite (`billing.funding_link_invite for
// update`). R2: the member's confirm against their remove (T-1398: the remove locks the row whatever its funder, so it waits for an in-flight confirm and removes it). R3: a
// same-key send racing its own first call at the enrolment cap (`org.member for update`, then the in-lock key re-check before the cap). Probe and handoff
// (T-1398 changed the remove's lock, not the audit chain): no advisory lock is added (P8 in `identity/phase1-races.pg.test.ts` reads the sources). A probe whose expected outcome does
// not hold is a FINDING (see `phase1-races.pg.test.ts`): report it, fix it in a card.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`: every service under test) name a migrated Postgres 16;
// CI's `postgres` job runs it. The side that is held runs on its OWN wrapped `Database` (same pool), so a barrier pauses only its transaction. "Waiting" is
// observed in `pg_stat_activity` (bounded 5 s), never slept for. Every transaction sets a 15 s `lock_timeout`, so a hang fails instead of stalling CI.
// Every party, token and key is fresh per run, so a rerun on one database does not collide.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { NotifySimulator } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import { InstitutionFunderLink, type FunderLinkSent } from '../institutions/funder-link.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { PerDiemFunderService } from '../wallet/per-diem-funder.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { StaticFlags } from './capabilities.ts';
import { FundingLinkInvites, type FundingLinkInviteDeps } from './funding-link-invites.ts';
import { FundingLinks } from './funding-links.ts';
import { webLinks } from '../web-links.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL (seeds, `pg_stat_activity`) and `club_app`'s (the services under test). */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

/** The barriers below match the SQL of `per-diem-funder.ts` by text: an edit to it must fail here, in every run, not leave a barrier that never fires. */
const SET = /update org\.member m set funder_party_id = \$1 /;
const REMOVE = /update org\.member set funder_party_id = null where id = \$1/;
const REMOVE_LIKE = 'select funder_party_id from org.member where id = $1 and member_party_id = $2 and status in (%) for update';
describe('T-1398 the R2 barriers match the service source', () => {
  it('SET matches the set\'s update only, REMOVE the remove\'s update only (neither the remove\'s select ... for update), and the like prefix is in the source', () => {
    const src = readFileSync(new URL('../wallet/per-diem-funder.ts', import.meta.url), 'utf8');
    const sql = [...src.matchAll(/`((?:select|update)[^`]*)`/g)].map((m) => m[1]!.replace(/\s+/g, ' ').trim());
    const sets = sql.filter((t) => SET.test(t));
    const removes = sql.filter((t) => REMOVE.test(t));
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatch(/^update org\.member m set funder_party_id = \$1 where m\.id = \$2/);
    expect(removes).toEqual(['update org.member set funder_party_id = null where id = $1']);
    const forUpdate = sql.filter((t) => /for update$/.test(t));
    expect(forUpdate).toHaveLength(1);
    expect(SET.test(forUpdate[0]!) || REMOVE.test(forUpdate[0]!)).toBe(false);
    expect(src).toContain(REMOVE_LIKE.slice(0, REMOVE_LIKE.indexOf('(%)')));
  });
});

const NOW = new Date('2026-12-10T09:00:00Z');
const HOUR = 3_600_000;
const PROVIDER = 'sim-t1388';
const WAIT_MS = PG_WAIT_MS;
const ROUND_MS = 20_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A barrier: `hold()` signals `entered` and waits until `release()`. Every probe releases its barriers in a `finally`, so nothing stays blocked. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  const b = { held: false, entered: entered.p, release: gate.release, hold: async (): Promise<void> => ((b.held = true), entered.release(), gate.p) };
  return b;
};
/** A barrier held after the transaction statement whose text matches `marker`. */
const holdAfter = (marker: RegExp) => {
  const b = barrier();
  return { ...b, held: () => b.held, hook: async (text: string): Promise<void> => (marker.test(text) ? b.hold() : undefined) };
};
type Held = ReturnType<typeof holdAfter>;
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The pool with a 15 s `lock_timeout` on every transaction, optionally a hook run after each statement inside it (the barrier) and, for a side of a forced race, the
 * side's `name` as the transaction's `application_name` (T-1433: `waitForLockWait` counts that side's own backend and no other file's).
 */
const wrap = (base: Database, after?: (text: string) => Promise<void>, name?: string): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      if (name) await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (after) await after(t);
          return r;
        },
      });
    }),
});

run('T-1388 funding-link races (R2 reworked by T-1398) on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  const flags = new StaticFlags(undefined, { 'wallet.funderLink': true, 'wallet.perDiem': true });
  const notify = new NotifySimulator();
  // KYC is not what is raced: every seeded funder reads as T1-verified.
  const kyc = { isApproved: async (): Promise<boolean> => true };
  const names = { get: async () => ({}), getMany: async () => new Map() };

  const invites = (db: Database): FundingLinkInvites =>
    new FundingLinkInvites({ db, webLinks: webLinks({ production: false }), notify, flags, displayNames: names, links: new FundingLinks({ db, flags }), kyc, audit: new AuditService(db), rate: { checkKey: async () => undefined } } satisfies FundingLinkInviteDeps);
  const perDiem = (db: Database): PerDiemFunderService => new PerDiemFunderService({ db, flags, links: new FundingLinks({ db, flags }), kyc, displayNames: names, audit: new AuditService(db), provider: PROVIDER });
  const funderLink = (db: Database, institutionId: string): InstitutionFunderLink =>
    new InstitutionFunderLink({ db, webLinks: webLinks({ production: false }), notify, flags, audit: new AuditService(db), staffOf: async () => ({ institutionId, role: 'finance' }) });

  /**
   * Starts `first` (the side named `holder`) and waits until it holds its barrier, then starts `second` (the side named `waiter`) and waits until that side's own
   * backend is blocked by the holder's on a lock in a statement matching `like` (T-1433: `waitForLockWait`); the barrier is opened in `finally` whatever happens, and both outcomes are returned settled.
   */
  const race = async <A, B>(h: Held, first: () => Promise<A>, second: () => Promise<B>, like: string, holder: string, waiter: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> => {
    const a = quiet(first());
    let s: Promise<B> | undefined;
    try {
      await within(Promise.race([h.entered, a]), WAIT_MS, 'the first call at its barrier');
      if (!h.held()) {
        await a;
        throw new Error('the first call settled without reaching its barrier');
      }
      s = quiet(second());
      await waitForLockWait(admin, { like, waiter, holder });
    } finally {
      h.release();
    }
    return within(Promise.allSettled([a, s!]), ROUND_MS, 'both calls') as Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]>;
  };

  const one = async <T,>(sql: string, p: unknown[]): Promise<T | undefined> => (await admin.query<T>(sql, p)).rows[0];
  const count = async (sql: string, p: unknown[]): Promise<number> => (await one<{ n: number }>(`select count(*)::int as n from ${sql}`, p))!.n;
  const party = (): string => uuidv7(NOW);
  const unique = (prefix: string): string => `${prefix}-${randomBytes(6).toString('hex')}`;

  // ---- fixtures: seeded as the owner, so club_app is only ever the service under test ----
  /** A funder's open invite with a known token (stored as its hash only). */
  async function funderInvite(funder: string): Promise<{ id: string; token: string }> {
    const id = uuidv7(NOW);
    const token = randomBytes(24).toString('base64url');
    await admin.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_funder', $3, 'Dana Example', 'email', $4, $5, 'open', $6, $7, $3, $7)`,
      [id, unique('t1388-invite'), funder, `${unique('dana')}@example.test`, sha256Url(token), new Date(NOW.getTime() + 7 * 24 * HOUR), NOW],
    );
    return { id, token };
  }
  /** An active funding link, recorded as an accepted invite would leave it. */
  async function activeLink(member: string, funder: string): Promise<void> {
    const invite = await funderInvite(funder);
    await new FundingLinks({ db: admin, flags }).record(admin, { inviteId: invite.id, memberPartyId: member, funderPartyId: funder, source: 'funder_invite' }, NOW);
  }
  async function institution(): Promise<string> {
    const id = uuidv7(NOW);
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
    return id;
  }
  /** An active enrolment of `member` with a per-diem account ref for `PROVIDER` (so `own()` finds it), the column set to `funder`. */
  async function enrolment(member: string, funder: string | null): Promise<string> {
    const id = uuidv7(NOW);
    await admin.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, 'active')`, [id, await institution(), member, funder]);
    await linkRef(admin, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: unique('acct') });
    return id;
  }

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  describe('R1 two accepts of one invite', () => {
    const FOR_UPDATE = /from billing\.funding_link_invite where token_hash = \$1 for update/;
    const LIKE = '%funding_link_invite where token_hash%for update%';
    const twoAccepts = async (order: 'dana-first' | 'carol-first'): Promise<void> => {
      const ben = party();
      const dana = party();
      const carol = party();
      const [winner, loser] = order === 'dana-first' ? [dana, carol] : [carol, dana];
      const invite = await funderInvite(ben);
      const h = holdAfter(FOR_UPDATE);
      const side = roundNames('t1388', 'winner', 'loser');
      const [won, lost] = await race(h, () => invites(wrap(app, h.hook, side.winner)).accept(invite.token, winner, NOW), () => invites(wrap(app, undefined, side.loser)).accept(invite.token, loser, NOW), LIKE, side.winner, side.loser);
      expect(won.status).toBe('fulfilled');
      expect(lost.status).toBe('rejected');
      expect((lost as PromiseRejectedResult).reason).toBeInstanceOf(DomainError);
      expect((lost as PromiseRejectedResult).reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This link was already used' });
      const linkId = (won as PromiseFulfilledResult<{ linkId: string }>).value.linkId;
      expect(await admin.query('select id, member_party_id, funder_party_id, status::text as status from billing.funding_link where invite_id = $1', [invite.id]).then((r) => r.rows)).toEqual([{ id: linkId, member_party_id: winner, funder_party_id: ben, status: 'active' }]);
      expect(await one('select status::text as status, member_party_id, link_id from billing.funding_link_invite where id = $1', [invite.id])).toEqual({ status: 'accepted', member_party_id: winner, link_id: linkId });
      expect(await admin.query(`select actor_id, actor_role from audit.entry where action = 'funding_link.created' and subject = $1`, [linkId]).then((r) => r.rows)).toEqual([{ actor_id: winner, actor_role: 'member' }]);
      expect(await count(`billing.funding_link where member_party_id = $1 and invite_id = $2`, [loser, invite.id])).toBe(0);
    };
    it('Dana is held after her `for update`, Carol waits on it; released: one active link for Dana, Carol is 409 "This link was already used"', () => twoAccepts('dana-first'), 60_000);
    it('the reverse order on a fresh invite: Carol is held, Dana waits; Carol holds the link and Dana gets the same 409', () => twoAccepts('carol-first'), 60_000);
  });

  describe('R2 a member confirming a funder against removing one (T-1398: the remove waits for the confirm)', () => {
    // (a) The remove's first statement is `select ... for update` with no funder predicate, so it waits on the row lock of an uncommitted `set(F1)`,
    // then reads F1 and removes it. (b) A remove held after its update still holds the row lock; `set(F3)` sees F1 on its snapshot and is refused
    // with 409 `funder_set`: a clean ordering, which the member's model answers by reloading. The column always agrees with the newest audit row.
    /** The audit trail of an enrolment, oldest first. */
    const trail = (enrolmentId: string) => admin.query<{ action: string; funder: string }>(`select action, payload->>'funderId' as funder from audit.entry where subject = $1 and action like 'per_diem.funder.%' order by seq`, [enrolmentId]).then((r) => r.rows);
    const column = async (enrolmentId: string): Promise<string | null> => (await one<{ funder_party_id: string | null }>('select funder_party_id from org.member where id = $1', [enrolmentId]))!.funder_party_id;
    /** The column is the funder of the newest audit row (null when it is a removal). */
    const agrees = async (enrolmentId: string): Promise<void> => {
      const last = (await trail(enrolmentId)).at(-1)!;
      expect(await column(enrolmentId)).toBe(last.action === 'per_diem.funder.removed' ? null : last.funder);
    };
    /** Holds `first` at its barrier, starts `second` and lets it settle while `first` is still held, then releases `first`. */
    const serialised = async <A, B>(h: Held, first: () => Promise<A>, second: () => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> => {
      const a = quiet(first());
      let s: PromiseSettledResult<B>;
      try {
        await within(Promise.race([h.entered, a]), WAIT_MS, 'the first call at its barrier');
        if (!h.held()) {
          await a;
          throw new Error('the first call settled without reaching its barrier');
        }
        [s] = await within(Promise.allSettled([second()]), WAIT_MS, 'the second call (it must not wait for the held one)');
      } finally {
        h.release();
      }
      const [r] = await within(Promise.allSettled([a]), ROUND_MS, 'the first call');
      return [r!, s];
    };

    it('(a) the column is null: M confirms F1 and is held after her update; M removes and waits on the row lock; released: the column is null, audits confirmed (F1) then removed (F1), the remove answers removed true with no current', async () => {
      const [m, f1, f3] = [party(), party(), party()];
      await activeLink(m, f1);
      await activeLink(m, f3);
      const e = await enrolment(m, null);
      const h = holdAfter(SET);
      const side = roundNames('t1388', 'set', 'remove');
      const [set, removed] = await race(h, () => perDiem(wrap(app, h.hook, side.set)).set(m, e, f1, NOW), () => perDiem(wrap(app, undefined, side.remove)).remove(m, e, NOW), REMOVE_LIKE, side.set, side.remove);
      expect(set.status).toBe('fulfilled');
      expect((set as PromiseFulfilledResult<{ current?: { funderId: string } }>).value.current?.funderId).toBe(f1);
      expect(removed.status).toBe('fulfilled');
      const body = (removed as PromiseFulfilledResult<{ removed: boolean; current?: unknown }>).value;
      expect(body.removed).toBe(true);
      expect(body).not.toHaveProperty('current');
      expect(await column(e)).toBeNull();
      expect(await trail(e)).toEqual([
        { action: 'per_diem.funder.confirmed', funder: f1 },
        { action: 'per_diem.funder.removed', funder: f1 },
      ]);
      await agrees(e);
    }, 60_000);

    it('(b) the column is F1: M removes and is held after her update; M confirms F3 and settles at once, 409 funder_set; released: the column is null, the only audit row is removed (F1), and the remove answers removed true', async () => {
      const [m, f1, f3] = [party(), party(), party()];
      await activeLink(m, f1);
      await activeLink(m, f3);
      const e = await enrolment(m, f1);
      const h = holdAfter(REMOVE);
      const [removed, set] = await serialised(h, () => perDiem(wrap(app, h.hook)).remove(m, e, NOW), () => perDiem(wrap(app)).set(m, e, f3, NOW));
      expect(removed.status).toBe('fulfilled');
      expect((removed as PromiseFulfilledResult<{ removed: boolean }>).value.removed).toBe(true);
      expect(set.status).toBe('rejected');
      expect((set as PromiseRejectedResult).reason).toBeInstanceOf(DomainError);
      expect((set as PromiseRejectedResult).reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await column(e)).toBeNull();
      expect(await trail(e)).toEqual([{ action: 'per_diem.funder.removed', funder: f1 }]);
      await agrees(e);
    }, 60_000);
  });

  describe('R3 a same-key send at the enrolment cap', () => {
    it('K3 is held after its insert; a second send with K3 passes the pre-lock lookup and waits on `org.member`; released: both answer the same 201 body, one row, one email, no 429', async () => {
      const inst = await institution();
      const staff = party();
      const member = party();
      const email = `${unique('parent')}@example.test`;
      const importId = uuidv7(NOW);
      await admin.query(`insert into org.roster_import (id, idempotency_key, institution_id, status, row_count, error_count, mapping, created_by, committed_at) values ($1, $2, $3, 'committed', 1, 0, '{}', $4, $5)`, [importId, unique('t1388-import'), inst, party(), NOW]);
      await admin.query(`insert into org.roster_row (import_id, row_number, member_name, funder_email) values ($1, 1, 'Noa Example', $2)`, [importId, email]);
      const enrolmentId = uuidv7(NOW);
      await admin.query(`insert into org.member (id, institution_id, import_id, row_number, member_name, member_party_id, status) values ($1, $2, $3, 1, 'Noa Example', $4, 'active')`, [enrolmentId, inst, importId, member]);
      // Two sends in the last 24 hours, both cancelled: one more is still allowed, a fourth would be the 429.
      for (const [i, ago] of [2 * HOUR, HOUR].entries()) {
        await admin.query(
          `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, decided_at, created_at)
           values ($1, $2, 'from_institution', $3, $4, $5, $6, $7, 'cancelled', $8, $9, $10, $9, $9)`,
          [uuidv7(NOW), unique(`t1388-send${i + 1}`), member, enrolmentId, inst, sha256Url(email), sha256Url(randomBytes(24).toString('base64url')), new Date(NOW.getTime() + 7 * 24 * HOUR), new Date(NOW.getTime() - ago), staff],
        );
      }
      const k3 = unique('t1388-send3');
      const h = holdAfter(/insert into billing\.funding_link_invite/);
      const side = roundNames('t1388', 'first', 'second');
      const [first, second] = await race(h, () => funderLink(wrap(app, h.hook, side.first), inst).send(staff, inst, enrolmentId, k3, NOW), () => funderLink(wrap(app, undefined, side.second), inst).send(staff, inst, enrolmentId, k3, NOW), '%org.member%for update%', side.first, side.second);
      expect([first.status, second.status]).toEqual(['fulfilled', 'fulfilled']);
      const sent = (first as PromiseFulfilledResult<FunderLinkSent>).value;
      expect(sent).toEqual({ status: 'sent', expiresAt: new Date(NOW.getTime() + 7 * 24 * HOUR).toISOString() });
      expect((second as PromiseFulfilledResult<FunderLinkSent>).value).toEqual(sent);
      // Three rows counted now: had the second call reached the cap before the key re-check, it would have been the 429.
      expect(await count('billing.funding_link_invite where org_member_id = $1', [enrolmentId])).toBe(3);
      expect(await count('billing.funding_link_invite where sent_by = $1 and idempotency_key = $2', [staff, k3])).toBe(1);
      expect(notify.sent.filter((n) => n.to === email && n.template === 'funder.link_signup')).toHaveLength(1);
      expect(await count(`audit.entry where action = 'institution.funder_link.sent' and subject = $1 and payload->>'enrolmentId' = $2`, [`institution:${inst}`, enrolmentId])).toBe(1);
    }, 60_000);
  });
});
