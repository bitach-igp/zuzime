// T-1970 (REQ-FX-001, REQ-LED-001, REQ-ADM-002): finance ends a conversion whose reserve a ledger correction returned: proposed by one
// finance person, approved by two others, over the HTTP dispatcher and PGlite, with a scripted vendor.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { runLoad } from '../wallet/loads.ts';
import { FX_UNCLEAR_CASE_AFTER_MS, FxService, reserveKey, settleKey, STALE_CONVERSION_MS } from './service.ts';
import { FxConversionEnds } from './finance-end.ts';
import { approveOwn, stateDeployment } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let svc: FxService;
/** A second instance, as a second worker: its sweep has a cursor of its own. */
let other: FxService;
/** Another instance: its sweep starts from the first conversion. */
let fresh: () => FxService;
let privateKey: CryptoKey;
let now = new Date('2026-11-10T09:00:00Z');
let member = '';
let seq = 0;

/** The FX simulator behind a switch; `during` runs while a request is at the vendor, after the vendor has filled. */
const vendor = {
  mode: 'ok' as 'ok' | 'outage',
  during: undefined as undefined | { key: string; run: () => Promise<void> },
  /** Keys the vendor refuses, and every key it was asked to fill. */
  refused: new Set<string>(),
  asked: [] as string[],
  quote: (input: Parameters<FxPort['quote']>[0]) => host.simulators.fx.quote(input),
  convert: async (quoteId: string, key: string) => {
    vendor.asked.push(key);
    if (vendor.refused.has(key)) throw new FxError('VALIDATION_FAILED', 'scripted refusal');
    if (vendor.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
    const filled = await host.simulators.fx.convert(quoteId, key);
    if (vendor.during?.key === key) {
      const { run } = vendor.during;
      vendor.during = undefined;
      await run();
      if (vendor.refused.has(key)) throw new FxError('VALIDATION_FAILED', 'scripted refusal');
    }
    return filled;
  },
};

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(now.toISOString()) as AdvanceableClock);
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972506000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  member = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(90_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-usd', now);
  const deps = { db, port: vendor, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags };
  svc = new FxService(deps);
  other = new FxService(deps);
  fresh = () => new FxService(deps);
}, 60_000);
afterAll(async () => db.close());

const tick = (ms = 61_000) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
const quiet = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
const sweep = (by = STALE_CONVERSION_MS + 1) => svc.voidStale(new Date(now.getTime() + by));
/** A sweep an hour on while the vendor still does not answer: it opens the ordinary case. */
const unansweredSweep = async () => {
  vendor.mode = 'outage';
  await sweep(FX_UNCLEAR_CASE_AFTER_MS + 1);
  vendor.mode = 'ok';
};

type Answer = { status: number; body?: unknown };
const body = (r: Answer) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async (method: string, url: string, payload: unknown, who: string, roles: string[] = ['finance'], headers: Record<string, string> = {}, stepUp = true): Promise<Answer> => {
  const bearer = { authorization: `Bearer ${await (await staffFor(db, who, roles, { key: privateKey, now })).token(now)}`, ...headers };
  return dispatch(app, { method, url, headers: stepUp ? await stepUpHeaders(app.services.identity, bearer, now) : bearer, rawBody: payload === undefined ? '' : JSON.stringify(payload), now });
};
const PATH = '/v1/admin/fx/conversion-ends';
const ask = (transferId: string, over: Record<string, unknown> = {}, who = 'fin-1', key = `end-key-${++seq}`) =>
  call('POST', PATH, { transferId, reason: 'the statement shows no fill', vendorFilled: false, statementReference: 'ST-2026-11', ...over }, who, ['finance'], { 'idempotency-key': key });
const approve = (id: string, who: string) => call('POST', `${PATH}/${id}/approve`, undefined, who);
/** Proposed and approved by two others; the last answer. */
async function end(transferId: string, over: Record<string, unknown> = {}): Promise<Answer> {
  const asked = await ask(transferId, over);
  expect(asked.status).toBe(201);
  expect((await approve(body(asked)['id'] as string, 'fin-2')).status).toBe(200);
  return approve(body(asked)['id'] as string, 'fin-3');
}

/** A conversion asked of the vendor and unanswered: submitted, its reserve held. */
async function unanswered(): Promise<{ key: string; id: string; quoteId: string }> {
  const key = `fx-end-${++seq}`;
  tick();
  await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
  const q = await svc.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, now);
  vendor.mode = 'outage';
  await quiet(svc.convert(member, { quoteId: q.quoteId }, key, now));
  vendor.mode = 'ok';
  return { key, id: (await app.services.transfers.byKey(key))!.id, quoteId: q.quoteId };
}
const journalId = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [key])).rows[0]?.id;
/** A reversal of the reserve past the rule that refuses it while the conversion is open: as one made before the rule was. */
const correct = async (key: string) => app.services.ledger.reverse((await journalId(reserveKey(key)))!, `${uuidv7(now)}:reverse`, { effectiveAt: now });
/** Unanswered, its reserve returned, and the sweep has opened the case. */
async function returned() {
  const c = await unanswered();
  await correct(c.key);
  await sweep();
  return c;
}
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, args)).rows[0]!.n;
const journals = () => count('ledger.journal');
const stateOf = async (key: string) => (await app.services.transfers.byKey(key))!.state;
const casesOf = async (id: string) =>
  (await db.query<{ dedupe_key: string; status: string; assigned_to: string | null; decided_by: string | null; decision_note: string | null }>(`select dedupe_key, status, assigned_to, decided_by, decision_note from ops.case where payload->>'transferId' = $1 order by dedupe_key`, [id])).rows.map((r) => ({ ...r, reason: r.dedupe_key.split(':')[2] ?? 'first' }));
