// No journal of a transfer is corrected while the transfer is open (T-1969, REQ-LED-001, REQ-ADM-002): refused when the correction
// is asked for and when it is approved. After the end a reserve or hold is corrected only once what was paid out of it is, for good, and
// that payment is not put back. A held send whose hold a journal returned is not released.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { runSend } from '../p2p/send.ts';
import { holdKey, releaseKey } from '../transfers/journal-keys.ts';
import { COOL_OFF_MS, reserveKey, runPayout, settleKey } from '../payouts/service.ts';
import { HOLD_MS, P2pHoldService } from '../p2p/holds.ts';
import { LedgerCorrections } from './ledger-correction.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';

let db: TestDatabase; let app: App; let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW; let member = ''; let access = ''; let su = ''; let device: SimPasskeyDevice;
const IL = 'IL620108000000099999999';
const advance = (ms: number) => { host.clock.advance(ms); now = new Date(now.getTime() + ms); };
const s = () => app.services;
const bal = async (party: string, ccy = 'ILS') => { const p = (await s().accounts.purses(party)).find((x) => x.currency === ccy); return p ? `avail=${p.available.minor} holds=${p.holds.minor}` : 'none'; };
const jid = async (key: string) => (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key=$1', [key])).rows[0]?.id;
beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true, 'p2p.enabled': true, 'funding.ach': true }) });
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

async function newMember(n: number, minor: bigint) {
  const started = await s().otp.start({ phone: `+97250700${String(n).padStart(4, '0')}`, locale: 'he' });
  const v = await s().otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  device = new SimPasskeyDevice(); const d = `dev-${n}`;
  const r1 = await s().passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: d, deviceName: 'x' });
  const r2 = await s().passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: d, deviceName: 'x', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const pr = await s().tokens.verifyAccess(access); member = pr.partyId;
  const a = await s().stepUp.start(pr);
  su = (await s().stepUp.complete(pr, await device.authenticate(a.options))).stepUpToken;
  if (minor) await runLoad(s().loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${n}-xxxx`, now);
  return member;
}
const ask = (key: string, minor: string) => dispatch(app, { method: 'POST', url: '/v1/payouts', headers: { authorization: `Bearer ${access}`, 'idempotency-key': key, 'x-step-up': su }, rawBody: JSON.stringify({ payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor, currency: 'ILS' }, reference: 'tuition' }), now });
const run = async (key: string) => { const t = (await s().transfers.byKey(key))!; return (await runPayout(s().payouts, await s().payouts.inputFor(t), key, now)).transfer.state; };
const vendorOf = async (key: string) => (await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id::text=x.entity_id::text where t.idempotency_key=$1`, [key])).rows[0]?.external_id;


