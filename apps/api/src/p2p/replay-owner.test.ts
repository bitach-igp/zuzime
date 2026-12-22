// T-1906 (TST-PAY-005, REQ-PAY-005): a send under an Idempotency-Key is answered only to the member who made it, and nothing a caller supplies is
// stored against another member's transfer. The rule holds both where the read finds the transfer and where the insert answers it (`unseen`).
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
import { runLoad } from '../wallet/loads.ts';
import { payKey } from './requests.ts';
import { RECIPIENT_CONTEXT_FLAG, type SendInput } from './send.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-12-22T09:00:00Z');
const TAKEN = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another operation' };
let a = '';
let b = '';
let c = '';
let n = 0;
const fresh = () => `replay-key-${++n}`;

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

const input = (from: string, to: string): SendInput => ({
  fromPartyId: from,
  toPartyId: to,
  amount: money(1_000n, 'ILS'),
  recipientContext: { category: 'rabbi' },
  wizardContext: { recipientName: 'Avi', qualificationBasis: 'other', organizationId: 'camp-zuz' },
});
const body = (to: string) => ({ toPartyId: to, amount: toWire(money(1_000n, 'ILS')), recipientContext: { category: 'rabbi' } });
const count = async (sql: string, args: unknown[]) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const storedFor = async (transferId: string) => ({
  context: await count('select count(*)::int as n from ops.transfer_recipient_context where transfer_id = $1', [transferId]),
  wizard: await count('select count(*)::int as n from ops.transfer_send_wizard where transfer_id = $1', [transferId]),
  journals: await count('select count(*)::int as n from ledger.journal where transfer_id = $1', [transferId]),
});
const NOTHING = { context: 0, wizard: 0, journals: 0 };
const available = async (partyId: string) => (await app.services.accounts.purses(partyId)).find((p) => p.currency === 'ILS')!.available.minor;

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
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true, [RECIPIENT_CONTEXT_FLAG]: true });
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  a = await register('+972501906001');
  b = await register('+972501906002');
  c = await register('+972501906003');
  await db.query('update ops.risk_limit set p2p_monthly_minor = 100000000000');
  for (const m of [a, b]) await runLoad(app.services.loads, { payerPartyId: m, memberPartyId: m, method: 'card', amount: money(100_000n, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m}`, NOW);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => vi.restoreAllMocks());

describe('T-1906: a send is answered only to the member who made it', () => {
  it('begin refuses another member a transfer that is already under the key, and stores nothing against it', async () => {
    const key = fresh();
    const mine = await app.services.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: c, amount: money(1_000n, 'ILS') }, NOW);
    await expect(app.services.p2p.begin(input(b, c), key, NOW)).rejects.toMatchObject(TAKEN);
    expect(await storedFor(mine.id)).toEqual(NOTHING);
  });

  it('begin refuses the same where the insert answers the transfer', async () => {
    const key = fresh();
    const mine = await app.services.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: c, amount: money(1_000n, 'ILS') }, NOW);
    unseen(key, 2);
    await expect(app.services.p2p.begin(input(b, c), key, NOW)).rejects.toMatchObject(TAKEN);
    expect(await storedFor(mine.id)).toEqual(NOTHING);
  });

  it('POST /transfers answers 409 for another member\'s key, and that transfer is not driven', async () => {
    const key = fresh();
    const mine = await app.services.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: c, amount: money(1_000n, 'ILS') }, NOW);
    const before = [await available(a), await available(b)];
    unseen(key, 3);
    await expect(app.services.p2p.send(b, body(c), key, NOW)).rejects.toMatchObject(TAKEN);
    expect((await app.services.transfers.get(mine.id))!.state).toBe('created');
    expect(await storedFor(mine.id)).toEqual(NOTHING);
    expect([await available(a), await available(b)]).toEqual(before);
  });

  it('the maker is answered, at begin and after the insert, and their context is stored', async () => {
    for (const times of [0, 2]) {
      const key = fresh();
      const mine = await app.services.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: c, amount: money(1_000n, 'ILS') }, NOW);
      if (times) unseen(key, times);
      await expect(app.services.p2p.begin(input(a, c), key, NOW)).resolves.toMatchObject({ id: mine.id });
      expect(await storedFor(mine.id)).toEqual({ context: 1, wizard: 1, journals: 0 });
    }
  });

  it('a paid request whose key names another member\'s transfer is paid under the next key, by its payer', async () => {
    const req = await app.services.requests.create(c, { payerPartyId: b, amount: toWire(money(1_000n, 'ILS')) }, fresh(), NOW);
    const key = payKey(req.id);
    const other = await app.services.transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: a, toPartyId: c, amount: money(2_000n, 'ILS') }, NOW);
    // The key choice, the send's own read, `begin` and the insert.
    unseen(key, 4);
    const paid = await app.services.requests.pay(b, req.id, NOW);
    expect(paid).toMatchObject({ status: 'paid', transfer: { state: 'settled' } });
    expect((await app.services.transfers.get(paid.transfer.id))!).toMatchObject({ fromPartyId: b, idempotencyKey: `${key}:2` });
    expect((await app.services.transfers.get(other.id))!.state).toBe('created');
    expect(await storedFor(other.id)).toEqual(NOTHING);
  });
});