const audits = (id: string) => count(`audit.entry where action = 'fx_conversion.end' and subject = $1`, [`transfer:${id}`]);
const usd = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'USD')!.available.minor;

describe('asking finance to end a conversion (T-1970)', () => {
  it('takes finance, a step-up, a key, a reason and the statement; a replay is the same request', async () => {
    const c = await returned();
    const good = { transferId: c.id, reason: 'no fill', vendorFilled: false, statementReference: 'ST-1' };
    const key = { 'idempotency-key': 'end-key-fixed' };
    expect((await call('POST', PATH, good, 'ops-1', ['ops'], key)).status).toBe(403);
    expect(body(await call('POST', PATH, good, 'fin-1', ['finance'], key, false))['code']).toBe('STEP_UP_REQUIRED');
    // The service holds the rule too, whatever stands in front of it.
    const ends = new FxConversionEnds(db, app.services.approvals, app.services.audit, 'IL');
    await expect(ends.propose({ ...good, idempotencyKey: 'end-key-direct' }, { partyId: uuidv7(now), role: 'ops' }, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const bad of [{ reason: ' ' }, { statementReference: ' ' }, { vendorFilled: 'no' }, { transferId: 'x' }]) expect((await call('POST', PATH, { ...good, ...bad }, 'fin-1', ['finance'], key)).status).toBe(422);
    const first = await call('POST', PATH, good, 'fin-1', ['finance'], key);
    expect(first.status).toBe(201);
    expect(body(first)).toMatchObject({ ...good, status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: staffOf(db, 'fin-1').staffId });
    expect(body(await call('POST', PATH, good, 'fin-1', ['finance'], key))['id']).toBe(body(first)['id']);
    expect((await call('GET', `${PATH}?transferId=${c.id}`, undefined, 'fin-2')).body).toMatchObject({ items: [{ id: body(first)['id'] }] });
  });

  it('is refused without the returned-reserve case, and while the reserve is held', async () => {
    const held = await unanswered();
    expect((await ask(held.id)).status).toBe(409);
    await unansweredSweep();
    expect((await ask(held.id)).status).toBe(409);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'fx_conversion_unclear', $2, 'high', 'open', '{}', $3)`, [uuidv7(now), `fx_conversion_unclear:${held.id}:reserve_returned`, now]);
    expect((await ask(held.id)).status).toBe(409);
    const unswept = await unanswered();
    await correct(unswept.key);
    expect((await ask(unswept.id)).status).toBe(409);
    expect((await ask(uuidv7())).status).toBe(404);
    expect(await stateOf(held.key)).toBe('submitted');
  });
});

describe('ending it (T-1970)', () => {
  it('takes two people other than the proposer; then it is failed, the case resolved and audited, and nothing is posted', async () => {
    const c = await returned();
    const before = [await journals(), await usd()];
    const id = body(await ask(c.id))['id'] as string;
    expect((await approve(id, 'fin-1')).status).toBe(403);
    expect(body(await approve(id, 'fin-2'))).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect([await stateOf(c.key), await audits(c.id)]).toEqual(['submitted', 0]);
    expect(body(await approve(id, 'fin-3'))).toMatchObject({ status: 'approved', ended: { state: 'failed' } });
    expect([await stateOf(c.key), await audits(c.id), await journals(), await usd()]).toEqual(['failed', 1, ...before]);
    expect(await casesOf(c.id)).toMatchObject([{ reason: 'reserve_returned', status: 'resolved', decided_by: staffOf(db, 'fin-3').staffId, decision_note: expect.stringContaining('ST-2026-11') }]);
    const listed = (await svc.list(member)).items.find((x) => x.id === c.id);
    expect(listed).toMatchObject({ state: 'not_converted', setAside: false });
    expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ code: 'QUOTE_EXPIRED' });
    // Again, and after a sweep: the same answer and nothing more.
    expect(body(await approve(id, 'fin-3'))).toMatchObject({ ended: { state: 'failed' } });
    expect((await approve(id, 'fin-1')).status).toBe(403);
    await sweep();
    expect([await audits(c.id), await journals(), (await casesOf(c.id)).length]).toEqual([1, before[0], 1]);
  });

  it('a fill on the statement is booked nowhere and opens one case for it', async () => {
    const c = await returned();
    const before = await journals();
    expect(body(await end(c.id, { vendorFilled: true, reason: 'filled on the statement' }))).toMatchObject({ ended: { state: 'failed' } });
    expect(await journals()).toBe(before);
    expect(await casesOf(c.id)).toMatchObject([{ reason: 'filled_after_end', status: 'open' }, { reason: 'reserve_returned', status: 'resolved' }]);
    const queue = (await call('GET', '/v1/admin/cases?kind=fx_conversion_unclear&status=open', undefined, 'fin-2')).body as { items: { summary: string; payload: { transferId: string } }[] };
    expect(queue.items.find((x) => x.payload.transferId === c.id)!.summary).toContain('filled after the conversion ended');
  });

  it('with the settlement journal posted it ends settled, with that journal', async () => {
    const key = `fx-end-${++seq}`;
    tick();
    await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
    const q = await svc.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, now);
    const { transfers } = app.services;
    const apply = transfers.apply.bind(transfers);
    transfers.apply = async (id, event, when, extra) => {
      if (event === 'settle') throw new Error('the process stopped');
      return apply(id, event, when, extra);
    };
    await quiet(svc.convert(member, { quoteId: q.quoteId }, key, now));
    transfers.apply = apply;
    const id = (await transfers.byKey(key))!.id;
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'fx_conversion_unclear', $2, 'high', 'open', '{}', $3)`, [uuidv7(now), `fx_conversion_unclear:${id}:reserve_returned`, now]);
    const before = await journals();
    expect(body(await end(id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'settled' } });
    expect([await stateOf(key), (await transfers.byKey(key))!.journalId, await journals()]).toEqual(['settled', await journalId(settleKey(key)), before]);
    expect((await db.query(`select 1 from ops.case where dedupe_key = $1`, [`fx_conversion_unclear:${id}:filled_after_end`])).rows).toEqual([]);
  });

  it('a request made before the conversion ended another way changes nothing when approved; a withdrawn one cannot be approved', async () => {
    const c = await returned();
    const early = body(await ask(c.id, { vendorFilled: true }, 'fin-4'))['id'] as string;
    await approve(early, 'fin-2');
    const withdrawn = body(await ask(c.id))['id'] as string;
    expect(body(await call('POST', `${PATH}/${withdrawn}/reject`, { reason: 'asked twice' }, 'fin-1'))).toMatchObject({ status: 'rejected' });
    expect((await approve(withdrawn, 'fin-2')).status).toBe(409);
    await end(c.id);
    const before = [await journals(), await audits(c.id), (await casesOf(c.id)).length];
    expect((await approve(early, 'fin-3')).status).toBe(409);
    expect((await approve(early, 'fin-5')).status).toBe(409);
    expect([await journals(), await audits(c.id), (await casesOf(c.id)).length]).toEqual(before);
    expect((await ask(c.id)).status).toBe(409);
  });
});

