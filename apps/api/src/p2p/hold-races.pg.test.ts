// T-1994 on real Postgres (REQ-PAY-003, REQ-LED-001): a cancel and a release of one held send, on two connections, end it once. PGlite is
// one connection and cannot overlap them. One side is parked either before the first statement of its journal's transaction, while the other
// runs to its end, or right after it locked the transfer's row, until the other is seen waiting for it (bounded, never slept for).
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the app under test) both name a
// migrated Postgres 16. Every party and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7, type Currency } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type NotifySimulator } from '@zuz/ports';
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
import { HOLD_MS, holdKey, releaseKey } from './holds.ts';
import { RECEIVED_TEMPLATE, runSend } from './send.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-10T09:00:00Z');
const LATER = new Date(NOW.getTime() + HOLD_MS);
/** Above the waits of a test and its seeding. */
const TEST_MS = 40_000;
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** Parks the first statement that `at` matches, before it is sent or after it answered, until `release`. */
function park(when: 'before' | 'after', at: (sql: string) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let held = false;
  const stop = async (now: 'before' | 'after', sql: string): Promise<void> => {
    if (held || now !== when || !at(sql)) return;
    held = true;
    enter();
    await gate;
  };
  return { entered, release, stop };
}
/** The pool, with each transaction carrying the side's name and stopping where `stop` says. */
const side = (base: Database, name: string, stop?: (now: 'before' | 'after', sql: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          await stop?.('before', t);
          const r = await raw.query<R>(t, p);
          await stop?.('after', t);
          return r;
        },
      });
    }),
});

