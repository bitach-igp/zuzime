// T-1412 (TST-WAL-015; REQ-WAL-015, REQ-AUTH-001): the free invite's minute slot is taken under the sender's advisory lock, after the in-lock replay re-check,
// on the send's own transaction, on two real Postgres connections as `club_app` (the T-1388 family: see `funding-link-races.pg.test.ts`). PGlite runs one
// transaction at a time, so it cannot show a same-key send waiting on the lock while the first is held. L1: a same-key double send at the last slot. L2: the replay
// spends no slot. L3: two different-key sends at the last slot give one invite and one 429 (no barrier: the evidence that there is no over-send). No advisory lock
// is added (P8 in `identity/phase1-races.pg.test.ts` reads the sources). A probe whose expected outcome does not hold is a FINDING: report it, fix it in a card.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`: every service under test) name a migrated Postgres 16;
// CI's `postgres` job runs it. The held side runs on its OWN wrapped `Database` (same pool), so a barrier pauses only its transaction. "Waiting" is observed in
// `pg_stat_activity` (bounded 5 s), never slept for. Every transaction sets a 15 s `lock_timeout`. Every party, contact and key is fresh per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, DomainError, uuidv7 } from '@zuz/domain';
import { NotifySimulator } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { StaticFlags } from './capabilities.ts';
import { FundingLinkInvites, type FundingLinkInvite, type FundingLinkInviteDeps } from './funding-link-invites.ts';
import { FundingLinks } from './funding-links.ts';
import { webLinks } from '../web-links.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL (seeds, `pg_stat_activity`) and `club_app`'s (the services under test). */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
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

const LIMIT = 5;
const INSERT = /insert into billing\.funding_link_invite/;

run('T-1412 the free invite minute slot under the sender lock, on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  const flags = new StaticFlags(undefined, { 'wallet.funderLink': true });
  const notify = new NotifySimulator();
  // KYC is not what is raced: every seeded funder reads as T1-verified.
  const kyc = { isApproved: async (): Promise<boolean> => true };
  const names = { get: async () => ({}), getMany: async () => new Map() };
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

  /** The real limiter over the Postgres identity repository on the pool: its hit joins the send's transaction through `via`. */
  const invites = (db: Database): FundingLinkInvites =>
    new FundingLinkInvites({
      db,
      webLinks: webLinks({ production: false }),
      notify,
      flags,
      displayNames: names,
      links: new FundingLinks({ db, flags }),
      kyc,
      audit: new AuditService(db),
      rate: new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(app, pii), index: (v, c) => pii.index(v, c), limitPerMinute: LIMIT }),
    } satisfies FundingLinkInviteDeps);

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

  const party = (): string => uuidv7(NOW);
  const unique = (prefix: string): string => `${prefix}-${randomBytes(6).toString('hex')}`;
  const send = (db: Database, sender: string, contact: string, key: string): Promise<FundingLinkInvite> => invites(db).create(sender, { memberName: 'Dana Example', email: contact }, key, NOW);
  const contactOf = (): string => `${unique('dana')}@example.test`;
  const rows = async (sender: string): Promise<number> => (await admin.query<{ n: number }>('select count(*)::int as n from billing.funding_link_invite where sent_by = $1', [sender])).rows[0]!.n;
  /** Sends `n` fresh invites in the minute of NOW, each to its own contact, through the real services. */
  const prior = async (sender: string, n: number): Promise<void> => {
    for (let i = 1; i <= n; i++) await send(wrap(app), sender, contactOf(), unique(`t1412-prior${i}`));
  };
  const sentTo = (contact: string): number => notify.sent.filter((m) => m.to === contact).length;
  const rateLimited = async (p: Promise<unknown>): Promise<void> => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe('RATE_LIMITED');
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  /** The same-key double send: the first send of `key` is held after its insert, the second is seen waiting on the sender's advisory lock; both are released. */
  const doubleSend = async (sender: string, contact: string, key: string): Promise<void> => {
    const h = holdAfter(INSERT);
    const side = roundNames('t1412', 'first', 'second');
    const [first, second] = await race(h, () => send(wrap(app, h.hook, side.first), sender, contact, key), () => send(wrap(app, undefined, side.second), sender, contact, key), '%pg_advisory_xact_lock%', side.first, side.second);
    expect([first.status, second.status]).toEqual(['fulfilled', 'fulfilled']);
    expect((second as PromiseFulfilledResult<FundingLinkInvite>).value.id).toBe((first as PromiseFulfilledResult<FundingLinkInvite>).value.id);
    expect(await admin.query('select 1 from billing.funding_link_invite where sent_by = $1 and idempotency_key = $2', [sender, key]).then((r) => r.rows)).toHaveLength(1);
    expect(sentTo(contact)).toBe(1);
  };

  it('L1 a same-key double send at the last slot: the second copy waits on the advisory lock, then both return one invite (one row, one SMS), and the next new key is the 429', async () => {
    const rita = party();
    await prior(rita, LIMIT - 1);
    const k5 = unique('t1412-k5');
    await doubleSend(rita, contactOf(), k5);
    expect(await rows(rita)).toBe(LIMIT);
    await rateLimited(send(wrap(app), rita, contactOf(), unique('t1412-k6')));
    expect(await rows(rita)).toBe(LIMIT);
  }, 60_000);

  it('L2 the replay spends no slot: after a double send of the fourth invite, a fifth succeeds and the sixth is the 429', async () => {
    const rita = party();
    await prior(rita, LIMIT - 2);
    await doubleSend(rita, contactOf(), unique('t1412-k4'));
    expect(await rows(rita)).toBe(LIMIT - 1);
    await send(wrap(app), rita, contactOf(), unique('t1412-k5'));
    await rateLimited(send(wrap(app), rita, contactOf(), unique('t1412-k6')));
    expect(await rows(rita)).toBe(LIMIT);
  }, 60_000);

  it('L3 no over-send (no barrier): two sends to two contacts at the last slot, at once, give exactly one invite and one RATE_LIMITED', async () => {
    const rita = party();
    await prior(rita, LIMIT - 1);
    const [a, b] = [contactOf(), contactOf()];
    const settled = await within(Promise.allSettled([send(wrap(app), rita, a, unique('t1412-k5')), send(wrap(app), rita, b, unique('t1412-k6'))]), ROUND_MS, 'both sends');
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')!;
    expect(lost.reason).toBeInstanceOf(DomainError);
    expect((lost.reason as DomainError).code).toBe('RATE_LIMITED');
    expect(await rows(rita)).toBe(LIMIT);
    expect(sentTo(a) + sentTo(b)).toBe(1);
  }, 60_000);
});
