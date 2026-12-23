// T-1410 (TST-WAL-005, TST-WAL-002; REQ-WAL-005, REQ-WAL-002): the closed-load refund's `submit` under `sendGate` against a vendor return's `cancelUnsent`, on two real
// Postgres connections as `club_app`. T-1396's `load-closed-return.test.ts` runs the two orders one after the other on PGlite (one connection); here each side holds
// a row the other wants. Both take the REFUND row first (`TransferService.apply`'s `for update`), then the LOAD row (`lockLoad`), so neither order may deadlock, the
// vendor is asked to refund at most once, and `:closed` is reversed at most once. P1 send first: the refund's `submit` is held after its update (refund row and load
// row locked); the return's `cancelUnsent` waits on the refund row, then finds it `submitted`. P2 return first: the return's cancel is held after its update; the
// refund's `submit` waits on the refund row, then loses to `refund_cancelled`. P3 and P4 run ten forced rounds of each order, P5 checks both ran. Row locks only: no
// advisory lock is added (P8 in `identity/phase1-races.pg.test.ts` reads the sources). S0 pins the source text the barriers and waits depend on and runs without Postgres.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`, reads) and TEST_PG_URL_APP (`club_app`: every service under test) name a migrated Postgres 16.
// Each side runs on its OWN wrapped `Database` over one pool, so a barrier pauses only its transaction. "Waiting" is observed in `pg_stat_activity` (bounded 5 s),
// never slept for: the waiting side's own backend (its per-round `application_name`), blocked by the holding side's (T-1432, shared as `test-pg-wait.ts` by T-1433;
// vitest runs the other `*.pg.test.ts` files at the same time on the same database). P6 (T-1433) forces the refund-read-`cancelled`-before-apply interleaving with no lock wait. Every transaction sets a 15 s `lock_timeout`. Every party and key is fresh per run.
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { Transfer } from '../transfers/service.ts';
import { CLOSED_REFUND_FAILED_CASE, CLOSED_RETURNED_CASE, ClosedRaceLost, closedKey, closedRefundCaseKey, closedRefundKey, closedReturnedCaseKey } from './load-closed.ts';
import type { LoadInput } from './loads.ts';
import { MEMBER_CLOSED } from './member-closed.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL and `club_app`'s. */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
const ROUNDS = 10;
const WAIT_MS = PG_WAIT_MS;
const ROUND_MS = 20_000;
/** `TransferService.apply`'s refund-row lock, the only statement either forced wait blocks on (it does not match `lockLoad`'s `select state …`). */
const REFUND_ROW_LOCK = 'select * from ops.transfer where id = $1 for update';
const WAIT_LIKES = [`%${REFUND_ROW_LOCK}%`];
/** The state update of `apply`, the statement the barriers sit behind (whitespace collapsed, parameters `[id, state, …]`). */
const STATE_UPDATE = /^update ops\.transfer set state = \$2,/;
const LOAD_ROW_LOCK = 'select state from ops.transfer where id = $1 for update';