describe("the vendor's late answer (T-1970)", () => {
  /** While a request holds a fill in its hand: the reserve is corrected, the sweep opens the case and finance ends the conversion. */
  const endMeanwhile = (key: string) => async () => {
    await correct(key);
    await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
    expect(body(await end((await app.services.transfers.byKey(key))!.id))).toMatchObject({ ended: { state: 'failed' } });
  };

  it.each(['the member\'s retry', 'the sweep'])('a fill that reaches %s after the end posts nothing and opens one case', async (who) => {
    const c = await unanswered();
    vendor.during = { key: c.key, run: endMeanwhile(c.key) };
    if (who === 'the sweep') await sweep();
    else expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'QUOTE_EXPIRED' });
    expect([await stateOf(c.key), await journalId(settleKey(c.key))]).toEqual(['failed', undefined]);
    expect(await casesOf(c.id)).toMatchObject([{ reason: 'filled_after_end', status: 'open' }, { reason: 'reserve_returned', status: 'resolved' }]);
  });
});

describe('an end met by a request that was at the vendor (T-1970)', () => {
  const endIt = async (key: string) => {
    await correct(key);
    await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
    expect(body(await end((await app.services.transfers.byKey(key))!.id))).toMatchObject({ ended: { state: 'failed' } });
  };

  it('a refusal that arrives after the end is answered as a replay is', async () => {
    const c = await unanswered();
    vendor.during = {
      key: c.key,
      run: async () => {
        await endIt(c.key);
        vendor.refused.add(c.key);
      },
    };
    expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'QUOTE_EXPIRED' });
  });

  it('an end between the journal and the settlement is answered as a replay is', async () => {
    const c = await unanswered();
    const { transfers } = app.services;
    const apply = transfers.apply.bind(transfers);
    const get = transfers.get.bind(transfers);
    // The settlement posts, is reversed, its amount is returned and finance ends it, all before this request settles the transfer.
    transfers.apply = async (id, event, when, extra) => {
      if (event !== 'settle') return apply(id, event, when, extra);
      transfers.apply = apply;
      await app.services.ledger.reverse((await journalId(settleKey(c.key)))!, `${uuidv7(now)}:reverse`, { effectiveAt: now });
      await correct(c.key);
      await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
      expect(body(await end(c.id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'failed' } });
      return apply(id, event, when, extra);
    };
    try {
      expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'QUOTE_EXPIRED' });
    } finally {
      transfers.apply = apply;
      transfers.get = get;
    }
  });
});

