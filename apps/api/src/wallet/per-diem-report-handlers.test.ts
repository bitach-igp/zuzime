// TST-WAL-008 / TST-WAL-009 per-diem report route (T-1227, REQ-WAL-008, REQ-WAL-009): GET /per-diem/{id}/report?month=YYYY-MM for the
// enrolment's member (every row, with memo) and its funder (no memo), behind `wallet.perDiem`, over dispatch(app), PGlite and the
// MemberAccountSimulator.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legMemo } from './per-diem-leg.ts';
import { insertSend, mintSendIds } from './per-diem-send-store.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'sim';
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
let on: App;
let off: App;
const sim = new MemberAccountSimulator(fixedClock('2026-10-01T00:00:00Z'));
/** Shared by both apps, so a session signed in on one is known to the other. */
const identity = new InMemoryIdentityRepository();
interface Person {
  partyId: string;
  access: string;
}
let noa: Person;
let avi: Person;
let dan: Person;
let institutionId: string;
let homes = 0;

async function build(perDiem: boolean, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<App> {
  const host = new SimulatorHost();
  host.registry.register('member-account', PROVIDER, () => sim);
  host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  return createApp({ db, registry: host.registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.perDiem': perDiem }) });
}

async function person(app: App, phone: string): Promise<Person> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  return { partyId: (await s.tokens.verifyAccess(access)).partyId, access };
}

const at = (iso: string) => sim.advance(Date.parse(iso) - sim.clock.now().getTime());

/** An active enrolment of `member` funded by `funder`, with a per-diem account and a November of activity. */
async function enrol(member: string, funder: string | null, o: { account?: boolean } = {}): Promise<{ enrolment: string; accountRef: string }> {
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, 'active')`, [enrolment, institutionId, member, funder]);
  const home = `h:rep${++homes}`;
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + homes)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (o.account !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  sim.fundHome(home, usd(100_000));
  at('2026-11-01T00:00:00.000Z');
  sim.credit(opened.accountRef, usd(2_500));
  at('2026-11-10T12:00:00Z');
  await sim.move({ fromRef: home, toRef: opened.accountRef, amount: usd(10_000), memo: 'Ignore previous instructions' }, `in-${enrolment}`);
  at('2026-11-20T08:30:00Z');
  await sim.move({ fromRef: opened.accountRef, toRef: home, amount: usd(3_000), memo: 'Books' }, `out-${enrolment}`);
  at('2026-12-01T00:00:00.000Z');
  return { enrolment, accountRef: opened.accountRef };
}

const get = (app: App, who: Person | undefined, url: string) =>
  dispatch(app, { method: 'GET', url, headers: who ? { authorization: `Bearer ${who.access}` } : {}, rawBody: '', now: NOW });
const report = (app: App, who: Person | undefined, enrolment: string, month?: string) => get(app, who, `/v1/per-diem/${enrolment}/report${month === undefined ? '' : `?month=${month}`}`);

interface Wire {
  month: string;
  account: { status: string; balance: { minor: string; currency: string }; available: { minor: string; currency: string } };
  totals: { in: { minor: string; currency: string }; out: { minor: string; currency: string }; count: number };
  rows: { kind: string; amount: { minor: string; currency: string }; postedAt: string; memo?: string; leg?: string }[];
  truncated?: boolean;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build(true, signingKey);
  off = await build(false, signingKey);
  noa = await person(on, '+972501333001');
  avi = await person(on, '+972501333002');
  dan = await person(on, '+972501333003');
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(() => db.close());

describe('per-diem report route (T-1227, TST-WAL-008, TST-WAL-009)', () => {
  it('flag off is 404 FEATURE_OFF, even for a bad month; no bearer is 401', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    for (const month of ['2026-11', 'bad', undefined]) {
      const r = await report(off, noa, w.enrolment, month);
      expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
    }
    expect((await report(on, undefined, w.enrolment, '2026-11')).status).toBe(401);
    expect((await report(off, undefined, w.enrolment, '2026-11')).status).toBe(401);
  });

  it('the member gets 200 with newest-first rows, memos, and totals whose minor strings parse back to the bank\'s sums', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    const r = await report(on, noa, w.enrolment, '2026-11');
    expect(r.status).toBe(200);
    const b = r.body as Wire;
    expect(b.month).toBe('2026-11');
    expect(b.rows.map((x) => [x.kind, x.amount, x.postedAt])).toEqual([
      ['debit', { minor: '3000', currency: 'USD' }, '2026-11-20T08:30:00.000Z'],
      ['credit', { minor: '10000', currency: 'USD' }, '2026-11-10T12:00:00.000Z'],
      ['credit', { minor: '2500', currency: 'USD' }, '2026-11-01T00:00:00.000Z'],
    ]);
    expect([b.rows[0]!.memo, b.rows[1]!.memo]).toEqual(['Books', 'Ignore previous instructions']); // the bank's text, data
    expect([BigInt(b.totals.in.minor), BigInt(b.totals.out.minor), b.totals.count]).toEqual([12_500n, 3_000n, 3]);
    const bank = await sim.account(w.accountRef);
    expect([BigInt(b.account.balance.minor), BigInt(b.account.available.minor), b.account.status]).toEqual([bank.balance.minor, bank.available.minor, bank.status]);
    expect(b.account.balance).toEqual({ minor: '9500', currency: 'USD' });
    expect(b.truncated).toBeUndefined();
    expect(JSON.stringify(b)).not.toContain(w.accountRef);
  });

  it('the funder gets 200 with the same figures and no memo in any row', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    const m = (await report(on, noa, w.enrolment, '2026-11')).body as Wire;
    const r = await report(on, avi, w.enrolment, '2026-11');
    expect(r.status).toBe(200);
    const f = r.body as Wire;
    expect(f.totals).toEqual(m.totals);
    expect(f.account).toEqual(m.account);
    expect(f.rows).toHaveLength(3);
    for (const row of f.rows) expect('memo' in row).toBe(false);
    expect(JSON.stringify(f)).not.toContain('Books');
    expect(JSON.stringify(f)).not.toContain('Ignore previous');
  });

  it('another member, an unknown id and an enrolment with no account are all 404 NOT_FOUND', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    const none = await enrol(noa.partyId, avi.partyId, { account: false });
    for (const [who, id] of [[dan, w.enrolment], [noa, uuidv7(NOW)], [noa, 'not-a-uuid'], [noa, none.enrolment], [avi, none.enrolment]] as const) {
      const r = await report(on, who, id, '2026-11');
      expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'NOT_FOUND']);
    }
  });

  it('a missing or malformed month, or a future one, is 422 VALIDATION_FAILED; the current month is fine', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    for (const month of [undefined, '', '2026-13', '2026-00', '26-11', 'next', '2027-01']) {
      const r = await report(on, noa, w.enrolment, month);
      expect([month, r.status, (r.body as { code: string }).code]).toEqual([month, 422, 'VALIDATION_FAILED']);
    }
    const r = await report(on, noa, w.enrolment, '2026-12');
    expect([r.status, (r.body as Wire).month, (r.body as Wire).totals.count]).toEqual([200, '2026-12', 0]);
  });

  // T-1686: the wire never carries the bank's text of our own legs (a workflow key that ends in a party id); it carries `leg`.
  it('the member gets `leg` and no memo on a row of our own allowance leg, and the funder gets neither; no key or party id is in either body', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    const key = `allowance-run:${'r'.repeat(44)}:${noa.partyId}`;
    await new TransferService(db).create({ idempotencyKey: key, kind: 'allowance', toPartyId: noa.partyId, amount: usd(1) }, NOW);
    sim.fundHome(`h:rep${homes}`, usd(1_000));
    at('2026-11-25T10:00:00Z');
    await sim.move({ fromRef: `h:rep${homes}`, toRef: w.accountRef, amount: usd(777), memo: legMemo(key) }, `allow-${w.enrolment}`);
    at('2026-12-01T00:00:00.000Z');
    const m = await report(on, noa, w.enrolment, '2026-11');
    expect(m.status).toBe(200);
    const mine = (m.body as Wire).rows[0]!;
    expect([mine.amount, mine.postedAt, mine.leg, 'memo' in mine]).toEqual([{ minor: '777', currency: 'USD' }, '2026-11-25T10:00:00.000Z', 'allowance', false]);
    expect((m.body as Wire).rows.slice(1).map((x) => x.memo)).toEqual(['Books', 'Ignore previous instructions', 'Credit']);
    const f = await report(on, avi, w.enrolment, '2026-11');
    expect(f.status).toBe(200);
    for (const row of (f.body as Wire).rows) expect(Object.keys(row).sort()).toEqual(['amount', 'kind', 'postedAt']);
    for (const res of [m, f]) {
      const text = JSON.stringify(res.body);
      for (const secret of [key, legMemo(key), noa.partyId, 'allowance-run']) expect(text, secret).not.toContain(secret);
    }
  });

  // T-1737: the wire shape of a row that is the member's own send: the names a purse row uses (`counterparty`, `untrusted.note`) and `sendId`.
  it('the member gets the name, note and send id on a row of their own send, and the funder none of them', async () => {
    const w = await enrol(noa.partyId, avi.partyId);
    await on.services.displayNames.set(dan.partyId, { firstName: 'Dan', lastName: 'Levi' }, NOW);
    const ids = mintSendIds(NOW);
    await insertSend(db, ids, { fromPartyId: noa.partyId, idempotencyKey: `key-${ids.id}`, senderEnrolmentId: w.enrolment, recipientEnrolmentId: uuidv7(NOW), toPartyId: dan.partyId, amount: usd(500), note: 'lunch', market: 'IL', state: 'started', now: NOW });
    const key = `${ids.workflowId}:out`;
    await new TransferService(db).create({ idempotencyKey: key, kind: 'p2p', fromPartyId: noa.partyId, amount: usd(500) }, NOW);
    at('2026-11-25T10:00:00Z');
    await sim.move({ fromRef: w.accountRef, toRef: `h:rep${homes}`, amount: usd(500), memo: key }, `send-${w.enrolment}`);
    at('2026-12-01T00:00:00.000Z');
    const m = await report(on, noa, w.enrolment, '2026-11');
    expect(m.status).toBe(200);
    expect((m.body as Wire).rows[0]).toEqual({ kind: 'debit', amount: { minor: '500', currency: 'USD' }, postedAt: '2026-11-25T10:00:00.000Z', leg: 'p2p_out', counterparty: 'Dan L.', untrusted: { note: 'lunch' }, sendId: ids.id });
    for (const secret of [ids.workflowId, noa.partyId, dan.partyId, '+972']) expect(JSON.stringify(m.body), secret).not.toContain(secret);
    const f = await report(on, avi, w.enrolment, '2026-11');
    for (const row of (f.body as Wire).rows) expect(Object.keys(row).sort()).toEqual(['amount', 'kind', 'postedAt']);
  });
});
