// T-1907 (TST-PO-002, REQ-PO-002): a payout whose outcome at the rail is not known keeps the member's money reserved and is held for a person;
// only a definite answer from the rail ends it. The payout journal, written before the rail is asked, is what says the rail may have it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { money, Secret, toWire } from '@zuz/domain';
import { fixedClock, PayoutError, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type NotifySimulator, type Payout, type PayoutSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { OpsCases } from '../admin/cases.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { runLoad } from '../wallet/loads.ts';
import { CHECKING_TEMPLATE, COOL_OFF_MS, FAILED_TEMPLATE, PayoutService, runPayout, settleKey, STRANDED_AFTER_MS } from './service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let now = new Date('2026-12-22T09:00:00Z');
let n = 0;
const IL = 'IL620108000000099999999';
const fresh = () => `po-unknown-${++n}`;
const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
const sim = () => host.simulators.payout as PayoutSimulator;
const pushes = () => (host.simulators.notify as NotifySimulator).sent;

async function member(loaded = 1_000_000n): Promise<string> {
  const s = app.services;
  const phone = `+97250190${String(7000 + ++n)}`;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const deviceId = `phone-${n}`;
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Noa', response: await device.register(r1.options!) });
  const { partyId } = await s.tokens.verifyAccess(r2.tokens!.accessToken);
  await s.identity.upsertDevice({ partyId, deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[${deviceId}]` });
  await runLoad(s.loads, { payerPartyId: partyId, memberPartyId: partyId, method: 'card', amount: money(loaded, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${partyId}`, now);
  return partyId;
}

const body = (minor: bigint) => ({ payee: { iban: IL, name: 'Yeshivat Example' }, amount: toWire(money(minor, 'ILS')), reference: 'tuition' });
const ask = (party: string, key: string, minor = 30_000n) => app.services.payouts.request(party, body(minor), key, now);
const transfer = async (key: string) => (await app.services.transfers.byKey(key))!;
const resume = async (key: string) => {
  const t = await transfer(key);
  return runPayout(app.services.payouts, await app.services.payouts.inputFor(t), key, now);
};
const available = async (party: string) => (await app.services.accounts.purses(party)).find((p) => p.currency === 'ILS')!.available.minor;
const rows = async <T>(sql: string, args: unknown[]) => (await db.query<T>(sql, args)).rows;
const reversals = async (key: string) => (await rows('select 1 from ledger.journal where idempotency_key = $1', [`${settleKey(key)}:reversal`])).length;
const refs = async (transferId: string) => (await rows<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [transferId])).map((r) => r.external_id);
const casesFor = (kind: string) => rows<{ payload: Record<string, unknown> }>('select payload from ops.case where kind = $1 order by opened_at, id', [kind]);
const heldCases = async (transferId: string) => (await casesFor('payout_outcome_unknown')).filter((c) => c.payload['transferId'] === transferId).length;
const told = (transferId: string, template: string) => pushes().filter((p) => p.template === template && p.data['transferId'] === transferId).length;

const down = () => new PayoutError('PROVIDER_UNAVAILABLE', 'rail down');
const railDown = () => vi.spyOn(sim(), 'createPayout').mockRejectedValue(down());
/** The rail takes the next payout and its answer is lost; `made` is what it holds. */
function answerLost(error: Error = down()): { made?: Payout } {
  const real = sim().createPayout.bind(sim());
  const out: { made?: Payout } = {};
  vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async (input, key) => {
    out.made = await real(input, key);
    throw error;
  });
  return out;
}
const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/payout', headers: w.headers, rawBody: w.rawBody, now });
/** The rail's next status message for a payout, with the status and fields the case asks for. */
function message(payoutId: string, over: Record<string, unknown> = {}) {
  const w = sim().nextWebhook(payoutId);
  return { headers: w.headers, rawBody: JSON.stringify({ ...(JSON.parse(w.rawBody) as object), ...over }) };
}
const NO_KEY = { idempotencyKey: undefined };

/** A payout the rail took, unrecorded here, then 31 minutes with the rail down: held. */
async function held(party: string) {
  const key = fresh();
  const lost = answerLost();
  await expect(ask(party, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  advance(STRANDED_AFTER_MS + 60_000);
  railDown();
  const run = await resume(key);
  vi.restoreAllMocks();
  return { key, id: run.transfer.id, payoutId: lost.made!.payoutId, run };
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(now.toISOString()) as AdvanceableClock);
  // Members in `identity.user_account`, where the closure and a payout's reversal read them.
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  app = createApp({ pii, identity: new PostgresIdentityRepository(db, pii), db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true }) });
}, 60_000);
afterAll(async () => db.close());
let a = '';
beforeEach(async () => {
  a = await member();
});
afterEach(() => vi.restoreAllMocks());