describe('a kept fill and a later refusal (T-1970)', () => {
  /** The vendor fills, the fill is kept, and the process stops before the journal. */
  async function keptNotPosted() {
    const c = await unanswered();
    const before = (await usd()) + 1000n;
    const { ledger } = app.services;
    const post = ledger.post.bind(ledger);
    ledger.post = async (journal, ...rest) => {
      if (journal.idempotencyKey === settleKey(c.key)) throw new Error('the process stopped');
      return post(journal, ...rest);
    };
    try {
      await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    } finally {
      ledger.post = post;
    }
    expect([await fills(c.id).then((f) => f.length), await journalId(settleKey(c.key))]).toEqual([1, undefined]);
    return { ...c, before };
  }

  it.each(['the member\'s retry', 'the sweep'])('refused to %s: failed, the amount returned once, and one case carries the fill', async (who) => {
    const c = await keptNotPosted();
    vendor.refused.add(c.key);
    if (who === 'the sweep') await fresh().voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1), STALE_CONVERSION_MS, 100, 1000);
    else expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'VALIDATION_FAILED' });
    expect([await stateOf(c.key), await usd()]).toEqual(['failed', c.before]);
    expect(await caseRow(c.id, 'filled_after_end')).toMatchObject({ status: 'open', payload: { reason: 'filled_after_end', vendorFill: FILL } });
  });
});

const caseRow = async (id: string, reason = 'reserve_returned') =>
  (await db.query<{ id: string; status: string; decided_by: string | null; payload: Record<string, any> }>(`select id, status, decided_by, payload from ops.case where dedupe_key = $1`, [`fx_conversion_unclear:${id}:${reason}`])).rows[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
const FILL = { total: { minor: expect.stringMatching(/^[1-9]\d*$/), currency: 'ILS' }, rate: expect.stringMatching(/^\d+\.\d{6}$/) };
const fills = async (id: string) =>
  (await db.query<{ total_minor: string; currency: string; external_id: string }>(
    `select f.total_minor::text, f.currency, r.external_id from ops.fx_hedge_fill f join ops.fx_hedge_attempt a on a.id = f.attempt_id
       join ops.external_ref r on r.entity_type = 'fx_hedge_fill' and r.entity_id = a.id where a.transfer_id = $1`, [id])).rows;

describe('a fill the vendor gave is kept (T-1970)', () => {
  it.each(['the member\'s retry', 'the sweep'])('learnt by %s before the end: kept, shown on the case, "no fill" refused, and the end opens its case', async (who) => {
    const c = await unanswered();
    vendor.during = { key: c.key, run: async () => void (await correct(c.key)) };
    if (who === 'the sweep') await sweep();
    else expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const kept = await fills(c.id);
    expect(kept).toMatchObject([{ currency: 'ILS', external_id: expect.any(String) }]);
    const opened = await caseRow(c.id);
    expect(opened.payload['vendorFill']).toEqual(FILL);
    expect(opened.payload['vendorFill'].total.minor).toBe(kept[0]!.total_minor);
    expect(JSON.stringify(opened.payload)).not.toContain(kept[0]!.external_id);
    const queue = (await call('GET', '/v1/admin/cases?kind=fx_conversion_unclear&status=open', undefined, 'fin-2')).body as { items: { id: string; summary: string }[] };
    expect(queue.items.find((x) => x.id === opened.id)!.summary).toContain('vendor filled');
    const refused = await ask(c.id);
    expect([refused.status, body(refused)['reason']]).toEqual([409, 'fill_known']);
    expect(body(await end(c.id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'failed' } });
    expect((await caseRow(c.id, 'filled_after_end')).payload['vendorFill']).toEqual(FILL);
  });

  it('learnt after the case was opened: added to the case, and a "no fill" request made earlier ends nothing', async () => {
    const c = await unanswered();
    let early = '';
    vendor.during = {
      key: c.key,
      run: async () => {
        await correct(c.key);
        await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
        expect((await caseRow(c.id)).payload).not.toHaveProperty('vendorFill');
        early = body(await ask(c.id))['id'] as string;
        expect((await approve(early, 'fin-2')).status).toBe(200);
      },
    };
    await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    const opened = await caseRow(c.id);
    expect(opened.payload).toMatchObject({ vendorFill: FILL, summary: expect.stringContaining('filled it') });
    const refused = await approve(early, 'fin-3');
    expect([refused.status, body(refused)['reason']]).toEqual([409, 'fill_known']);
    expect([await stateOf(c.key), (await caseRow(c.id)).status, await audits(c.id)]).toEqual(['submitted', 'open', 0]);
  });

  it('learnt after an end with "no fill": kept, and one case carries it', async () => {
    const c = await unanswered();
    vendor.during = {
      key: c.key,
      run: async () => {
        await correct(c.key);
        await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
        expect(body(await end(c.id))).toMatchObject({ ended: { state: 'failed' } });
      },
    };
    await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    expect(await fills(c.id)).toHaveLength(1);
    expect(await caseRow(c.id, 'filled_after_end')).toMatchObject({ status: 'open', payload: { vendorFill: FILL } });
  });

  it('an end between the refused settlement and its answer is answered to the member as a failed conversion', async () => {
    const c = await unanswered();
    const { transfers } = app.services;
    const get = transfers.get.bind(transfers);
    vendor.during = {
      key: c.key,
      run: async () => {
        await correct(c.key);
        await other.voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1));
        transfers.get = async (id) => {
          const seen = await get(id);
          transfers.get = get;
          expect(body(await end(c.id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'failed' } });
          return seen;
        };
      },
    };
    expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'QUOTE_EXPIRED' });
    transfers.get = get;
  });
});

