// TST-NOT-003 (T-2098, REQ-NOT-003, REQ-NOT-001): the two emails a member gets from Zuz: the per-diem account is open, and a payment on a hosted page was
// collected. Real opens and real loads over the simulators in PGlite, told through a real `NoticeGate` and the notify simulator. Each test works in its own
// stretch of days, so no sweep meets an earlier test's rows inside its 48 hours.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, FundingAccountSimulator, FundingSimulator, MemberAccountError, MemberAccountSimulator, NotifySimulator, type AdvanceableClock, type Market, type OpenMemberAccountInput } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { FundingDetailsService } from '../me/funding-details.ts';
import { PhoneOptOutService } from '../p2p/opt-out.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Transfer } from '../transfers/service.ts';
import { PAGE_EXPIRED } from '../wallet/load-cases.ts';
import { LoadService, type LoadInput } from '../wallet/loads.ts';
import { MemberAccountService } from '../wallet/member-accounts.ts';
import { NoticeGate } from './gate.ts';
import { MEMBER_MAIL_FLAG, MEMBER_MAIL_LIMIT, MemberMails, type MemberMailsDeps } from './member-mails.ts';
import { PostgresPreferenceStore } from './preferences.ts';

const HOUR = 3_600_000;
const PROVIDER = 'crowded';
const FUNDING = 'simulator-funding';
const ON = new StaticFlags(undefined, { [MEMBER_MAIL_FLAG]: true });
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

/** The bank, with an open that can be refused, or lost after the bank did it. */
class Bank extends MemberAccountSimulator {
  outcome: 'open' | 'refused' | 'lost' | 'frozen' = 'open';
  override async openAccount(input: OpenMemberAccountInput, key: string) {
    if (this.outcome === 'refused') throw new MemberAccountError('VALIDATION_FAILED', 'Simulated refusal');
    const opened = await super.openAccount(input, key);
    if (this.outcome === 'lost') throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated lost answer');
    return this.outcome === 'frozen' ? ({ ...opened, status: 'frozen' } as typeof opened) : opened;
  }
}

let db: TestDatabase;
let app: App;
let identity: PostgresIdentityRepository;
let details: FundingDetailsService;
let prefs: PostgresPreferenceStore;
let loads: LoadService;
let port: NotifySimulator;
let now: Date;
let printed: string[];
let day = 0;
let seq = 0;
const bank = new Bank();
const funding = new FundingSimulator(fixedClock('2026-11-02T10:00:00Z'));

beforeAll(async () => {
  db = await createTestDatabase();
  identity = new PostgresIdentityRepository(db, pii);
  details = new FundingDetailsService({ db, pii, identity, audit: new AuditService(db) });
  prefs = new PostgresPreferenceStore(db);
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true });
  app = createApp({ db, registry: new SimulatorHost(fixedClock('2026-11-02T10:00:00Z') as AdvanceableClock).registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags, pii, identity });
  const s = app.services;
  // The vendor takes a US mobile; the members' own numbers put them in Israel's time zone.
  const payers = { read: async (p: string) => ({ ...(await details.read(p))!.owner!, mobile: `+1415555${String(5000 + ++seq)}` }) };
  loads = new LoadService({ db, port: funding, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags, provider: FUNDING, fundingAccounts: new FundingAccountSimulator(), details: payers });
}, 60_000);
afterAll(() => db.close());
beforeEach(() => {
  day += 10;
  now = new Date(Date.parse('2026-11-02T10:00:00Z') + day * 24 * HOUR); // 12:00 in Israel
  bank.outcome = 'open';
  port = new NotifySimulator();
  printed = [];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void printed.push(a.map(String).join(' ')));
});
afterEach(() => vi.restoreAllMocks());

const gate = (o: { db?: Database; port?: NotifySimulator } = {}) =>
  new NoticeGate({ db: o.db ?? db, identity, port: o.port ?? port, optOuts: new PhoneOptOutService({ db, pii, audit: new AuditService(db) }), emails: details, clock: () => new Date(0) });