describe('T-1907: an unknown outcome is held, never reversed by itself', () => {
  it('a payout the rail may have is held after 30 minutes: money stays reserved, one case, one notice, no refund', async () => {
    const start = await available(a);
    const h = await held(a);
    expect(h.run.waiting).toBe('review');
    expect(await transfer(h.key)).toMatchObject({ state: 'submitted', journalId: expect.any(String) });
    expect(await reversals(h.key)).toBe(0);
    expect(await available(a)).toBe(start - 30_000n);
    expect(await heldCases(h.id)).toBe(1);
    expect(told(h.id, CHECKING_TEMPLATE)).toBe(1);
    expect(told(h.id, FAILED_TEMPLATE)).toBe(0);
  });

  it('a held payout is not asked of the rail again, by the sweep or the member', async () => {
    const h = await held(a);
    const spy = vi.spyOn(sim(), 'createPayout');
    advance(STRANDED_AFTER_MS);
    expect((await app.services.payouts.resumable(now, 1000)).map((t) => t.id)).not.toContain(h.id);
    expect((await resume(h.key)).waiting).toBe('review');
    expect(await ask(a, h.key)).toMatchObject({ id: h.id, state: 'processing', beingChecked: true });
    expect(spy).not.toHaveBeenCalled();
    expect(await heldCases(h.id)).toBe(1);
    expect(told(h.id, CHECKING_TEMPLATE)).toBe(1);
  });

  it('before 30 minutes it is still retried and not held', async () => {
    const key = fresh();
    railDown();
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(STRANDED_AFTER_MS - 1_000);
    await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = await transfer(key);
    expect(await heldCases(t.id)).toBe(0);
    expect(await app.services.payouts.view(t)).not.toHaveProperty('beingChecked');
    expect((await app.services.payouts.resumable(new Date(now.getTime() + 6 * 60_000), 1000)).map((x) => x.id)).toContain(t.id);
  });

  it('any error from the rail counts, not only an outage', async () => {
    const key = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValue(new Error('socket closed'));
    await expect(ask(a, key)).rejects.toThrow('socket closed');
    advance(STRANDED_AFTER_MS);
    expect((await resume(key)).waiting).toBe('review');
    const t = await transfer(key);
    expect(t).toMatchObject({ state: 'submitted', journalId: expect.any(String) });
    expect(await heldCases(t.id)).toBe(1);
    expect(await reversals(key)).toBe(0);
  });

  it('a payout that cooled off is held the same way, and reads as processing', async () => {
    const key = fresh();
    expect((await ask(a, key, 300_000n)).state).toBe('cooling_off');
    advance(COOL_OFF_MS);
    railDown();
    await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(STRANDED_AFTER_MS);
    expect((await resume(key)).waiting).toBe('review');
    const t = await transfer(key);
    expect(t.state).toBe('pending');
    expect(t.journalId).toBeUndefined();
    expect(await app.services.payouts.view(t)).toMatchObject({ state: 'processing', beingChecked: true });
    expect((await app.services.payouts.resumable(now, 1000)).map((x) => x.id)).not.toContain(t.id);
    expect(await reversals(key)).toBe(0);
  });

  it('a payee refusal on a later attempt is held at once; on the first attempt it fails and reverses as before', async () => {
    const refused = () => new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
    const first = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refused());
    await expect(ask(a, first)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await transfer(first)).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
    expect(await reversals(first)).toBe(1);
    const later = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(down()).mockRejectedValueOnce(refused());
    await expect(ask(a, later)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await resume(later)).waiting).toBe('review');
    expect(await reversals(later)).toBe(0);
    expect(await heldCases((await transfer(later)).id)).toBe(1);
  });

  it('a payout already returned on a refusal is not held when a later attempt is refused too', async () => {
    const key = fresh();
    const refused = () => new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused());
    // The first run stops after the money went back and before the payout was ended.
    const apply = app.services.transfers.apply.bind(app.services.transfers);
    const spy = vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (id, event, at, extra) => {
      if (event === 'fail') throw new Error('stopped');
      return apply(id, event, at, extra);
    });
    await expect(ask(a, key)).rejects.toThrow('stopped');
    spy.mockRestore();
    expect((await resume(key)).transfer.state).toBe('failed');
    expect(await transfer(key)).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
    expect(await reversals(key)).toBe(1);
  });

  it('staff can read the case', async () => {
    const h = await held(a);
    const cases = new OpsCases(db, new AuditService(db));
    const listed = (await cases.list({ kind: 'payout_outcome_unknown' })).items.find((c) => c.payload['transferId'] === h.id)!;
    expect(listed).toMatchObject({ severity: 'high', status: 'open' });
    expect(await cases.get(listed.id)).toMatchObject({ id: listed.id });
  });

  it('the member reads that their held payout is being checked, and stops reading it once the rail answers', async () => {
    const h = await held(a);
    expect(await app.services.payouts.memberPayout(a, h.id)).toMatchObject({ state: 'processing', beingChecked: true });
    expect((await hook(message(h.payoutId))).status).toBe(200);
    const after = await app.services.payouts.memberPayout(a, h.id);
    expect(after.state).toBe('settled');
    expect(after).not.toHaveProperty('beingChecked');
  });
});