describe('what finance does is written down (T-1970)', () => {
  const entries = async (id: string) =>
    (await db.query<{ action: string; actor_id: string }>(`select action, actor_id from audit.entry where subject = $1 order by seq`, [`transfer:${id}`])).rows.map((r) => [r.action, r.actor_id]);
  const who = (name: string) => staffOf(db, name).staffId;

  it('the proposal, each approval and the end; a replay and a refused approval add nothing', async () => {
    const c = await returned();
    const id = body(await ask(c.id, {}, 'fin-1', 'end-key-audit'))['id'] as string;
    await ask(c.id, {}, 'fin-1', 'end-key-audit');
    await approve(id, 'fin-1');
    expect(await entries(c.id)).toEqual([['fx_conversion.propose', who('fin-1')]]);
    await approve(id, 'fin-2');
    await approve(id, 'fin-2');
    expect(await entries(c.id)).toEqual([['fx_conversion.propose', who('fin-1')], ['fx_conversion.approve', who('fin-2')]]);
    await approve(id, 'fin-3');
    expect(await entries(c.id)).toEqual([['fx_conversion.propose', who('fin-1')], ['fx_conversion.approve', who('fin-2')], ['fx_conversion.approve', who('fin-3')], ['fx_conversion.end', who('fin-3')]]);
  });

  it('a rejection, with its reason', async () => {
    const c = await returned();
    const id = body(await ask(c.id))['id'] as string;
    await call('POST', `${PATH}/${id}/reject`, { reason: 'the wrong statement' }, 'fin-2');
    expect((await entries(c.id)).map((e) => e[0])).toEqual(['fx_conversion.propose', 'fx_conversion.reject']);
    expect((await db.query(`select 1 from audit.entry where action = 'fx_conversion.reject' and reason = 'the wrong statement'`)).rows).toHaveLength(1);
  });

  it('a key used again for another answer or statement is refused', async () => {
    const c = await returned();
    const first = await ask(c.id, {}, 'fin-1', 'end-key-same');
    expect(first.status).toBe(201);
    for (const other of [{ vendorFilled: true }, { statementReference: 'ST-other' }]) expect((await ask(c.id, other, 'fin-1', 'end-key-same')).status, JSON.stringify(other)).toBe(409);
    expect(body(await ask(c.id, { statementReference: ' ST-2026-11 ' }, 'fin-1', 'end-key-same'))['id']).toBe(body(first)['id']);
  });
});