run('a cancel and a release of one held send on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let appOn: (db: Database) => App;
  let sim: NotifySimulator;
  let rateId: string;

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
  const available = async (partyId: string, currency: Currency) => {
    const p = (await seed.services.accounts.purses(partyId)).find((x) => x.currency === currency)!;
    return { available: p.available.minor, holds: p.holds.minor };
  };

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 8, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.simulators.notify as NotifySimulator;
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true }) };
    seed = createApp({ ...common, db: owner });
    appOn = (db) => createApp({ ...common, db });
    // The rate the converted sends were priced at: a past one of this run, so the pair's rate in force is left as the other suites have it.
    rateId = uuidv7();
    await owner.query(`insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, proposed_by) values ($1, 'USD/ILS', $2, 3700000, 'port', 'superseded', 'worker')`, [rateId, 1_000_000 + Math.floor(Math.random() * 1e9)]);
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const KINDS = {
    'same-currency': { sent: money(60_000n, 'ILS'), received: money(60_000n, 'ILS') },
    converted: { sent: money(20_000n, 'USD'), received: money(73_445n, 'ILS') },
  } as const;
  type Kind = keyof typeof KINDS;

  /** A held send of the sender's whole wallet, whose two hours have passed. */
  async function held(kind: Kind) {
    const { sent, received } = KINDS[kind];
    const [a, b] = [await member(), await member()];
    const s = seed.services;
    const wallet = await s.accounts.memberAccount(a, 'wallet', sent.currency);
    const partner = await s.accounts.systemAccount('partner_settlement', sent.currency);
    await s.ledger.post({ idempotencyKey: `load:${a}`, kind: 'load', postings: [{ accountId: partner, currency: sent.currency, amountMinor: sent.minor }, { accountId: wallet, currency: sent.currency, amountMinor: -sent.minor }] });
    const key = `t1994-${rnd()}`;
    const t = await s.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: b, amount: sent, ...(kind === 'converted' ? { conversion: { received, rateId, rateVersion: 1, rateScaled: 3_700_000n, markupBps: 75n } } : {}) }, NOW);
    const input = { fromPartyId: a, toPartyId: b, amount: sent };
    expect((await runSend(s.p2p, input, key, NOW)).transfer.state).toBe('pending_hold');
    const cancel = (db: Database): Promise<unknown> => appOn(db).services.p2p.cancel(a, t.id, LATER);
    const release = (db: Database): Promise<unknown> => runSend(appOn(db).services.p2p, input, key, LATER);
    return { id: t.id, a, b, key, cancel, release };
  }
  type Held = Awaited<ReturnType<typeof held>>;

  /** One of the two journals, nothing left reserved, the wallets moved once or not at all, the state and its journals agreeing. */
  async function expectOneEnd(kind: Kind, h: Held, end: 'released' | 'cancelled', told: number): Promise<void> {
    const { sent, received } = KINDS[kind];
    const ids = new Map((await owner.query<{ k: string; id: string }>('select idempotency_key as k, id from ledger.journal where transfer_id = $1', [h.id])).rows.map((r) => [r.k, r.id]));
    const last = end === 'released' ? releaseKey(h.key) : `${holdKey(h.key)}:reversal`;
    expect([...ids.keys()].sort()).toEqual([holdKey(h.key), last].sort());
    expect(await available(h.a, sent.currency)).toEqual({ available: end === 'released' ? 0n : sent.minor, holds: 0n });
    expect(await available(h.b, received.currency)).toEqual({ available: end === 'released' ? received.minor : 0n, holds: 0n });
    expect(await seed.services.transfers.get(h.id)).toMatchObject(end === 'released' ? { state: 'settled', journalId: ids.get(last) } : { state: 'cancelled', journalId: ids.get(holdKey(h.key)), reversalJournalId: ids.get(last) });
    expect((await owner.query('select p.currency from ledger.posting p join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by p.currency having sum(p.amount_minor) <> 0', [h.id])).rows).toEqual([]);
    expect(told).toBe(end === 'released' ? 1 : 0);
  }
  function texts(h: Held) {
    const spy = vi.spyOn(sim, 'send');
    return () => { const n = spy.mock.calls.filter(([m]) => m.template === RECEIVED_TEMPLATE && m.data['transferId'] === h.id).length; spy.mockRestore(); return n; };
  }
  const REFUSED = { status: 'rejected', reason: { code: 'IDEMPOTENCY_CONFLICT' } };
  const SIDES = [
    ['cancel', 'release'],
    ['release', 'cancel'],
  ] as const;
  const endOf = (who: 'cancel' | 'release') => (who === 'cancel' ? 'cancelled' : 'released');

  describe.each(['same-currency', 'converted'] as const)('a %s send', (kind) => {
    it.each(SIDES)('a %s stopped just before its journal while the %s runs to its end is refused', async (parked, other) => {
      const h = await held(kind);
      const told = texts(h);
      const names = roundNames('t1994', 'parked', 'other');
      const p = park('before', (sql) => sql.includes('ledger.journal'));
      const late = h[parked](side(appDb, names.parked, p.stop));
      late.catch(() => undefined);
      let done: PromiseSettledResult<unknown>;
      try {
        await Promise.race([p.entered, late]);
        [done] = (await Promise.allSettled([h[other](side(appDb, names.other))])) as [PromiseSettledResult<unknown>];
      } finally {
        p.release();
      }
      const [refused] = await Promise.allSettled([late]);
      expect(done.status).toBe('fulfilled');
      expect(refused).toMatchObject(REFUSED);
      await expectOneEnd(kind, h, endOf(other), told());
    });

    it.each(SIDES)('a %s holding the row makes the %s wait, and that one is refused', async (first, second) => {
      const h = await held(kind);
      const told = texts(h);
      const names = roundNames('t1994', 'first', 'second');
      const p = park('after', (sql) => /from ops\.transfer where id = \$1 for update/.test(sql));
      const one = h[first](side(appDb, names.first, p.stop));
      one.catch(() => undefined);
      let two: Promise<unknown> | undefined;
      try {
        await Promise.race([p.entered, one]);
        two = h[second](side(appDb, names.second));
        two.catch(() => undefined);
        await waitForLockWait(owner, { like: '%ops.transfer%for update%', waiter: names.second, holder: names.first });
      } finally {
        p.release();
        await Promise.allSettled([one, two]);
      }
      const [won, lost] = await Promise.allSettled([one, two]);
      expect(won!.status).toBe('fulfilled');
      expect(lost).toMatchObject(REFUSED);
      await expectOneEnd(kind, h, endOf(first), told());
    });

    it('a cancel and two releases at once, none of them parked, end it once', async () => {
      for (let i = 0; i < 4; i += 1) {
        const h = await held(kind);
        const told = texts(h);
        const [c] = await Promise.allSettled([h.cancel(appDb), h.release(appDb), h.release(appDb)]);
        if (c!.status === 'rejected') expect(c).toMatchObject(REFUSED);
        await expectOneEnd(kind, h, c!.status === 'fulfilled' ? 'cancelled' : 'released', told());
      }
    });
  });
});