describe('T-1907: a status message with no stored reference', () => {
  it('that arrives while the payout is still being sent ends it, and the request answers the ended payout', async () => {
    for (const status of ['settled', 'failed'] as const) {
      const key = fresh();
      const real = sim().createPayout.bind(sim());
      vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async (input, k) => {
        const made = await real(input, k);
        await hook(message(made.payoutId, { status }));
        return made;
      });
      expect(await ask(a, key)).toMatchObject({ state: status === 'settled' ? 'settled' : 'reversed' });
      expect(await reversals(key)).toBe(status === 'settled' ? 0 : 1);
      expect(await refs((await transfer(key)).id)).toHaveLength(1);
    }
  });

  it('that arrives before the answer is lost leaves the payout ended: the request reports the outage and nothing is held', async () => {
    const key = fresh();
    const real = sim().createPayout.bind(sim());
    vi.spyOn(sim(), 'createPayout').mockImplementationOnce(async (input, k) => {
      const made = await real(input, k);
      await hook(message(made.payoutId));
      throw down();
    });
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await transfer(key)).state).toBe('settled');
    expect(await heldCases((await transfer(key)).id)).toBe(0);
  });

  it('that carries our key settles the payout and records the reference', async () => {
    const h = await held(a);
    expect((await hook(message(h.payoutId))).status).toBe(200);
    expect((await transfer(h.key)).state).toBe('settled');
    expect(await refs(h.id)).toEqual([h.payoutId]);
    expect(await reversals(h.key)).toBe(0);
  });

  it('that carries our key and says failed reverses the payout once', async () => {
    const start = await available(a);
    const h = await held(a);
    const failed = message(h.payoutId, { status: 'failed', failureReason: 'ACCOUNT_CLOSED' });
    expect((await hook(failed)).status).toBe(200);
    expect((await hook(failed)).status).toBe(200);
    expect(await transfer(h.key)).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
    expect(await reversals(h.key)).toBe(1);
    expect(await available(a)).toBe(start);
  });

  it('that carries our key applies to a payout not yet marked as sent', async () => {
    const key = fresh();
    const lost = answerLost(new Error('socket closed'));
    await expect(ask(a, key)).rejects.toThrow('socket closed');
    expect((await transfer(key)).state).toBe('created');
    expect((await hook(message(lost.made!.payoutId))).status).toBe(200);
    expect(await transfer(key)).toMatchObject({ state: 'settled', journalId: expect.any(String) });
  });

  it('and no key is kept for staff, and is applied once the reference is recorded', async () => {
    const key = fresh();
    const lost = answerLost();
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const w = message(lost.made!.payoutId, NO_KEY);
    expect((await hook(w)).status).toBe(200);
    expect((await hook(w)).status).toBe(200);
    const kept = (await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['payoutId'] === lost.made!.payoutId);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.payload).toMatchObject({ reason: 'no_reference', status: 'settled', amount: { minor: '30000', currency: 'ILS' } });
    expect((await transfer(key)).state).toBe('submitted');
    await resume(key);
    expect((await transfer(key)).state).toBe('settled');
    expect(await refs((await transfer(key)).id)).toEqual([lost.made!.payoutId]);
  });

  it('a kept failure is applied when the reference is recorded', async () => {
    const key = fresh();
    const lost = answerLost();
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await hook(message(lost.made!.payoutId, { ...NO_KEY, status: 'failed', failureReason: 'ACCOUNT_CLOSED' }));
    await resume(key);
    expect(await transfer(key)).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
    expect(await reversals(key)).toBe(1);
  });

  it('whose key names no payout we sent, or one that has another reference, changes nothing and is kept', async () => {
    const h = await held(a);
    const unsent = fresh();
    await app.services.transfers.create({ idempotencyKey: unsent, kind: 'payout', fromPartyId: a, amount: money(30_000n, 'ILS'), note: 'tuition' }, now);
    const other = fresh();
    await ask(a, other);
    const load = `fund-${a}`;
    for (const [i, idempotencyKey] of [unsent, other, load, 'no-such-key-1'].entries()) {
      const before = await transfer(idempotencyKey === 'no-such-key-1' ? other : idempotencyKey);
      expect((await hook(message(h.payoutId, { eventId: `evt-other-${n}-${i}`, idempotencyKey }))).status).toBe(200);
      expect(await transfer(before.idempotencyKey)).toEqual(before);
    }
    expect((await transfer(h.key)).state).toBe('submitted');
    expect((await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['payoutId'] === h.payoutId)).toHaveLength(1);
    expect(await refs((await transfer(unsent)).id)).toEqual([]);
  });

  it('whose amount differs records nothing and stays pending', async () => {
    const h = await held(a);
    const w = message(h.payoutId);
    const real = sim().parseWebhook.bind(sim());
    vi.spyOn(sim(), 'parseWebhook').mockImplementationOnce(async (headers, raw) => {
      const e = await real(headers, raw);
      return { ...e, payout: { ...e.payout, amount: money(1n, 'ILS') } };
    });
    await hook(w);
    const eventId = (JSON.parse(w.rawBody) as { eventId: string }).eventId;
    expect(await rows('select processed_at, error from ops.inbound_event where event_id = $1', [eventId])).toEqual([{ processed_at: null, error: 'Webhook amount differs from the payout' }]);
    expect(await refs(h.id)).toEqual([]);
    expect((await transfer(h.key)).state).toBe('submitted');
  });

  it('that says paid for a payout already ended unpaid opens a case', async () => {
    const key = fresh();
    await ask(a, key);
    const t = await transfer(key);
    const [po] = await refs(t.id);
    await hook(message(po!, { status: 'failed' }));
    expect((await hook(message(po!, { status: 'settled' }))).status).toBe(200);
    expect((await transfer(key)).state).toBe('failed');
    expect((await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['payoutId'] === po).map((c) => c.payload['reason'])).toEqual(['paid_after_ended']);
  });

  it('for a payout the provider port does not know is kept', async () => {
    const eventId = `evt-unknown-${++n}`;
    expect((await hook({ headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId, payoutId: 'po_elsewhere', status: 'settled' }) })).status).toBe(200);
    expect((await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['eventId'] === eventId)).toHaveLength(1);
  });
});

