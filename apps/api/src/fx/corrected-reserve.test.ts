// A conversion's reserve that a ledger correction returned (T-1968, REQ-FX-001, REQ-LED-001): it counts as returned everywhere,
// nothing settles against it, and a correction of it is taken only after the conversion has ended and while it is in force.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { FX_UNCLEAR_CASE_AFTER_MS, FxService, reserveKey, settleKey, STALE_CONVERSION_MS, unreserveKey, type FxQuoteView } from './service.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let svc: FxService;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';
/** Run by the scripted vendor before it answers: what lands while a request is at the vendor. */
const during: { quote?: () => Promise<void>; convert?: () => Promise<void> } = {};

/** The FX simulator behind a switch, counting what is asked of it. */
const vendor = {
  mode: 'ok' as 'ok' | 'outage' | 'reject',
  quotes: 0,
  converts: 0,
  quote: async (input: Parameters<FxPort['quote']>[0]) => {
    vendor.quotes += 1;
    const hook = during.quote;
    delete during.quote;
    await hook?.();
    return host.simulators.fx.quote(input);
  },
  convert: async (quoteId: string, key: string) => {
    if (vendor.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
    if (vendor.mode === 'reject') throw new FxError('VALIDATION_FAILED', 'scripted reject');
    vendor.converts += 1;
    const hook = during.convert;
    delete during.convert;
    await hook?.();
    return host.simulators.fx.convert(quoteId, key);
  },
};

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) }));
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
const sweep = () => svc.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));

const stop = async (): Promise<never> => {
  throw new Error('the process stopped');
};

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

const itemOf = async (key: string) => {
  const t = (await app.services.transfers.byKey(key))!;
  return (await svc.list(member)).items.find((x) => x.id === t.id);
};
const journalId = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]!.id;
const reversals = async (id: string) => (await db.query('select 1 from ledger.journal where reverses_id = $1', [id])).rows.length;
/** A reversal of the reserve under a correction's key, past the rule that refuses it: as one made before the rule was. */
const correct = async (key: string) => app.services.ledger.reverse(await journalId(reserveKey(key)), `${uuidv7(now)}:reverse`, { effectiveAt: now });
const cases = async (key: string) => {
  const t = (await app.services.transfers.byKey(key))!;
  return (await db.query<{ payload: { reason: string } }>(`select payload from ops.case where kind = 'fx_conversion_unclear' and payload->>'transferId' = $1`, [t.id])).rows.map((r) => r.payload.reason);
};
const asked = () => [vendor.quotes, vendor.converts];
/** Submitted and reserved; the process stopped before the vendor was asked anything. */
async function unasked(key: string): Promise<FxQuoteView> {
  const q = await quoteFor(key);
  const hedged = svc as unknown as { hedge: (...args: unknown[]) => Promise<never> };
  const { hedge } = hedged;
  hedged.hedge = stop;
  await quiet(run(q.quoteId, key));
  hedged.hedge = hedge;
  expect([await stateOf(key), await journals(reserveKey(key))]).toEqual(['submitted', 1]);
  return q;
}
/** Asked of the vendor, unanswered. */
async function hedgedAt(key: string): Promise<FxQuoteView> {
  const q = await quoteFor(key);
  vendor.mode = 'outage';
  await quiet(run(q.quoteId, key));
  vendor.mode = 'ok';
  return q;
}
const failedAnswer = { code: 'QUOTE_EXPIRED', extra: { transferId: expect.any(String) } };
const withFinance = { code: 'IDEMPOTENCY_CONFLICT', extra: { transferId: expect.any(String) } };

describe('a reserve that a correction returned is returned (T-1968)', () => {
  it('the close, the replay and the repair answer as for a normal return and post nothing', async () => {
    await stranded('rt-failed');
    const reserve = await journalId(reserveKey('rt-failed'));
    await correct('rt-failed');
    const before = await usd();
    expect(await svc.closeKey(member, 'rt-failed', now)).toEqual({ closed: true });
    expect(await svc.closeKey(member, 'rt-failed', now)).toEqual({ closed: true });
    const q = (await db.query<{ id: string }>('select id from ops.fx_quote where spent_key = $1', ['rt-failed'])).rows[0]!.id;
    expect(await quiet(run(q, 'rt-failed'))).toMatchObject(failedAnswer);
    const get = vi.spyOn(app.services.transfers, 'get');
    await sweep();
    const t = (await app.services.transfers.byKey('rt-failed'))!;
    expect(get.mock.calls.map((c) => c[0])).not.toContain(t.id);
    get.mockRestore();
    expect([await reversals(reserve), await journals(unreserveKey('rt-failed')), await usd()]).toEqual([1, 0, before]);
  });

  it('a correction that lands as the reserve is being returned leaves the close answering as before', async () => {
    await stranded('rt-race');
    const { ledger } = app.services;
    const reverse = ledger.reverse.bind(ledger);
    const spy = vi.spyOn(ledger, 'reverse').mockImplementationOnce(async (...args) => {
      await correct('rt-race');
      return reverse(...args);
    });
    expect(await quiet(svc.closeKey(member, 'rt-race', now))).toEqual({ closed: true });
    spy.mockRestore();
    expect([await reversals(await journalId(reserveKey('rt-race'))), await journals(unreserveKey('rt-race'))]).toEqual([1, 0]);
  });
});

