// The close of a conversion key (T-1965, REQ-FX-001/002; TST-FX-001): what the key did, or, once nothing
// can ever be said to have been converted under it, a write-once marker that keeps it that way.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { CONSENT_GATED_OPERATIONS } from '../legal/gate.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { FxService, reserveKey, settleKey, STALE_CONVERSION_MS, unreserveKey, type FxQuoteView } from './service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';
let stepUpToken = '';
/** The bearer lasts ten minutes and the clock here moves a minute a test. */
let signedInAt = NOW.getTime();

const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const close = (key: string, h: Record<string, string> = {}) => call('POST', '/v1/fx/conversions/close', undefined, { 'idempotency-key': key, ...h });
const convert = (quoteId: string, key: string) => call('POST', '/v1/fx/conversions', { quoteId }, { 'idempotency-key': key, 'x-step-up': stepUpToken });
const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
const at = (ms: number) => new Date(now.getTime() + ms);

/** The FX simulator behind a switch, counting what is asked of it. */
const vendor = {
  mode: 'ok' as 'ok' | 'outage',
  quotes: 0,
  converts: 0,
  quote: async (input: Parameters<FxPort['quote']>[0]) => {
    vendor.quotes += 1;
    return host.simulators.fx.quote(input);
  },
  convert: async (quoteId: string, key: string) => {
    if (vendor.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
    vendor.converts += 1;
    return host.simulators.fx.convert(quoteId, key);
  },
};
let svc: FxService;

const quoteFor = async (key: string): Promise<FxQuoteView> => svc.quote(member, usd10, `${key}-q`, now);
const run = (quoteId: string, key: string, when = now) => svc.convert(member, { quoteId }, key, when);
const n = async (sql: string, params: unknown[]) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const journals = (key: string) => n('ledger.journal where idempotency_key = $1', [key]);
const markers = () => n(`ops.workflow_marker where kind = 'fx_conversion_key_closed'`, []);
const stateOf = async (key: string) => (await app.services.transfers.byKey(key))?.state;
const usd = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!.available.minor;
const spentKey = async (quoteId: string) => (await db.query<{ spent_key: string | null }>('select spent_key from ops.fx_quote where id = $1', [quoteId])).rows[0]!.spent_key;
/** The quote's own minute passes between tests, and the limit of ten new markers a minute starts again. */
const nextMinute = () => {
  host.clock.advance(61_000);
  now = at(61_000);
};
const startNew = { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'start_new_conversion' } };
/** Never rejects: a request's outcome as a value. */
const outcome = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
const gate = () => {
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const opened = new Promise<void>((r) => (open = r));
  return { reached, release: open, hit: async () => (reach(), opened) };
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
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(50_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-usd', now);
  await s.rates.publishFromPort('USD/ILS', 3_710_000n, now);
  svc = new FxService({ db, port: vendor, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
}, 60_000);
afterAll(async () => db.close());

/** The rate lasts 15 minutes and the test clock moves a minute at a time: publish it again before each use. */
const fresh = async () => {
  nextMinute();
  if (now.getTime() - signedInAt > 8 * 60_000) {
    access = (await app.services.tokens.issue({ partyId: member, deviceId: 'iphone-1' })).accessToken;
    signedInAt = now.getTime();
  }
  vendor.mode = 'ok';
  await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
};

describe('T-1965: what each state of a key answers', () => {
  it('nothing under the key: closed, one marker, the same again; no later convert, with a live quote or an expired one', async () => {
    await fresh();
    const q = await quoteFor('cl-none');
    const before = { usd: await usd(), markers: await markers(), converts: vendor.converts };
    const first = await close('cl-none-key');
    expect([first.status, first.body]).toEqual([200, { closed: true }]);
    expect((await close('cl-none-key')).body).toEqual({ closed: true });
    expect(await markers()).toBe(before.markers + 1);
    const live = await convert(q.quoteId, 'cl-none-key');
    expect(live.body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_conversion' });
    expect((await outcome(run(q.quoteId, 'cl-none-key', at(30_001))))).toMatchObject(startNew);
    expect((await outcome(run('fxq_unknown', 'cl-none-key')))).toMatchObject(startNew);
    expect(await stateOf('cl-none-key')).toBeUndefined();
    expect(await spentKey(q.quoteId)).toBeNull();
    expect([await usd(), vendor.converts]).toEqual([before.usd, before.converts]);
    // The quote itself is untouched: another key converts at it.
    expect(await run(q.quoteId, 'cl-none-next')).toMatchObject({ status: 'settled' });
  });

  it('a settled conversion: not closed, with the conversion, twice; no marker, and its replay still answers', async () => {
    await fresh();
    const q = await quoteFor('cl-settled');
    const made = await run(q.quoteId, 'cl-settled-key');
    const before = await markers();
    for (let i = 0; i < 2; i += 1) expect((await close('cl-settled-key')).body).toEqual({ closed: false, conversion: made });
    expect(await markers()).toBe(before);
    expect(await run(q.quoteId, 'cl-settled-key')).toEqual(made);
  });

  it('a failed conversion: closed, twice, and a reserve its failure left behind is returned once', async () => {
    await fresh();
    const q = await quoteFor('cl-failed');
    const before = await usd();
    vendor.mode = 'outage';
    await outcome(run(q.quoteId, 'cl-failed-key'));
    const t = (await app.services.transfers.byKey('cl-failed-key'))!;
    await app.services.transfers.apply(t.id, 'fail', now, { failureCode: 'VALIDATION_FAILED', reason: 'vendor refused' });
    expect(await usd()).toBe(before - 1_000n);
    const marked = await markers();
    for (let i = 0; i < 2; i += 1) expect((await close('cl-failed-key')).body).toEqual({ closed: true });
    expect([await usd(), await journals(unreserveKey('cl-failed-key')), await markers()]).toEqual([before, 1, marked]);
  });

  it('a submitted conversion: not closed and nothing changed, twice; its own retry then settles it', async () => {
    await fresh();
    const q = await quoteFor('cl-sub');
    const before = await usd();
    vendor.mode = 'outage';
    await outcome(run(q.quoteId, 'cl-sub-key'));
    const marked = await markers();
    for (let i = 0; i < 2; i += 1) expect((await close('cl-sub-key')).body).toEqual({ closed: false });
    expect([await stateOf('cl-sub-key'), await usd(), await markers()]).toEqual(['submitted', before - 1_000n, marked]);
    vendor.mode = 'ok';
    expect(await run(q.quoteId, 'cl-sub-key')).toMatchObject({ status: 'settled' });
  });

  it('a created one whose quote expired is ended: failed, closed, twice; a replay says it did not go through', async () => {
    await fresh();
    const q = await quoteFor('cl-created');
    await app.services.transfers.create({ idempotencyKey: 'cl-created-key', kind: 'fx', fromPartyId: member, toPartyId: member, amount: money(1_000n, 'USD') }, now);
    now = at(31_000);
    for (let i = 0; i < 2; i += 1) expect((await close('cl-created-key')).body).toEqual({ closed: true });
    expect(await app.services.transfers.byKey('cl-created-key')).toMatchObject({ state: 'failed', failureCode: 'QUOTE_EXPIRED' });
    expect((await outcome(run(q.quoteId, 'cl-created-key')))).toMatchObject({ code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } });
  });

  /** Runs `meanwhile` on the transfer after close read it as `created` and before its guard locks the row. */
  const overtaken = async (key: string, meanwhile: (id: string, when: Date, apply: App['services']['transfers']['apply']) => Promise<unknown>) => {
    const transfers = app.services.transfers;
    await transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: member, toPartyId: member, amount: money(1_000n, 'USD') }, now);
    const real = transfers.apply.bind(transfers);
    transfers.apply = async (id, event, when, extra) => {
      transfers.apply = real;
      await meanwhile(id, when, real);
      return real(id, event, when, extra);
    };
    try {
      return (await close(key)).body;
    } finally {
      transfers.apply = real;
    }
  };

  it('a created one that is submitted before it is failed is left alone: not closed', async () => {
    await fresh();
    expect(await overtaken('cl-overtaken-key', (id, when, apply) => apply(id, 'submit', when))).toEqual({ closed: false });
    expect(await stateOf('cl-overtaken-key')).toBe('submitted');
  });

  it('a created one that fails meanwhile answers closed, and keeps the reason it failed for', async () => {
    await fresh();
    expect(await overtaken('cl-beaten-key', (id, when, apply) => apply(id, 'fail', when, { failureCode: 'VALIDATION_FAILED', reason: 'vendor refused' }))).toEqual({ closed: true });
    expect(await app.services.transfers.byKey('cl-beaten-key')).toMatchObject({ state: 'failed', failureCode: 'VALIDATION_FAILED' });
  });

  it('a created one that settles meanwhile answers with the conversion', async () => {
    await fresh();
    const q = await quoteFor('cl-raced');
    const transfers = app.services.transfers;
    const real = transfers.apply.bind(transfers);
    const g = gate();
    transfers.apply = async (id, event, when, extra) => {
      transfers.apply = real;
      await g.hit();
      return real(id, event, when, extra);
    };
    const first = run(q.quoteId, 'cl-raced-key');
    await g.reached;
    transfers.apply = async (id, event, when, extra) => {
      transfers.apply = real;
      g.release();
      await first;
      return real(id, event, when, extra);
    };
    try {
      expect((await close('cl-raced-key')).body).toEqual({ closed: false, conversion: await first });
    } finally {
      transfers.apply = real;
    }
    expect(await stateOf('cl-raced-key')).toBe('settled');
  });

  it('another operation of the caller under the key: 409 other_operation, and nothing is written', async () => {
    await fresh();
    await app.services.transfers.create({ idempotencyKey: 'cl-p2p-key', kind: 'p2p', fromPartyId: member, toPartyId: uuidv7(now), amount: money(100n, 'USD') }, now);
    const marked = await markers();
    expect((await close('cl-p2p-key')).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'other_operation' });
    expect([await markers(), await stateOf('cl-p2p-key')]).toEqual([marked, 'created']);
  });

  it('another member\'s conversion under the key changes nothing in the answer, and is left as it is', async () => {
    await fresh();
    const other = uuidv7(now);
    await app.services.transfers.create({ idempotencyKey: 'cl-theirs-key', kind: 'fx', fromPartyId: other, toPartyId: other, amount: money(100n, 'USD') }, now);
    const marked = await markers();
    expect((await close('cl-theirs-key')).body).toEqual({ closed: true });
    expect([await markers(), await stateOf('cl-theirs-key')]).toEqual([marked + 1, 'created']);
  });

  it('a close is one member\'s: the same key is not closed for another', async () => {
    await fresh();
    await close('cl-mine-key');
    const other = uuidv7(now);
    await app.services.accounts.provisionMember(other);
    expect(await outcome(svc.convert(other, { quoteId: 'fxq_unknown' }, 'cl-mine-key', now))).toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('a transfer under the key is read before the marker: a replay is never refused as closed', async () => {
    await fresh();
    await close('cl-marked-key');
    const marker = (await db.query<{ subject_id: string }>(`select subject_id from ops.workflow_marker where kind = 'fx_conversion_key_closed' order by created_at desc limit 1`)).rows[0]!;
    await close('cl-marked-other');
    // A settled key that also carries a marker (which the close never writes): the conversion still answers.
    const q = await quoteFor('cl-both');
    const made = await run(q.quoteId, 'cl-both-key');
    const { closedKeySubject } = await import('../wallet/per-diem-send-store.ts');
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('fx_conversion_key_closed', $1, 0, 'closed')`, [closedKeySubject(member, 'cl-both-key')]);
    expect(marker.subject_id).not.toBe(closedKeySubject(member, 'cl-both-key'));
    expect(await run(q.quoteId, 'cl-both-key')).toEqual(made);
  });
});

describe('T-1965: who may call it', () => {
  it('needs the bearer and a key of 8 to 128 characters, and no step-up', async () => {
    await fresh();
    expect((await call('POST', '/v1/fx/conversions/close', undefined, {})).status).toBe(422);
    expect((await close('short')).status).toBe(422);
    const anon = await dispatch(app, { method: 'POST', url: '/v1/fx/conversions/close', headers: { 'idempotency-key': 'cl-anon-key' }, rawBody: '', now });
    expect(anon.status).toBe(401);
    expect((await close('cl-nostep-key')).status).toBe(200);
  });

  it('answers with conversion off, and no legal acceptance holds it back', async () => {
    await fresh();
    expect(CONSENT_GATED_OPERATIONS).not.toContain('closeFxConversionKey');
    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': false }) });
    const { fxHandlers } = await import('./handlers.ts');
    const handlers = fxHandlers(off.services.fx, { require: async () => { throw new Error('no step-up here'); } } as never, off.services.ceremonyRate);
    // A member under the recovery hold, too: nothing moves.
    const res = await handlers['closeFxConversionKey']!({ principal: { partyId: member, restrictedUntil: at(3_600_000) }, headers: { 'idempotency-key': 'cl-off-key' }, params: {}, query: {}, body: undefined, now } as never);
    expect([res.status, res.body]).toEqual([200, { closed: true }]);
  });

  it('writes ten new markers a minute; a found conversion and a closed key are answered beyond that and never count', async () => {
    await fresh();
    const q = await quoteFor('cl-rate');
    const made = await run(q.quoteId, 'cl-rate-made');
    await close('cl-rate-0000');
    nextMinute();
    for (let i = 0; i < 5; i += 1) await close('cl-rate-made');
    for (let i = 0; i < 5; i += 1) await close('cl-rate-0000');
    for (let i = 1; i <= 10; i += 1) expect((await close(`cl-rate-new-${i}`)).body).toEqual({ closed: true });
    const marked = await markers();
    expect((await close('cl-rate-new-11')).body).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(await markers()).toBe(marked);
    expect((await close('cl-rate-made')).body).toEqual({ closed: false, conversion: made });
    expect((await close('cl-rate-new-3')).body).toEqual({ closed: true });
    nextMinute();
    expect((await close('cl-rate-new-11')).body).toEqual({ closed: true });
  });
});

describe('T-1965: a first request that is still running when the close comes', () => {
  /** Stops the next conversion at `point`, closes its key there, lets it go, and returns both answers. */
  const closedAt = async (key: string, point: 'before-claim' | 'before-insert' | 'before-submit' | 'after-submit') => {
    await fresh();
    const q = await quoteFor(key);
    const g = gate();
    const counts = { quotes: vendor.quotes, converts: vendor.converts, usd: await usd() };
    const { accounts, transfers } = app.services;
    const real = { purses: accounts.purses.bind(accounts), create: transfers.create.bind(transfers), apply: transfers.apply.bind(transfers) };
    const restore = () => Object.assign(accounts, { purses: real.purses }) && Object.assign(transfers, { create: real.create, apply: real.apply });
    if (point === 'before-claim') accounts.purses = async (id) => (restore(), await g.hit(), real.purses(id));
    if (point === 'before-insert') transfers.create = async (input, when, guard) => (restore(), await g.hit(), real.create(input, when, guard));
    if (point === 'before-submit') transfers.apply = async (id, event, when, extra) => (restore(), await g.hit(), real.apply(id, event, when, extra));
    if (point === 'after-submit') {
      transfers.apply = async (id, event, when, extra) => {
        restore();
        const t = await real.apply(id, event, when, extra);
        await g.hit();
        return t;
      };
    }
    const first = outcome(run(q.quoteId, key));
    await g.reached;
    const answer = (await close(key)).body;
    g.release();
    return { q, answer, first: await first, counts };
  };
  const nothingDone = async (key: string, counts: { quotes: number; converts: number; usd: bigint }) => {
    expect([vendor.quotes, vendor.converts, await usd()]).toEqual([counts.quotes, counts.converts, counts.usd]);
    expect([await journals(reserveKey(key)), await journals(settleKey(key))]).toEqual([0, 0]);
  };

  it('before the claim: closed, the request converts nothing and does not spend the quote', async () => {
    const r = await closedAt('cl-at-claim-key', 'before-claim');
    expect(r.answer).toEqual({ closed: true });
    expect(r.first).toMatchObject(startNew);
    expect(await stateOf('cl-at-claim-key')).toBeUndefined();
    expect(await spentKey(r.q.quoteId)).toBeNull();
    await nothingDone('cl-at-claim-key', r.counts);
  });

  it('between the claim and the insert: closed, and the insert itself refuses', async () => {
    const r = await closedAt('cl-at-insert-key', 'before-insert');
    expect(r.answer).toEqual({ closed: true });
    expect(r.first).toMatchObject(startNew);
    expect(await stateOf('cl-at-insert-key')).toBeUndefined();
    await nothingDone('cl-at-insert-key', r.counts);
  });

  it('after the insert: closed, the transfer is failed and the request answers that', async () => {
    const r = await closedAt('cl-at-submit-key', 'before-submit');
    expect(r.answer).toEqual({ closed: true });
    expect(r.first).toMatchObject({ code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } });
    expect(await stateOf('cl-at-submit-key')).toBe('failed');
    await nothingDone('cl-at-submit-key', r.counts);
  });

  it('after the submit: not closed, and it converts once', async () => {
    const r = await closedAt('cl-at-after-key', 'after-submit');
    expect(r.answer).toEqual({ closed: false });
    expect(r.first).toMatchObject({ status: 'settled' });
    expect([await journals(reserveKey('cl-at-after-key')), await journals(settleKey('cl-at-after-key')), vendor.converts]).toEqual([1, 1, r.counts.converts + 1]);
  });
});

describe('T-1965: the reserve is taken only while the conversion is submitted', () => {
  /** Runs `during` after the submit and before the reserve is posted. */
  const beforeReserve = async (key: string, during: (now: Date) => Promise<unknown>) => {
    await fresh();
    const q = await quoteFor(key);
    const { accounts } = app.services;
    const real = accounts.memberAccount.bind(accounts);
    accounts.memberAccount = async (party, type, currency) => {
      if (type === 'pending') {
        accounts.memberAccount = real;
        await during(now);
      }
      return real(party, type, currency);
    };
    const counts = { quotes: vendor.quotes, converts: vendor.converts, usd: await usd() };
    const first = await outcome(run(q.quoteId, key));
    accounts.memberAccount = real;
    return { first, counts };
  };

  it('failed by the sweep meanwhile: nothing is reserved or asked, and the answer is the failure', async () => {
    const r = await beforeReserve('cl-swept-key', (when) => svc.voidStale(new Date(when.getTime() + STALE_CONVERSION_MS + 1)));
    expect(r.first).toMatchObject({ code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } });
    expect([await journals(reserveKey('cl-swept-key')), vendor.quotes, vendor.converts, await usd()]).toEqual([0, r.counts.quotes, r.counts.converts, r.counts.usd]);
  });

  it('a transfer that `create` hands back already failed is answered as that, with nothing reserved or asked', async () => {
    await fresh();
    const q = await quoteFor('cl-dead');
    const { transfers } = app.services;
    const real = transfers.create.bind(transfers);
    transfers.create = async (input, when) => {
      transfers.create = real;
      const t = await real(input, when);
      return transfers.apply(t.id, 'fail', when, { failureCode: 'QUOTE_EXPIRED', reason: 'closed' });
    };
    const counts = [vendor.quotes, vendor.converts, await usd()];
    expect(await outcome(run(q.quoteId, 'cl-dead-key'))).toMatchObject({ code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } });
    expect([vendor.quotes, vendor.converts, await usd()]).toEqual(counts);
    expect(await journals(reserveKey('cl-dead-key'))).toBe(0);
  });
});

describe('TST-LED-001: a filled conversion whose fee rounds to zero (T-2156)', () => {
  it('is finished by the sweep, once: the settle journal has no fee leg and the reserve closes', async () => {
    await fresh();
    // Ten cents at 3.71: 37 agorot, of which the default 0.75 % rounds to nothing.
    const q = await svc.quote(member, { from: { minor: '10', currency: 'USD' }, to: 'ILS' }, 'cl-nofee-q', now);
    expect(q.markup.minor).toBe('0');
    const before = await usd();
    host.simulators.fx.setOutage({ convert: 'after-fill' });
    expect(await outcome(run(q.quoteId, 'cl-nofee-key'))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    host.simulators.fx.setOutage({ convert: false });
    const sweep = async (ms: number) => (await svc.voidStale(at(ms))).filter((t) => t.idempotencyKey === 'cl-nofee-key').map((t) => t.state);
    expect(await sweep(STALE_CONVERSION_MS + 1)).toEqual(['settled']);
    expect(await sweep(2 * STALE_CONVERSION_MS)).toEqual([]);
    expect([await journals(settleKey('cl-nofee-key')), await journals(unreserveKey('cl-nofee-key')), await usd()]).toEqual([1, 0, before - 10n]);
    const legs = await db.query<{ type: string; currency: string; amount: string }>(`select a.type::text, p.currency::text, p.amount_minor::text as amount from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.idempotency_key = $1 order by p.currency::text, a.type::text`, [settleKey('cl-nofee-key')]);
    expect(legs.rows.map((l) => [l.type, l.currency, l.amount])).toEqual([
      ['fx_position', 'ILS', '37'],
      ['wallet', 'ILS', '-37'],
      ['fx_position', 'USD', '-10'],
      ['pending', 'USD', '10'],
    ]);
  });
});
