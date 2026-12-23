// T-1907 (TST-PO-002, REQ-PO-002) on real Postgres, on separate connections as `club_app`: when two runs send one payout at the same time,
// a payee refusal returns the money only if no other call of the rail was or can be made. CI's `postgres` job sets both URLs and fails on a
// skip. Every member and key is random per run.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, toWire } from '@zuz/domain';
import { PayoutError, SIM_OTP_CODE, SimPasskeyDevice, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { settleKey } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-12-22T09:00:00Z');
const rnd = () => randomBytes(6).toString('hex');
const phone = () => `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

/** A barrier: `arrive` waits until `open` is called. */
const gate = () => {
  let open!: () => void;
  const closed = new Promise<void>((r) => (open = r));
  return { open, wait: () => closed };
};
const until = async (test: () => boolean) => {
  for (let i = 0; i < 2_000 && !test(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(test()).toBe(true);
};

run('two runs of one payout, on real Postgres', () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let seed: App;
  let app: App;
  let host: SimulatorHost;
  const sim = () => host.simulators.payout as PayoutSimulator;

  async function funded(): Promise<string> {
    const s = seed.services;
    const started = await s.otp.start({ phone: phone(), locale: 'he' });
    const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const deviceId = `d-${rnd()}`;
    const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' });
    const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa', response: await device.register(r1.options!) });
    const { partyId } = await s.tokens.verifyAccess(r2.tokens!.accessToken);
    const session = await s.kyc.start(partyId, 'T1', `kyc-${partyId}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
    const wallet = await s.accounts.memberAccount(partyId, 'wallet', 'ILS');
    const partner = await s.accounts.systemAccount('partner_settlement', 'ILS');
    await s.ledger.post({ idempotencyKey: `load:${partyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: 500_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -500_000n }] });
    return partyId;
  }
  const rows = <T,>(sql: string, params: unknown[]) => owner.query<T>(sql, params).then((r) => r.rows);
  const ask = (party: string, key: string) => app.services.payouts.request(party, { payee: { iban: 'IL620108000000099999999', name: 'Yeshivat Example' }, amount: toWire(money(1_000n, 'ILS')), reference: 'tuition' }, key, NOW);
  const refusal = () => new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
  const outcome = async (key: string) => ({
    transfer: await rows<{ state: string }>('select state from ops.transfer where idempotency_key = $1', [key]),
    reversals: await rows('select 1 as x from ledger.journal where idempotency_key = $1', [`${settleKey(key)}:reversal`]),
    held: await rows(`select 1 as x from ops.workflow_marker m join ops.transfer t on t.id = m.subject_id where m.kind = 'payout_unconfirmed' and t.idempotency_key = $1`, [key]),
  });
  /** A payout made and approved by a run that stopped before its journal: the next runs are both first attempts. */
  async function unsent(party: string, key: string): Promise<void> {
    const stop = vi.spyOn(app.services.ledger, 'postNoOverdraft').mockRejectedValueOnce(new Error('stopped'));
    await expect(ask(party, key)).rejects.toThrow('stopped');
    stop.mockRestore();
  }
  /** Both runs reach the journal post before either makes it, so each has seen a payout never yet sent. */
  function together() {
    const real = app.services.ledger.postNoOverdraft.bind(app.services.ledger);
    const both = gate();
    let arrived = 0;
    vi.spyOn(app.services.ledger, 'postNoOverdraft').mockImplementation(async (input, guard) => {
      if (!input.idempotencyKey.endsWith(':settle')) return real(input, guard);
      const mine = ++arrived;
      if (mine === 2) both.open();
      await both.wait();
      return real(input, guard);
    });
  }

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 16, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    const common = { identity: new InMemoryIdentityRepository(), registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true }) };
    seed = createApp({ ...common, db: owner });
    app = createApp({ ...common, db: appDb });
  }, 90_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await owner.close();
    await appDb.close();
  });

  it('both calls are with the rail when one is refused: nothing is returned and the payout is held', async () => {
    const party = await funded();
    const key = `attempt-b-${rnd()}`;
    await unsent(party, key);
    together();
    const calls: ((e: Error) => void)[] = [];
    vi.spyOn(sim(), 'createPayout').mockImplementation(() => new Promise((_, reject) => calls.push(reject)));
    const runs = [ask(party, key), ask(party, key)].map((p) => p.catch((e: unknown) => e));
    await until(() => calls.length === 2);
    calls[0]!(refusal());
    await Promise.race(runs);
    calls[1]!(new PayoutError('PROVIDER_UNAVAILABLE', 'rail down'));
    await Promise.all(runs);
    expect(await outcome(key)).toEqual({ transfer: [{ state: 'submitted' }], reversals: [], held: [{ x: 1 }] });
  }, 60_000);

  it('a refusal answered before the other run records its attempt: that run never calls the rail', async () => {
    const party = await funded();
    const key = `attempt-r-${rnd()}`;
    const first = gate();
    await unsent(party, key);
    together();
    // The second run has found nothing returned yet; the first is refused and ends the payout before it goes on to record its attempt.
    const payouts = app.services.payouts as unknown as { providerOf: (t: unknown) => Promise<string | undefined> };
    const providerOf = payouts.providerOf.bind(payouts);
    let asked = 0;
    vi.spyOn(payouts, 'providerOf').mockImplementation(async (t) => {
      if (++asked === 2) await first.wait();
      return providerOf(t);
    });
    const spy = vi.spyOn(sim(), 'createPayout').mockRejectedValue(refusal());
    const runs = [ask(party, key), ask(party, key)].map((p) => p.catch((e: unknown) => e));
    await Promise.race(runs);
    first.open();
    await Promise.all(runs);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await outcome(key)).toEqual({ transfer: [{ state: 'failed' }], reversals: [{ x: 1 }], held: [] });
  }, 60_000);
});
