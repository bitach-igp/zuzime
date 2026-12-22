// T-1906 (TST-PAY-005, TST-PO-002; REQ-PAY-005, REQ-PO-002) on real Postgres, on two connections as `club_app`: under one Idempotency-Key only the member who
// made the operation is answered with it; another member gets 409 and stores nothing beside it. CI's `postgres` job sets both URLs and fails on a skip. Every member and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, toWire } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-22T09:00:00Z');
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** Holds a side's transaction after the first statement that contains `marker`, until `release`. */
const holdAfter = (marker: string) => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const hook = async (sql: string): Promise<void> => {
    if (held || !sql.includes(marker)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, hook };
};
/** The pool, with each transaction tagged by the side's name, a barrier after each statement of the holding side, or one before a statement. */
const side = (base: Database, name: string, hook?: (sql: string) => Promise<void>, before?: (sql: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          if (before) await before(t);
          const r = await raw.query<R>(t, p);
          if (hook) await hook(t);
          return r;
        },
      });
    }),
});

run('one Idempotency-Key, two members, on real Postgres (two connections as club_app)', () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let appOn: (db: Database) => App;

  async function member(): Promise<string> {
    const s = seed.services;
    const started = await s.otp.start({ phone: phone(), locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const deviceId = `d-${rnd()}`;
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa', response: await device.register(r1.options!) });
    const principal = await s.tokens.verifyAccess(r2.tokens!.accessToken);
    const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
    return principal.partyId;
  }
  async function funded(currency: 'ILS' | 'USD'): Promise<string> {
    const partyId = await member();
    const wallet = await seed.services.accounts.memberAccount(partyId, 'wallet', currency);
    const partner = await seed.services.accounts.systemAccount('partner_settlement', currency);
    await seed.services.ledger.post({ idempotencyKey: `load:${partyId}:${currency}`, kind: 'load', postings: [{ accountId: partner, currency, amountMinor: 500_000n }, { accountId: wallet, currency, amountMinor: -500_000n }] });
    return partyId;
  }

  /**
   * `first` runs until it has inserted its transfer and stays in that transaction; `second` must then be seen waiting on a lock of `first`'s
   * backend, in a statement naming `statement`, before `first` goes on. Both outcomes are returned settled.
   */
  async function race<A, B>(statement: string, event: string, first: (db: Database) => Promise<A>, second: (db: Database) => Promise<B>): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const names = roundNames('t1906', 'first', 'second');
    const h = holdAfter('insert into ops.transfer (');
    const a = first(side(appDb, names.first, h.hook));
    a.catch(() => undefined);
    let b: Promise<B> | undefined;
    try {
      await Promise.race([h.entered, a]);
      b = second(side(appDb, names.second));
      b.catch(() => undefined);
      await waitForLockWait(owner, { like: `%${statement}%`, waiter: names.second, holder: names.first, event });
    } finally {
      h.release();
      await Promise.allSettled([a, b]);
    }
    return (await Promise.allSettled([a, b!])) as [PromiseSettledResult<A>, PromiseSettledResult<B>];
  }

  const TAKEN = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another operation' };
  const rows = <T,>(sql: string, params: unknown[]) => owner.query<T>(sql, params).then((r) => r.rows);

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 16, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true, 'payouts.nium': true, 'phase1.recipientContext': true }) };
    seed = createApp({ ...common, db: owner });
    appOn = (db) => createApp({ ...common, db });
  }, 90_000);
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  it('two sends: only the first member is answered, and its transfer carries its own context only', async () => {
    const [a, b, c] = [await funded('USD'), await funded('USD'), await member()];
    const key = `replay-s-${rnd()}`;
    const send = (db: Database, from: string, category: string) => appOn(db).services.p2p.send(from, { toPartyId: c, amount: toWire(money(1_000n, 'USD')), recipientContext: { category } }, key, NOW);
    const [first, second] = await race('member-send-key', 'advisory', (db) => send(db, a, 'rabbi'), (db) => send(db, b, 'yeshiva_student'));
    expect(first).toMatchObject({ status: 'fulfilled', value: { state: 'settled' } });
    expect(second).toMatchObject({ status: 'rejected', reason: TAKEN });
    expect(await rows('select t.from_party_id, c.category from ops.transfer t left join ops.transfer_recipient_context c on c.transfer_id = t.id where t.idempotency_key = $1', [key])).toEqual([{ from_party_id: a, category: 'rabbi' }]);
    expect(await rows('select count(*)::int as n from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1', [key])).toEqual([{ n: 1 }]);
  }, 60_000);

  it('two payouts: only the first member is answered, and the payee recorded is that member\'s', async () => {
    const [a, b] = [await funded('ILS'), await funded('ILS')];
    const key = `replay-p-${rnd()}`;
    const payout = (db: Database, from: string) => appOn(db).services.payouts.request(from, { payee: { iban: 'IL620108000000099999999', name: 'Yeshivat Example' }, amount: toWire(money(1_000n, 'ILS')), reference: 'tuition' }, key, NOW);
    const [first, second] = await race('insert into ops.transfer (', 'transactionid', (db) => payout(db, a), (db) => payout(db, b));
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: TAKEN });
    expect(await rows(
      `select t.from_party_id, p.party_id as payee_of from ops.transfer t
         join ops.workflow_marker m on m.kind = 'payout_payee' and m.subject_id = t.id and m.seq = 0
         join ops.payee p on p.id::text = m.value
        where t.idempotency_key = $1`,
      [key],
    )).toEqual([{ from_party_id: a, payee_of: a }]);
  }, 60_000);
});
