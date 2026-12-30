// TST-WAL-002, TST-CRD-004 (T-2319): the digital card of an open per-diem is looked for again after the open and stored once it is listed. PGlite, the
// MemberAccountSimulator, and the Crowded adapters over the fake for the member's own read. All names are made up.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrowdedClient, CrowdedMemberCards, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type MemberAccountPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { linkPerDiemCards, PER_DIEM_CARD_LINK_LIMIT, PER_DIEM_CARD_LOOK, PER_DIEM_CARD_LOOK_GAPS_MS, type PerDiemCardLinkDeps } from './per-diem-card-link.ts';

const NOW = new Date('2026-12-30T09:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const LOOKS = PER_DIEM_CARD_LOOK_GAPS_MS.length;
const DAY = 86_400_000;
const NONE = { looked: 0, linked: 0, notListed: 0, notStored: 0, unavailable: 0, errors: 0, errorClasses: [] };
const flags = (on: boolean) => new StaticFlags(undefined, { 'wallet.perDiem': on });

/** The simulator with a list of the accounts it was asked about, and an optional answer of a test's own. */
class Bank extends MemberAccountSimulator {
  asked: string[] = [];
  before: ((accountRef: string) => Promise<void> | void) | undefined;
  override async cardOf(accountRef: string, ownerRef: string) {
    this.asked.push(accountRef);
    await this.before?.(accountRef);
    return super.cardOf(accountRef, ownerRef);
  }
}

let db: TestDatabase;
let bank: Bank;
let institution: string;
let people = 0;
beforeAll(async () => void (db = await createTestDatabase()), 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  bank = new Bank();
  institution = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [institution]);
});
// The sweep reads every enrolment there is: each test leaves none behind it can still take.
afterEach(async () => void (await db.query(`update org.member set status = 'removed'`)));

const deps = (over: Partial<PerDiemCardLinkDeps> = {}): PerDiemCardLinkDeps => ({ db, flags: flags(true), markets: ['US'], bindingFor: () => ({ port: bank, provider: 'bank' }), ...over });

async function member(o: { status?: string; user?: 'active' | 'closed'; institution?: string } = {}): Promise<string> {
  const [enrolment, party] = [uuidv7(), uuidv7()];
  people += 1;
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, 'x', $3, $4)`, [party, Buffer.from(`phone-${people}`), o.user ?? 'active', NOW]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, o.institution ?? institution, party, o.status ?? 'active']);
  return enrolment;
}
/** An enrolment whose account is open at the bank and stored here, with no card stored; the bank lists none until `listCards`. */
async function opened(o: Parameters<typeof member>[0] & { provider?: string } = {}) {
  const enrolment = await member(o);
  const r = await bank.openAccount({ subjectId: enrolment, homeRef: `h:${institution}`, owner: { firstName: 'Noa', lastName: 'Example', email: `n${people}@example.test`, mobile: `+1415555${String(1000 + people)}` } }, `open-${enrolment}`);
  if (!('accountRef' in r)) throw new Error('expected an account');
  bank.listCards(r.accountRef, 'none');
  const provider = o.provider ?? 'bank';
  await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolment, provider, externalId: r.ownerRef });
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider, externalId: r.accountRef });
  return { enrolment, accountRef: r.accountRef, cardRef: r.cardRef! };
}
const cardStored = (enrolment: string, provider = 'bank') => refOf(db, PERDIEM_CARD_REF, enrolment, provider);
const looksOf = async (enrolment: string) => (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind like $1 and subject_id = $2 order by seq`, [`${PER_DIEM_CARD_LOOK}%`, enrolment])).rows.map((r) => r.seq);