const refusal = () => new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
const sweepList = async () => (await app.services.payouts.resumable(new Date(now.getTime() + 6 * 60_000), 1000)).map((t) => t.id);
/** The process stops after the money of a refused payout went back and before the payout was ended. */
async function stoppedAfterReturn(party: string, key: string, minor = 30_000n) {
  const apply = app.services.transfers.apply.bind(app.services.transfers);
  const stop = vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (id, event, at, extra) => {
    if (event === 'fail') throw new Error('stopped');
    return apply(id, event, at, extra);
  });
  if (minor > 200_000n) {
    await ask(party, key, minor);
    advance(COOL_OFF_MS);
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refusal());
    await expect(resume(key)).rejects.toThrow('stopped');
  } else {
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refusal());
    await expect(ask(party, key)).rejects.toThrow('stopped');
  }
  stop.mockRestore();
  vi.restoreAllMocks();
}

describe('T-1907: a payout whose money went back is only ended, never sent', () => {
  it.each(['would accept', 'is down'])('by a resume or a replay, with a rail that %s', async (rail) => {
    for (const drive of ['resume', 'replay'] as const) {
      const start = await available(a);
      const key = fresh();
      await stoppedAfterReturn(a, key);
      const spy = rail === 'is down' ? railDown() : vi.spyOn(sim(), 'createPayout');
      advance(STRANDED_AFTER_MS + 60_000);
      if (drive === 'resume') await resume(key);
      else await ask(a, key);
      expect(spy).not.toHaveBeenCalled();
      expect(await transfer(key)).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
      expect(await reversals(key)).toBe(1);
      expect(await available(a)).toBe(start);
      expect(await heldCases((await transfer(key)).id)).toBe(0);
      expect(told((await transfer(key)).id, FAILED_TEMPLATE)).toBe(1);
      vi.restoreAllMocks();
    }
  });

  it.each([30_000n, 300_000n])('the sweep lists it and ends it (%s)', async (minor) => {
    const start = await available(a);
    const key = fresh();
    await stoppedAfterReturn(a, key, minor);
    const t = await transfer(key);
    expect(await sweepList()).toContain(t.id);
    const spy = vi.spyOn(sim(), 'createPayout');
    await resume(key);
    expect(spy).not.toHaveBeenCalled();
    expect((await transfer(key)).state).toBe('failed');
    expect(await available(a)).toBe(start);
    expect(await sweepList()).not.toContain(t.id);
  });

  it('a stop between the refusal being recorded and the money going back is finished the same way', async () => {
    const start = await available(a);
    const key = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refusal());
    vi.spyOn(app.services.ledger, 'reverse').mockRejectedValueOnce(new Error('stopped'));
    await expect(ask(a, key)).rejects.toThrow('stopped');
    expect(await sweepList()).toContain((await transfer(key)).id);
    const spy = vi.spyOn(sim(), 'createPayout');
    spy.mockClear();
    await resume(key);
    expect(spy).not.toHaveBeenCalled();
    expect(await transfer(key)).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
    expect(await available(a)).toBe(start);
  });

  it('a payout the rail took and then reported failed is ended too, when the first try to end it stopped', async () => {
    const start = await available(a);
    const key = fresh();
    await ask(a, key);
    const t = await transfer(key);
    const [po] = await refs(t.id);
    const apply = app.services.transfers.apply.bind(app.services.transfers);
    const stop = vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (id, event, at, extra) => {
      if (event === 'fail') throw new Error('stopped');
      return apply(id, event, at, extra);
    });
    await hook(message(po!, { status: 'failed' }));
    stop.mockRestore();
    expect((await transfer(key)).state).toBe('submitted');
    expect(await sweepList()).toContain(t.id);
    expect((await resume(key)).transfer.state).toBe('failed');
    expect(await reversals(key)).toBe(1);
    expect(await available(a)).toBe(start);
  });

  it('a later message that says paid does not settle it', async () => {
    const key = fresh();
    await stoppedAfterReturn(a, key);
    const late = await sim().createPayout({ payee: { iban: IL, name: 'Yeshivat Example' }, amount: money(30_000n, 'ILS'), reference: 'tuition' }, key);
    const w = message(late.payoutId);
    const eventId = (JSON.parse(w.rawBody) as { eventId: string }).eventId;
    expect((await hook(w)).status).toBe(200);
    expect((await transfer(key)).state).toBe('failed');
    expect((await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['eventId'] === eventId).map((c) => c.payload['reason'])).toEqual(['paid_after_ended']);
  });
});

