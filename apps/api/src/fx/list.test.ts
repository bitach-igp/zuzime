// The caller's conversions (T-1966, REQ-FX-001/002; TST-FX-001): every unfinished one, then the newest finished ones, each with
// whether its amount is set aside; and the sweep that ends a conversion nobody carried past `created`.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { CONSENT_GATED_OPERATIONS } from '../legal/gate.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { FxService, reserveKey, STALE_CONVERSION_MS, unreserveKey, type FxQuoteView } from './service.ts';
import type { Transfer } from '../transfers/service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let svc: FxService;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';

/** The FX simulator behind a switch, counting what is asked of it. */
const vendor = {
  mode: 'ok' as 'ok' | 'outage' | 'reject',
  quotes: 0,
  converts: 0,
  quote: async (input: Parameters<FxPort['quote']>[0]) => {
    vendor.quotes += 1;
    return host.simulators.fx.quote(input);
  },
  convert: async (quoteId: string, key: string) => {
    if (vendor.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
    if (vendor.mode === 'reject') throw new FxError('VALIDATION_FAILED', 'scripted reject');
    vendor.converts += 1;
    return host.simulators.fx.convert(quoteId, key);
  },
};

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972506000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  member = (await s.tokens.verifyAccess(access)).partyId;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(50_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-usd', now);
  await s.rates.publishFromPort('USD/ILS', 3_710_000n, now);
  svc = new FxService({ db, port: vendor, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
}, 60_000);
afterAll(async () => db.close());

const list = async (headers: Record<string, string> = { authorization: `Bearer ${access}` }) => dispatch(app, { method: 'GET', url: '/v1/fx/conversions', headers, rawBody: '', now });
type Item = { id: string; createdAt: string; from: { minor: string; currency: string }; state: string; setAside: boolean; total?: { minor: string; currency: string } };
const items = async (partyId = member) => (await svc.list(partyId)).items as Item[];
const itemOf = async (key: string) => {
  const t = (await app.services.transfers.byKey(key))!;
  return (await items(t.fromPartyId!)).find((x) => x.id === t.id);
};
const stateOf = async (key: string) => (await app.services.transfers.byKey(key))?.state;
const journals = async (key: string) => (await db.query<{ n: number }>('select count(*)::int as n from ledger.journal where idempotency_key = $1', [key])).rows[0]!.n;
const usd = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!.available.minor;
const tick = (ms = 61_000) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
/** A minute on, a live rate, the vendor answering, and a quote for ten dollars. */
const quoteFor = async (key: string): Promise<FxQuoteView> => {
  tick();
  vendor.mode = 'ok';
  await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
  return svc.quote(member, usd10, `${key}-q`, now);
};
const run = (quoteId: string, key: string) => svc.convert(member, { quoteId }, key, now);
const quiet = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
const sweep = (limit?: number) => svc.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1), STALE_CONVERSION_MS, limit);

/** Runs `p` with the next transfer event of that kind replaced by `first` (which gets the real `apply`). */
async function at<T>(event: string, first: (apply: App['services']['transfers']['apply'], args: Parameters<App['services']['transfers']['apply']>) => Promise<unknown>, p: () => Promise<T>): Promise<T> {
  const { transfers } = app.services;
  const apply = transfers.apply.bind(transfers);
  let done = false;
  transfers.apply = (async (...args: Parameters<typeof apply>) => {
    if (done || args[1] !== event) return apply(...args);
    done = true;
    return (await first(apply, args)) ?? apply(...args);
  }) as typeof transfers.apply;
  try {
    return await p();
  } finally {
    transfers.apply = apply;
  }
}
const stop = async (): Promise<never> => {
  throw new Error('the process stopped');
};

/** A conversion whose first request stopped before its submit. */
async function created(key: string): Promise<void> {
  const q = await quoteFor(key);
  await quiet(at('submit', stop, () => run(q.quoteId, key)));
  expect(await stateOf(key)).toBe('created');
}
/** Submitted, reserved, and the vendor did not answer. */
async function reserved(key: string): Promise<void> {
  const q = await quoteFor(key);
  vendor.mode = 'outage';
  await quiet(run(q.quoteId, key));
  vendor.mode = 'ok';
  expect([await stateOf(key), await journals(reserveKey(key))]).toEqual(['submitted', 1]);
}
/** Failed, and its reserve not returned yet: the process stopped between the two. */
async function stranded(key: string): Promise<void> {
  await reserved(key);
  const t = (await app.services.transfers.byKey(key))!;
  await app.services.transfers.apply(t.id, 'fail', now, { failureCode: 'QUOTE_EXPIRED' });
}