describe('linkPerDiemCards (T-2319)', () => {
  it('stores a card listed after the open, once, and never replaces a stored one', async () => {
    const a = await opened();
    expect(await linkPerDiemCards(deps(), NOW)).toEqual({ ...NONE, looked: 1, notListed: 1 });
    expect(await cardStored(a.enrolment)).toBeUndefined();
    bank.listCards(a.accountRef, 'one');
    const later = at(PER_DIEM_CARD_LOOK_GAPS_MS[1]!);
    expect(await linkPerDiemCards(deps(), later)).toEqual({ ...NONE, looked: 1, linked: 1 });
    expect(await cardStored(a.enrolment)).toBe(a.cardRef);
    // Stored: nobody is asked again, whatever the bank would say now.
    expect(await linkPerDiemCards(deps(), at(30 * DAY))).toEqual(NONE);
    expect([bank.asked.length, await cardStored(a.enrolment)]).toEqual([2, a.cardRef]);
  });

  it('a card stored while the bank is asked stays: the answer does not replace it', async () => {
    const a = await opened();
    bank.listCards(a.accountRef, 'one');
    bank.before = async () => void (await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: a.enrolment, provider: 'bank', externalId: 'k:chap1:other' }));
    expect(await linkPerDiemCards(deps(), NOW)).toEqual({ ...NONE, looked: 1, notStored: 1 });
    expect(await cardStored(a.enrolment)).toBe('k:chap1:other');
  });

  it('two sweeps at once ask the bank once for an enrolment and store one ref', async () => {
    const a = await opened();
    bank.listCards(a.accountRef, 'one');
    const both = await Promise.all([linkPerDiemCards(deps(), NOW), linkPerDiemCards(deps(), NOW)]);
    expect(both.map((r) => r.linked).sort()).toEqual([0, 1]);
    expect([bank.asked.length, await looksOf(a.enrolment)]).toEqual([1, [1]]);
  });

  it('looks a fixed number of times for each enrolment, each after its own wait, then never again', async () => {
    const a = await opened();
    let t = 0;
    for (const [i, gap] of PER_DIEM_CARD_LOOK_GAPS_MS.entries()) {
      if (i > 0) {
        expect(await linkPerDiemCards(deps(), at(t + gap - 1)), `look ${i + 1}, too soon`).toEqual(NONE);
        t += gap;
      }
      expect(await linkPerDiemCards(deps(), at(t)), `look ${i + 1}`).toMatchObject({ looked: 1, notListed: 1 });
    }
    bank.listCards(a.accountRef, 'one');
    expect(await linkPerDiemCards(deps(), at(t + 365 * DAY))).toEqual(NONE);
    expect([bank.asked.length, await looksOf(a.enrolment)]).toEqual([LOOKS, Array.from({ length: LOOKS }, (_, i) => i + 1)]);
    expect(PER_DIEM_CARD_LOOK_GAPS_MS.slice(1).every((g, i) => g > PER_DIEM_CARD_LOOK_GAPS_MS[i]!)).toBe(true);
  });

  it('takes a fixed number of enrolments a run, over all markets, and the rest on the next one', async () => {
    for (let i = 0; i < 5; i += 1) await opened();
    expect(await linkPerDiemCards(deps({ markets: ['IL', 'US'] }), NOW, 3)).toMatchObject({ looked: 3 });
    expect(await linkPerDiemCards(deps({ markets: ['IL', 'US'] }), NOW, 3)).toMatchObject({ looked: 2 });
    expect(new Set(bank.asked).size).toBe(5);
    expect(PER_DIEM_CARD_LINK_LIMIT).toBeLessThanOrEqual(20);
  });

  it('a bank outage, or any other failure, on one enrolment leaves the rest of the run going, and uses up a look', async () => {
    const all = [await opened(), await opened(), await opened()];
    for (const a of all) bank.listCards(a.accountRef, 'one');
    bank.before = (ref) => {
      if (ref === all[0]!.accountRef) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'The funding provider is not available');
      if (ref === all[1]!.accountRef) throw new TypeError(`odd answer for ${ref}`);
    };
    expect(await linkPerDiemCards(deps(), NOW)).toEqual({ ...NONE, looked: 3, linked: 1, unavailable: 1, errors: 1, errorClasses: ['TypeError'] });
    expect(await cardStored(all[2]!.enrolment)).toBe(all[2]!.cardRef);
    expect(await looksOf(all[0]!.enrolment)).toEqual([1]);
    bank.before = undefined;
    expect(await linkPerDiemCards(deps(), at(PER_DIEM_CARD_LOOK_GAPS_MS[1]!))).toEqual({ ...NONE, looked: 2, linked: 2 });
  });

  it('with wallet.perDiem off nothing is read: no binding, no row, no bank', async () => {
    await opened();
    const query = vi.spyOn(db, 'query');
    const bindingFor = vi.fn(() => ({ port: bank, provider: 'bank' }));
    expect(await linkPerDiemCards(deps({ flags: flags(false), bindingFor }), NOW)).toEqual(NONE);
    expect([query.mock.calls.length, bindingFor.mock.calls.length, bank.asked.length]).toEqual([0, 0, 0]);
    query.mockRestore();
  });

  it('leaves out a closed member, an ended or unverified enrolment, an enrolment with no account, another provider\'s and another market\'s', async () => {
    const il = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Yeshiva', 'IL')`, [il]);
    await opened({ user: 'closed' });
    await opened({ status: 'removed' });
    await opened({ status: 'invited' });
    await opened({ provider: 'old-bank' });
    await opened({ institution: il });
    await member();
    const verified = await opened({ status: 'verified' });
    expect(await linkPerDiemCards(deps(), NOW)).toMatchObject({ looked: 1 });
    expect(bank.asked).toEqual([verified.accountRef]);
  });

  it('stores nothing for an account that is not open, or for a member closed or an enrolment ended while the bank is asked', async () => {
    const [frozen, closed, ended] = [await opened(), await opened(), await opened()];
    for (const a of [frozen, closed, ended]) bank.listCards(a.accountRef, 'one');
    bank.setStatus(frozen.accountRef, 'frozen');
    bank.before = async (ref) => {
      if (ref === closed.accountRef) await db.query(`update identity.user_account set status = 'closed' where party_id = (select member_party_id from org.member where id = $1)`, [closed.enrolment]);
      if (ref === ended.accountRef) await db.query(`update org.member set status = 'removed' where id = $1`, [ended.enrolment]);
    };
    expect(await linkPerDiemCards(deps(), NOW)).toEqual({ ...NONE, looked: 3, notListed: 1, notStored: 2 });
    for (const a of [frozen, closed, ended]) expect(await cardStored(a.enrolment)).toBeUndefined();
  });

  it('reads each institution through its own market\'s binding; a market with none, or whose port has no such read, is left out', async () => {
    const il = uuidv7();
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Yeshiva', 'IL')`, [il]);
    const a = await opened();
    const b = await opened({ institution: il, provider: 'bank-il' });
    for (const x of [a, b]) bank.listCards(x.accountRef, 'one');
    const without = { ...({} as MemberAccountPort) };
    const only = (ilPort: MemberAccountPort | undefined): PerDiemCardLinkDeps => deps({ markets: ['IL', 'US'], bindingFor: (m) => (m === 'US' ? { port: bank, provider: 'bank' } : ilPort ? { port: ilPort, provider: 'bank-il' } : undefined) });
    expect(await linkPerDiemCards(only(without), NOW)).toMatchObject({ looked: 1, linked: 1, errors: 0 });
    expect(await linkPerDiemCards(only(undefined), NOW)).toEqual(NONE);
    expect(await looksOf(b.enrolment)).toEqual([]);
    expect(await linkPerDiemCards(only(bank), NOW)).toMatchObject({ looked: 1, linked: 1 });
    expect([await cardStored(a.enrolment), await cardStored(b.enrolment, 'bank-il')]).toEqual([a.cardRef, b.cardRef]);
  });

  it('over the Crowded adapters: a card the bank lists after the open is stored, and GET /v1/per-diem/{id}/card answers it (TST-CRD-004)', async () => {
    const token = 'crowded_test_token_not_a_secret';
    const hmacKey = 'test-only-mac-key-not-a-secret-0123456789';
    const fake = new FakeCrowded({ token });
    const chapter = fake.seedChapter();
    let hidden = true;
    // The bank lists the card some time after the account.
    const fetch: typeof globalThis.fetch = async (input, init) => (hidden && /\/cards\?/.test(String(input)) ? new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }) : fake.fetch(input, init));
    const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token, fetch });
    const port = new CrowdedPerDiemAccounts({ client, hmacKey, now: () => NOW });
    const host = new SimulatorHost();
    for (const capability of ['member-account', 'member-card'] as const) {
      host.registry.register(capability, 'crowded', () => (capability === 'member-card' ? new CrowdedMemberCards({ client, hmacKey }) : port));
      host.registry.bind({ capability, market: 'US', provider: 'crowded', mode: 'sandbox' });
    }
    const app = createApp({ db, registry: host.registry, market: 'US', identity: new InMemoryIdentityRepository(), signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: flags(true) });
    const started = await app.services.otp.start({ phone: '+14155552319', locale: 'en' });
    const { otpSessionToken } = await app.services.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = { otpSessionToken: otpSessionToken!, deviceId: 'web-2319', deviceName: 'Phone' };
    const asked = await app.services.passkeys.register(device);
    const { tokens } = await app.services.passkeys.register({ ...device, response: await new SimPasskeyDevice().register(asked.options!) });
    const { partyId } = await app.services.tokens.verifyAccess(tokens!.accessToken);
    const enrolment = uuidv7();
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, partyId]);
    const owner = { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155552319' };
    await new MemberAccountService({ db, flags: flags(true), port, provider: 'crowded', homeOf: async () => `h:${chapter}`, owners: { read: async () => ({ owner }) }, eligible: async () => true }).open({ enrolmentId: enrolment }, NOW);
    const read = () => dispatch(app, { method: 'GET', url: `/v1/per-diem/${enrolment}/card`, headers: { authorization: `Bearer ${tokens!.accessToken}` }, rawBody: '', now: NOW });
    const over = deps({ bindingFor: () => ({ port, provider: 'crowded' }) });

    expect(await linkPerDiemCards(over, NOW)).toEqual({ ...NONE, looked: 1, notListed: 1 });
    expect((await read()).status).toBe(404);
    hidden = false;
    const writes = () => fake.calls.filter((c) => c.method !== 'GET').length;
    const before = writes();
    expect(await linkPerDiemCards(over, at(PER_DIEM_CARD_LOOK_GAPS_MS[1]!))).toEqual({ ...NONE, looked: 1, linked: 1 });
    expect(writes()).toBe(before);
    const r = await read();
    expect([r.status, r.body]).toEqual([200, { status: 'active' }]);
  });
});