describe('T-1907: only a refusal of the only attempt returns the money', () => {
  it('an attempt that stopped before it was recorded counts: the next refusal is held', async () => {
    const key = fresh();
    const query = db.query.bind(db);
    const stop = vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: readonly unknown[]) => {
      if (sql.includes('insert into ops.workflow_marker') && params?.[0] === 'payout_attempt') return Promise.reject(new Error('stopped'));
      return query(sql, params);
    }) as typeof db.query);
    const spy = vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(refusal());
    await expect(ask(a, key)).rejects.toThrow('stopped');
    expect(spy).not.toHaveBeenCalled();
    stop.mockRestore();
    expect((await resume(key)).waiting).toBe('review');
    expect(await reversals(key)).toBe(0);
  });

  it.each([0, STRANDED_AFTER_MS])('an unanswered attempt is never sent to another provider (after %s ms)', async (wait) => {
    const d = (app.services.payouts as unknown as { d: { provider: string } }).d;
    const first = d.provider;
    const key = fresh();
    railDown();
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    vi.restoreAllMocks();
    advance(wait);
    const spy = vi.spyOn(sim(), 'createPayout');
    d.provider = 'another';
    try {
      expect((await resume(key)).waiting).toBe('review');
    } finally {
      d.provider = first;
    }
    expect(spy).not.toHaveBeenCalled();
    const t = await transfer(key);
    expect((await casesFor('payout_outcome_unknown')).filter((c) => c.payload['transferId'] === t.id).map((c) => c.payload['provider'])).toEqual([first]);
    expect(await reversals(key)).toBe(0);
    expect((await resume(key)).waiting).toBe('review');
  });
});

describe('T-1907: a hold that stopped part way is taken up again', () => {
  it.each([30_000, 300_000])('when the hold mark could not be written (%s)', async (minor) => {
    const key = fresh();
    railDown();
    if (minor > 200_000) {
      await ask(a, key, BigInt(minor));
      advance(COOL_OFF_MS);
      await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    } else await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(STRANDED_AFTER_MS);
    const query = db.query.bind(db);
    const stop = vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: readonly unknown[]) => {
      if (sql.includes('insert into ops.workflow_marker') && params?.[0] === 'payout_unconfirmed') return Promise.reject(new Error('stopped'));
      return query(sql, params);
    }) as typeof db.query);
    await expect(resume(key)).rejects.toThrow();
    stop.mockRestore();
    const t = await transfer(key);
    expect(await sweepList()).toContain(t.id);
    expect((await resume(key)).waiting).toBe('review');
    expect(await app.services.payouts.view(await transfer(key))).toMatchObject({ state: 'processing', beingChecked: true });
    expect(await heldCases(t.id)).toBe(1);
  });
});