describe('a settlement posted and the reserve returned (T-1970)', () => {
  /** The settlement is posted and the process stops before the transfer settles; then the reserve is returned and the case stands. */
  async function bothSides() {
    const key = `fx-end-${++seq}`;
    tick();
    await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
    const q = await svc.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, now);
    const { transfers } = app.services;
    const apply = transfers.apply.bind(transfers);
    transfers.apply = async (id, event, when, extra) => {
      if (event === 'settle') throw new Error('the process stopped');
      return apply(id, event, when, extra);
    };
    await quiet(svc.convert(member, { quoteId: q.quoteId }, key, now));
    transfers.apply = apply;
    const id = (await transfers.byKey(key))!.id;
    await correct(key);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'fx_conversion_unclear', $2, 'high', 'open', $3, $4)`, [uuidv7(now), `fx_conversion_unclear:${id}:reserve_returned`, JSON.stringify({ transferId: id, reason: 'reserve_returned' }), now]);
    return { key, id, quoteId: q.quoteId };
  }
  const reverseSettlement = async (key: string) => app.services.ledger.reverse((await journalId(settleKey(key)))!, `${uuidv7(now)}:reverse`, { effectiveAt: now });

  it('is not ended: the answer says which correction comes first, and the case stays open', async () => {
    const c = await bothSides();
    const refused = await ask(c.id, { vendorFilled: true });
    expect(refused.status).toBe(409);
    expect(body(refused)).toMatchObject({ reason: 'settlement_in_force', detail: expect.stringContaining('correct the settlement journal first') });
    expect([await stateOf(c.key), (await caseRow(c.id)).status]).toEqual(['submitted', 'open']);
  });

  it('with the settlement itself reversed it ends failed, the fill on a case of its own; nothing settles it first', async () => {
    const c = await bothSides();
    await reverseSettlement(c.key);
    await sweep();
    await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    expect(await stateOf(c.key)).toBe('submitted');
    expect(body(await ask(c.id))['reason']).toBe('fill_known');
    expect(body(await end(c.id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'failed' } });
    expect((await caseRow(c.id, 'filled_after_end')).status).toBe('open');
  });
});

describe('a case closed by hand while the conversion is open (T-1970)', () => {
  const close = async (caseId: string) => expect((await call('POST', `/v1/admin/cases/${caseId}/decisions`, { decision: 'resolved', note: 'closed by hand' }, 'fin-2')).status).toBe(200);
  const reopened = { status: 'open', decided_by: null, payload: { reopened: { was: 'resolved', resolution: 'closed by hand' } } };

  it.each(['the sweep', 'a request to end it'])('is opened again by %s', async (how) => {
    const c = await returned();
    await close((await caseRow(c.id)).id);
    if (how === 'the sweep') await sweep();
    else expect((await ask(c.id)).status).toBe(201);
    expect(await caseRow(c.id)).toMatchObject(reopened);
    expect((await db.query(`select 1 from audit.entry where action = 'case.reopen' and subject = $1`, [(await caseRow(c.id)).id])).rows).toHaveLength(1);
  });

  it('stays closed once the conversion has ended', async () => {
    const c = await returned();
    await end(c.id);
    await sweep();
    expect((await ask(c.id)).status).toBe(409);
    expect((await caseRow(c.id)).status).toBe('resolved');
  });
});

describe('the case that supersedes one being investigated (T-1970)', () => {
  it.each(['assigned', 'unassigned'])('an %s case: the new one keeps its assignee, and the audit log names the new case', async (how) => {
    const c = await unanswered();
    await unansweredSweep();
    const first = (await db.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [`fx_conversion_unclear:${c.id}`])).rows[0]!.id;
    if (how === 'assigned') expect((await call('POST', `/v1/admin/cases/${first}/assign`, undefined, 'fin-2')).status).toBe(200);
    await correct(c.key);
    await sweep();
    await sweep();
    const second = (await db.query<{ id: string; status: string; assigned_to: string | null; assigned_at: unknown }>('select id, status, assigned_to, assigned_at from ops.case where dedupe_key = $1', [`fx_conversion_unclear:${c.id}:reserve_returned`])).rows[0]!;
    expect([second.status, second.assigned_to, second.assigned_at === null]).toEqual(how === 'assigned' ? ['investigating', staffOf(db, 'fin-2').staffId, false] : ['open', null, true]);
    const audit = (await db.query<{ payload: { supersededBy: string } }>(`select payload from audit.entry where action = 'case.supersede' and subject = $1`, [first])).rows;
    expect(audit.map((a) => a.payload.supersededBy)).toEqual([second.id]);
    if (how === 'assigned') {
      await end(c.id);
      expect((await casesOf(c.id)).find((x) => x.reason === 'reserve_returned')!.assigned_to).toBe(staffOf(db, 'fin-2').staffId);
    }
  });
});

describe('after a settlement is corrected (T-1970)', () => {
  it('the correction names the reserve to correct next, until it is corrected', async () => {
    const key = `fx-end-${++seq}`;
    tick();
    await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
    const q = await svc.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, now);
    await svc.convert(member, { quoteId: q.quoteId }, key, now);
    const correction = async (journal: string) => {
      const p = body(await call('POST', '/v1/admin/ledger-corrections', { journalId: journal, reason: 'wrong' }, 'fin-1', ['finance'], { 'idempotency-key': `corr-key-${++seq}` }));
      await approve2(p['id'] as string);
      return body(await call('GET', '/v1/admin/ledger-corrections', undefined, 'fin-1'))['items'].find((x: { id: string }) => x.id === p['id']);
    };
    const approve2 = async (id: string) => {
      for (const who of ['fin-2', 'fin-3']) expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, who)).status).toBe(200);
    };
    const settle = await correction((await journalId(settleKey(key)))!);
    expect(settle.reserveToCorrect).toBe(await journalId(reserveKey(key)));
    const reserve = await correction(settle.reserveToCorrect as string);
    expect(reserve).not.toHaveProperty('reserveToCorrect');
    expect(body(await call('GET', '/v1/admin/ledger-corrections', undefined, 'fin-1'))['items'].find((x: { id: string }) => x.id === settle.id)).not.toHaveProperty('reserveToCorrect');
  });
});

describe('a settlement reversed while the amount is still set aside (T-1970)', () => {
  const sweepAll = () => fresh().voidStale(new Date(now.getTime() + STALE_CONVERSION_MS + 1), STALE_CONVERSION_MS, 100, 1000);
  const ils = async () => (await app.services.accounts.purses(member)).find((p) => p.currency === 'ILS')!.available.minor;
  const reverse = async (journalKey: string) => app.services.ledger.reverse((await journalId(journalKey))!, `${uuidv7(now)}:reverse`, { effectiveAt: now });
  /** Runs `body` while no transfer can be settled: the process stops between the journal and the transfer. */
  const stoppingAtSettle = async (body: () => Promise<unknown>) => {
    const { transfers } = app.services;
    const apply = transfers.apply.bind(transfers);
    transfers.apply = async (id, event, when, extra) => {
      if (event === 'settle') throw new Error('the process stopped');
      return apply(id, event, when, extra);
    };
    try {
      await body();
    } finally {
      transfers.apply = apply;
    }
  };
  async function posted() {
    const key = `fx-end-${++seq}`;
    tick();
    await app.services.rates.publishFromPort('USD/ILS', 3_710_000n, now);
    const q = await svc.quote(member, { from: { minor: '1000', currency: 'USD' }, to: 'ILS' }, `${key}-q`, now);
    const before = { usd: await usd(), ils: await ils() };
    await stoppingAtSettle(() => quiet(svc.convert(member, { quoteId: q.quoteId }, key, now)));
    return { key, id: (await app.services.transfers.byKey(key))!.id, quoteId: q.quoteId, before };
  }
  async function reversed() {
    const c = await posted();
    await reverse(settleKey(c.key));
    return c;
  }
  const untouched = async (c: { key: string; id: string; before: { usd: bigint; ils: bigint } }) => {
    expect([await stateOf(c.key), await journalId(`${c.key}:unreserve`), await usd(), await ils()]).toEqual(['submitted', undefined, c.before.usd - 1000n, c.before.ils]);
    expect(await caseRow(c.id, 'settlement_reversed')).toMatchObject({ status: 'open', payload: { reason: 'settlement_reversed', reserveJournalId: await journalId(reserveKey(c.key)) } });
  };

  describe.each(['would fill', 'would refuse'])('a vendor that %s', (vendorWould) => {
    const script = (key: string) => void (vendorWould === 'would refuse' && vendor.refused.add(key));

    it('the sweep asks it nothing, moves nothing and opens a case for finance', async () => {
      const c = await reversed();
      script(c.key);
      const asked = vendor.asked.filter((k) => k === c.key).length;
      await sweepAll();
      await sweepAll();
      expect(vendor.asked.filter((k) => k === c.key)).toHaveLength(asked);
      await untouched(c);
    });

    it("the member's retry is refused with the same outcome", async () => {
      const c = await reversed();
      script(c.key);
      expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError', code: 'IDEMPOTENCY_CONFLICT' });
      await untouched(c);
    });
  });

  describe.each(['the member\'s retry', 'the sweep'])('posted and reversed while %s was at the vendor', (who) => {
    const run = async (then: 'fills' | 'refuses') => {
      const c = await unanswered();
      const before = { usd: (await usd()) + 1000n, ils: await ils() };
      vendor.during = {
        key: c.key,
        run: async () => {
          await stoppingAtSettle(() => quiet(sweepAll()));
          await reverse(settleKey(c.key));
          if (then === 'refuses') vendor.refused.add(c.key);
        },
      };
      if (who === 'the sweep') await quiet(sweepAll());
      else expect(await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now))).toMatchObject({ name: 'DomainError' });
      expect(vendor.during).toBeUndefined();
      await untouched({ ...c, before });
    };

    it('a fill does not settle it with the reversed journal', () => run('fills'));
    it('a refusal does not fail it and strand the amount', () => run('refuses'));
  });

  it('the member is shown the amount as still set aside', async () => {
    const c = await posted();
    const setAside = async () => (await svc.list(member)).items.find((x) => x.id === c.id)!.setAside;
    expect(await setAside()).toBe(false);
    const reversal = await reverse(settleKey(c.key));
    expect(await setAside()).toBe(true);
    // The reversal reversed: the settlement is in force again and the amount is paid out.
    await app.services.ledger.reverse(reversal.id, `${uuidv7(now)}:reverse`, { effectiveAt: now });
    expect(await setAside()).toBe(false);
  });

  it('reversed between the refused close and the read of it: nothing is settled and nothing is failed', async () => {
    const c = await unanswered();
    const { transfers } = app.services;
    const apply = transfers.apply.bind(transfers);
    let raced = false;
    vendor.refused.add(c.key);
    transfers.apply = async (id, event, when, extra) => {
      if (id !== c.id || event !== 'fail' || raced) return apply(id, event, when, extra);
      raced = true;
      // Another worker's replay is filled and posts the settlement after this close found none, and stops there.
      vendor.refused.delete(c.key);
      await stoppingAtSettle(() => quiet(sweepAll()));
      vendor.refused.add(c.key);
      try {
        return await apply(id, event, when, extra);
      } catch (e) {
        await reverse(settleKey(c.key));
        throw e;
      }
    };
    try {
      await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    } finally {
      transfers.apply = apply;
    }
    expect([raced, await journalId(settleKey(c.key)) !== undefined]).toEqual([true, true]);
    expect([await stateOf(c.key), await journalId(`${c.key}:unreserve`)]).toEqual(['submitted', undefined]);
  });

  it('finance then returns the amount by a correction and ends it: the member has what they had, once', async () => {
    const c = await reversed();
    await sweepAll();
    const proposed = await call('POST', '/v1/admin/ledger-corrections', { journalId: await journalId(reserveKey(c.key)), reason: 'the settlement was reversed' }, 'fin-1', ['finance'], { 'idempotency-key': `corr-key-${++seq}` });
    expect(proposed.status).toBe(201);
    for (const who of ['fin-2', 'fin-3']) expect((await call('POST', `/v1/admin/ledger-corrections/${body(proposed)['id']}/approve`, undefined, who)).status).toBe(200);
    expect([await usd(), await ils(), await stateOf(c.key)]).toEqual([c.before.usd, c.before.ils, 'submitted']);
    await sweepAll();
    expect([(await caseRow(c.id, 'settlement_reversed')).status, (await caseRow(c.id)).status]).toEqual(['dismissed', 'open']);
    const superseded = (await db.query<{ reason: string }>(`select reason from audit.entry where action = 'case.supersede' and subject = $1`, [(await caseRow(c.id, 'settlement_reversed')).id])).rows;
    expect(superseded).toEqual([{ reason: 'Superseded by the reserve_returned case of this conversion' }]);
    expect(body(await end(c.id, { vendorFilled: true }))).toMatchObject({ ended: { state: 'failed' } });
    await sweepAll();
    await quiet(svc.convert(member, { quoteId: c.quoteId }, c.key, now));
    expect([await usd(), await ils(), await stateOf(c.key)]).toEqual([c.before.usd, c.before.ils, 'failed']);
    expect((await caseRow(c.id, 'filled_after_end')).status).toBe('open');
  });

  it('with the settlement in force the amount of an open conversion cannot be corrected', async () => {
    const c = await posted();
    const refused = await call('POST', '/v1/admin/ledger-corrections', { journalId: await journalId(reserveKey(c.key)), reason: 'too soon' }, 'fin-1', ['finance'], { 'idempotency-key': `corr-key-${++seq}` });
    expect([refused.status, body(refused)['detail']]).toEqual([409, expect.stringContaining('has not ended')]);
  });

  it('its case replaces the ordinary one, and says so in the audit log', async () => {
    const c = await unanswered();
    await unansweredSweep();
    const first = (await db.query<{ id: string }>('select id from ops.case where dedupe_key = $1', [`fx_conversion_unclear:${c.id}`])).rows[0]!.id;
    await stoppingAtSettle(() => quiet(sweepAll()));
    await reverse(settleKey(c.key));
    await sweepAll();
    expect((await db.query<{ reason: string }>(`select reason from audit.entry where action = 'case.supersede' and subject = $1`, [first])).rows).toEqual([{ reason: 'Superseded by the settlement_reversed case of this conversion' }]);
  });

  it('a case for it that was closed by hand is opened again', async () => {
    const c = await reversed();
    await sweepAll();
    const first = await caseRow(c.id, 'settlement_reversed');
    expect((await call('POST', `/v1/admin/cases/${first.id}/decisions`, { decision: 'dismissed', note: 'closed by hand' }, 'fin-2')).status).toBe(200);
    await sweepAll();
    expect((await caseRow(c.id, 'settlement_reversed')).status).toBe('open');
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging it ends the conversion on one approval, and the audit says so', async () => {
    const c = await returned();
    const id = body(await ask(c.id))['id'] as string;
    const own = await approveOwn(app, db, () => approve(id, 'fin-1'));
    expect(own).toMatchObject({ alone: [403, 403, 403], done: { status: 200, body: { status: 'approved', ended: { state: 'failed' } } }, audited: ['fx_conversion.approve', 'fx_conversion.end'] });
    expect(await stateOf(c.key)).toBe('failed');
  });

  it.each([
    ['the proposer approved and another finance person\'s repeat ends it', ['fin-1'], 'fin-2', true],
    ['two others approved and the proposer\'s repeat ends it', ['fin-2', 'fin-3'], 'fin-1', false],
  ])('%s: the entry says who approved, not who repeated', async (_name, approvers, repeats, own) => {
    const c = await returned();
    const id = body(await ask(c.id))['id'] as string;
    stateDeployment(app, 'staging');
    try {
      for (const who of approvers) await app.services.approvals.decide(id, { partyId: staffOf(db, who).staffId, role: 'finance' }, 'approve', now, { expectedKind: 'fx_conversion_end' });
      expect(body(await approve(id, repeats))).toMatchObject({ ended: { state: 'failed' } });
    } finally {
      stateDeployment(app, undefined);
    }
    const [entry] = (await app.services.audit.list(`transfer:${c.id}`)).filter((e) => e.action === 'fx_conversion.end');
    expect([entry!.actorId, entry!.payload?.['approvedOwnProposal']]).toEqual([staffOf(db, repeats).staffId, own ? true : undefined]);
  });
});
