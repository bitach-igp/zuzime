// TST-WAL-014 funded per-diems listing (T-1359, REQ-WAL-014, REQ-WAL-009): GET /funded-per-diems lists the per-diem accounts of the enrolments the
// caller is the recorded funder of, through the one predicate the report route's funder branch uses (`fundedEnrolmentWhere`), never wider.
// Over dispatch(app), PGlite and the MemberAccountSimulator.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'sim';
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
let on: App;
let off: App;
let unbound: App;
const sim = new MemberAccountSimulator(fixedClock('2026-10-01T00:00:00Z'));
const identity = new InMemoryIdentityRepository();
interface Person {
  partyId: string;
  access: string;
}
let funder: Person;
let other: Person;
let noa: Person;
let dan: Person;
let big: Person;
let alef: string;
let bet: string;
let homes = 0;

async function build(perDiem: boolean, bound: boolean, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<App> {
  const host = new SimulatorHost();
  if (bound) {
    host.registry.register('member-account', PROVIDER, () => sim);
    host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  }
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

interface Seed {
  member: string | null;
  funder: string | null;
  institution?: string;
  status?: string;
  /** 'sim' stores a real bank account under PROVIDER, 'other' stores it under another provider, 'none' stores none, 'fake' a made-up ref. */
  ref?: 'sim' | 'other' | 'none' | 'fake';
}

async function enrol(s: Seed): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Roster Fullname', $3, $4, $5)`, [id, s.institution ?? alef, s.member, s.funder, s.status ?? 'active']);
  const ref = s.ref ?? 'sim';
  if (ref === 'none') return id;
  if (ref === 'fake') {
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: `fake-${id}` });
    return id;
  }
  const home = `h:fun${++homes}`;
  const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + homes)}` } }, `open-${id}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: ref === 'sim' ? PROVIDER : 'other-bank', externalId: opened.accountRef });
  sim.fundHome(home, usd(100_000));
  at('2026-11-10T12:00:00Z');
  sim.credit(opened.accountRef, usd(2_500));
  at('2026-12-01T00:00:00.000Z');
  return id;
}

const get = (app: App, who: Person | undefined, url: string) =>
  dispatch(app, { method: 'GET', url, headers: who ? { authorization: `Bearer ${who.access}` } : {}, rawBody: '', now: NOW });
const list = (app: App, who: Person | undefined, cursor?: string) => get(app, who, `/v1/funded-per-diems${cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`}`);

interface Item {
  enrolmentId: string;
  institutionName: string;
  memberName?: string;
}
interface Page {
  items: Item[];
  nextCursor?: string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build(true, true, signingKey);
  off = await build(false, true, signingKey);
  unbound = await build(true, false, signingKey);
  funder = await person(on, '+972501444001');
  other = await person(on, '+972501444002');
  noa = await person(on, '+972501444003');
  dan = await person(on, '+972501444004');
  big = await person(on, '+972501444005');
  alef = uuidv7(NOW);
  bet = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Alef', 'IL'), ($2, 'Yeshivat Bet', 'IL')`, [alef, bet]);
}, 60_000);
afterAll(() => db.close());