const says = (words: string) => ({ code: 'IDEMPOTENCY_CONFLICT', message: expect.stringContaining(words) });
const open = says('has not ended');
const paid = says('paid out of its reserve');
const final = says('is final');
const stays = says('stays corrected');
const finance = () => ({ partyId: uuidv7(), role: 'finance' });
const holds = () => new P2pHoldService(db, s().ledger, s().accounts, s().transfers);
const corrections = () => new LedgerCorrections(db, s().approvals, s().ledger, s().audit);
let n = 0;
const propose = (journalId: string) => corrections().propose({ journalId, reason: 'wrong wallet', idempotencyKey: `t1969-correction-${++n}` }, finance(), now);
const approveTwice = async (id: string) => {
  await corrections().approve(id, finance(), now);
  return corrections().approve(id, finance(), now);
};
/** A request as one made before the rule: it was never checked when it was asked. */
const unchecked = async (journalId: string) =>
  (await s().approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t1969-unchecked-${++n}`, scope: 'platform', requestedBy: finance(), payload: { journalId, reason: 'wrong wallet' } }, now)).id;
const reversals = async (journalId: string) => (await db.query('select 1 from ledger.journal where reverses_id = $1', [journalId])).rows.length;
/** Both doors refuse the journal, and nothing is posted. */
const refusedId = async (id: string, why: object) => {
  await expect(propose(id)).rejects.toMatchObject(why);
  await expect(approveTwice(await unchecked(id))).rejects.toMatchObject(why);
  expect(await reversals(id)).toBe(0);
};
const refused = async (key: string, why: object = open) => refusedId((await jid(key))!, why);
/** Posts the correction and answers the reversing journal. */
const accepted = async (journalId: string) => {
  const done = await approveTwice((await propose(journalId)).id);
  expect(await reversals(journalId)).toBe(1);
  return done.reversal!.journalId;
};
/**
 * An ended transfer whose payment out of its reserve or hold is in force: the reserve waits for the payment's correction; put back, the
 * payment holds the reserve again; with the reserve corrected the payment stays out, and that correction is final.
 */
const inOrder = async (setAside: string, spend: string) => {
  const reserve = (await jid(setAside))!;
  const payment = (await jid(spend))!;
  await refusedId(reserve, paid);
  const out = await accepted(payment);
  const putBack = await accepted(out);
  await refusedId(reserve, paid);
  const outAgain = await accepted(putBack);
  const returnedReserve = await accepted(reserve);
  await refusedId(outAgain, stays);
  await refusedId(returnedReserve, final);
};
/** A return posted past the rule: one made before it. */
const returned = async (key: string) => s().ledger.reverse((await jid(key))!, `${uuidv7()}:reverse`);
const stateOf = async (key: string) => (await s().transfers.byKey(key))?.state;

describe("a member's payout", () => {
  it('cooling off: its reserve is not corrected; cancelled, the return the cancel posted is final', async () => {
    const m = await newMember(1, 1_000_000n);
    await ask('po-open-1', '300000');
    await refused(reserveKey('po-open-1'));
    await s().payouts.cancel((await s().transfers.byKey('po-open-1'))!.id, m, now);
    expect(await stateOf('po-open-1')).toBe('cancelled');
    await refused('po-open-1:unreserve', final);
  });

  it('sent from its reserve: neither the reserve nor the payout journal; once the rail has answered, the payout journal first', async () => {
    await newMember(2, 1_000_000n);
    await ask('po-open-2', '300000');
    advance(COOL_OFF_MS + 60_000);
    expect(await run('po-open-2')).toBe('pending');
    await refused(reserveKey('po-open-2'));
    await refused(settleKey('po-open-2'));
    await s().payouts.answer((await s().transfers.byKey('po-open-2'))!, { payoutId: (await vendorOf('po-open-2'))!, status: 'settled' }, now);
    expect(await stateOf('po-open-2')).toBe('settled');
    await inOrder(reserveKey('po-open-2'), settleKey('po-open-2'));
  });

  it('sent at once: its payout journal is not corrected while the rail has not answered', async () => {
    await newMember(3, 1_000_000n);
    await ask('po-open-3', '50000');
    expect(await stateOf('po-open-3')).toBe('submitted');
    await refused(settleKey('po-open-3'));
  });
});

describe("an institution's payout", () => {
  async function inst() {
    const id = uuidv7(now);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
    await decideKyb(db, id);
    await verifiedPayoutAccount(db, id, IL, 'Yeshivat Example');
    const master = await s().accounts.institutionAccount(id, 'ILS');
    const p = await s().accounts.systemAccount('partner_settlement', 'ILS');
    await s().ledger.post({ idempotencyKey: `inst-fund-${id}`, kind: 'deposit', postings: [{ accountId: p, currency: 'ILS', amountMinor: 1_000_000n }, { accountId: master, currency: 'ILS', amountMinor: -1_000_000n }] });
    return id;
  }

  it('cooling off, awaiting its approver and sent: its reserve is not corrected', async () => {
    const id = await inst();
    await s().payouts.request(id, { payee: { iban: IL, name: 'Yeshivat Example' }, amount: { minor: '600000', currency: 'ILS' }, reference: 'transfer' }, 'po-inst-open', now, { kind: 'institution', requestedBy: uuidv7(), requesterRole: 'finance' });
    await refused(reserveKey('po-inst-open'));
    advance(COOL_OFF_MS + 60_000);
    await run('po-inst-open');
    expect(await stateOf('po-inst-open')).toBe('pending');
    await refused(reserveKey('po-inst-open'));
    await s().payouts.decide((await s().transfers.byKey('po-inst-open'))!.id, id, finance() as { partyId: string; role: 'finance' }, 'approve', now);
    expect(await jid(settleKey('po-inst-open'))).toBeDefined();
    await refused(reserveKey('po-inst-open'));
  });
});

describe('a held send', () => {
  async function held(k: number, converted = false) {
    const to = await newMember(k + 1, 0n);
    const from = await newMember(k, 1_000_000n);
    if (converted) {
      await s().preferences.set(to, { receiveCurrency: 'USD' }, now);
      await s().rates.publishFromPort('USD/ILS', 3_710_000n, now);
    }
    const key = `p2p-open-${k}`;
    const input = { fromPartyId: from, toPartyId: to, amount: money(60_000n, 'ILS') };
    expect((await runSend(s().p2p, input, key, now)).transfer.state).toBe('pending_hold');
    const later = () => runSend(s().p2p, input, key, now);
    return { from, to, key, later };
  }

  it('its hold is not corrected while it waits; cancelled, the return the cancel posted is final', async () => {
    const h = await held(11);
    await refused(holdKey(h.key));
    await holds().cancel((await s().transfers.byKey(h.key))!.id, h.from, now);
    expect(await bal(h.from)).toBe('avail=1000000 holds=0');
    await refused(`${holdKey(h.key)}:reversal`, final);
  });

  it('released, its release journal first; a correction approved while it waited and refused is refused again after', async () => {
    const h = await held(13);
    const early = await unchecked((await jid(holdKey(h.key)))!);
    await expect(approveTwice(early)).rejects.toMatchObject(open);
    advance(HOLD_MS + 1);
    await h.later();
    await expect(corrections().approve(early, finance(), now)).rejects.toMatchObject(paid);
    expect(await bal(h.from)).toBe('avail=940000 holds=0');
    await inOrder(holdKey(h.key), releaseKey(h.key));
  });

  it('whose hold was returned by another journal is not released: the worker records it cancelled and nobody is paid', async () => {
    const h = await held(15);
    const back = await returned(holdKey(h.key));
    advance(HOLD_MS + 1);
    expect((await h.later()).transfer).toMatchObject({ state: 'cancelled', reversalJournalId: back.id });
    expect([await bal(h.from), await bal(h.to), await jid(releaseKey(h.key))]).toEqual(['avail=1000000 holds=0', 'avail=0 holds=0', undefined]);
  });

  it('converting, whose hold was returned by another journal: recorded cancelled, nothing converted or paid', async () => {
    const h = await held(23, true);
    expect((await s().transfers.byKey(h.key))!.conversion).toBeDefined();
    await returned(holdKey(h.key));
    advance(HOLD_MS + 1);
    expect((await h.later()).transfer.state).toBe('cancelled');
    expect([await bal(h.from), await jid(releaseKey(h.key))]).toEqual(['avail=1000000 holds=0', undefined]);
  });

  it("whose hold was returned by another journal is recorded cancelled by the sender's cancel", async () => {
    const h = await held(17);
    const back = await returned(holdKey(h.key));
    const t = await holds().cancel((await s().transfers.byKey(h.key))!.id, h.from, now);
    expect(t).toMatchObject({ state: 'cancelled', reversalJournalId: back.id });
    expect(await bal(h.from)).toBe('avail=1000000 holds=0');
  });

  it('a return that lands after the release looked stops the release journal', async () => {
    const h = await held(19);
    await returned(holdKey(h.key));
    advance(HOLD_MS + 1);
    vi.spyOn(P2pHoldService.prototype, 'holdReversed').mockResolvedValue(false);
    await expect(holds().release((await s().transfers.byKey(h.key))!, h.key, now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'The hold was already returned to the sender' });
    expect([await jid(releaseKey(h.key)), await bal(h.to)]).toEqual([undefined, 'avail=0 holds=0']);
  });

  it('a release whose journal is posted is finished, whatever reversed the hold since', async () => {
    const h = await held(21);
    advance(HOLD_MS + 1);
    const apply = s().transfers.apply.bind(s().transfers);
    vi.spyOn(s().transfers, 'apply').mockImplementation(async (...a) => {
      if (a[1] === 'release_hold') throw new Error('stopped');
      return apply(...a);
    });
    await expect(h.later()).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    await returned(holdKey(h.key));
    expect((await h.later()).transfer.state).toBe('settled');
  });
});

describe('a load', () => {
  const usd = { method: 'ach' as const, amount: money(5000n, 'USD'), paymentMethodId: 'pm_bank' };

  it('held by the bank: its hold is not corrected while it waits; settled, the release journal first', async () => {
    const m = await newMember(31, 0n);
    await runLoad(s().loads, { payerPartyId: m, memberPartyId: m, ...usd }, 'load-open-31', now);
    expect(await stateOf('load-open-31')).toBe('pending_hold');
    await refused(holdKey('load-open-31'));
    advance(20 * 86_400_000);
    await s().loads.release((await s().transfers.byKey('load-open-31'))!, now);
    expect(await stateOf('load-open-31')).toBe('settled');
    await inOrder(holdKey('load-open-31'), releaseKey('load-open-31'));
  });

  it('whose journal is posted but whose state has not moved is not corrected, and the next run settles it', async () => {
    const m = await newMember(32, 0n);
    const input = { payerPartyId: m, memberPartyId: m, method: 'card' as const, amount: money(5000n, 'ILS'), paymentMethodId: 'pm_ok' };
    const apply = s().transfers.apply.bind(s().transfers);
    vi.spyOn(s().transfers, 'apply').mockImplementation(async (...a) => {
      if (a[1] === 'settle') throw new Error('stopped');
      return apply(...a);
    });
    await expect(runLoad(s().loads, input, 'load-open-32', now)).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    expect(await stateOf('load-open-32')).toBe('submitted');
    await refused(settleKey('load-open-32'));
    expect((await runLoad(s().loads, input, 'load-open-32', now)).transfer.state).toBe('settled');
  });
});

it('a correction of a correction is refused while the transfer is open', async () => {
  await newMember(41, 1_000_000n);
  await ask('po-open-41', '300000');
  const back = await returned(reserveKey('po-open-41'));
  await expect(propose(back.id)).rejects.toMatchObject(open);
  expect(await reversals(back.id)).toBe(0);
});