describe('nothing is asked or settled without a reserve in force (T-1968)', () => {
  it('never asked of the vendor: the retry and the sweep fail it and ask nothing', async () => {
    const q = await unasked('ns-retry');
    await correct('ns-retry');
    const first = [asked(), await usd()];
    expect(await quiet(run(q.quoteId, 'ns-retry'))).toMatchObject(failedAnswer);
    expect([asked(), await usd()]).toEqual(first);
    await unasked('ns-sweep');
    await correct('ns-sweep');
    const before = [asked(), await usd()];
    await sweep();
    expect([await stateOf('ns-retry'), await stateOf('ns-sweep')]).toEqual(['failed', 'failed']);
    expect([asked(), await usd()]).toEqual(before);
  });

  it('returned between the reserve and the first vendor quote: not quoted, and failed', async () => {
    const q = await quoteFor('ns-before-quote');
    const inner = svc as unknown as { reserve: (...args: unknown[]) => Promise<void> };
    const { reserve } = inner;
    inner.reserve = async (...args) => {
      await reserve.apply(svc, args);
      await correct('ns-before-quote');
    };
    const before = asked();
    expect(await quiet(run(q.quoteId, 'ns-before-quote'))).toMatchObject(failedAnswer);
    inner.reserve = reserve;
    expect([asked(), await stateOf('ns-before-quote')]).toEqual([before, 'failed']);
  });

  it('returned while the vendor quotes: no convert is sent, and it is failed', async () => {
    const q = await quoteFor('ns-at-quote');
    during.quote = async () => void (await correct('ns-at-quote'));
    const converts = vendor.converts;
    expect(await quiet(run(q.quoteId, 'ns-at-quote'))).toMatchObject(failedAnswer);
    expect([vendor.converts, await stateOf('ns-at-quote')]).toEqual([converts, 'failed']);
  });

  it.each(['retry', 'sweep'] as const)('already asked of the vendor: the %s asks nothing, settles nothing and opens one case for finance at once', async (how) => {
    const key = `ns-hedged-${how}`;
    const q = await hedgedAt(key);
    await correct(key);
    const before = [asked(), await usd()];
    if (how === 'retry') expect(await quiet(run(q.quoteId, key))).toMatchObject(withFinance);
    else await sweep();
    expect(await cases(key)).toEqual(['reserve_returned']);
    await quiet(run(q.quoteId, key));
    await sweep();
    expect([await stateOf(key), await journals(settleKey(key)), await cases(key)]).toEqual(['submitted', 0, ['reserve_returned']]);
    expect([asked(), await usd()]).toEqual(before);
    expect(await svc.closeKey(member, key, now)).toEqual({ closed: false });
  });

  it.each(['open', 'investigating', 'dismissed', 'resolved'] as const)('an earlier %s case of another reason does not swallow it, and no two cases are left open', async (status) => {
    const key = `ns-earlier-${status}`;
    await hedgedAt(key);
    tick(FX_UNCLEAR_CASE_AFTER_MS);
    vendor.mode = 'outage';
    await sweep();
    vendor.mode = 'ok';
    const id = (await app.services.transfers.byKey(key))!.id;
    const all = async () => (await db.query<{ reason: string; status: string; note: string | null }>(`select payload->>'reason' as reason, status, decision_note as note from ops.case where kind = 'fx_conversion_unclear' and payload->>'transferId' = $1 order by payload->>'reason' desc`, [id])).rows;
    expect(await all()).toEqual([{ reason: 'vendor_unanswered', status: 'open', note: null }]);
    if (status !== 'open') await db.query(`update ops.case set status = $2, decision_note = $3 where payload->>'transferId' = $1`, [id, status, status === 'investigating' ? null : 'looked at']);
    await correct(key);
    await sweep();
    await sweep();
    const earlier = status === 'open' || status === 'investigating' ? { status: 'dismissed', note: expect.stringContaining('Superseded') } : { status, note: 'looked at' };
    expect(await all()).toEqual([{ reason: 'vendor_unanswered', ...earlier }, { reason: 'reserve_returned', status: 'open', note: null }]);
  });

  it('a replay that only fails on a returned reserve is not filed as a failed replay', async () => {
    const key = 'ns-replay-failed';
    await hedgedAt(key);
    tick(FX_UNCLEAR_CASE_AFTER_MS);
    await correct(key);
    const spy = vi.spyOn(svc as unknown as { resolve: () => Promise<never> }, 'resolve').mockImplementation(stop);
    await sweep();
    spy.mockRestore();
    expect(await cases(key)).toEqual(['reserve_returned']);
  });

  it.each(['the request', 'the hedged replay'] as const)('returned while the vendor fills in %s: nothing is settled, and it is a case for finance', async (where) => {
    const key = `ns-filled-${where.length}`;
    const q = where === 'the request' ? await quoteFor(key) : await hedgedAt(key);
    during.convert = async () => void (await correct(key));
    const before = await usd();
    if (where === 'the request') expect(await quiet(run(q.quoteId, key))).toMatchObject(withFinance);
    else await sweep();
    expect([await stateOf(key), await journals(settleKey(key)), await cases(key)]).toEqual(['submitted', 0, ['reserve_returned']]);
    // Only the correction moved money: the ten dollars came back.
    expect((await usd()) - before).toBe(where === 'the request' ? 0n : 1_000n);
  });
});