describe('funded per-diems listing (T-1359, TST-WAL-014)', () => {
  it('lists exactly the enrolments the caller funds, and the report route agrees on every one (drift guard)', async () => {
    const e1 = await enrol({ member: noa.partyId, funder: funder.partyId });
    const e2 = await enrol({ member: noa.partyId, funder: other.partyId });
    const e3 = await enrol({ member: dan.partyId, funder: funder.partyId, institution: bet, status: 'verified' });
    const e4 = await enrol({ member: funder.partyId, funder: funder.partyId });
    const e5 = await enrol({ member: dan.partyId, funder: funder.partyId, status: 'removed' });
    const e6 = await enrol({ member: dan.partyId, funder: funder.partyId, ref: 'none' });
    const e7 = await enrol({ member: dan.partyId, funder: funder.partyId, ref: 'other' });
    const e8 = await enrol({ member: dan.partyId, funder: null });
    const r = await list(on, funder);
    expect(r.status).toBe(200);
    const b = r.body as Page;
    expect(b.nextCursor).toBeUndefined();
    expect(b.items.map((i) => [i.enrolmentId, i.institutionName]).sort()).toEqual(
      [
        [e1, 'Yeshivat Alef'],
        [e3, 'Yeshivat Bet'],
      ].sort(),
    );
    const listed = new Set(b.items.map((i) => i.enrolmentId));
    const noTrace = (body: unknown) => ({ ...(body as Record<string, unknown>), traceId: undefined });
    const stranger = noTrace((await get(on, funder, `/v1/per-diem/${uuidv7(NOW)}/report?month=2026-11`)).body);
    // e4 is the caller's own enrolment: the report answers its MEMBER there (not the funder branch), so the listing rightly omits it and the guard skips it.
    expect(listed.has(e4)).toBe(false);
    expect((await get(on, funder, `/v1/per-diem/${e4}/report?month=2026-11`)).status).toBe(200);
    for (const e of [e1, e2, e3, e5, e6, e7, e8]) {
      const rep = await get(on, funder, `/v1/per-diem/${e}/report?month=2026-11`);
      if (listed.has(e)) expect(rep.status).toBe(200);
      else {
        expect(rep.status).toBe(404);
        expect(noTrace(rep.body)).toEqual(stranger);
        expect((rep.body as { code: string }).code).toBe('NOT_FOUND');
      }
    }
  });

  it('memberName is the display name (first name and last initial) when set, and the key is absent when none is', async () => {
    const mine = await person(on, '+972501444010');
    const named = await person(on, '+972501444011');
    const unnamed = await person(on, '+972501444012');
    await on.services.displayNames.set(named.partyId, { firstName: 'Dana', lastName: 'Levi' }, NOW);
    const en = await enrol({ member: named.partyId, funder: mine.partyId, ref: 'fake' });
    const eu = await enrol({ member: unnamed.partyId, funder: mine.partyId, ref: 'fake' });
    const items = ((await list(on, mine)).body as Page).items;
    expect(items.find((i) => i.enrolmentId === en)).toEqual({ enrolmentId: en, institutionName: 'Yeshivat Alef', memberName: 'Dana L.' });
    const plain = items.find((i) => i.enrolmentId === eu)!;
    expect('memberName' in plain).toBe(false);
    expect(JSON.stringify(items)).not.toContain('Roster Fullname');
  });

  it('pages 50 at a time in id order: 51 funded enrolments are 50 then 1, and a malformed cursor is 422', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 51; i += 1) ids.push(await enrol({ member: noa.partyId, funder: big.partyId, ref: 'fake' }));
    const one = (await list(on, big)).body as Page;
    expect(one.items).toHaveLength(50);
    expect(one.nextCursor).toBeDefined();
    const two = (await list(on, big, one.nextCursor)).body as Page;
    expect(two.items).toHaveLength(1);
    expect(two.nextCursor).toBeUndefined();
    expect([...one.items, ...two.items].map((i) => i.enrolmentId)).toEqual([...ids].sort());
    const bad = await list(on, big, 'x');
    expect([bad.status, (bad.body as { code: string }).code]).toEqual([422, 'VALIDATION_FAILED']);
  });

  it('flag off is 404 FEATURE_OFF with no org.member query and no bank call; no bearer is 401', async () => {
    const q = vi.spyOn(db, 'query');
    const a = vi.spyOn(sim, 'account');
    const t = vi.spyOn(sim, 'transactions');
    const r = await list(off, funder);
    const touched = q.mock.calls.filter((c) => String(c[0]).includes('org.member'));
    q.mockRestore();
    expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
    expect(touched).toHaveLength(0);
    expect(a).not.toHaveBeenCalled();
    expect(t).not.toHaveBeenCalled();
    a.mockRestore();
    t.mockRestore();
    expect((await list(on, undefined)).status).toBe(401);
  });

  it('flag on with no member-account binding is 404 FEATURE_OFF, as listMyPerDiems answers, and reads no org.member', async () => {
    const q = vi.spyOn(db, 'query');
    const r = await list(unbound, funder);
    const touched = q.mock.calls.filter((c) => String(c[0]).includes('org.member'));
    q.mockRestore();
    const mine = await get(unbound, funder, '/v1/per-diem');
    const { traceId: _a, ...rb } = r.body as Record<string, unknown>;
    // T-1960: the member's own list also says whether they sent from a per-diem lately.
    const { traceId: _b, recentPerDiemSends, ...mb } = mine.body as Record<string, unknown>;
    expect(recentPerDiemSends).toBe(false);
    expect([r.status, rb]).toEqual([mine.status, mb]);
    expect(r.status).toBe(404);
    expect((r.body as { code: string }).code).toBe('FEATURE_OFF');
    expect(touched).toHaveLength(0);
  });

  it('an item carries only enrolmentId, institutionName and memberName: no balance, card, party id, phone, email or vendor ref', async () => {
    const e = await enrol({ member: noa.partyId, funder: other.partyId });
    const r = await list(on, other);
    const raw = JSON.stringify(r.body);
    for (const i of (r.body as Page).items) expect(Object.keys(i).filter((k) => !['enrolmentId', 'institutionName', 'memberName'].includes(k))).toEqual([]);
    expect(Object.keys(r.body as object).filter((k) => !['items', 'nextCursor'].includes(k))).toEqual([]);
    expect(raw).toContain(e);
    expect(raw).not.toContain(noa.partyId);
    expect(raw).not.toContain(other.partyId);
    expect(raw).not.toContain('Roster Fullname');
    expect(raw).not.toContain('open-');
  });
});