describe('T-1410 S0 source pin: the SQL and the order the barriers and waits depend on', () => {
  const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8');
  const closed = read('./load-closed.ts');
  const loads = read('./loads.ts');
  const service = read('../transfers/service.ts');
  const count = (s: string, needle: string): number => s.split(needle).length - 1;
  /** From the declaration to the next top-level declaration or comment. */
  const body = (src: string, decl: string): string => {
    const at = src.indexOf(decl);
    expect(at, decl).toBeGreaterThan(-1);
    const rest = src.slice(at + decl.length);
    const next = rest.search(/\n(?=\/\*\*|\/\/|export |async function |function |const |class |interface |let )/);
    return src.slice(at, next < 0 ? undefined : at + decl.length + next);
  };
  const before = (s: string, a: string, b: string): void => {
    expect(s.indexOf(a), a).toBeGreaterThan(-1);
    expect(s.indexOf(b), b).toBeGreaterThan(-1);
    expect(s.indexOf(a), `${a} before ${b}`).toBeLessThan(s.indexOf(b));
  };

  it('S0 apply locks the refund row, runs the guard, then updates; the lock orders and gates are the ones the probes assume; no advisory lock', () => {
    // service.ts: one refund-row lock, one state update, the guard between them.
    expect(count(service, REFUND_ROW_LOCK)).toBe(1);
    const flat = collapse(service);
    expect(flat.match(/[`'"]update ops\.transfer set state = \$2,/g)).toHaveLength(1);
    const apply = body(service, 'async apply(');
    before(apply, REFUND_ROW_LOCK, 'await extra.guard(');
    before(apply, 'await extra.guard(', 'update ops.transfer set state = $2,');
    // load-closed.ts: `lockLoad`'s SQL, three times, once in each named body.
    const lockDecl = closed.split('\n').find((l) => l.startsWith('const lockLoad = '));
    expect(lockDecl).toContain(LOAD_ROW_LOCK);
    expect(count(closed, LOAD_ROW_LOCK)).toBe(3);
    for (const decl of ['const lockLoad = ', 'const noRefGate = ', 'const refundOpenGuard = ']) expect(count(body(closed, decl), LOAD_ROW_LOCK), decl).toBe(1);
    before(body(closed, 'async function closingFail('), "e.code === 'IDEMPOTENCY_CONFLICT'", "new ClosedRaceLost('load_moved')");
    before(body(closed, 'export const sendGate = '), "current.state === 'cancelled'", 'liveGuard(load, true)');
    before(body(closed, 'const noRefGate = '), LOAD_ROW_LOCK, 'liveGuard(load, true)');
    const cancel = body(closed, 'async function cancelUnsent(');
    expect(cancel).toContain("'cancel'");
    before(cancel, 'lockLoad(tx, load.id)', "!== 'created'");
    expect(body(closed, 'async function refundClosed(')).toMatch(/apply\(t\.id, 'submit', now, \{[^}]*guard: sendGate\(load\)/);
    expect(closed).toContain("const COUNTED_REFUND = `idempotency_key = $1 and state <> 'cancelled'`;");
    expect(closed).toContain("takes the REFUND transfer's row first");
    // loads.ts: `failGuard` is not run for the refusal's own `MEMBER_CLOSED`, and `nothingStandsGuard` looks at a live load only, so A's closing `fail`
    // of a load that has ended rejects inside `apply`.
    expect(body(loads, 'async fail(')).toContain('if (live && code !== MEMBER_CLOSED) await failGuard(current, sawRefund)(tx);');
    expect(body(loads, 'const nothingStandsGuard = ')).toContain('if (LIVE.has(current.state) && ');
    // The waits: every piece of each pattern is in the refund-row lock SQL and in none of `lockLoad`'s.
    for (const like of WAIT_LIKES) {
      for (const piece of like.split('%').filter(Boolean)) {
        expect(REFUND_ROW_LOCK).toContain(piece);
        expect(LOAD_ROW_LOCK).not.toContain(piece);
      }
    }
    for (const src of [closed, loads]) {
      expect(src).not.toContain('pg_advisory');
      expect(src).not.toContain('hashtextextended');
    }
  });
});

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A barrier: `hold()` signals `entered` and waits until `release()`; it fires once. Every probe releases its barriers in a `finally`, so nothing stays blocked. */
const holdWhen = (match: (text: string, params: readonly unknown[] | undefined) => boolean) => {
  const entered = deferred();
  const gate = deferred();
  let held = false;
  return {
    entered: entered.p,
    release: gate.release,
    held: (): boolean => held,
    hook: async (text: string, params: readonly unknown[] | undefined): Promise<void> => {
      if (held || !match(collapse(text), params)) return;
      held = true;
      entered.release();
      await gate.p;
    },
  };
};
type Held = ReturnType<typeof holdWhen>;
/** A barrier after the state update whose new state is `to`. */
const afterUpdateTo = (to: string): Held => holdWhen((t, p) => STATE_UPDATE.test(t) && p?.[1] === to);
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
 * The pool with a 15 s `lock_timeout` on every transaction and, optionally, a hook run after each statement inside it (the barrier or the crash). Every
 * transaction also sets `application_name` to the side's `name` (T-1432), so `pg_stat_activity` tells this side's backend from every other `club_app`
 * backend, including those of the other `*.pg.test.ts` files that vitest runs at the same time against the same database.
 */
const wrap = (base: Database, name: string, after?: (text: string, params: readonly unknown[] | undefined) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (after) await after(t, p);
          return r;
        },
      });
    }),
});

/** What the refund side's `apply` rejected with: a `DomainError` (code, and the failure code asked for) or a `ClosedRaceLost` (reason). */
interface Rejection {
  transferId: string;
  event: string;
  failureCode?: string;
  code?: string;
  reason?: string;
  other?: string;
}

interface Fixture {
  load: Transfer;
  workflowId: string;
  vendorLoadId: string;
  refund: Transfer;
}

run('T-1410 the closed-refund send gate against a vendor return on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  let host: SimulatorHost;
  let signing: Awaited<ReturnType<typeof generateSigningKey>>;
  let sendFirst = 0;
  let returnFirst = 0;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true });

  /** One app per side, on its own wrapped `Database` named `name`; they share the one pool, the simulator host and the signing key. */
  const sideApp = (name: string, hook?: (text: string, params: readonly unknown[] | undefined) => Promise<void>): App => {
    const db = wrap(app, name, hook);
    return createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
  };
  const one = async <T,>(sql: string, p: unknown[]): Promise<T | undefined> => (await admin.query<T>(sql, p)).rows[0];
  const n = async (sql: string, p: unknown[]): Promise<number> => (await one<{ n: number }>(sql, p))!.n;
  const journals = (key: string): Promise<number> => n('select count(*)::int as n from ledger.journal where idempotency_key = $1', [key]);
  const stateOf = async (id: string): Promise<string> => (await one<{ s: string }>('select state::text as s from ops.transfer where id = $1', [id]))!.s;

  /**
   * Starts `first` (the side named `holder`) and waits until it holds its barrier, then starts `second` (the side named `waiter`) and waits until that side's own
   * backend is blocked by the holder's on a lock in a statement matching `like`; the barrier is opened in `finally` whatever happens.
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
  /** No deadlock (40P01), no lock timeout (55P03), no other rejection. */
  const noLockFailure = (...rs: PromiseSettledResult<unknown>[]): void => {
    for (const r of rs) {
      if (r.status === 'rejected') {
        const code = (r.reason as { code?: string }).code;
        expect(['40P01', '55P03'], `a side was rejected: ${String((r.reason as Error)?.message)}`).not.toContain(code);
      }
    }
    for (const r of rs) expect(r.status, r.status === 'rejected' ? String((r.reason as Error)?.stack) : '').toBe('fulfilled');
  };

  /**
   * The refund side's `apply`, spied: every rejection is recorded; `before` runs ahead of a call, `afterReject` after a rejection and before it is rethrown. It is the
   * instance `LoadService` uses (`app.ts`), so it sees the refund's `submit` and the load's closing `fail`.
   */
  const spyApply = (a: App, rec: Rejection[], hooks: { before?: (id: string, event: string) => Promise<void>; afterReject?: (r: Rejection) => Promise<void> }): void => {
    const real = a.services.transfers.apply.bind(a.services.transfers);
    vi.spyOn(a.services.transfers, 'apply').mockImplementation(async (...args: Parameters<typeof real>) => {
      const [id, event, , extra] = args;
      if (hooks.before) await hooks.before(id, event);
      try {
        return await real(...args);
      } catch (e) {
        const r: Rejection =
          e instanceof ClosedRaceLost ? { transferId: id, event, reason: e.reason }
          : e instanceof DomainError ? { transferId: id, event, ...(extra?.failureCode ? { failureCode: extra.failureCode } : {}), code: e.code }
          : { transferId: id, event, other: String((e as Error)?.message) };
        rec.push(r);
        if (hooks.afterReject) await hooks.afterReject(r);
        throw e;
      }
    });
  };
  const settled = (p: Promise<unknown> | undefined): Promise<unknown> => within((p ?? Promise.resolve()).then(() => undefined, () => undefined), WAIT_MS, 'the other side');

  /**
   * The shared pre-state: a closed member's `submitted` card load, `{workflowId}:closed` posted, and the refund `closed-load:{loadId}` `created` with no external ref (T-1396's
   * crash form). A first run of `applyVendorLoad` on a database whose hook throws on the refund's `submit` update rolls that transaction back.
   */
  const preState = async (): Promise<Fixture> => {
    const partyId = uuidv7(NOW);
    await new PostgresIdentityRepository(admin, pii).createUser({ partyId, phone: `+97250${randomInt(1_000_000, 10_000_000)}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    const base = sideApp(roundNames('t1410', 'pre').pre);
    const svc = base.services.loads;
    const workflowId = `t1410-load-${uuidv7()}`;
    const input: LoadInput = { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(5_000n, 'USD'), paymentMethodId: 'pm_ok' };
    const submitted = await svc.submit(await svc.begin(input, workflowId, NOW), NOW);
    const vendor = await svc.pull(input, workflowId);
    await svc.link(submitted, vendor);
    expect((await base.services.closure.close(partyId, NOW)).state).toBe('closed');
    const crash = sideApp(roundNames('t1410', 'crash').crash, async (t, p) => {
      if (STATE_UPDATE.test(collapse(t)) && p?.[1] === 'submitted') throw new Error('t1410 crash before the refund submit commits');
    });
    await expect(crash.services.loads.applyVendorLoad(vendor.loadId, NOW)).rejects.toThrow('t1410 crash before the refund submit commits');
    const refund = (await base.services.transfers.byKey(closedRefundKey(submitted.id)))!;
    expect(refund.state).toBe('created');
    expect(await n(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refund.id])).toBe(0);
    expect(await journals(closedKey(workflowId))).toBe(1);
    const load = (await base.services.transfers.get(submitted.id))!;
    expect(load.state).toBe('submitted');
    return { load, workflowId, vendorLoadId: vendor.loadId, refund };
  };

  const refundCalls = (spy: { mock: { calls: unknown[][] } }, vendorLoadId: string): number => spy.mock.calls.filter((c) => (c[0] as { loadId?: string }).loadId === vendorLoadId).length;
  /** Reversals of `:closed`: journals keyed `{closedKey}:reversal` or reversing the `:closed` journal, counted once each. */
  const reversals = async (workflowId: string): Promise<number> => {
    const closedJournal = await one<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [closedKey(workflowId)]);
    return n('select count(*)::int as n from ledger.journal where idempotency_key = $1 or reverses_id = $2', [`${closedKey(workflowId)}:reversal`, closedJournal!.id]);
  };
  const suspenseNet = async (...ids: string[]): Promise<bigint> =>
    BigInt((await one<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [ids]))!.s ?? '0');
  const casesOf = (kind: string, dedupeKey: string) => admin.query<{ payload: Record<string, unknown> }>('select payload from ops.case where kind = $1 and dedupe_key = $2', [kind, dedupeKey]).then((r) => r.rows);
  const refExists = (refundId: string): Promise<number> => n(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refundId]);
  const cancelledRows = (refundId: string): Promise<number> => n(`select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state = 'cancelled'`, [refundId]);

  /** The two sides' `application_name`s, fresh per round (T-1433: `roundNames`, 8 random hex characters), so no other backend can carry them. */
  const sides = (): { a: string; r: string } => {
    const n = roundNames('t1410', 'refund', 'return');
    return { a: n.refund, r: n.return };
  };

  /** P1: A (the refund's gated `submit`) is held after its update; R (the return) waits on the refund row, then finds the refund `submitted`. */
  const sendFirstRound = async (): Promise<void> => {
    const f = await preState();
    const h = afterUpdateTo('submitted');
    const rejections: Rejection[] = [];
    const side = sides();
    const a = sideApp(side.a, h.hook);
    const r = sideApp(side.r);
    let ret: Promise<unknown> | undefined;
    // A's closing `fail(MEMBER_CLOSED)` waits for R, so it meets the load R has already failed (`IDEMPOTENCY_CONFLICT`, then `closingFail`'s `load_moved`).
    spyApply(a, rejections, { before: async (id, event) => (id === f.load.id && event === 'fail' ? void (await settled(ret)) : undefined) });
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const [aRes, rRes] = await race(h, () => a.services.loads.applyVendorLoad(f.vendorLoadId, NOW), () => (ret = r.services.loads.fail(f.load, 'RETURNED', NOW)), WAIT_LIKES[0]!, side.a, side.r);
    noLockFailure(aRes, rRes);
    for (const t of [(aRes as PromiseFulfilledResult<Transfer | undefined>).value, (rRes as PromiseFulfilledResult<Transfer>).value]) expect(t).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    expect(await stateOf(f.load.id)).toBe('failed');
    // The refund was sent once and never cancelled.
    expect(await cancelledRows(f.refund.id)).toBe(0);
    expect(await stateOf(f.refund.id)).toBe('settled');
    expect(await refExists(f.refund.id)).toBe(1);
    expect(await journals(settleKey(closedRefundKey(f.load.id)))).toBe(1);
    expect(refundCalls(refund, f.vendorLoadId)).toBe(1);
    expect(await reversals(f.workflowId)).toBe(0);
    const returned = await casesOf(CLOSED_RETURNED_CASE, closedReturnedCaseKey(f.load.id));
    expect(returned).toHaveLength(1);
    expect(returned[0]!.payload).toMatchObject({ refundTransferId: f.refund.id });
    expect(await casesOf(CLOSED_REFUND_FAILED_CASE, closedRefundCaseKey(f.load.id))).toHaveLength(0);
    expect(rejections.filter((x) => x.transferId === f.load.id && x.event === 'fail' && x.failureCode === MEMBER_CLOSED && x.code === 'IDEMPOTENCY_CONFLICT')).toHaveLength(1);
    expect(rejections.filter((x) => x.other !== undefined)).toEqual([]);
    expect(rejections.filter((x) => x.reason === 'refund_cancelled')).toEqual([]);
    refund.mockRestore();
    sendFirst += 1;
  };
  /** P2: R (the return's `cancelUnsent`) is held after its update; A (the refund's gated `submit`) waits on the refund row, then loses to `refund_cancelled`. */
  const returnFirstRound = async (): Promise<void> => {
    const f = await preState();
    const h = afterUpdateTo('cancelled');
    const rejections: Rejection[] = [];
    const side = sides();
    const r = sideApp(side.r, h.hook);
    const a = sideApp(side.a);
    let ret: Promise<unknown> | undefined;
    // A's lost `submit` records its reason and waits for R before it rethrows, so `raceLost` reads the load as R left it.
    spyApply(a, rejections, { afterReject: async (x) => (x.event === 'submit' && x.reason !== undefined ? void (await settled(ret)) : undefined) });
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const [rRes, aRes] = await race(h, () => (ret = r.services.loads.fail(f.load, 'RETURNED', NOW)), () => a.services.loads.applyVendorLoad(f.vendorLoadId, NOW), WAIT_LIKES[0]!, side.r, side.a);
    noLockFailure(rRes, aRes);
    for (const t of [(aRes as PromiseFulfilledResult<Transfer | undefined>).value, (rRes as PromiseFulfilledResult<Transfer>).value]) expect(t).toMatchObject({ state: 'failed', failureCode: 'RETURNED' });
    const lost = rejections.filter((x) => x.transferId === f.refund.id && x.event === 'submit');
    expect(lost).toHaveLength(1);
    expect(['refund_cancelled', 'load_moved']).toContain(lost[0]!.reason);
    expect(rejections.filter((x) => x.other !== undefined)).toEqual([]);
    expect(refundCalls(refund, f.vendorLoadId)).toBe(0);
    expect(await stateOf(f.refund.id)).toBe('cancelled');
    expect(await refExists(f.refund.id)).toBe(0);
    expect(await journals(settleKey(closedRefundKey(f.load.id)))).toBe(0);
    expect(await reversals(f.workflowId)).toBe(1);
    expect(await suspenseNet(f.load.id, f.refund.id)).toBe(0n);
    expect(await casesOf(CLOSED_RETURNED_CASE, closedReturnedCaseKey(f.load.id))).toHaveLength(0);
    expect(await casesOf(CLOSED_REFUND_FAILED_CASE, closedRefundCaseKey(f.load.id))).toHaveLength(0);
    refund.mockRestore();
    returnFirst += 1;
  };

  /**
   * P6 (T-1433): the refund side reads the refund `cancelled` BEFORE any `apply`, the interleaving the T-1432 flake took by accident, forced here with no lock wait. R's
   * `cancelUnsent` commits (refund `cancelled`) and R is held right after it, before it fails the load or reverses `:closed`. A then runs whole: `refundClosed` reads
   * the cancelled refund and throws `refund_cancelled` outside `apply`, so the refund never reaches `submit`, and A answers with the load as it stands. What is asserted
   * is the database after R is released, not what A returned (A returns the load still `submitted`: T-1396's designed lost race, not a refund sent after a cancel).
   */
  const cancelledBeforeApplyRound = async (): Promise<void> => {
    const f = await preState();
    const names = roundNames('t1410', 'refund', 'return');
    const r = sideApp(names.return);
    const a = sideApp(names.refund);
    const aApply = vi.spyOn(a.services.transfers, 'apply');
    // R is held once `apply(refund, 'cancel')` has committed, before `fail` goes on to fail the load and reverse `:closed`.
    const cancelled = deferred();
    const gate = deferred();
    const realApply = r.services.transfers.apply.bind(r.services.transfers);
    vi.spyOn(r.services.transfers, 'apply').mockImplementation(async (...args: Parameters<typeof realApply>) => {
      const out = await realApply(...args);
      if (args[0] === f.refund.id && args[1] === 'cancel') {
        cancelled.release();
        await gate.p;
      }
      return out;
    });
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const returning = quiet(r.services.loads.fail(f.load, 'RETURNED', NOW));
    let aRes: PromiseSettledResult<unknown>;
    try {
      await within(Promise.race([cancelled.p, returning]), WAIT_MS, 'the return after its cancel');
      expect(await stateOf(f.refund.id), 'R has committed the cancel').toBe('cancelled');
      expect(await stateOf(f.load.id), 'R has not failed the load yet').toBe('submitted');
      [aRes] = await within(Promise.allSettled([a.services.loads.applyVendorLoad(f.vendorLoadId, NOW)]), ROUND_MS, 'the refund side');
      // A met the refund already cancelled: it lost in `refundClosed`, before any `apply`, so no `submit` was even attempted.
      expect(aApply.mock.calls.filter((c) => c[0] === f.refund.id)).toEqual([]);
      expect(await stateOf(f.load.id), 'A did not fail the load').toBe('submitted');
    } finally {
      gate.release();
    }
    const rRes = (await within(Promise.allSettled([returning]), ROUND_MS, 'the return'))[0];
    noLockFailure(aRes, rRes);
    // The database after both: A's return value is not asserted (it is the load as A found it).
    expect(await one<{ state: string; failure_code: string | null }>('select state::text as state, failure_code from ops.transfer where id = $1', [f.load.id])).toEqual({ state: 'failed', failure_code: 'RETURNED' });
    expect(await stateOf(f.refund.id)).toBe('cancelled');
    expect(await n(`select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state = 'submitted'`, [f.refund.id])).toBe(0);
    expect(await cancelledRows(f.refund.id)).toBe(1);
    expect(await refExists(f.refund.id)).toBe(0);
    expect(refundCalls(refund, f.vendorLoadId)).toBe(0);
    expect(await journals(settleKey(closedRefundKey(f.load.id)))).toBe(0);
    expect(await reversals(f.workflowId)).toBe(1);
    expect(await suspenseNet(f.load.id, f.refund.id)).toBe(0n);
    expect(await casesOf(CLOSED_RETURNED_CASE, closedReturnedCaseKey(f.load.id))).toHaveLength(0);
    expect(await casesOf(CLOSED_REFUND_FAILED_CASE, closedRefundCaseKey(f.load.id))).toHaveLength(0);
    refund.mockRestore();
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    signing = await generateSigningKey();
    host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
    // The simulator numbers its ids from 1 on every run and `ops.external_ref` outlives the run: a per-run prefix keeps a second run off the first run's transfers.
    freshSimulatorIds([host]);
  }, 60_000);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    console.log(`T-1410 rounds: ${sendFirst} send-first, ${returnFirst} return-first`);
    await app.close();
    await admin.close();
  });

  it('P1 send first: the refund submit is held after its update; the return waits on the refund row, then finds it submitted; one vendor refund, :closed kept, one returned case', sendFirstRound, 60_000);
  it('P2 return first: the return is held after its cancel; the refund submit waits, then loses (refund_cancelled); no vendor refund, :closed reversed once, no case', returnFirstRound, 60_000);
  it(`P3 ${ROUNDS} forced rounds, send first: no deadlock or lock timeout, at most one vendor refund and one reversal`, async () => {
    const start = sendFirst;
    for (let i = 0; i < ROUNDS; i += 1) await sendFirstRound();
    expect(sendFirst - start).toBe(ROUNDS);
  }, 600_000);
  it(`P4 ${ROUNDS} forced rounds, return first: no deadlock or lock timeout, at most one vendor refund and one reversal`, async () => {
    const start = returnFirst;
    for (let i = 0; i < ROUNDS; i += 1) await returnFirstRound();
    expect(returnFirst - start).toBe(ROUNDS);
  }, 600_000);
  it('P5 both orders ran', () => {
    expect(sendFirst).toBeGreaterThanOrEqual(ROUNDS + 1);
    expect(returnFirst).toBeGreaterThanOrEqual(ROUNDS + 1);
  });
  it('P6 the refund is read `cancelled` before apply (the return held after its cancel): load failed RETURNED, refund cancelled with no submit and no ref, 0 vendor refunds, :closed reversed once', cancelledBeforeApplyRound, 60_000);
});