describe('GET /fx/conversions', () => {
  it('says of each what it is: when, the amount paid, its state, whether that is set aside, and the amount to receive', async () => {
    const total = { minor: expect.stringMatching(/^\d+$/), currency: 'ILS' };
    const from = { minor: '1000', currency: 'USD' };
    await created('ls-created');
    const t = (await app.services.transfers.byKey('ls-created'))!;
    expect(await itemOf('ls-created')).toEqual({ id: t.id, createdAt: now.toISOString(), from, state: 'processing', setAside: false, total });

    await reserved('ls-reserved');
    expect(await itemOf('ls-reserved')).toMatchObject({ state: 'processing', setAside: true, total });

    // Submitted with nothing reserved yet.
    const q = await quoteFor('ls-bare');
    const bare = svc as unknown as { reserve: (...args: unknown[]) => Promise<void> };
    const { reserve } = bare;
    bare.reserve = stop;
    await quiet(run(q.quoteId, 'ls-bare'));
    bare.reserve = reserve;
    expect([await stateOf('ls-bare'), await journals(reserveKey('ls-bare'))]).toEqual(['submitted', 0]);
    expect(await itemOf('ls-bare')).toMatchObject({ state: 'processing', setAside: false });

    // Paid out, not settled yet: still being processed, and no longer set aside.
    const paid = await quoteFor('ls-paid');
    await quiet(at('settle', stop, () => run(paid.quoteId, 'ls-paid')));
    expect([await stateOf('ls-paid'), await itemOf('ls-paid')]).toEqual(['submitted', expect.objectContaining({ state: 'processing', setAside: false })]);

    const done = await quoteFor('ls-done');
    const made = await run(done.quoteId, 'ls-done');
    expect(await itemOf('ls-done')).toMatchObject({ state: 'converted', setAside: false, total: made.total });

    const bad = await quoteFor('ls-rejected');
    vendor.mode = 'reject';
    await quiet(run(bad.quoteId, 'ls-rejected'));
    expect([await journals(unreserveKey('ls-rejected')), await itemOf('ls-rejected')]).toEqual([1, expect.objectContaining({ state: 'not_converted', setAside: false })]);

    await stranded('ls-stranded');
    expect(await itemOf('ls-stranded')).toMatchObject({ state: 'not_converted', setAside: true });
    await sweep();
    expect(await itemOf('ls-stranded')).toMatchObject({ state: 'not_converted', setAside: false });
  });

  it('reads any reversal of the reserve as its return, a ledger correction included', async () => {
    const correct = async (key: string) => {
      const { id } = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [reserveKey(key)])).rows[0]!;
      await app.services.ledger.reverse(id, `${uuidv7(now)}:reverse`, { effectiveAt: now });
    };
    await stranded('ls-corrected');
    await correct('ls-corrected');
    expect(await itemOf('ls-corrected')).toMatchObject({ state: 'not_converted', setAside: false });
    await reserved('ls-corrected-open');
    await correct('ls-corrected-open');
    expect(await itemOf('ls-corrected-open')).toMatchObject({ state: 'processing', setAside: false });
    // Ended here, so that no later sweep of this file replays a conversion whose reserve was taken back.
    const open = (await app.services.transfers.byKey('ls-corrected-open'))!;
    await app.services.transfers.apply(open.id, 'fail', now, { failureCode: 'QUOTE_EXPIRED' });
  });

  it('lists a conversion without its quote without the amount to receive, and takes the earliest of two quotes of one key', async () => {
    tick();
    const bare = await app.services.transfers.create({ idempotencyKey: 'ls-noquote', kind: 'fx', fromPartyId: member, toPartyId: member, amount: money(700n, 'USD') }, now);
    expect(await itemOf('ls-noquote')).toEqual({ id: bare.id, createdAt: now.toISOString(), from: { minor: '700', currency: 'USD' }, state: 'processing', setAside: false });
    const before = (await items()).length;
    const one = await quoteFor('ls-two-a');
    const two = await quoteFor('ls-two-b');
    await db.query('update ops.fx_quote set spent_key = $2, spent_at = $3, total_minor = 111 where id = $1', [one.quoteId, 'ls-noquote', now]);
    await db.query('update ops.fx_quote set spent_key = $2, spent_at = $3, total_minor = 222 where id = $1', [two.quoteId, 'ls-noquote', new Date(now.getTime() + 1)]);
    expect((await itemOf('ls-noquote'))!.total).toEqual({ minor: '111', currency: 'ILS' });
    expect(await items()).toHaveLength(before);
  });

  it("leaves out another member's conversions and other kinds of transfer", async () => {
    tick();
    const other = uuidv7(now);
    await app.services.accounts.provisionMember(other);
    const theirs = await app.services.transfers.create({ idempotencyKey: 'ls-theirs', kind: 'fx', fromPartyId: other, toPartyId: other, amount: money(900n, 'USD') }, now);
    const load = await app.services.transfers.byKey('fx-fund-usd');
    const mine = (await items()).map((x) => x.id);
    expect(mine).not.toContain(theirs.id);
    expect(mine).not.toContain(load?.id);
    expect((await items(other)).map((x) => x.id)).toEqual([theirs.id]);
    // Another member's quote under the same key gives this one no amount.
    const q = await quoteFor('ls-theirs-q');
    await db.query('update ops.fx_quote set spent_key = $2, spent_at = $3 where id = $1', [q.quoteId, 'ls-theirs', now]);
    expect((await items(other))[0]).not.toHaveProperty('total');
  });

  it('lists every unfinished one first, then the newest finished, at most 20 of those, newest first in each', async () => {
    const who = uuidv7(now);
    await app.services.accounts.provisionMember(who);
    const make = async (key: string) => {
      tick(1000);
      return (await app.services.transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: who, toPartyId: who, amount: money(100n, 'USD') }, now)).id;
    };
    const oldest = await make('ord-old');
    const finished: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const id = await make(`ord-${i}`);
      await app.services.transfers.apply(id, 'fail', now, { failureCode: 'QUOTE_EXPIRED' });
      finished.unshift(id);
    }
    const newer = await make('ord-new');
    await app.services.transfers.apply(newer, 'submit', now);
    const newest = await make('ord-newest');
    expect((await items(who)).map((x) => x.id)).toEqual([newest, newer, oldest, ...finished.slice(0, 20)]);
  });

  it('needs the bearer and nothing else: it answers with fx.enabled off, and a stranger gets 401', async () => {
    access = (await app.services.tokens.issue({ partyId: member, deviceId: 'iphone-1' })).accessToken;
    const on = await list();
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ items: await items() });
    const isOn = vi.spyOn(app.services.flags, 'isOn').mockResolvedValue(false);
    const flagged = await list();
    isOn.mockRestore();
    expect([flagged.status, flagged.body]).toEqual([200, on.body]);
    expect((await list({})).status).toBe(401);
    expect(CONSENT_GATED_OPERATIONS).not.toContain('listFxConversions');
  });
});