/** A process of its own each time: a new gate, over the provider it is given. */
const mails = (o: Partial<MemberMailsDeps> = {}) => new MemberMails({ db, flags: ON, market: 'US', provider: () => PROVIDER, noticeGate: gate(), ...o });
const later = (hours: number) => new Date(now.getTime() + hours * HOUR);
const counts = (c: Partial<Record<'opened' | 'receipts' | 'sent' | 'queued' | 'dropped' | 'suppressed' | 'failed', number>> = {}) => ({ opened: 0, receipts: 0, sent: 0, queued: 0, dropped: 0, suppressed: 0, failed: 0, ...c });
const sent = () => port.sent.map(({ to, template, locale, category, channel, data }) => ({ to, template, locale, category, channel, data }));

interface Person {
  id: string;
  email: string;
}
async function person(o: { language?: 'he'; email?: false } = {}): Promise<Person> {
  const id = uuidv7(now);
  const email = `m${++seq}@example.test`;
  await identity.createUser({ partyId: id, phone: `+97250${String(2_000_000 + seq)}`, status: 'active', roles: [], createdAt: now.toISOString() });
  if (o.email !== false) await details.set(id, { firstName: 'Dana', lastName: 'Levi', email }, now);
  if (o.language) await prefs.set(id, { language: o.language }, now);
  return { id, email };
}
/** An enrolment, opened through the service; the answer of a refused or lost open is swallowed. */
async function enrol(p: Person, o: { market?: Market; at?: Date } = {}): Promise<string> {
  const [inst, enrolment] = [uuidv7(now), uuidv7(now)];
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', $2)`, [inst, o.market ?? 'US']);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, p.id]);
  const mobile = `+1415555${String(3000 + ++seq)}`;
  const service = new MemberAccountService({
    db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: PROVIDER, homeOf: async () => 'h:chap1', eligible: async () => true,
    owners: { read: async () => ({ owner: { firstName: 'Dana', lastName: 'Levi', email: p.email, mobile } }) },
  });
  await service.open({ enrolmentId: enrolment }, o.at ?? now).catch(() => undefined);
  return enrolment;
}
/** A load on the payment page that waits for its payer. */
async function hosted(p: Person, minor = '123450'): Promise<{ id: string; loadId: string }> {
  const view = await loads.request(p.id, { memberPartyId: p.id, amount: { minor, currency: 'USD' }, method: 'hosted', consent: true }, `member-mail-${++seq}`, now, { payerIp: '203.0.113.7' });
  return { id: view.id, loadId: (await loads.vendorLoadOf(view.id))! };
}
const read = (l: { loadId: string }) => loads.applyVendorLoad(l.loadId, now).then((t) => t!.state);
/** The hold days are over and the vendor says the payment cleared. */
const released = async (l: { id: string; loadId: string }) => {
  funding.settle(l.loadId);
  return (await loads.release((await app.services.transfers.get(l.id))!, now)).state;
};
async function paid(p: Person, how: 'card' | 'ach' = 'card', minor?: string) {
  const l = await hosted(p, minor);
  funding.payHosted(l.loadId, how);
  if (how === 'ach') funding.settle(l.loadId);
  return { ...l, state: await read(l) };
}
/** A load of any method as the workflow leaves it before the vendor answers. */
const begun = async (p: Person, input: Partial<LoadInput> = {}): Promise<Transfer> => loads.submit(await loads.begin({ payerPartyId: p.id, memberPartyId: p.id, method: 'hosted', amount: money(500n, 'USD'), ...input }, `member-mail-${++seq}`, now), now);
const marker = async (kind: 'opened' | 'receipt', id: string) => (await db.query<{ value: string }>('select value from ops.workflow_marker where kind = $1 and subject_id = $2', [`member_mail_${kind}`, id])).rows[0]?.value;
const opened = (p: Person, locale = 'en') => ({ to: p.email, template: 'account.per_diem_opened', locale, category: 'service', channel: 'email', data: {} });
const receipt = (p: Person, id: string, amount = '$1,234.50', locale = 'en') => ({ to: p.email, template: 'wallet.load.receipt', locale, category: 'money', channel: 'email', data: { transferId: id, amount } });

