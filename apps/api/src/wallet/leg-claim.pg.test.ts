// T-1905 (REQ-PAY-001, REQ-PAY-005): a bank call made under a leg claim, on real Postgres as `club_app`, through the process's own wiring
// (`createPgDatabase` -> `overridesFromConfig` -> the Crowded per-diem adapter -> the Postgres vendor key ledger) against the fake bank.
// The vendor key ledger uses its own bounded connections, a wait for a connection is a retryable error, the claim transaction may stay idle
// for as long as the bank call takes, and a claim that loses its connection rejects the work; a replay under the same key makes one payment.
// Runs only when TEST_PG_URL (owner: ends backends) and TEST_PG_URL_APP name a migrated Postgres 16; CI's `postgres` job runs it.
import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeCrowded } from '@zuz/adapters';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, InstitutionBankingSimulator, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort, type ProviderRegistry } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { InstitutionUsBanking, US_BANKING_FLAG } from '../institutions/us-banking.ts';
import { createPgDatabase, type PooledPgDatabase, type PgOptions } from '../pg.ts';
import { createRegistry, overridesFromConfig } from '../registry.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { TransferService } from '../transfers/service.ts';
import { MemberAccountService, PER_DIEM_FLAG } from './member-accounts.ts';
import { PerDiemLeg, type LegResult } from './per-diem-leg.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const TOKEN = 'crowded_test_token_not_a_secret';
const AMOUNT = 100n;
const FUNDS = 1_000_000n;
const NOW = new Date();

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('T-1905 a bank call under a leg claim on real Postgres', () => {
  let admin: PooledPgDatabase;
  const fake = new FakeCrowded({ token: TOKEN, now: () => NOW });
  // The fake numbers its ids from 1 in every process and the database keeps the payment refs: each run starts somewhere else (as `freshSimulatorIds`).
  Reflect.set(fake, 'n', randomInt(1_000_000, 900_000_000));
  const chapter = fake.seedChapter();
  const open: PooledPgDatabase[] = [];
  /** Held around the bank's book payment: `before` the bank sees it, or `after` it booked it and before the answer returns. */
  let gate: { at: 'before' | 'after'; entered: () => void; wait: Promise<void>; once: boolean } | undefined;
  let delayMs = 0;
  let bookPosts = 0;
  const bankFetch: typeof globalThis.fetch = async (input, init) => {
    const book = init?.method === 'POST' && /\/payments$/.test(new URL(String(input)).pathname);
    const held = book ? gate : undefined;
    if (held?.once) gate = undefined;
    if (book) bookPosts += 1;
    if (book && delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (held?.at === 'before') {
      held.entered();
      await held.wait;
    }
    const res = await fake.fetch(input, init);
    if (held?.at === 'after') {
      held.entered();
      await held.wait;
    }
    return res;
  };

  /** One "process": its own pools and its own adapter. `session` sets session defaults on every connection. */
  function processOf(opts: PgOptions = {}, session: Record<string, string> = {}) {
    const u = new URL(appUrl!);
    const name = `t1905-${uuidv7()}`;
    u.searchParams.set('application_name', name);
    const settings = Object.entries(session).map(([k, v]) => `-c ${k}=${v}`);
    if (settings.length) u.searchParams.set('options', settings.join(' '));
    const db = createPgDatabase(u.toString(), opts);
    open.push(db);
    const config = { PROVIDER_INSTITUTION_BANKING: 'sim', PROVIDER_MEMBER_ACCOUNT: 'crowded', CROWDED_BASE_URL: 'https://sandbox.fake.invalid/api/v1', CROWDED_API_TOKEN: new Secret(TOKEN), CROWDED_MEMBER_HMAC_KEY: new Secret(hmac) } as const;
    const { registry } = createRegistry('sandbox', fixedClock(NOW.toISOString()) as AdvanceableClock, overridesFromConfig(config, db, undefined, bankFetch));
    return { db, name, port: registry.resolve<MemberAccountPort>('member-account', 'US') };
  }
  const hmac = randomBytes(32).toString('hex');

  let phones = 0;
  async function account(port: MemberAccountPort): Promise<string> {
    phones += 1;
    const opened = await port.openAccount({ subjectId: uuidv7(), homeRef: `h:${chapter}`, owner: { firstName: 'Noa', lastName: 'Example', email: `t1905-${phones}@example.test`, mobile: `+1415556${String(1000 + phones)}` } }, `open-${uuidv7()}`);
    if (!('accountRef' in opened) || !opened.accountRef) throw new Error('not opened');
    return opened.accountRef;
  }

  function leg(p: { db: PooledPgDatabase; port: MemberAccountPort }, key: string, toRef: string): Promise<LegResult> {
    return new PerDiemLeg({
      db: p.db,
      transfers: new TransferService(p.db),
      provider: 'crowded',
      port: async () => p.port,
      key,
      kind: 'allowance',
      memo: key.slice(-60),
      note: 't1905',
      amount: money(AMOUNT, 'USD'),
      toPartyId: PARTY,
      refs: async () => ({ fromRef: `h:${chapter}`, toRef }),
      stuck: async () => undefined,
      now: NOW,
    }).run();
  }
  const PARTY = uuidv7();
  const newKey = () => `t1905:${uuidv7()}`;
  /** What left the chapter's checking account since `before`, in payments of `AMOUNT`. */
  const paid = (before: bigint) => (before - fake.checkingBalance(chapter)) / AMOUNT;
  const stateOf = async (key: string) => (await admin.query<{ state: string }>('select state::text as state from ops.transfer where idempotency_key = $1', [key])).rows[0]?.state;
  /** Ends the backend holding the claim of the named process, as a restart or a failover would. */
  const endClaim = async (name: string) => {
    const r = await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1 and state = 'idle in transaction'`, [name]);
    expect(r.rowCount).toBe(1);
    await new Promise((res) => setTimeout(res, 100));
  };
  const hold = (at: 'before' | 'after') => {
    const entered = deferred();
    const go = deferred();
    gate = { at, entered: entered.release, wait: go.p, once: true };
    return { entered: entered.p, release: go.release };
  };

  beforeAll(() => {
    admin = createPgDatabase(url!, { max: 2 });
    fake.setChecking(chapter, FUNDS);
  });
  afterAll(async () => {
    await Promise.all(open.map((d) => d.close()));
    await admin.close();
  });

  it('finishes many more concurrent legs than the pool has connections, one payment each', async () => {
    const p = processOf({ max: 3 });
    const toRef = await account(p.port);
    const before = fake.checkingBalance(chapter);
    const out = await Promise.all(Array.from({ length: 24 }, () => leg(p, newKey(), toRef)));
    expect(out.map((o) => o.state)).toEqual(Array.from({ length: 24 }, () => 'settled'));
    expect(paid(before)).toBe(24n);
  }, 60_000);

  it("answers a retryable PROVIDER_UNAVAILABLE, not a hang, when the key ledger has no free connection (the adapter's ledger guard); the replay pays once", async () => {
    const p = processOf({ vendorKeyMax: 1, vendorKeyConnectTimeoutMs: 300 });
    const toRef = await account(p.port);
    const before = fake.checkingBalance(chapter);
    const key = newKey();
    const busy = p.db.vendorKeys.query('select pg_sleep(2)');
    await expect(leg(p, key, toRef)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(paid(before)).toBe(0n);
    await busy;
    await expect(leg(p, key, toRef)).resolves.toMatchObject({ state: 'settled' });
    expect(paid(before)).toBe(1n);
  }, 30_000);

  it('answers a retryable database error when no connection is free for the claim', async () => {
    const p = processOf({ max: 1, connectTimeoutMs: 300 });
    const toRef = await account(p.port);
    const before = fake.checkingBalance(chapter);
    const free = deferred();
    const busy = p.db.transaction(() => free.p);
    try {
      await expect(leg(p, newKey(), toRef)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    } finally {
      free.release();
      await busy;
    }
    expect(paid(before)).toBe(0n);
  }, 30_000);

  it('lets a bank call outlast the idle limit of the session', async () => {
    const p = processOf({}, { idle_in_transaction_session_timeout: '300' });
    const toRef = await account(p.port);
    const before = fake.checkingBalance(chapter);
    delayMs = 900;
    try {
      await expect(leg(p, newKey(), toRef)).resolves.toMatchObject({ state: 'settled' });
    } finally {
      delayMs = 0;
    }
    expect(paid(before)).toBe(1n);
    // The longer limit ended with the claim: the pooled connections keep the session's own.
    const after = await Promise.all(Array.from({ length: 4 }, () => p.db.query<{ v: string }>(`select current_setting('idle_in_transaction_session_timeout') as v`)));
    expect(after.map((r) => r.rows[0]!.v)).toEqual(['300ms', '300ms', '300ms', '300ms']);
  }, 30_000);

  for (const at of ['before', 'after'] as const) {
    it(`survives a claim connection ended ${at} the bank books the payment, and the replay pays once in total`, async () => {
      const p = processOf();
      const toRef = await account(p.port);
      const before = fake.checkingBalance(chapter);
      const key = newKey();
      const held = hold(at);
      const first = leg(p, key, toRef).then(
        (r) => r,
        (e: unknown) => e,
      );
      await held.entered;
      await endClaim(p.name);
      held.release();
      expect(await first).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(await stateOf(key)).toBe('submitted');
      // The replay reads the payment back under its key and takes its ref; the next run reads that ref's status.
      await expect(leg(p, key, toRef)).resolves.toMatchObject({ state: 'pending' });
      await expect(leg(p, key, toRef)).resolves.toMatchObject({ state: 'settled' });
      expect(await stateOf(key)).toBe('settled');
      expect(paid(before)).toBe(1n);
    }, 30_000);
  }

  it('makes one payment when another process replays while the first bank call is still out after its claim was lost', async () => {
    const one = processOf();
    const two = processOf();
    const toRef = await account(one.port);
    const before = fake.checkingBalance(chapter);
    const posts = bookPosts;
    const key = newKey();
    const held = hold('before');
    const first = leg(one, key, toRef).then(
      (r) => r,
      (e: unknown) => e,
    );
    await held.entered;
    await endClaim(one.name);
    // The lock is free: the second process asks the bank under the same key, and the bank books it once.
    await expect(leg(two, key, toRef)).resolves.toMatchObject({ state: 'settled' });
    held.release();
    expect(await first).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    expect(bookPosts - posts).toBe(2);
    expect(paid(before)).toBe(1n);
    await expect(leg(one, key, toRef)).resolves.toMatchObject({ state: 'settled' });
    expect(paid(before)).toBe(1n);
  }, 30_000);

  it('answers a retryable database error to a second run of the same leg that waits past the statement timeout', async () => {
    const one = processOf();
    const two = processOf({ statementTimeoutMs: 300 });
    const toRef = await account(one.port);
    const before = fake.checkingBalance(chapter);
    const key = newKey();
    const held = hold('before');
    const first = leg(one, key, toRef);
    await held.entered;
    try {
      await expect(leg(two, key, toRef)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    } finally {
      held.release();
    }
    await expect(first).resolves.toMatchObject({ state: 'settled' });
    expect(paid(before)).toBe(1n);
  }, 30_000);

  // The other transactions that wait on the bank: opening a per-diem account and linking an institution's US banking.
  const slow = <T,>(value: Promise<T>): Promise<T> => new Promise<void>((r) => setTimeout(r, 900)).then(() => value);
  const institution = async (): Promise<string> => {
    const id = uuidv7();
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [id]);
    return id;
  };

  it('lets an account opening wait on the bank past the idle limit of the session', async () => {
    const p = processOf({}, { idle_in_transaction_session_timeout: '300' });
    class SlowBank extends MemberAccountSimulator {
      override openAccount(...args: Parameters<MemberAccountSimulator['openAccount']>) {
        return slow(super.openAccount(...args));
      }
    }
    const bank = new SlowBank(fixedClock(NOW.toISOString()));
    freshSimulatorIds([bank]);
    const enrolmentId = uuidv7();
    await admin.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, await institution(), uuidv7()]);
    const service = new MemberAccountService({
      db: p.db,
      flags: new StaticFlags(undefined, { [PER_DIEM_FLAG]: true }),
      port: bank,
      provider: 'simulator',
      homeOf: async () => `h:${chapter}`,
      owners: { read: async () => ({ owner: { firstName: 'Noa', lastName: 'Example', email: 'slow@example.test', mobile: '+14155560001' } }) },
      eligible: async () => true,
    });
    await expect(service.open({ enrolmentId }, NOW)).resolves.toMatchObject({ created: true, status: 'open' });
  }, 30_000);

  it('lets a US banking link wait on the bank past the idle limit of the session', async () => {
    const p = processOf({}, { idle_in_transaction_session_timeout: '300' });
    class SlowBank extends InstitutionBankingSimulator {
      override createEntity(...args: Parameters<InstitutionBankingSimulator['createEntity']>) {
        return slow(super.createEntity(...args));
      }
    }
    const port = new SlowBank(fixedClock(NOW.toISOString()) as AdvanceableClock);
    freshSimulatorIds([port]);
    const registry = { resolve: () => port, bindingFor: () => ({ provider: 'simulator' }) } as unknown as ProviderRegistry;
    const service = new InstitutionUsBanking({ db: p.db, flags: new StaticFlags(undefined, { [US_BANKING_FLAG]: true }), audit: new AuditService(p.db), kyb: undefined as never, registry, platformEntityRef: () => undefined });
    const body = { holder: 'institution', usEntity: { legalName: 'Example Friends', ein: '12-3456789' } };
    await expect(service.link(await institution(), uuidv7(), body, `link-${uuidv7()}`, '203.0.113.7', NOW)).resolves.toMatchObject({ holder: 'institution' });
  }, 30_000);

  /** A bank answer held until `release`, so the claim can be ended while the call is out. */
  const parked = () => {
    const entered = deferred();
    const go = deferred();
    const park = <T,>(value: Promise<T>): Promise<T> => {
      entered.release();
      return go.p.then(() => value);
    };
    return { park, entered: entered.p, release: go.release };
  };

  it('rejects an account opening that loses its connection while the bank call is out, and the replay opens it', async () => {
    const p = processOf();
    const held = parked();
    let lose = true;
    class ParkedBank extends MemberAccountSimulator {
      override openAccount(...args: Parameters<MemberAccountSimulator['openAccount']>) {
        const out = super.openAccount(...args);
        if (!lose) return out;
        lose = false;
        return held.park(out);
      }
    }
    const bank = new ParkedBank(fixedClock(NOW.toISOString()));
    freshSimulatorIds([bank]);
    const enrolmentId = uuidv7();
    await admin.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, await institution(), uuidv7()]);
    const service = new MemberAccountService({
      db: p.db,
      flags: new StaticFlags(undefined, { [PER_DIEM_FLAG]: true }),
      port: bank,
      provider: 'simulator',
      homeOf: async () => `h:${chapter}`,
      owners: { read: async () => ({ owner: { firstName: 'Noa', lastName: 'Example', email: 'lost@example.test', mobile: '+14155560002' } }) },
      eligible: async () => true,
    });
    const first = service.open({ enrolmentId }, NOW).then(
      (r) => r,
      (e: unknown) => e,
    );
    await held.entered;
    await endClaim(p.name);
    held.release();
    expect(await first).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    await expect(service.open({ enrolmentId }, NOW)).resolves.toMatchObject({ created: true, status: 'open' });
  }, 30_000);

  it('rejects a US banking link that loses its connection while the bank call is out, and the replay links it', async () => {
    const p = processOf();
    const held = parked();
    let lose = true;
    class ParkedBank extends InstitutionBankingSimulator {
      override createEntity(...args: Parameters<InstitutionBankingSimulator['createEntity']>) {
        const out = super.createEntity(...args);
        if (!lose) return out;
        lose = false;
        return held.park(out);
      }
    }
    const port = new ParkedBank(fixedClock(NOW.toISOString()) as AdvanceableClock);
    freshSimulatorIds([port]);
    const registry = { resolve: () => port, bindingFor: () => ({ provider: 'simulator' }) } as unknown as ProviderRegistry;
    const service = new InstitutionUsBanking({ db: p.db, flags: new StaticFlags(undefined, { [US_BANKING_FLAG]: true }), audit: new AuditService(p.db), kyb: undefined as never, registry, platformEntityRef: () => undefined });
    const body = { holder: 'institution', usEntity: { legalName: 'Example Friends', ein: '12-3456789' } };
    const id = await institution();
    const key = `link-${uuidv7()}`;
    const first = service.link(id, uuidv7(), body, key, '203.0.113.7', NOW).then(
      (r) => r,
      (e: unknown) => e,
    );
    await held.entered;
    await endClaim(p.name);
    held.release();
    expect(await first).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    await expect(service.link(id, uuidv7(), body, key, '203.0.113.7', NOW)).resolves.toMatchObject({ holder: 'institution' });
  }, 30_000);
});
