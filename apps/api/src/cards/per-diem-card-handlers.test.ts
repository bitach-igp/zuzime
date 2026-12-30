// TST-CRD-004 per-diem card routes (T-1222, REQ-CRD-004, REQ-CRD-005): list my per-diems, read my card, freeze and unfreeze (a fresh step-up to
// unfreeze), behind `wallet.perDiem`, over dispatch(app), PGlite and the MemberCardSimulator.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrowdedClient, CrowdedMemberCards, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { MemberCardSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from '../wallet/member-accounts.ts';
import { insertSend, mintSendIds, moveSend } from '../wallet/per-diem-send-store.ts';
import { PERDIEM_CARD_REF, perDiemCardReader } from './per-diem-card.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'sim';
const KEY = 'freeze-key-0001';

let db: TestDatabase;
let on: App;
let off: App;
const sim = new MemberCardSimulator();
/** Shared by both apps, so a session signed in on one is known to the other. */
const identity = new InMemoryIdentityRepository();
interface Person {
  partyId: string;
  access: string;
  stepUp: string;
}
let noa: Person;
let avi: Person;
let institutionId: string;

async function build(perDiem: boolean, signingKey: Awaited<ReturnType<typeof generateSigningKey>>, clock: () => Date = () => NOW): Promise<App> {
  const host = new SimulatorHost();
  for (const capability of ['member-account', 'member-card'] as const) {
    host.registry.register(capability, PROVIDER, () => (capability === 'member-card' ? sim : {}));
    host.registry.bind({ capability, market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  }
  return createApp({ db, registry: host.registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock, flags: new StaticFlags(undefined, { 'wallet.perDiem': perDiem }) });
}

/** A member with a passkey session and a fresh step-up. */
async function person(app: App, phone: string): Promise<Person> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

/** An enrolment of `partyId` with a per-diem account and, unless `card` is false, an issued card. */
async function enrol(partyId: string, o: { owner?: string | null; card?: boolean; account?: boolean; cardStatus?: 'active' | 'frozen'; institution?: string } = {}): Promise<{ enrolment: string; ref: string | undefined }> {
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, o.institution ?? institutionId, partyId]);
  if (o.account !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: `a:${enrolment.slice(-12)}` });
  let ref: string | undefined;
  if (o.card !== false) {
    ref = sim.addCard('chapA', o.cardStatus ?? 'active');
    await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: enrolment, provider: PROVIDER, externalId: ref });
    if (o.owner !== null) await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolment, provider: PROVIDER, externalId: o.owner ?? sim.ownerOf(ref) });
  }
  return { enrolment, ref };
}

const call = (app: App, who: { access: string; stepUp?: string } | undefined, method: string, url: string, o: { body?: unknown; key?: string | null; stepUp?: boolean; now?: Date } = {}) =>
  dispatch(app, {
    method,
    url,
    headers: { ...(who ? { authorization: `Bearer ${who.access}` } : {}), ...(o.key === null ? {} : o.key ? { 'idempotency-key': o.key } : method === 'POST' ? { 'idempotency-key': KEY } : {}), ...(o.stepUp && who?.stepUp ? { 'x-step-up': who.stepUp } : {}) },
    rawBody: o.body === undefined ? '' : JSON.stringify(o.body),
    now: o.now ?? NOW,
  });
const setStatus = (app: App, who: Person | undefined, enrolment: string, status: unknown, o: { key?: string | null; stepUp?: boolean } = {}) => call(app, who, 'POST', `/v1/per-diem/${enrolment}/card/status`, { body: { status }, ...o });

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build(true, signingKey);
  off = await build(false, signingKey);
  noa = await person(on, '+972501222001');
  avi = await person(on, '+972501222002');
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(() => db.close());

