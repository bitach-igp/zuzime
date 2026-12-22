// T-1906 (TST-PO-002, REQ-PO-002): a payout under an Idempotency-Key is answered only to the member who made it, for what they asked, and no
// payee is recorded for a transfer before that is checked. The rule holds where the insert answers the transfer too (`unseen`).
// `transfers/replay-owner.pg.test.ts` checks it on two real connections.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, toWire } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { runLoad } from '../wallet/loads.ts';
import type { PayoutInput } from './service.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-12-22T09:00:00Z');
const TAKEN = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another operation' };
const IL = 'IL620108000000099999999';
const IL2 = 'IL070108000000012345678';
const PAYEE = '00000000-0000-7000-8000-000000000001';
const OTHER_PAYEE = '00000000-0000-7000-8000-000000000002';
let a = '';
let b = '';
let n = 0;
const fresh = () => `payout-replay-${++n}`;

async function register(phone: string): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const principal = await s.tokens.verifyAccess(r2.tokens!.accessToken);
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return principal.partyId;
}

const input = (partyId: string, over: Partial<PayoutInput> = {}): PayoutInput => ({ partyId, source: { kind: 'member' }, payeeId: PAYEE, payee: { iban: IL, name: 'Yeshivat Example' }, amount: money(1_000n, 'ILS'), reference: 'tuition', ...over });
const body = (iban = IL) => ({ payee: { iban, name: 'Yeshivat Example' }, amount: toWire(money(1_000n, 'ILS')), reference: 'tuition' });
const made = (key: string, partyId: string) => app.services.transfers.create({ idempotencyKey: key, kind: 'payout', fromPartyId: partyId, amount: money(1_000n, 'ILS'), note: 'tuition' }, NOW);
const payeeOf = (transferId: string) => getMarker(db, 'payout_payee', transferId);
const journalsOf = async (transferId: string) => (await db.query<{ n: number }>('select count(*)::int as n from ledger.journal where transfer_id = $1', [transferId])).rows[0]!.n;

/** The next `times` reads under `key` find no transfer, so the insert is what answers. */
function unseen(key: string, times: number): void {
  const transfers = app.services.transfers;
  const real = transfers.byKey.bind(transfers);
  let left = times;
  vi.spyOn(transfers, 'byKey').mockImplementation(async (k) => (k === key && left-- > 0 ? undefined : real(k)));
}

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true }) });
  a = await register('+972501906101');
  b = await register('+972501906102');
  for (const m of [a, b]) await runLoad(app.services.loads, { payerPartyId: m, memberPartyId: m, method: 'card', amount: money(100_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m}`, NOW);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

describe('T-1906: a payout is answered only to the member who made it', () => {
  it('begin refuses another member, whether the read or the insert answers, and records no payee', async () => {
    for (const times of [0, 1]) {
      const key = fresh();
      const mine = await made(key, a);
      if (times) unseen(key, times);
      await expect(app.services.payouts.begin(input(b), key, NOW)).rejects.toMatchObject(TAKEN);
      expect(await payeeOf(mine.id)).toBeUndefined();
    }
  });

  it('POST /payouts answers 409 for another member\'s key, and that payout is not driven', async () => {
    const key = fresh();
    const mine = await made(key, a);
    unseen(key, 2);
    await expect(app.services.payouts.request(b, body(), key, NOW)).rejects.toMatchObject(TAKEN);
    expect((await app.services.transfers.get(mine.id))!.state).toBe('created');
    expect(await payeeOf(mine.id)).toBeUndefined();
    expect(await journalsOf(mine.id)).toBe(0);
  });

  it('the same member asking for another amount or reference under the key is refused, and records no payee', async () => {
    for (const over of [{ amount: money(1_001n, 'ILS') }, { amount: money(1_000n, 'USD') }, { reference: 'rent' }]) {
      const key = fresh();
      const mine = await made(key, a);
      await expect(app.services.payouts.begin(input(a, over), key, NOW)).rejects.toMatchObject(TAKEN);
      expect(await payeeOf(mine.id)).toBeUndefined();
    }
  });

  it('the first payee recorded stands: another payee under the key is refused', async () => {
    const key = fresh();
    const t = await app.services.payouts.begin(input(a), key, NOW);
    await expect(app.services.payouts.begin(input(a, { payeeId: OTHER_PAYEE, payee: { iban: IL2, name: 'Other' } }), key, NOW)).rejects.toMatchObject(TAKEN);
    expect(await payeeOf(t.id)).toBe(PAYEE);
  });

  it('the maker is answered: the same request again returns the same payout', async () => {
    const key = fresh();
    const first = await app.services.payouts.request(a, body(), key, NOW);
    const again = await app.services.payouts.request(a, body(), key, NOW);
    expect(again.id).toBe(first.id);
    unseen(key, 2);
    expect((await app.services.payouts.request(a, body(), key, NOW)).id).toBe(first.id);
    expect(await journalsOf(first.id)).toBe(1);
  });
});
