// T-1204 (TST-DB-RACE): race audit of T-1101 (recipient profile), T-1103 (qualification review), T-1110 and T-1137 (referral codes and
// rotation) and the passkey sign-up referral step, on two real connections as `club_app`. PGlite is one connection and cannot show any of
// it. The DB probes run only when TEST_PG_URL and TEST_PG_URL_APP name a migrated Postgres 16 (CI's `postgres` job); P8 and P9 read the source and run everywhere.
// A probe whose expected outcome does not hold is a FINDING, with a row in docs/ops/race-audit-2026-12.md and a follow-up card; nothing
// found here is fixed here. Each finding is two tests: a plain `it` (`… measured`) runs the scenario, asserts every setup step and pins
// today's wrong result, so a setup failure or a changed result fails loudly; then an `it.fails` holding ONLY the expected-outcome
// assertion on what the measured test recorded. The fix card turns the `it.fails` into `it` and deletes the pin.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type NotifyPort } from '@zuz/ports';
import { QualificationService } from '../admin/qualification.ts';
import { AuditService } from '../audit/service.ts';
import { OtpService } from '../auth/otp.ts';
import { PasskeyService } from '../auth/passkeys.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { RecoveryService } from '../auth/recovery.ts';
import { TokenService, generateSigningKey } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { toProblem } from '../http.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { ReferralService, ROTATION_WINDOW_MS } from '../referral/referral.ts';
import { EVIDENCE_FLAG } from './evidence.ts';
import { RecipientProfileService } from './recipient-profile.ts';

const url = process.env['TEST_PG_URL'];
/** CI's `postgres` job sets both: the owner URL (checks, `pg_stat_activity`) and `club_app`'s (the services under test). */
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const NOW = new Date('2026-12-07T10:00:00Z');
const later = (ms: number): Date => new Date(NOW.getTime() + ms);
const flags: FeatureFlags = { isOn: (k) => k !== EVIDENCE_FLAG, keys: () => [] };
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const VERIFY = { revision: 1, status: 'verified', basis: 'idf_id', evidenceRef: 'ref:t1204-ab' };
const NEEDS_MORE = { revision: 1, status: 'needs_more', reasonCode: 'evidence_unclear', note: 'please send a clearer copy' };
const phone = (): string => `+97250${String(1_000_000 + Math.floor(Math.random() * 8_999_999))}`;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** The advisory locks each transaction took, in order, by prefix (`audit-chain` for the audit chain's two-int4 key): P8 checks them. */
const txLocks: string[][] = [];
const lockOf = (sql: string): string | undefined => /hashtextextended\('([a-z-]+):'/.exec(sql)?.[1] ?? (sql.includes('pg_advisory_xact_lock($1::int, $2::int)') ? 'audit-chain' : undefined);
/**
 * The pool, with each transaction's locks recorded, an optional hook run after each statement inside the transaction (the barrier) and, for a side of a forced race,
 * the side's `name` as the transaction's `application_name` (T-1433: `waitForLockWait` counts that side's own backend and no other file's).
 */
const wrap = (base: Database, after?: (sql: string, tx: SqlClient) => Promise<void>, name?: string): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
    const locks: string[] = [];
    txLocks.push(locks);
    return base.transaction(async (raw) => {
      if (name) await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          const l = lockOf(t);
          if (l) locks.push(l);
          if (after) await after(t, raw);
          return r;
        },
      });
    });
  },
});
/** A barrier: `hold()` signals `entered` and waits until `release()`. Released in a `finally` by every probe, so nothing stays blocked. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  return { entered: entered.p, release: gate.release, hold: async (): Promise<void> => (entered.release(), gate.p) };
};
type Barrier = ReturnType<typeof barrier>;
/** A barrier held after the transaction statement that contains `marker`. */
const holdAfter = (marker: string) => {
  const b = barrier();
  return { ...b, hook: async (sql: string): Promise<void> => (sql.includes(marker) ? b.hold() : undefined) };
};
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);