describe('per-diem card routes (T-1222, TST-CRD-004)', () => {
  it('answers 404 FEATURE_OFF on all three with wallet.perDiem off, even without a step-up; no bearer is 401', async () => {
    const w = await enrol(noa.partyId);
    expect((await call(off, noa, 'GET', '/v1/per-diem')).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await call(off, noa, 'GET', '/v1/per-diem')).status).toBe(404);
    expect((await call(off, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`)).status).toBe(404);
    for (const status of ['frozen', 'active']) {
      const r = await setStatus(off, noa, w.enrolment, status);
      expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
    }
    expect((await call(on, undefined, 'GET', '/v1/per-diem')).status).toBe(401);
    expect((await call(on, undefined, 'GET', `/v1/per-diem/${w.enrolment}/card`)).status).toBe(401);
    expect((await setStatus(on, undefined, w.enrolment, 'frozen')).status).toBe(401);
    expect(sim.applied(w.ref!)).toBe(0);
  });

  it('lists only the caller\'s own enrolments that hold an account, with hasCard, and no vendor id', async () => {
    const mine = await enrol(noa.partyId, { card: true });
    const noCard = await enrol(noa.partyId, { card: false });
    const noAccount = await enrol(noa.partyId, { account: false });
    const theirs = await enrol(avi.partyId);
    const body = (await call(on, noa, 'GET', '/v1/per-diem')).body as { items: { enrolmentId: string; institutionId: string; institutionName: string; hasCard: boolean }[] };
    const byId = new Map(body.items.map((i) => [i.enrolmentId, i]));
    expect(byId.get(mine.enrolment)).toEqual({ enrolmentId: mine.enrolment, institutionId, institutionName: 'Yeshivat Example', hasCard: true });
    expect(byId.get(noCard.enrolment)).toMatchObject({ hasCard: false });
    expect(byId.has(noAccount.enrolment)).toBe(false);
    expect(byId.has(theirs.enrolment)).toBe(false);
    const text = JSON.stringify(body);
    expect(text).not.toContain(mine.ref!);
    expect(text).not.toContain('a:');
    const aviList = (await call(on, avi, 'GET', '/v1/per-diem')).body as { items: { enrolmentId: string }[] };
    expect(aviList.items.map((i) => i.enrolmentId)).toEqual([theirs.enrolment]);
  });

  it('reads the card status', async () => {
    const w = await enrol(noa.partyId, { cardStatus: 'frozen' });
    const r = await call(on, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`);
    expect([r.status, r.body]).toEqual([200, { status: 'frozen' }]);
  });

  it('freezes without a step-up; unfreezing without one is 401 and the card stays frozen; with a fresh one it is active', async () => {
    const w = await enrol(noa.partyId);
    const frozen = await setStatus(on, noa, w.enrolment, 'frozen');
    expect([frozen.status, frozen.body]).toEqual([200, { status: 'frozen' }]);
    const denied = await setStatus(on, noa, w.enrolment, 'active', { key: 'unfreeze-key-01' });
    expect([denied.status, (denied.body as { code: string }).code]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect((await call(on, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`)).body).toEqual({ status: 'frozen' });
    const active = await setStatus(on, noa, w.enrolment, 'active', { key: 'unfreeze-key-01', stepUp: true });
    expect([active.status, active.body]).toEqual([200, { status: 'active' }]);
    expect((await sim.cardStatus(w.ref!)).status).toBe('active');
  });

  it('answers 422 for a missing or 7-character Idempotency-Key and for a status the member cannot set', async () => {
    const w = await enrol(noa.partyId);
    for (const key of [null, 'short-7']) expect((await setStatus(on, noa, w.enrolment, 'frozen', { key })).status).toBe(422);
    for (const status of ['closed', 'lost', 'stolen', 'bogus', undefined]) expect((await setStatus(on, noa, w.enrolment, status, { stepUp: true })).status).toBe(422);
    expect((await call(on, noa, 'POST', `/v1/per-diem/${w.enrolment}/card/status`, { body: ['frozen'] })).status).toBe(422);
    expect(sim.applied(w.ref!)).toBe(0);
  });

  it('answers the same 404 NOT_FOUND for another member\'s enrolment, an unknown id and an enrolment with no card', async () => {
    const theirs = await enrol(avi.partyId);
    const none = await enrol(noa.partyId, { card: false });
    const seen = new Set<string>();
    for (const id of [theirs.enrolment, uuidv7(NOW), none.enrolment]) {
      const reads = [await call(on, noa, 'GET', `/v1/per-diem/${id}/card`), await setStatus(on, noa, id, 'frozen'), await setStatus(on, noa, id, 'active', { stepUp: true })];
      for (const r of reads) {
        expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'NOT_FOUND']);
        seen.add(JSON.stringify((r.body as { detail?: string }).detail));
      }
    }
    expect(seen.size).toBe(1);
    expect(sim.applied(theirs.ref!)).toBe(0);
  });

  it('a replay of the same key and body answers the same status with one vendor action', async () => {
    const w = await enrol(noa.partyId);
    const first = await setStatus(on, noa, w.enrolment, 'frozen', { key: 'replay-key-0001' });
    const second = await setStatus(on, noa, w.enrolment, 'frozen', { key: 'replay-key-0001' });
    expect([first.status, first.body]).toEqual([200, { status: 'frozen' }]);
    expect([second.status, second.body]).toEqual([200, { status: 'frozen' }]);
    expect(sim.applied(w.ref!)).toBe(1);
  });

  it('answers 503 PROVIDER_UNAVAILABLE when the vendor is down, with no vendor words', async () => {
    const w = await enrol(noa.partyId);
    sim.outage(w.ref!);
    const r = await setStatus(on, noa, w.enrolment, 'frozen');
    expect([r.status, (r.body as { code: string }).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(r.body)).not.toContain(w.ref!);
  });
});

// T-2122 (REQ-AUTH-003): in the 24 hours after a recovery the per-diem card is not unfrozen.
describe('per-diem card in the recovery hold (T-2122, TST-CRD-004)', () => {
  it('unfreeze answers 403 without reaching the issuer; freeze and read work; after the hold it unfreezes', async () => {
    const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
    const app = await build(true, await generateSigningKey(), () => clock.now());
    const s = app.services;
    const phone = '+972501222401';
    const deviceId = 'recovered-phone';
    const who = await person(app, phone);
    const w = await enrol(who.partyId);

    const device = new SimPasskeyDevice();
    const { otpId } = await s.otp.start({ phone, locale: 'en' });
    const input = { otpSessionToken: (await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' })).otpSessionToken!, deviceId, deviceName: 'Phone' };
    const { options } = await s.recovery.recover(input);
    let tokens = (await s.recovery.recover({ ...input, response: await device.register(options!) })).tokens!;
    const signedIn = async (): Promise<Person> => {
      const principal = await s.tokens.verifyAccess(tokens.accessToken);
      const stepUp = (await s.stepUp.complete(principal, await device.authenticate((await s.stepUp.start(principal)).options))).stepUpToken;
      return { partyId: principal.partyId, access: tokens.accessToken, stepUp };
    };
    let me = await signedIn();
    const set = (status: string, key: string, stepUp = true) => call(app, me, 'POST', `/v1/per-diem/${w.enrolment}/card/status`, { body: { status }, key, stepUp, now: clock.now() });
    const read = () => call(app, me, 'GET', `/v1/per-diem/${w.enrolment}/card`, { now: clock.now() });

    expect((await set('frozen', 'held-freeze-01', false)).status).toBe(200);
    expect(await set('active', 'held-unfreeze-01', false)).toMatchObject({ status: 401, body: { code: 'STEP_UP_REQUIRED' } });
    expect(await set('active', 'held-unfreeze-01')).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD', restrictedUntil: new Date(NOW.getTime() + RECOVERY_HOLD_MS).toISOString() } });
    expect(sim.applied(w.ref!)).toBe(1);
    expect((await read()).body).toEqual({ status: 'frozen' });
    // T-2280: nor are the card's details shown.
    const details = () => call(app, me, 'POST', `/v1/per-diem/${w.enrolment}/card/details-token`, { key: null, stepUp: true, now: clock.now() });
    expect(await details()).toMatchObject({ status: 403, body: { code: 'RECOVERY_HOLD' } });

    clock.advance(RECOVERY_HOLD_MS);
    tokens = await s.tokens.refresh(tokens.refreshToken, deviceId);
    me = await signedIn();
    expect(await set('active', 'held-unfreeze-01')).toMatchObject({ status: 200, body: { status: 'active' } });
    expect((await details()).status).toBe(200);
  });
});

// T-1960: with per-diem off, the refusal of the list still says whether a repeat could be one of them.
describe('GET /per-diem refused: recentPerDiemSends (TST-PAY-005, T-1960)', () => {
  const HOURS_24 = 24 * 3_600_000;
  const answer = async (who: Person) => {
    const r = await call(off, who, 'GET', '/v1/per-diem');
    expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
    return (r.body as { recentPerDiemSends?: unknown }).recentPerDiemSends;
  };
  const sent = async (from: Person, age: number, state: 'held' | 'started' = 'started') => {
    const at = new Date(NOW.getTime() - age);
    const w = await enrol(from.partyId, { card: false });
    return db.transaction((tx) =>
      insertSend(tx, mintSendIds(at), { fromPartyId: from.partyId, idempotencyKey: `recent-${uuidv7()}`, senderEnrolmentId: w.enrolment, recipientEnrolmentId: uuidv7(), toPartyId: uuidv7(), amount: money(100n, 'USD'), market: 'IL', state, ...(state === 'held' ? { holdReleasesAt: new Date(at.getTime() + 7_200_000) } : {}), now: at }),
    );
  };

  it('is true for a send of the caller created inside 24 hours, both edges included, and false otherwise', async () => {
    const caller = await person(on, '+972501222101');
    const other = await person(on, '+972501222102');
    expect(await answer(caller)).toBe(false);
    await sent(other, 0);
    await sent(caller, HOURS_24 + 1);
    expect(await answer(caller)).toBe(false);
    await sent(caller, HOURS_24);
    expect(await answer(caller)).toBe(true);
    expect(await answer(other)).toBe(true);
  });

  it('counts a send in any state', async () => {
    for (const [i, end] of (['cancelled', 'failed', 'returned', 'settled'] as const).entries()) {
      const caller = await person(on, `+97250122220${i}`);
      const send = await sent(caller, 60_000, end === 'cancelled' ? 'held' : 'started');
      await db.transaction((tx) => moveSend(tx, send.id, end === 'cancelled' ? 'held' : 'started', end, { now: NOW }));
      expect([end, await answer(caller)]).toEqual([end, true]);
    }
  });

  it('is on the refusal of the list only, not of a card', async () => {
    const caller = await person(on, '+972501222103');
    const w = await enrol(caller.partyId);
    const r = await call(off, caller, 'GET', `/v1/per-diem/${w.enrolment}/card`);
    expect(r.body).not.toHaveProperty('recentPerDiemSends');
  });
});

// T-2048: the list names each other enrolment the caller sent from inside 24 hours, so that the app reads those sends too.
describe('GET /per-diem: alsoSentFrom (TST-PAY-005, T-2048)', () => {
  const HOURS_24 = 24 * 3_600_000;
  type Listed = { items: { enrolmentId: string }[]; alsoSentFrom: { enrolmentId: string; institutionName: string }[] };
  const listOf = async (who: Person) => (await call(on, who, 'GET', '/v1/per-diem')).body as Listed;
  const elsewhere = async (who: Person) => (await listOf(who)).alsoSentFrom.map((e) => e.enrolmentId).sort();
  const sendFrom = (from: Person, enrolment: string, age = 60_000) => {
    const at = new Date(NOW.getTime() - age);
    return db.transaction((tx) =>
      insertSend(tx, mintSendIds(at), { fromPartyId: from.partyId, idempotencyKey: `ended-${uuidv7()}`, senderEnrolmentId: enrolment, recipientEnrolmentId: uuidv7(), toPartyId: uuidv7(), amount: money(100n, 'USD'), market: 'IL', state: 'started', now: at }),
    );
  };
  const end = (enrolment: string, status = 'removed') => db.query('update org.member set status = $2 where id = $1', [enrolment, status]);

  it.each(['removed', 'declined', 'invited'])('names an enrolment that has since ended (%s), and its send is read', async (status) => {
    const caller = await person(on, `+9725012223${['removed', 'declined', 'invited'].indexOf(status)}1`);
    const w = await enrol(caller.partyId, { card: false });
    const send = await sendFrom(caller, w.enrolment);
    await end(w.enrolment, status);
    const listed = await listOf(caller);
    expect([listed.items, listed.alsoSentFrom]).toEqual([[], [{ enrolmentId: w.enrolment, institutionName: 'Yeshivat Example' }]]);
    const read = await call(on, caller, 'GET', `/v1/per-diem/${w.enrolment}/sends`);
    expect([read.status, (read.body as { items: { id: string }[] }).items.map((s) => s.id)]).toEqual([200, [send.id]]);
  });

  it('names a current enrolment that holds no account any more, once however many sends; one in items is not named again', async () => {
    const caller = await person(on, '+972501222341');
    const listed = await enrol(caller.partyId, { card: false });
    const unheld = await enrol(caller.partyId, { card: false, account: false });
    for (const e of [listed, unheld, unheld]) await sendFrom(caller, e.enrolment);
    const body = await listOf(caller);
    expect([body.items.map((i) => i.enrolmentId), body.alsoSentFrom.map((e) => e.enrolmentId)]).toEqual([[listed.enrolment], [unheld.enrolment]]);
  });

  it('takes both edges of the 24 hours and nothing older', async () => {
    const caller = await person(on, '+972501222342');
    const old = await enrol(caller.partyId, { card: false });
    const edge = await enrol(caller.partyId, { card: false });
    const now = await enrol(caller.partyId, { card: false });
    await sendFrom(caller, old.enrolment, HOURS_24 + 1);
    await sendFrom(caller, edge.enrolment, HOURS_24);
    await sendFrom(caller, now.enrolment, 0);
    for (const e of [old, edge, now]) await end(e.enrolment);
    expect(await elsewhere(caller)).toEqual([edge.enrolment, now.enrolment].sort());
  });

  it("names none of another member's, and theirs cannot be read", async () => {
    const caller = await person(on, '+972501222343');
    const other = await person(on, '+972501222344');
    const w = await enrol(other.partyId, { card: false });
    await sendFrom(other, w.enrolment);
    await end(w.enrolment);
    expect(await elsewhere(caller)).toEqual([]);
    expect((await call(on, caller, 'GET', `/v1/per-diem/${w.enrolment}/sends`)).status).toBe(404);
    expect(await elsewhere(other)).toEqual([w.enrolment]);
  });
});

describe('the card made with a per-diem, over the Crowded adapters (T-2279)', () => {
  it('a per-diem opened by the service has its card on the member\'s list, on getPerDiemCard and on the details token, and freezing it reaches the bank', async () => {
    const token = 'crowded_test_token_not_a_secret';
    const hmacKey = 'test-only-mac-key-not-a-secret-0123456789';
    const fake = new FakeCrowded({ token });
    const chapter = fake.seedChapter();
    const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token, fetch: fake.fetch });
    const cards = new CrowdedMemberCards({ client, hmacKey });
    const host = new SimulatorHost();
    for (const capability of ['member-account', 'member-card'] as const) {
      host.registry.register(capability, 'crowded', () => (capability === 'member-card' ? cards : {}));
      host.registry.bind({ capability, market: 'IL', provider: 'crowded', mode: 'sandbox' });
    }
    const flags = new StaticFlags(undefined, { 'wallet.perDiem': true });
    const app = createApp({ db, registry: host.registry, market: 'IL', identity, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
    const member = await person(app, '+972501222079');
    const { enrolment } = await enrol(member.partyId, { account: false, card: false });
    const opener = new MemberAccountService({
      db,
      flags,
      port: new CrowdedPerDiemAccounts({ client, hmacKey, now: () => NOW }),
      provider: 'crowded',
      homeOf: async () => `h:${chapter}`,
      owners: { read: async () => ({ owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155552279' } }) },
      eligible: async () => true,
    });
    expect((await call(app, member, 'GET', `/v1/per-diem/${enrolment}/card`)).status).toBe(404);
    const opened = await opener.open({ enrolmentId: enrolment }, NOW);
    expect(opened).toMatchObject({ status: 'open', created: true });
    expect('cardRef' in opened).toBe(false);

    const read = await call(app, member, 'GET', `/v1/per-diem/${enrolment}/card`);
    expect([read.status, read.body]).toEqual([200, { status: 'active' }]);
    const list = (await call(app, member, 'GET', '/v1/per-diem')).body as { items: { enrolmentId: string; hasCard: boolean }[] };
    expect(list.items).toMatchObject([{ enrolmentId: enrolment, hasCard: true }]);
    // T-2280 compares the card's contact at the bank with the owner stored at the open.
    const details = await call(app, member, 'POST', `/v1/per-diem/${enrolment}/card/details-token`, { key: null, stepUp: true });
    expect([details.status, Object.keys(details.body as object).sort()]).toEqual([200, ['expiresAt', 'token']]);
    expect((await setStatus(app, member, enrolment, 'frozen')).body).toEqual({ status: 'frozen' });
    const ref = (await perDiemCardReader(db, 'crowded')(enrolment))!;
    expect(fake.cardStatusOf(ref.split(':')[2]!)).toBe('Frozen');
  });
});

// T-2280: the short-lived token that lets the bank partner's own component show the member their card (REQ-CRD-002).
describe('POST /per-diem/{id}/card/details-token (T-2280, TST-CRD-002)', () => {
  // Not `noa`: the recovery test above moves the shared store past the end of her step-up.
  // One each test, as the calls of one member are counted.
  let owner: Person;
  let n = 0;
  beforeEach(async () => {
    owner = await person(on, `+9725012228${String(++n).padStart(2, '0')}`);
  });
  const details = (app: App, who: Person | undefined, enrolment: string, stepUp = true) => call(app, who, 'POST', `/v1/per-diem/${enrolment}/card/details-token`, { key: null, stepUp });
  const codeOf = (r: { status: number; body?: unknown }) => [r.status, (r.body as { code: string }).code];
  const trail = (enrolment: string) => db.query<{ actor_id: string; action: string; payload: unknown }>(`select actor_id, action, payload from audit.entry where subject = $1`, [enrolment]);

  it.each(['active', 'frozen'] as const)('gives the holder of an open card (%s) a live token and its expiry, and records who asked without the token', async (cardStatus) => {
    const w = await enrol(owner.partyId, { cardStatus });
    const r = await details(on, owner, w.enrolment);
    expect(r.status).toBe(200);
    const body = r.body as { token: string; expiresAt: string };
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'token']);
    expect(sim.detailsTokenLive(body.token)).toBe(true);
    expect(JSON.stringify(body)).not.toContain(w.ref!);
    const rows = (await trail(w.enrolment)).rows;
    expect(rows.map((x) => [x.actor_id, x.action])).toEqual([[owner.partyId, 'card.perdiem.details']]);
    expect(JSON.stringify(rows)).not.toContain(body.token);
    expect(JSON.stringify(rows)).not.toContain(w.ref!);
  });

  it('refuses without asking the bank: flag off (before the step-up), no bearer, no step-up', async () => {
    const w = await enrol(owner.partyId);
    const asked = vi.spyOn(sim, 'detailsToken');
    try {
      expect(codeOf(await details(off, owner, w.enrolment, false))).toEqual([404, 'FEATURE_OFF']);
      expect(codeOf(await details(off, owner, w.enrolment))).toEqual([404, 'FEATURE_OFF']);
      expect((await details(on, undefined, w.enrolment)).status).toBe(401);
      expect(codeOf(await details(on, owner, w.enrolment, false))).toEqual([401, 'STEP_UP_REQUIRED']);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      asked.mockRestore();
    }
    expect((await trail(w.enrolment)).rows).toEqual([]);
  });

  it('answers one NOT_FOUND, without asking the bank, for another member\'s card, an unknown id, an ended enrolment and one with no card', async () => {
    const theirs = await enrol(avi.partyId);
    const none = await enrol(owner.partyId, { card: false });
    const ended = await enrol(owner.partyId);
    await db.query(`update org.member set status = 'removed' where id = $1`, [ended.enrolment]);
    const asked = vi.spyOn(sim, 'detailsToken');
    try {
      const seen = new Set<unknown>();
      for (const id of [theirs.enrolment, uuidv7(NOW), none.enrolment, ended.enrolment]) {
        const r = await details(on, owner, id);
        expect(codeOf(r)).toEqual([404, 'NOT_FOUND']);
        seen.add((r.body as { detail?: string }).detail);
      }
      expect(seen.size).toBe(1);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      asked.mockRestore();
    }
  });

  it.each(['closed', 'lost', 'stolen'] as const)('answers 422 for a %s card, as cardDetailsToken does', async (status) => {
    const w = await enrol(owner.partyId);
    sim.setStatus(w.ref!, status);
    expect(codeOf(await details(on, owner, w.enrolment))).toEqual([422, 'VALIDATION_FAILED']);
    expect((await trail(w.enrolment)).rows).toEqual([]);
  });

  it('answers 503 when the bank is out, and FEATURE_OFF for a binding that cannot give a token', async () => {
    const w = await enrol(owner.partyId);
    sim.outage(w.ref!);
    const r = await details(on, owner, w.enrolment);
    expect(codeOf(r)).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(r.body)).not.toContain(w.ref!);
    Object.defineProperty(sim, 'detailsToken', { value: undefined, configurable: true });
    try {
      expect(codeOf(await details(on, owner, w.enrolment))).toEqual([404, 'FEATURE_OFF']);
      expect((await call(on, owner, 'GET', `/v1/per-diem/${w.enrolment}/card`)).body).toEqual({ status: 'active' });
    } finally {
      delete (sim as unknown as Record<string, unknown>)['detailsToken'];
    }
  });

  it('answers the same NOT_FOUND, with no audit row, for a card held by another contact than the enrolment\'s, or an enrolment with no contact on record', async () => {
    const another = sim.ownerOf(sim.addCard('chapA'));
    const swapped = await enrol(owner.partyId, { owner: another });
    expect(await refOf(db, PERDIEM_OWNER_REF, swapped.enrolment, PROVIDER)).toBe(another);
    const unbound = await enrol(owner.partyId, { owner: null });
    for (const w of [swapped, unbound]) {
      const r = await details(on, owner, w.enrolment);
      expect(codeOf(r)).toEqual([404, 'NOT_FOUND']);
      expect((r.body as { detail?: string }).detail).toBe('Card not found');
      expect((await trail(w.enrolment)).rows).toEqual([]);
    }
  });

  it('gives one member five tokens a minute, over all their cards; another member and the next minute are not held back', async () => {
    const a = await enrol(owner.partyId);
    const b = await enrol(owner.partyId);
    const asked = vi.spyOn(sim, 'detailsToken');
    try {
      for (const w of [a, b, a, b, a]) expect((await details(on, owner, w.enrolment)).status).toBe(200);
      const over = await details(on, owner, b.enrolment);
      expect(codeOf(over)).toEqual([429, 'RATE_LIMITED']);
      expect((over.body as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(0);
      expect(asked).toHaveBeenCalledTimes(5);
    } finally {
      asked.mockRestore();
    }
    const other = await person(on, '+972501222899');
    expect((await details(on, other, (await enrol(other.partyId)).enrolment)).status).toBe(200);
    const later = await call(on, owner, 'POST', `/v1/per-diem/${a.enrolment}/card/details-token`, { key: null, stepUp: true, now: new Date(NOW.getTime() + 60_000) });
    expect(later.status).toBe(200);
  });
});