describe('T-2007: a payout is held before its payer is told, and the payer is told once', () => {
  const notify = () => host.simulators.notify as NotifySimulator;
  const holdNow = (t: unknown) => (app.services.payouts as unknown as { hold(t: unknown, reason: string, now: Date): Promise<unknown> }).hold(t, 'no_answer', now);
  const due = async (id: string) => (await app.services.payouts.toBeTold(1000)).some((t) => t.id === id);
  /** The payout sweep, for one payout: resumes it when it is listed, then finishes its hold when that is listed. Six minutes on, past the wait of a retry. */
  async function sweep(key: string): Promise<void> {
    advance(6 * 60_000);
    const t = await transfer(key);
    if ((await app.services.payouts.resumable(now, 1000)).some((x) => x.id === t.id)) await resume(key);
    for (const held of (await app.services.payouts.toBeTold(1000)).filter((x) => x.id === t.id)) await app.services.payouts.tellHeld(held, now);
  }
  /** A payout first asked for more than 30 minutes ago and never answered: the next attempt holds it. Not yet marked as sent, so each step of the hold writes. */
  async function stranded(devices = 1): Promise<string> {
    for (let i = 2; i <= devices; i += 1) await app.services.identity.upsertDevice({ partyId: a, deviceId: `more-${i}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[more-${++n}]` });
    const key = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValue(new Error('socket closed'));
    await expect(ask(a, key)).rejects.toThrow('socket closed');
    expect((await transfer(key)).state).toBe('created');
    advance(STRANDED_AFTER_MS + 60_000);
    return key;
  }
  /** The process stops once a statement `after` names is committed: nothing it asks of the database afterwards happens. */
  function stopsAfter(after: (sql: string, params: readonly unknown[]) => boolean): () => void {
    let stopped = false;
    const [query, transaction] = [db.query.bind(db), db.transaction.bind(db)];
    const gone = () => Promise.reject(new Error('stopped'));
    const spies = [
      vi.spyOn(db, 'query').mockImplementation((async (sql: string, params: readonly unknown[] = []) => {
        if (stopped) return gone();
        const r = await query(sql, params);
        stopped ||= after(sql, params);
        return r;
      }) as typeof db.query),
      vi.spyOn(db, 'transaction').mockImplementation((async (fn: Parameters<typeof db.transaction>[0]) => {
        if (stopped) return gone();
        let last = false;
        const r = await transaction((tx) => fn({ query: (sql, params) => ((last ||= after(sql, params ?? [])), tx.query(sql, params)) }));
        stopped ||= last;
        return r;
      }) as typeof db.transaction),
    ];
    return () => {
      expect(stopped).toBe(true);
      for (const s of spies) s.mockRestore();
    };
  }
  const marker = (kind: string) => (sql: string, params: readonly unknown[]) => sql.includes('insert into ops.workflow_marker') && params[0] === kind;

  // Up to the marker the payout is as any other with no answer: the sweep asks the rail once more, under the same key, and holds it. From the marker on it does not.
  it.each([
    ['the case', (sql: string) => sql.includes('insert into ops.case'), 1, 1],
    ['the transfer recorded as sent', (sql: string) => sql.includes('insert into ops.transfer_event'), 1, 1],
    ['the marker', marker('payout_unconfirmed'), 0, 1],
    ['the claim of the notice', marker('payout_checking_notice'), 0, 0],
  ] as const)('a stop after %s, then the sweep: one case, one held payout', async (_step, after, railCalls, pushed) => {
    const key = await stranded();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const asked = vi.spyOn(notify(), 'send');
    const restart = stopsAfter(after);
    await resume(key).catch(() => undefined);
    restart();
    const t = await transfer(key);
    expect(asked).not.toHaveBeenCalled();
    const rail = vi.spyOn(sim(), 'createPayout');
    rail.mockClear();
    for (let i = 0; i < 3; i += 1) await sweep(key);
    expect(rail).toHaveBeenCalledTimes(railCalls);
    expect(asked).toHaveBeenCalledTimes(pushed);
    expect(await heldCases(t.id)).toBe(1);
    expect((await resume(key)).waiting).toBe('review');
    expect(await transfer(key)).toMatchObject({ state: 'submitted', journalId: expect.any(String) });
    expect(await app.services.payouts.view(await transfer(key))).toMatchObject({ state: 'processing', beingChecked: true });
    expect(await due(t.id)).toBe(false);
  });

  it('a push that never answers leaves the marker written, and neither the rail nor the push is asked for again', async () => {
    const key = await stranded();
    let answer!: () => void;
    const asked = vi.spyOn(notify(), 'send').mockImplementation(() => new Promise((_, reject) => (answer = () => reject(new Error('late')))));
    const run = resume(key);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    const t = await transfer(key);
    expect(await getMarker(db, 'payout_unconfirmed', t.id)).toBe('notice_due');
    const rail = vi.spyOn(sim(), 'createPayout');
    rail.mockClear();
    await sweep(key);
    expect((await ask(a, key)).beingChecked).toBe(true);
    expect(rail).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledTimes(1);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    answer();
    expect((await run).waiting).toBe('review');
  });

  it('two runs and a sweep that come to the claim at once ask for one push per device', async () => {
    const key = await stranded(2);
    const t = await transfer(key);
    const asked = vi.spyOn(notify(), 'send');
    // Each run waits before the case until both are there, so both hold; each claim waits until all three are there.
    const barrier = (size: number) => {
      let [here, open] = [0, () => undefined as void];
      const all = new Promise<void>((r) => (open = r));
      return { arrive: () => (++here === size && open(), all), here: () => here };
    };
    const [cases, claims] = [barrier(2), barrier(3)];
    const query = db.query.bind(db);
    const payouts = app.services.payouts as unknown as { openHeldCase(...a: unknown[]): Promise<boolean> };
    const openHeldCase = payouts.openHeldCase.bind(payouts);
    vi.spyOn(payouts, 'openHeldCase').mockImplementation(async (...args) => (await cases.arrive(), openHeldCase(...args)));
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: readonly unknown[]) => {
      if (marker('payout_checking_notice')(sql, params ?? [])) await claims.arrive();
      return query(sql, params);
    }) as typeof db.query);
    const runs = [resume(key), resume(key)];
    await vi.waitFor(() => expect(claims.here()).toBe(2), 10_000);
    const [due] = (await app.services.payouts.toBeTold(1000)).filter((x) => x.id === t.id);
    const swept = app.services.payouts.tellHeld(due!, now);
    expect((await Promise.all(runs)).map((r) => r.waiting)).toEqual(['review', 'review']);
    await swept;
    const keys = asked.mock.calls.map(([, k]) => k);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(await heldCases(t.id)).toBe(1);
  });

  it('a payout held with the value `held` reads as held and is not told again, by the sweep or by another hold', async () => {
    const key = await stranded();
    const t = await transfer(key);
    await putMarker(db, { kind: 'payout_unconfirmed', subjectId: t.id, value: 'held' });
    expect(await app.services.payouts.isHeld(t)).toBe(true);
    const asked = vi.spyOn(notify(), 'send');
    await sweep(key);
    await holdNow(t);
    expect(await due(t.id)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
    expect((await resume(key)).waiting).toBe('review');
  });

  it.each(['settled', 'failed'] as const)('a payout that ended (%s) after its hold gets no notice that it is being checked', async (status) => {
    const key = fresh();
    const lost = answerLost();
    await expect(ask(a, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(STRANDED_AFTER_MS + 60_000);
    railDown();
    const restart = stopsAfter(marker('payout_unconfirmed'));
    await resume(key).catch(() => undefined);
    restart();
    // The sweep has read it before it ends.
    const [read] = (await app.services.payouts.toBeTold(1000)).filter((t) => t.idempotencyKey === key);
    expect(read).toBeDefined();
    expect((await hook(message(lost.made!.payoutId, { status }))).status).toBe(200);
    expect((await transfer(key)).state).toBe(status);
    expect(await due(read!.id)).toBe(false);
    await sweep(key);
    expect(await app.services.payouts.tellHeld(read!, now)).toBe(false);
    expect(told(read!.id, CHECKING_TEMPLATE)).toBe(0);
    expect(told(read!.id, FAILED_TEMPLATE)).toBe(status === 'failed' ? 1 : 0);
  });

  it('a payout that cooled off, whose hold stopped after the marker, is told once by the sweep', async () => {
    const key = fresh();
    expect((await ask(a, key, 300_000n)).state).toBe('cooling_off');
    advance(COOL_OFF_MS);
    railDown();
    await expect(resume(key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    advance(STRANDED_AFTER_MS);
    const restart = stopsAfter(marker('payout_unconfirmed'));
    await resume(key).catch(() => undefined);
    restart();
    const t = await transfer(key);
    expect(t.state).toBe('pending');
    const asked = vi.spyOn(notify(), 'send');
    const rail = vi.spyOn(sim(), 'createPayout');
    rail.mockClear();
    for (let i = 0; i < 2; i += 1) await sweep(key);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(rail).not.toHaveBeenCalled();
    expect(await due(t.id)).toBe(false);
  });

  it('a payout of another market is left to its own sweep', async () => {
    const key = await stranded();
    const restart = stopsAfter(marker('payout_unconfirmed'));
    await resume(key).catch(() => undefined);
    restart();
    const { id } = await transfer(key);
    const { d } = app.services.payouts as unknown as { d: ConstructorParameters<typeof PayoutService>[0] };
    const elsewhere = new PayoutService({ ...d, transfers: new TransferService(db, 'US') });
    expect((await elsewhere.toBeTold(1000)).map((t) => t.id)).not.toContain(id);
    expect(await due(id)).toBe(true);
  });
});

describe('T-1925: closure waits for a payout with no final state (TST-PO-002)', () => {
  const close = (party: string) => app.services.closure.close(party, now);
  const status = async (party: string) => (await app.services.identity.findUser(party))!.status;
  const journals = async () => (await rows<{ n: number }>('select count(*)::int as n from ledger.journal', []))[0]!.n;
  const BLOCKED = { state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', refunds: [] };
  /** An account closed while its payout was still open, as one closed before this rule. */
  const closedAlready = (party: string) => db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [party]);
  const closedCases = async (transferId: string) => (await casesFor('payout_outcome_unknown')).filter((c) => c.payload['transferId'] === transferId && c.payload['reason'] === 'account_closed');

  async function sending(party: string) {
    const key = fresh();
    railDown();
    await expect(ask(party, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    vi.restoreAllMocks();
    return key;
  }

  it.each(['held', 'being sent'])('a payout %s that took the whole wallet: the account is not closed', async (how) => {
    const party = await member(30_000n);
    if (how === 'held') await held(party);
    else await sending(party);
    expect(await available(party)).toBe(0n);
    const before = await journals();
    expect(await close(party)).toMatchObject(BLOCKED);
    expect(await status(party)).toBe('active');
    expect(await journals()).toBe(before);
  });

  it.each(['held', 'being sent'])('with money left in the wallet and a payout %s: nothing is refunded and nothing moves', async (how) => {
    if (how === 'held') await held(a);
    else await sending(a);
    const left = await available(a);
    const before = await journals();
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    expect(await close(a)).toMatchObject(BLOCKED);
    expect(refund).not.toHaveBeenCalled();
    expect(await available(a)).toBe(left);
    expect(await journals()).toBe(before);
  });

  it('a `failed` message before closure returns the money, and the next Close refunds it and closes', async () => {
    const party = await member(30_000n);
    const h = await held(party);
    expect(await close(party)).toMatchObject(BLOCKED);
    expect((await hook(message(h.payoutId, { status: 'failed' }))).status).toBe(200);
    expect((await transfer(h.key)).state).toBe('failed');
    expect(await available(party)).toBe(30_000n);
    expect(await close(party)).toMatchObject({ state: 'closed' });
    expect(await available(party)).toBe(0n);
  });

  it('a `failed` message after closure, for a payout that had ended, credits nothing and is kept', async () => {
    const party = await member(30_000n);
    const h = await held(party);
    await hook(message(h.payoutId, { status: 'settled', eventId: `paid-${h.id}` }));
    expect(await close(party)).toMatchObject({ state: 'closed' });
    const before = await journals();
    expect((await hook(message(h.payoutId, { status: 'failed', eventId: `late-${h.id}` }))).status).toBe(200);
    expect(await journals()).toBe(before);
    expect((await casesFor('payout_webhook_unmatched')).filter((c) => c.payload['transferId'] === h.id)).toHaveLength(1);
    expect(await closedCases(h.id)).toHaveLength(0);
  });

  it.each(['held', 'being sent'])('a `failed` message for a closed account whose payout is still %s credits nothing: the money is kept for staff', async (how) => {
    const party = await member(30_000n);
    let key: string;
    let payoutId: string;
    if (how === 'held') ({ key, payoutId } = await held(party));
    else {
      key = fresh();
      const lost = answerLost();
      await expect(ask(party, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      payoutId = lost.made!.payoutId;
    }
    const { id } = await transfer(key);
    await closedAlready(party);
    const before = await journals();
    for (const eventId of [`one-${id}`, `two-${id}`]) expect((await hook(message(payoutId, { status: 'failed', eventId }))).status).toBe(200);
    expect(await journals()).toBe(before);
    expect(await reversals(key)).toBe(0);
    expect(await available(party)).toBe(0n);
    expect(['submitted', 'pending']).toContain((await transfer(key)).state);
    expect((await app.services.payouts.view(await transfer(key))).state).toBe('processing');
    expect(await app.services.payouts.isHeld(await transfer(key))).toBe(true);
    expect(await closedCases(id)).toMatchObject([{ payload: { amount: { minor: '30000', currency: 'ILS' } } }]);
    expect(told(id, FAILED_TEMPLATE)).toBe(0);
    // The sweep has nothing left to send or end.
    advance(STRANDED_AFTER_MS);
    expect((await app.services.payouts.resumable(now, 1000)).map((t) => t.id)).not.toContain(id);
  });

  it('a payee refusal met by the worker for a closed account credits nothing either', async () => {
    const party = await member(30_000n);
    const key = fresh();
    vi.spyOn(sim(), 'createPayout').mockRejectedValueOnce(new PayoutError('INVALID_PAYEE', 'closed account'));
    const restart = vi.spyOn(app.services.ledger, 'reverse').mockRejectedValueOnce(new Error('stopped'));
    await expect(ask(party, key)).rejects.toThrow('stopped');
    restart.mockRestore();
    await closedAlready(party);
    const { id } = await transfer(key);
    const listed = async () => (await app.services.payouts.resumable(now, 1000)).map((t) => t.id);
    expect(await listed()).toContain(id);
    await app.services.payouts.resume(await transfer(key), now);
    expect(await reversals(key)).toBe(0);
    expect(await available(party)).toBe(0n);
    expect(await closedCases(id)).toHaveLength(1);
    // Held for staff, with nothing the sweep may post: it is not taken up again.
    expect(await listed()).not.toContain(id);
  });
});