run('T-1204 phase 1 race probes on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;
  /**
   * Starts `first` (the side named `holder`) and waits until it holds `b` (or settles), then starts `second` (the side named `waiter`) and waits until that side's own
   * backend is blocked by the holder's on `event` (`advisory`, `transactionid`) in a statement containing `like` (T-1433: `waitForLockWait`); the barrier is opened in `finally` whatever happens, and both outcomes are returned settled.
   */
  const race = async <A, B>(b: Barrier, first: () => Promise<A>, second: () => Promise<B>, like: string, event: string, holder: string, waiter: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> => {
    const a = quiet(first());
    let s: Promise<B> | undefined;
    try {
      await Promise.race([b.entered, a]);
      s = quiet(second());
      await waitForLockWait(admin, { like: `%${like}%`, waiter, holder, event });
    } finally {
      b.release();
    }
    return (await Promise.allSettled([a, s])) as [PromiseSettledResult<A>, PromiseSettledResult<B>];
  };
  const count = async (sql: string, params: unknown[]): Promise<number> => (await admin.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
  const active = { findUser: async (partyId: string) => ({ partyId, phone: '', status: 'active' as const, roles: ['member'], createdAt: NOW.toISOString() }), getRestriction: async () => undefined };
  const qualification = (db: Database): QualificationService => new QualificationService({ db, pii, flags, audit: new AuditService(db), profiles: new RecipientProfileService({ db, pii, flags }), bases: ['idf_id'] });
  const pendingMember = async (): Promise<string> => {
    const party = uuidv7();
    await new RecipientProfileService({ db: wrap(app), pii, flags }).set(party, { category: 'lone_soldier' }, NOW);
    await qualification(wrap(app)).request(party, NOW);
    return party;
  };

  beforeAll(() => void ((app = createPgDatabase(appUrl!, { max: 12 })), (admin = createPgDatabase(url!, { max: 2 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  it('P1 two first PATCHes of one recipient profile: the second waits on the advisory lock, both land, revisions 1 and 2, the row holds both', async () => {
    const party = uuidv7();
    const h = holdAfter("'recipient-profile:'");
    const side = roundNames('t1204', 'first', 'second');
    const plain = new RecipientProfileService({ db: wrap(app), pii, flags });
    const out = await race(h, () => new RecipientProfileService({ db: wrap(app, h.hook, side.first), pii, flags }).set(party, { category: 'soldier' }, NOW), () => new RecipientProfileService({ db: wrap(app, undefined, side.second), pii, flags }).set(party, { israelConnection: 'Lone soldier in Givati' }, later(1)), 'recipient-profile:', 'advisory', side.first, side.second);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await plain.get(party)).toMatchObject({ category: 'soldier', israelConnection: 'Lone soldier in Givati' });
    const hist = await admin.query<{ revision: number; category: string }>('select revision, category from identity.recipient_profile_history where party_id = $1 order by revision', [party]);
    expect(hist.rows).toEqual([{ revision: 1, category: 'soldier' }, { revision: 2, category: 'soldier' }]);
  }, 15_000);

  it('P2 the production pool and club_app run READ COMMITTED; a REPEATABLE READ transaction is refused by all three services before they write', async () => {
    expect((await app.transaction((tx) => tx.query<{ l: string }>("select current_setting('transaction_isolation') as l"))).rows[0]!.l).toBe('read committed');
    const roleSet = await admin.query<{ s: string }>(`select coalesce(string_agg(array_to_string(setconfig, ','), ','), '') as s from pg_db_role_setting d left join pg_roles r on r.oid = d.setrole where r.rolname = 'club_app' or d.setrole = 0`);
    expect(roleSet.rows[0]!.s).not.toMatch(/transaction_isolation/);
    const rr: Database = { query: (t, p) => app.query(t, p), transaction: (fn) => app.transaction(async (tx) => (await tx.query('set transaction isolation level repeatable read'), fn(tx))) };
    const party = uuidv7();
    await expect(new RecipientProfileService({ db: rr, pii, flags }).set(party, { category: 'rabbi' }, NOW)).rejects.toThrow(/READ COMMITTED/);
    await expect(qualification(rr).request(party, NOW)).rejects.toThrow(/READ COMMITTED/);
    await expect(new ReferralService({ db: rr, identity: active, flags }).getOrCreate(party, NOW)).rejects.toThrow(/READ COMMITTED/);
    for (const t of ['identity.recipient_profile', 'identity.qualification', 'identity.referral_code']) expect(await count(`${t} where party_id = $1`, [party])).toBe(0);
  });

  it('P3 two staff decisions on one pending member: one lands, the other is 409 IDEMPOTENCY_CONFLICT; one decision row, one audit entry', async () => {
    const party = await pendingMember();
    const h = holdAfter("'qualification:'");
    const side = roundNames('t1204', 'first', 'second');
    const out = await race(h, () => qualification(wrap(app, h.hook, side.first)).decide(party, VERIFY, { partyId: uuidv7(), role: 'compliance' }, later(1)), () => qualification(wrap(app, undefined, side.second)).decide(party, VERIFY, { partyId: uuidv7(), role: 'compliance' }, later(2)), 'qualification:', 'advisory', side.first, side.second);
    expect(out[0]).toMatchObject({ status: 'fulfilled', value: { revision: 2 } });
    expect(out[1]).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await count(`identity.qualification_history where party_id = $1 and status <> 'pending'`, [party])).toBe(1);
    expect(await count(`audit.entry where action = 'qualification.decide' and subject = $1`, [party])).toBe(1);
  }, 15_000);

  // T-1237 fixed P3-F1: the decision names the revision it decides, so B (who read revision 1) is refused when the member's re-request is revision 3.
  it('P3-F1 (fixed, T-1237) a decision read at revision 1, racing the member re-requesting after needs_more, answers 409 IDEMPOTENCY_CONFLICT and never lands on the re-request', async () => {
    const party = await pendingMember();
    const side = roundNames('t1204', 'member', 'reviewer');
    const reviewerB = qualification(wrap(app, undefined, side.reviewer));
    expect((await reviewerB.queue(undefined, 100)).items.find((i) => i.partyId === party)).toMatchObject({ revision: 1 }); // B reads the queue: revision 1
    await qualification(wrap(app)).decide(party, NEEDS_MORE, { partyId: uuidv7(), role: 'compliance' }, later(1)); // reviewer A: revision 2
    const h = holdAfter("'qualification:'");
    // The member asks again (revision 3, pending) holding the lock; B's decision, still naming revision 1, waits on it.
    const [member, decision] = await race(h, () => qualification(wrap(app, h.hook, side.member)).request(party, later(2)), () => reviewerB.decide(party, VERIFY, { partyId: uuidv7(), role: 'compliance' }, later(3)), 'qualification:', 'advisory', side.member, side.reviewer);
    expect(member).toMatchObject({ status: 'fulfilled', value: { status: 'pending' } });
    expect(decision).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await count('identity.qualification_history where party_id = $1', [party])).toBe(3); // pending, needs_more, pending: nothing written for B
    expect(await count(`audit.entry where action = 'qualification.decide' and subject = $1`, [party])).toBe(1); // A's only
    expect((await reviewerB.queue(undefined, 100)).items.find((i) => i.partyId === party)).toMatchObject({ revision: 3 }); // still waiting, for a reviewer who reads it
  }, 15_000);

  it('P4 (ACCEPTED) an attribution that starts while a rotation holds the lock and has written its revocation credits the old code once, to the same ambassador; one after the commit credits nothing', async () => {
    const amb = uuidv7();
    const plain = new ReferralService({ db: wrap(app), identity: active, flags });
    const old = await plain.getOrCreate(amb, later(-2 * ROTATION_WINDOW_MS));
    const during = uuidv7();
    const after = uuidv7();
    const rotating = new ReferralService({
      db: wrap(app, async (sql, tx) => {
        if (!sql.includes('insert into identity.referral_code_state')) return;
        const attribution = plain.attribute(during, old, NOW); // another connection, inside the rotation's window
        await tx.query('select pg_sleep(0.2)');
        await attribution;
      }),
      identity: active,
      flags,
    });
    const fresh = await rotating.rotate(amb, NOW);
    await plain.attribute(after, old, later(1));
    expect(fresh).not.toBe(old);
    const x = await admin.query<{ referred_party_id: string; ambassador_party_id: string }>('select referred_party_id, ambassador_party_id from identity.referral_attribution where referred_party_id = any($1::uuid[])', [[during, after]]);
    expect(x.rows).toEqual([{ referred_party_id: during, ambassador_party_id: amb }]);
    expect((await plain.mine(amb)).signUps).toBe(1);
  });

  describe('P5 passkey sign-up with a referral code (PostgresIdentityRepository)', () => {
    let repo: PostgresIdentityRepository;
    let referral: ReferralService;
    let otp: OtpService;
    let tokens: TokenService;
    const clock = fixedClock();
    const port = new AuthSimulator(clock);
    const service = (r: PostgresIdentityRepository) => new PasskeyService(port, r, tokens, clock, otp, referral);
    const session = async (p: string, purpose: 'register' | 'recovery' = 'register'): Promise<string> => {
      const { otpId } = await otp.start({ phone: p, locale: 'en' });
      return (await otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUp = async (svc: PasskeyService, otpSessionToken: string, code: string) => {
      const step1 = await svc.register({ otpSessionToken, deviceId: 'phone-1', deviceName: 'Noa phone' });
      const response = await new SimPasskeyDevice().register(step1.options!);
      return svc.register({ otpSessionToken, deviceId: 'phone-1', deviceName: 'Noa phone', response, referralCode: code });
    };
    const ambassador = async (): Promise<{ amb: string; code: string }> => {
      const amb = uuidv7();
      await repo.createUser({ partyId: amb, phone: phone(), status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
      return { amb, code: await referral.getOrCreate(amb, NOW) };
    };
    const attributions = (amb: string): Promise<number> => count('identity.referral_attribution where ambassador_party_id = $1', [amb]);

    beforeAll(async () => {
      const db = wrap(app);
      repo = new PostgresIdentityRepository(db, pii);
      referral = new ReferralService({ db, identity: repo, flags });
      otp = new OtpService(port, repo, clock);
      tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    });

    // T-1238 fixed P5-F1: the measured probe and its expected-fail are now one test, with the retry on the SAME OTP session. What the
    // failure left behind is recorded before the retry (the retry itself makes the attribution).
    it('P5-F1 (fixed, T-1238) a failure in addPasskey leaves no account, no attribution and an unspent OTP session, so the member signs up again on it', async () => {
      const { amb, code } = await ambassador();
      const p = phone();
      const token = await session(p);
      const flaky = Object.assign(Object.create(repo) as PostgresIdentityRepository, { addPasskey: async () => Promise.reject(new Error('injected')) });
      await expect(signUp(service(flaky), token, code)).rejects.toThrow('injected');
      const stranded = await repo.findUserByPhone(p);
      const left = { user: stranded?.status, attributions: await attributions(amb), passkeys: stranded ? (await repo.listPasskeys(stranded.partyId)).length : 0 };
      const retry = await signUp(service(repo), token, code).then(
        () => 'fulfilled',
        (e: unknown) => String((e as { code?: unknown }).code),
      );
      expect({ ...left, retry }).toEqual({ user: undefined, attributions: 0, passkeys: 0, retry: 'fulfilled' });
      const member = await repo.findUserByPhone(p);
      expect({ attributions: await attributions(amb), passkeys: (await repo.listPasskeys(member!.partyId)).length, devices: (await repo.listDevices(member!.partyId)).length }).toEqual({ attributions: 1, passkeys: 1, devices: 1 });
    });

    it('P5 a member stranded without a passkey recovers by OTP recovery alone, no staff, under the 24-hour hold', async () => {
      const p = phone();
      const party = uuidv7();
      await repo.createUser({ partyId: party, phone: p, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
      const passkeys = service(repo);
      const recovery = new RecoveryService(repo, otp, passkeys, tokens, { send: async () => ({}) } as unknown as NotifyPort, clock);
      const token = await session(p, 'recovery');
      const step1 = await recovery.recover({ otpSessionToken: token, deviceId: 'phone-2', deviceName: 'Noa phone' });
      const step2 = await recovery.recover({ otpSessionToken: token, deviceId: 'phone-2', deviceName: 'Noa phone', response: await new SimPasskeyDevice().register(step1.options!) });
      expect(step2.tokens).toBeDefined();
      expect((await repo.listPasskeys(party)).length).toBe(1);
      expect((await repo.findUser(party))?.status).toBe('restricted');
    });

    it('P5 two registrations for one phone past the phone check together: the unique phone index settles it, one account, one attribution', async () => {
      const { amb, code } = await ambassador();
      const p = phone();
      let arrived = 0;
      const both = deferred();
      // Both sign-ups pass the phone check before either creates the account; the barrier opens on the second arrival, or after 5 s.
      const opened = setTimeout(both.release, 5_000);
      const racing = Object.assign(Object.create(repo) as PostgresIdentityRepository, {
        findUserByPhone: async (x: string) => {
          const found = await repo.findUserByPhone(x);
          if ((arrived += 1) === 2) both.release();
          await both.p;
          return found;
        },
      });
      const svc = service(racing);
      const [s1, s2] = [await session(p), await session(p)];
      let out: PromiseSettledResult<unknown>[];
      try {
        out = await Promise.allSettled([signUp(svc, s1, code), signUp(svc, s2, code)]);
      } finally {
        clearTimeout(opened);
        both.release();
      }
      expect(arrived).toBe(2);
      expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      // T-1238: the loser meets the unique phone index and answers the pre-check's own 409, body for body (minus the trace id), not a 500.
      const loser = (out.find((o) => o.status === 'rejected') as PromiseRejectedResult).reason;
      const precheck = await signUp(service(repo), await session(p), code).catch((e: unknown) => e);
      const problem = (e: unknown) => {
        const { traceId: _t, ...body } = toProblem(e, 'trace').body!;
        return { status: toProblem(e, 'trace').status, body };
      };
      expect(problem(loser)).toEqual(problem(precheck));
      expect(problem(loser)).toEqual({ status: 409, body: { type: 'https://api.zuz.example/errors/idempotency-conflict', title: 'Idempotency conflict', status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: 'An account with this phone already exists; sign in or recover' } });
      expect(await count('identity.user_account where phone_index = $1', [pii.index(p, 'identity.user_account.phone')])).toBe(1);
      expect(await attributions(amb)).toBe(1);
    });
  });

  it('P6-F1 two issues of one member generation with the lock bypassed: the loser draws once and gets 409 IDEMPOTENCY_CONFLICT, not 8 draws and a plain Error (T-1239)', async () => {
    const party = uuidv7();
    const draws = { a: 0, b: 0 };
    const svc = (k: 'a' | 'b') => new ReferralService({ db: app, identity: active, flags, random: (n) => ((draws[k] += 1), randomBytes(n)) });
    type Issue = (tx: SqlClient, partyId: string, after: number | undefined, now: Date) => Promise<string>;
    const issue = (s: ReferralService): Issue => (s as unknown as { issue: Issue }).issue.bind(s);
    const b = barrier();
    const side = roundNames('t1204', 'a', 'b');
    const [a, loser] = await race(
      b,
      () => app.transaction(async (tx) => (await tagTransaction(tx, side.a), await issue(svc('a'))(tx, party, undefined, NOW).then(async (c) => (await b.hold(), c)))),
      () => app.transaction(async (tx) => (await tagTransaction(tx, side.b), await issue(svc('b'))(tx, party, undefined, NOW))),
      'insert into identity.referral_code ',
      'transactionid',
      side.a,
      side.b,
    );
    expect(a.status).toBe('fulfilled');
    expect(draws.a).toBe(1);
    expect(loser.status).toBe('rejected');
    expect({ draws: draws.b, code: ((loser as PromiseRejectedResult).reason as { code?: unknown }).code }).toEqual({ draws: 1, code: 'IDEMPOTENCY_CONFLICT' });
  }, 15_000);

  it('P6 two first getOrCreate calls through the public path (lock held) end with one code', async () => {
    const party = uuidv7();
    const codes = await Promise.all([0, 1].map(() => new ReferralService({ db: wrap(app), identity: active, flags }).getOrCreate(party, NOW)));
    expect(new Set(codes).size).toBe(1);
    expect(await count('identity.referral_code where party_id = $1', [party])).toBe(1);
  });

  it('P7 (ACCEPTED) two API clocks 90 s apart: the shortest real gap between two allowed rotations is 24 h minus the skew; one clock never allows less than 24 h', async () => {
    const SKEW = 90_000;
    const svc = new ReferralService({ db: wrap(app), identity: active, flags });
    const one = uuidv7();
    await svc.getOrCreate(one, later(-2 * ROTATION_WINDOW_MS));
    await svc.rotate(one, NOW);
    await expect(svc.rotate(one, later(ROTATION_WINDOW_MS - 1))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    // Instance A runs SKEW behind real time and rotates at real NOW; instance B is on time and rotates SKEW short of a real day later.
    const two = uuidv7();
    await svc.getOrCreate(two, later(-2 * ROTATION_WINDOW_MS));
    await svc.rotate(two, later(-SKEW));
    await expect(svc.rotate(two, later(ROTATION_WINDOW_MS - SKEW))).resolves.toMatch(/^[A-Z2-9]{8}$/);
  });

  it('P8 every transaction the probes ran took at most one feature lock, and the audit chain lock only after it', () => {
    const shapes = new Set(txLocks.filter((l) => l.length > 0).map((l) => l.join('>')));
    expect([...shapes].sort()).toEqual(['qualification', 'qualification>audit-chain', 'recipient-profile', 'referral-code']);
  });
});

describe('T-1204 static probes (source, everywhere)', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
    });
  const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
  const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

  it('P8 each advisory lock prefix in apps/api/src belongs to one feature (a new or reused prefix must be added here with its lock order)', () => {
    const byPrefix: Record<string, string[]> = {};
    for (const f of sources(join(ROOT, 'apps/api/src')))
      for (const m of readFileSync(f, 'utf8').matchAll(/hashtextextended\('([a-z-]+):'/g)) (byPrefix[m[1]!] ??= []).push(relative(join(ROOT, 'apps/api/src'), f).replaceAll('\\', '/'));
    for (const k of Object.keys(byPrefix)) byPrefix[k]!.sort();
    expect(byPrefix).toEqual({
      'agent-notice': ['intents/notices.ts'], // one member lock around a claim, never nested (T-1872)
      'allowance-run': ['institutions/allowance/activities.ts'], // nested: always second, after institution-credit (T-1287)
      'card-hold': ['cards/settlement.ts'], // one per hold: first in the posting transaction of its clearing, release or correction, before the balance rows (T-1899)
      'flag-state': ['flags/service.ts'], // one per flag: after the approval request's row, before the audit chain (T-1990)
      'fx-claim': ['fx/service.ts'],
      'fx-fill': ['fx/service.ts'], // one per conversion: first in its transaction, before the transfer's row, the case rows and the audit chain; never with fx-claim (T-1970)
      'funding-link-invite': ['billing/funding-link-invites.ts'], // one per sender, never nested: the only lock a free invite's send takes (T-1368)
      'help-case': ['help/cases.ts'], // one per member, never nested: the only lock its transactions take (T-1857)
      'institution-credit': ['institutions/kyb.ts'], // one per institution, shared by a KYB decision, a credit limit and a run's start: after an approval request's row, before the audit chain (T-1990)
      'institution-staff': ['admin/institutions.ts'], // per assignment key, then per person, before any grant, staff or audit lock (T-1932)
      'invite-phone': ['p2p/recipient-invite.ts'], // nested: always second, after recipient-invite
      'join-requests': ['institutions/join/staff.ts'], // one per institution, a creation's only feature lock: first in its transaction, before the request, member and hourly count rows and the audit chain (T-2075)
      legal: ['legal/service.ts'],
      'legal-propose': ['legal/admin.ts'],
      'member-send-key': ['wallet/per-diem-send-store.ts'], // one per key: before member-send-limit; never with a wallet lock (T-1731)
      'member-send-limit': ['p2p/limits.ts'], // nested: after member-send-key, a wallet lock or a risk level proposal's row, always before the plan's usage row (T-1731, T-1911)
      qualification: ['admin/qualification.ts', 'identity/evidence.ts'], // one member lock shared by request, decide and evidence upload
      'recipient-invite': ['p2p/recipient-invite.ts'],
      'recipient-profile': ['identity/recipient-profile.ts'],
      'referral-code': ['referral/referral.ts'],
      'request-link': ['p2p/request-link.ts'],
      'request-text': ['p2p/request-notices.ts'], // one per requester: first in its transaction, after the request is committed (T-1752)
      'request-text-payer': ['p2p/request-notices.ts'], // one per payer: always second, after request-text; the only two locks of that transaction (T-2130)
      'split-key': ['p2p/requests.ts'], // one per key, never nested: the only lock a split's transaction takes; released before any request-text lock (T-1961)
      'us-fee-payment': ['institutions/us-collections.ts'], // one per provider payment ref: after the fee's row, the only advisory lock its transaction takes (T-2114)
      'webhook-attempt': ['events/store.ts'], // per message and endpoint: a claim takes one for each delivery after its row lock; a replay takes only this one (T-1823)
    });
  });

  it('P9 after the side-by-side merges: one service each in app.ts on the shared db, one flag each, contiguous identity migrations, each operation once', () => {
    const appTs = read('apps/api/src/app.ts');
    for (const s of ['RecipientProfileService', 'QualificationService', 'ReferralService', 'PasskeyService']) expect(occurrences(appTs, `new ${s}(`), s).toBe(1);
    for (const s of ['RecipientProfileService({ db: o.db', 'QualificationService({ db: o.db', 'ReferralService({ db: o.db']) expect(appTs).toContain(s);
    const flagsJson = read('config/flags.json');
    for (const k of ['phase1.recipientProfile', 'phase1.qualification', 'growth.referral']) expect(occurrences(flagsJson, `"key": "${k}"`), k).toBe(1);
    const nums = readdirSync(join(ROOT, 'db/migrations/identity')).filter((n) => n.endsWith('.sql')).map((n) => Number(n.slice(0, 4)));
    expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1));
    expect(readdirSync(join(ROOT, 'db/migrations/identity')).filter((n) => /^00(09|1[0-2])_/.test(n))).toEqual(['0009_recipient_profile.sql', '0010_referral.sql', '0011_qualification.sql', '0012_referral_code_state.sql']);
    const routes = read('apps/api/src/routes.ts');
    const openapi = read('contracts/openapi.yaml');
    for (const op of ['getRecipientProfile', 'updateRecipientProfile', 'getMyReferral', 'createMyReferralCode', 'rotateMyReferralCode', 'listAdminReferrals', 'getMyQualification', 'requestMyQualification', 'listAdminQualifications', 'decideAdminQualification']) {
      expect(occurrences(routes, `operationId: '${op}'`), op).toBe(1);
      expect(openapi.match(new RegExp(`operationId: ${op}\\s*$`, 'gm'))?.length ?? 0, op).toBe(1);
    }
  });
});