describe('TST-NOT-003 the emails to a member (T-2098)', () => {
  it('M1: with the flag off nothing is read or sent; turned on, a row older than 48 hours gets none', async () => {
    const p = await person();
    const e = await enrol(p);
    const l = await paid(p);
    let queries = 0;
    const watched: Database = { query: (t, v) => (queries += 1, db.query(t, v)), transaction: db.transaction };
    expect(await mails({ db: watched, flags: new StaticFlags() }).sweep(now)).toEqual(counts());
    expect(queries).toBe(0);
    expect(await mails().sweep(later(48.01))).toEqual(counts());
    expect(sent()).toEqual([]);
    expect(await mails().sweep(later(47))).toEqual(counts({ opened: 1, receipts: 1, sent: 2 }));
    expect([await marker('opened', e), await marker('receipt', l.id)]).toEqual(['sent', 'sent']);
  });

  it("M2: an open account gets one mail in the member's language, however often the sweep runs", async () => {
    const [en, he] = [await person(), await person({ language: 'he' })];
    const ids = [await enrol(en), await enrol(he)];
    expect(await mails().sweep(now)).toEqual(counts({ opened: 2, sent: 2 }));
    expect(sent()).toEqual(expect.arrayContaining([opened(en), opened(he, 'he')]));
    expect(await mails().sweep(later(1))).toEqual(counts());
    expect(port.sent).toHaveLength(2);
    expect(await Promise.all(ids.map((id) => marker('opened', id)))).toEqual(['sent', 'sent']);
  });

  it('M2: a refused, an unconfirmed and a frozen open get none, nor does an enrolment that ended or has no party', async () => {
    for (const answer of ['refused', 'lost', 'frozen'] as const) {
      bank.outcome = answer;
      await enrol(await person());
    }
    bank.outcome = 'open';
    const [gone, empty] = [await enrol(await person()), await enrol(await person())];
    await db.query(`update org.member set status = 'removed' where id = $1`, [gone]);
    await db.query(`update org.member set member_party_id = null where id = $1`, [empty]);
    expect(await mails().sweep(now)).toEqual(counts());
    expect(sent()).toEqual([]);
  });

  it("M2: another market's member is left to that market's run, and an account of another provider to none", async () => {
    const p = await person();
    await enrol(p, { market: 'IL' });
    for (const o of [{}, { market: 'IL' as const, provider: () => 'another' }, { market: 'IL' as const, provider: () => undefined }]) expect(await mails(o).sweep(now)).toEqual(counts());
    expect(await mails({ market: 'IL' }).sweep(now)).toEqual(counts({ opened: 1, sent: 1 }));
    expect(sent()).toEqual([opened(p)]);
  });

  it("M2: a run told both markets tells each market's member once, each under the provider of that institution's own market; a load keeps the run's own market (T-2298)", async () => {
    const [us, il] = [await person(), await person()];
    await enrol(us);
    await enrol(il, { market: 'IL' });
    const load = await paid(us); // a load of the US process
    const both = { market: 'IL' as const, markets: ['IL', 'US'] as const };
    expect(await mails({ market: 'IL', provider: () => 'another' }).sweep(now)).toEqual(counts());
    expect(await mails({ ...both, provider: (m) => (m === 'US' ? 'another' : PROVIDER) }).sweep(now)).toEqual(counts({ opened: 1, sent: 1 }));
    expect(sent()).toEqual([opened(il)]);
    expect(await mails({ ...both, provider: (m) => (m === 'US' ? PROVIDER : undefined) }).sweep(now)).toEqual(counts({ opened: 1, sent: 1 }));
    expect(sent()).toEqual([opened(il), opened(us)]);
    expect(await mails(both).sweep(now)).toEqual(counts());
    expect(await marker('receipt', load.id)).toBeUndefined();
  });

  it('M2: it is the newest attempt that counts, so an account whose first answer was lost is told once it is stored', async () => {
    const p = await person();
    bank.outcome = 'lost';
    const e = await enrol(p);
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ('perdiem_open_attempt', $1, 2, 'attempt', $2)`, [e, later(71)]);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('perdiem_account', $1, $2, $3)`, [e, PROVIDER, `late-${e}`]);
    expect(await mails().sweep(later(72))).toEqual(counts({ opened: 1, sent: 1 }));
    expect(sent()).toEqual([opened(p)]);
  });

  it('M3: a card payment and a bank payment get one receipt each when collected, and the release of the bank payment none', async () => {
    const [a, b] = [await person(), await person({ language: 'he' })];
    const card = await paid(a);
    const held = await paid(b, 'ach');
    expect([card.state, held.state]).toEqual(['settled', 'pending_hold']);
    expect(await mails().sweep(now)).toEqual(counts({ receipts: 2, sent: 2 }));
    expect(sent()).toEqual(expect.arrayContaining([receipt(a, card.id), receipt(b, held.id, '\u20671,234.50\u00a0$\u2069', 'he')]));
    now = later(72);
    expect(await released(held)).toBe('settled');
    expect(await mails().sweep(now)).toEqual(counts());
    expect(port.sent).toHaveLength(2);
  });

  it('M3: a release inside 48 hours of the flag gives no receipt for a payment collected before them', async () => {
    const held = await paid(await person(), 'ach');
    now = later(72);
    expect(await released(held)).toBe('settled');
    expect(await mails().sweep(now)).toEqual(counts());
  });

  it('M3: the payer gets the receipt, not the owner of the purse', async () => {
    const [payer, member] = [await person(), await person()];
    const t = await begun(payer, { memberPartyId: member.id });
    await app.services.transfers.apply(t.id, 'hold', now, { holdReleasesAt: later(72) });
    expect(await mails().sweep(now)).toEqual(counts({ receipts: 1, sent: 1 }));
    expect(sent()).toEqual([receipt(payer, t.id, '$5.00')]);
  });

  it('M3: a waiting, failed, returned, expired or card-method load, a deposit and another market get none', async () => {
    const p = await person();
    await hosted(p);
    const failed = await hosted(p);
    funding.failHosted(failed.loadId, 'DECLINED');
    expect(await read(failed)).toBe('failed');
    await loads.fail(await begun(p), PAGE_EXPIRED, now);
    const back = await begun(p);
    await app.services.transfers.apply(back.id, 'hold', now, { holdReleasesAt: later(72) });
    await app.services.transfers.apply(back.id, 'fail', now, { failureCode: 'RETURNED' });
    const settle = async (t: Transfer) => app.services.transfers.apply(t.id, 'settle', now);
    await settle(await begun(p, { method: 'card' }));
    const deposit = await app.services.transfers.create({ idempotencyKey: `member-mail-${++seq}`, kind: 'deposit', fromPartyId: p.id, toPartyId: uuidv7(now), amount: money(500n, 'USD') }, now);
    await db.query(`insert into ops.workflow_marker (kind, subject_id, value) values ('load_method_family', $1, 'hosted')`, [deposit.id]);
    await settle(await app.services.transfers.apply(deposit.id, 'submit', now));
    const states = (await db.query<{ state: string }>('select state from ops.transfer where from_party_id = $1 order by state', [p.id])).rows.map((r) => r.state);
    expect(states).toEqual(['failed', 'failed', 'failed', 'settled', 'settled', 'submitted']);
    expect(await mails().sweep(now)).toEqual(counts());
    await paid(p);
    expect(await mails({ market: 'IL' }).sweep(now)).toEqual(counts());
    expect(sent()).toEqual([]);
  });

  it("M4: a process that stops after the gate's answer and before the marker is followed by a new one, and one mail goes", async () => {
    const p = await person();
    const [e, l] = [await enrol(p), await paid(p)];
    const stopping: Database = { transaction: db.transaction, query: (t, v) => (/insert into ops\.workflow_marker/.test(t) ? Promise.reject(new Error('stopped')) : db.query(t, v)) };
    expect(await mails({ db: stopping }).sweep(now)).toEqual(counts({ opened: 1, receipts: 1, failed: 2 }));
    expect([await marker('opened', e), await marker('receipt', l.id)]).toEqual([undefined, undefined]);
    // The new process has a provider that remembers no key, so a second request would show as a mail.
    const next = new NotifySimulator();
    expect(await mails({ noticeGate: gate({ port: next }) }).sweep(later(1))).toEqual(counts({ opened: 1, receipts: 1, sent: 2 }));
    expect([port.sent.length, next.sent.length]).toEqual([2, 0]);
    expect([await marker('opened', e), await marker('receipt', l.id)]).toEqual(['sent', 'sent']);
  });

  it('M5: at night the mail waits in the gate and the row is marked; it goes in the morning, once', async () => {
    now = new Date(now.getTime() + 11.5 * HOUR); // 23:30 in Israel
    const p = await person();
    const l = await paid(p);
    expect(await mails().sweep(now)).toEqual(counts({ receipts: 1, queued: 1 }));
    expect(sent()).toEqual([]);
    expect(await marker('receipt', l.id)).toBe('queued');
    expect(await mails().sweep(later(1))).toEqual(counts());
    expect((await gate().release(later(8), 10)).map((r) => r.outcome)).toEqual(['sent']);
    expect(sent()).toEqual([receipt(p, l.id)]);
  });

  it('M5: a member who opted out, and one with no address of their own, get nothing, and both rows are marked', async () => {
    const [off, none] = [await person(), await person()];
    await prefs.set(off.id, { optOut: ['service'] }, now);
    const ids = [await enrol(off), await enrol(none)];
    await details.set(none.id, { inviteEmail: 'someone.else@example.test' }, now);
    expect(await mails().sweep(now)).toEqual(counts({ opened: 2, dropped: 1, suppressed: 1 }));
    expect(await Promise.all(ids.map((id) => marker('opened', id)))).toEqual(['suppressed', 'dropped']);
    expect(await mails().sweep(later(1))).toEqual(counts());
    expect(sent()).toEqual([]);
  });

  it('M6: a row that throws is left unmarked and does not stop the next; the report and the log lines hold no address, party or amount', async () => {
    const [first, second] = [await person(), await person()];
    const e = await enrol(first);
    const [bad, good] = [await paid(first), await paid(second)];
    const real = gate();
    const noticeGate: MemberMailsDeps['noticeGate'] = { send: (party, n, key, at) => (party === first.id ? Promise.reject(new Error(`no ${first.email} ${party} 1,234.50`)) : real.send(party, n, key, at)) };
    const report = await mails({ noticeGate }).sweep(now);
    expect(report).toEqual(counts({ opened: 1, receipts: 2, sent: 1, failed: 2 }));
    expect(sent()).toEqual([receipt(second, good.id)]);
    expect([await marker('opened', e), await marker('receipt', bad.id), await marker('receipt', good.id)]).toEqual([undefined, undefined, 'sent']);
    expect(printed.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'warn', event: 'member_mail.failed', mail: 'opened', id: e, error: 'Error' },
      { level: 'warn', event: 'member_mail.failed', mail: 'receipt', id: bad.id, error: 'Error' },
    ]);
    const said = JSON.stringify([report, printed]);
    for (const secret of [first.email, second.email, first.id, second.id, '123450', '1,234.50']) expect(said).not.toContain(secret);
    expect(await mails().sweep(later(1))).toEqual(counts({ opened: 1, receipts: 1, sent: 2 }));
  });

  it('takes at most 200 rows of a kind a run, the oldest first', async () => {
    const p = await person();
    const ids = Array.from({ length: MEMBER_MAIL_LIMIT + 1 }, () => uuidv7(now));
    const [inst, asked] = [uuidv7(now), [] as string[]];
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
    // The later the row, the older its attempt.
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) select i::uuid, $2, 'Noa Example', $3, 'active' from unnest($1::text[]) i`, [ids, inst, p.id]);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) select 'perdiem_account', i::uuid, $2, 'many-' || i from unnest($1::text[]) i`, [ids, PROVIDER]);
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) select 'perdiem_open_attempt', i::uuid, 1, 'attempt', $2::timestamptz - n * interval '1 minute' from unnest($1::text[]) with ordinality as x(i, n)`, [ids, now]);
    const noticeGate: MemberMailsDeps['noticeGate'] = { send: async (_party, _n, key) => (asked.push(key), { action: 'sent' }) };
    expect(await mails({ noticeGate }).sweep(now)).toEqual(counts({ opened: 200, sent: 200 }));
    expect(asked).toEqual([...ids].reverse().slice(0, 200).map((id) => `member-mail:opened:${id}`));
    expect(await mails({ noticeGate }).sweep(now)).toEqual(counts({ opened: 1, sent: 1 }));
  });
});