/** What a run answers, or what it throws. */
const ran = (run: Promise<Transfer[]>): Promise<unknown> => run.catch((e: unknown) => e);

describe('the sweep ends a conversion left `created` (T-1966)', () => {
  const failedOnce = async (id: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state = 'failed'`, [id])).rows[0]!.n;

  it('fails a stale one once with QUOTE_EXPIRED, returns nothing and asks nothing, and leaves a fresh one', async () => {
    await sweep();
    await created('sw-stale');
    const made = now;
    const before = { usd: await usd(), quotes: vendor.quotes, converts: vendor.converts };
    expect((await svc.voidStale(new Date(made.getTime() + STALE_CONVERSION_MS - 1))).map((t) => t.idempotencyKey)).not.toContain('sw-stale');
    expect(await stateOf('sw-stale')).toBe('created');
    const swept = await svc.voidStale(new Date(made.getTime() + STALE_CONVERSION_MS));
    expect(swept.map((t) => t.idempotencyKey)).toContain('sw-stale');
    const t = (await app.services.transfers.byKey('sw-stale'))!;
    expect([t.state, t.failureCode]).toEqual(['failed', 'QUOTE_EXPIRED']);
    expect((await sweep()).map((x) => x.id)).not.toContain(t.id);
    expect(await failedOnce(t.id)).toBe(1);
    expect([await journals(reserveKey('sw-stale')), await journals(unreserveKey('sw-stale'))]).toEqual([0, 0]);
    expect([await usd(), vendor.quotes, vendor.converts]).toEqual([before.usd, before.quotes, before.converts]);
  });

  it.each(['submitted', 'another error'] as const)('skips one that was %s after the select, and the rest of the run still happens', async (how) => {
    await sweep(); // nothing left over
    await stranded(`sw-strand-${how.length}`);
    await created(`sw-first-${how.length}`);
    await created(`sw-second-${how.length}`);
    // Last, so that the vendor's own quote is still live when the run replays it.
    await reserved(`sw-hedged-${how.length}`);
    const first = (await app.services.transfers.byKey(`sw-first-${how.length}`))!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The hedged one's vendor answers now: the replay in the same run settles it.
    const swept = await at(
      'fail',
      async (apply, args) => {
        if (how !== 'submitted') throw new Error('database gone for one row');
        await apply(args[0], 'submit', args[2]);
        return undefined; // the real fail runs, and its guard refuses
      },
      () => ran(sweep()),
    );
    expect(warn.mock.calls.map((c) => (JSON.parse(String(c[0])) as { transferId: string }).transferId)).toEqual(how === 'submitted' ? [] : [first.id]);
    warn.mockRestore();
    // Moved on is nothing to report. Anything else fails the run once every step is done, so that the job's alarm rings.
    if (how === 'submitted') expect((swept as Transfer[]).map((t) => t.id)).not.toContain(first.id);
    else expect(swept).toMatchObject({ name: 'SweepRowsFailed', message: '1 conversion(s) could not be swept' });
    expect(await stateOf(`sw-first-${how.length}`)).toBe(how === 'submitted' ? 'submitted' : 'created');
    expect(await stateOf(`sw-second-${how.length}`)).toBe('failed');
    expect(await stateOf(`sw-hedged-${how.length}`)).toBe('settled');
    expect(await journals(unreserveKey(`sw-strand-${how.length}`))).toBe(1);
  });

  it('skips a stale submitted one that throws, logs it, and the rest of the run still happens', async () => {
    await sweep(); // nothing left over
    // Submitted with nothing reserved and never asked of the vendor: what the first step of the sweep fails.
    const submitted = async (key: string) => {
      tick();
      const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: member, toPartyId: member, amount: money(100n, 'USD') }, now);
      await app.services.transfers.apply(t.id, 'submit', now);
      return t.id;
    };
    const broken = await submitted('sw-broken');
    await submitted('sw-after');
    await stranded('sw-broken-strand');
    await created('sw-broken-created');
    await reserved('sw-broken-hedged');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const swept = await at(
      'fail',
      async () => {
        throw new DomainError('PROVIDER_UNAVAILABLE', 'database gone for one row');
      },
      () => ran(sweep()),
    );
    const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as object);
    warn.mockRestore();
    expect(logged).toEqual([{ level: 'warn', event: 'fx_sweep_row_failed', transferId: broken, error: 'DomainError', code: 'PROVIDER_UNAVAILABLE' }]);
    expect(swept).toMatchObject({ name: 'SweepRowsFailed', message: '1 conversion(s) could not be swept' });
    expect([await stateOf('sw-broken'), await stateOf('sw-after'), await stateOf('sw-broken-created'), await stateOf('sw-broken-hedged')]).toEqual(['submitted', 'failed', 'failed', 'settled']);
    expect(await journals(unreserveKey('sw-broken-strand'))).toBe(1);
  });

  it('takes at most `limit` of them a run, the oldest first', async () => {
    await sweep();
    await created('sw-limit-1');
    await created('sw-limit-2');
    await sweep(1);
    expect([await stateOf('sw-limit-1'), await stateOf('sw-limit-2')]).toEqual(['failed', 'created']);
  });

  it('a first request stopped between create and submit: a final refusal, no reserve journal, no call to the vendor', async () => {
    await sweep();
    const q = await quoteFor('sw-race');
    const before = { usd: await usd(), quotes: vendor.quotes, converts: vendor.converts };
    const answer = await quiet(
      at(
        'submit',
        async () => {
          await sweep();
          return undefined;
        },
        () => run(q.quoteId, 'sw-race'),
      ),
    );
    expect(answer).toMatchObject({ code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } });
    expect([await stateOf('sw-race'), await journals(reserveKey('sw-race'))]).toEqual(['failed', 0]);
    expect([await usd(), vendor.quotes, vendor.converts]).toEqual([before.usd, before.quotes, before.converts]);
    expect(await itemOf('sw-race')).toMatchObject({ state: 'not_converted', setAside: false });
  });
});