describe('a correction of a conversion reserve (T-1968)', () => {
  const finance = () => ({ partyId: uuidv7(), role: 'finance' });
  const svcOf = () => new LedgerCorrections(db, app.services.approvals, app.services.ledger, app.services.audit);
  let n = 0;
  const propose = (id: string) => svcOf().propose({ journalId: id, reason: 'wrong wallet', idempotencyKey: `t1968-correction-${++n}` }, finance(), now);
  const approveTwice = async (id: string) => {
    await svcOf().approve(id, finance(), now);
    return svcOf().approve(id, finance(), now);
  };
  /** A request as one made before the rule: it was never checked when it was asked. */
  const unchecked = async (id: string) => (await app.services.approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t1968-unchecked-${++n}`, scope: 'platform', requestedBy: finance(), payload: { journalId: id, reason: 'wrong wallet' } }, now)).id;
  const open = { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('has not ended') };
  const paid = { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('paid out of its reserve') };
  const final = { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('is final') };

  it('is refused while the conversion is open, when asked and when approved', async () => {
    await unasked('cr-open');
    const id = await journalId(reserveKey('cr-open'));
    expect(await quiet(propose(id))).toMatchObject(open);
    expect(await quiet(approveTwice(await unchecked(id)))).toMatchObject(open);
    expect(await reversals(id)).toBe(0);
  });

  it('is refused while the settlement is in force, and taken once that is corrected', async () => {
    const q = await quoteFor('cr-paid');
    await run(q.quoteId, 'cr-paid');
    const id = await journalId(reserveKey('cr-paid'));
    expect(await quiet(propose(id))).toMatchObject(paid);
    expect(await quiet(approveTwice(await unchecked(id)))).toMatchObject(paid);
    expect(await reversals(id)).toBe(0);
    await approveTwice((await propose(await journalId(settleKey('cr-paid')))).id);
    await approveTwice((await propose(id)).id);
    expect(await reversals(id)).toBe(1);
  });

  const stays = { code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining('stays corrected') };
  /** A settled conversion whose settlement is corrected. */
  const unsettled = async (key: string) => {
    const q = await quoteFor(key);
    await run(q.quoteId, key);
    const settle = await journalId(settleKey(key));
    const back = (await approveTwice((await propose(settle)).id)).reversal!.journalId;
    return { reserve: await journalId(reserveKey(key)), back };
  };

  it('a corrected settlement is not put back in force once the reserve is corrected, when asked and when approved', async () => {
    const c = await unsettled('cr-again');
    const early = await unchecked(c.back);
    await approveTwice((await propose(c.reserve)).id);
    const before = await usd();
    expect(await quiet(propose(c.back))).toMatchObject(stays);
    expect(await quiet(approveTwice(early))).toMatchObject(stays);
    expect([await reversals(c.back), await usd()]).toEqual([0, before]);
  });

  it('a corrected settlement is put back while the reserve is in force, which then refuses the reserve; taken out again, the reserve is taken', async () => {
    const c = await unsettled('cr-put-back');
    const again = (await approveTwice((await propose(c.back)).id)).reversal!.journalId;
    expect(await quiet(propose(c.reserve))).toMatchObject(paid);
    const out = (await approveTwice((await propose(again)).id)).reversal!.journalId;
    await approveTwice((await propose(c.reserve)).id);
    expect(await quiet(propose(out))).toMatchObject(stays);
    expect([await reversals(c.reserve), await reversals(out)]).toEqual([1, 0]);
  });

  it('a settlement left in force over a returned reserve can still be taken out', async () => {
    const q = await quoteFor('cr-legacy');
    await run(q.quoteId, 'cr-legacy');
    await correct('cr-legacy');
    const done = await approveTwice((await propose(await journalId(settleKey('cr-legacy')))).id);
    expect(done.reversal).toBeDefined();
  });

  it('is taken after a failure while the reserve is in force, and is then final', async () => {
    await stranded('cr-failed');
    const id = await journalId(reserveKey('cr-failed'));
    const before = await usd();
    const done = await approveTwice((await propose(id)).id);
    expect([done.reversal !== undefined, (await usd()) - before]).toEqual([true, 1_000n]);
    const back = done.reversal!.journalId;
    expect(await quiet(propose(back))).toMatchObject(final);
    expect(await quiet(approveTwice(await unchecked(back)))).toMatchObject(final);
    expect([await reversals(back), await itemOf('cr-failed')]).toEqual([0, expect.objectContaining({ state: 'not_converted', setAside: false })]);
  });

  it('is refused for a reserve already returned, and so is a correction of that return', async () => {
    await stranded('cr-returned');
    await sweep();
    const id = await journalId(reserveKey('cr-returned'));
    expect(await quiet(propose(id))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'Journal already reversed' });
    expect(await quiet(propose(await journalId(unreserveKey('cr-returned'))))).toMatchObject(final);
  });

  it("leaves another journal under a key ending ':reserve' as it was", async () => {
    const s = app.services;
    const j = await s.ledger.post({ idempotencyKey: `${uuidv7(now)}:reserve`, kind: 'adjustment', postings: [
      { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 1n },
      { accountId: await s.accounts.memberAccount(member, 'wallet', 'USD'), currency: 'USD', amountMinor: -1n },
    ] });
    const done = await approveTwice((await propose(j.id)).id);
    expect(done.reversal).toBeDefined();
  });
});

// The repair step, once it no longer selects a returned reserve: what it cannot do is a failed row like the other steps'.
describe('the reserve repair counts an unexpected failure (T-1968)', () => {
  const quietLog = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  it('logs the row, does the rest of the run and rejects', async () => {
    await sweep();
    await stranded('rp-broken');
    await stranded('rp-after');
    const reserve = await journalId(reserveKey('rp-broken'));
    const id = (await app.services.transfers.byKey('rp-broken'))!.id;
    const { ledger } = app.services;
    const reverse = ledger.reverse.bind(ledger);
    const spy = vi.spyOn(ledger, 'reverse').mockImplementation(async (...args) => {
      if (args[0] === reserve) throw new Error('database gone for one row');
      return reverse(...args);
    });
    const warn = quietLog();
    const swept = await quiet(sweep());
    const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as object);
    warn.mockRestore();
    spy.mockRestore();
    expect(swept).toMatchObject({ name: 'SweepRowsFailed', message: '1 conversion(s) could not be swept' });
    expect(logged).toEqual([{ level: 'warn', event: 'fx_sweep_row_failed', transferId: id, error: 'Error' }]);
    expect([await journals(unreserveKey('rp-broken')), await journals(unreserveKey('rp-after'))]).toEqual([0, 1]);
    await sweep();
    expect(await journals(unreserveKey('rp-broken'))).toBe(1);
  });

  it('a refusal that only means the conversion moved on is neither logged nor counted', async () => {
    await sweep();
    await stranded('rp-moved');
    const { ledger } = app.services;
    const reverse = ledger.reverse.bind(ledger);
    const spy = vi.spyOn(ledger, 'reverse').mockImplementationOnce(async (...args) => {
      await db.query(`update ops.transfer set state = 'settled' where idempotency_key = 'rp-moved'`);
      return reverse(...args);
    });
    const warn = quietLog();
    expect(await quiet(sweep())).toEqual(expect.any(Array));
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    spy.mockRestore();
    expect(await journals(unreserveKey('rp-moved'))).toBe(0);
  });
});
