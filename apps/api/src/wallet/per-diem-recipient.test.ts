// TST-PAY-001 who a per-diem can pay (T-1732, REQ-PAY-001): POST /per-diem/{id}/recipients/resolve and the two functions the send will call.
// Two students of one institution find each other; everyone else gets ONE answer, compared here byte for byte; the sender's own number is
// refused; the 30 lookups a minute are one count over both lookups; and the bank is never asked. Over dispatch(app), PGlite and a spied port.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository, type UserStatus } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { LOOKUPS_PER_MINUTE } from '../p2p/recipients.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { perDiemHome } from './per-diem-home.ts';
import { PerDiemRecipients, type SenderEnrolment } from './per-diem-recipient.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
/** The provider of the institution-banking simulator: perDiemHome only hands a home to the vendor that holds it. */
const PROVIDER = 'simulator';

const sim = new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z'));
const port = (['openAccount', 'account', 'move', 'moveStatus', 'transactions'] as const).map((m) => vi.spyOn(sim, m));

let db: TestDatabase;
let host: SimulatorHost;
const identity = new InMemoryIdentityRepository();
let app: App;
let p2pOff: App;
let perDiemOff: App;
let unbound: App;
let recipients: PerDiemRecipients;
let INST: string;
let OTHER: string;
let HOMELESS: string;
let n = 0;
let platformEntityRef = '';

interface Student {
  partyId: string;
  phone: string;
  token: string;
  enrolment: string;
}

interface StudentSpec {
  institution?: string;
  account?: UserStatus;
  t1?: boolean;
  /** `null`: no enrolment at all. */
  enrolment?: 'invited' | 'verified' | 'active' | 'declined' | 'removed' | null;
  /** The provider the per-diem account ref is stored under; `null`: none stored. */
  ref?: string | null;
  name?: string;
}

async function enrol(partyId: string, institution: string, status: string, ref: string | null, o: { id?: string; createdAt?: string } = {}): Promise<string> {
  const id = o.id ?? uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status, created_at) values ($1, $2, 'Noa Example', $3, $4, $5)`, [id, institution, partyId, status, o.createdAt ?? NOW.toISOString()]);
  if (ref) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: ref, externalId: `d:test:${id}` });
  return id;
}

async function student(o: StudentSpec = {}): Promise<Student> {
  n += 1;
  const partyId = uuidv7(NOW);
  const phone = `+97250125${String(1000 + n)}`;
  await identity.createUser({ partyId, phone, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  if (o.t1 !== false) await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'IL', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${partyId}`, partyId, NOW]);
  if (o.name) await app.services.displayNames.set(partyId, { firstName: o.name, lastName: 'Example' }, NOW);
  const enrolment = o.enrolment === null ? uuidv7(NOW) : await enrol(partyId, o.institution ?? INST, o.enrolment ?? 'active', o.ref === undefined ? PROVIDER : o.ref);
  const token = (await app.services.tokens.issue({ partyId, deviceId: `phone-${n}`, roles: ['member'] })).accessToken;
  if (o.account) await identity.setUserStatus(partyId, o.account); // signed in first: a closed account gets no session
  return { partyId, phone, token, enrolment };
}

/** An institution banking in its own master, as the simulated bank approves it, or a platform sub-account (no home). */
async function institution(kind: 'own' | 'platform'): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id, 'approved');
  n += 1;
  const input = kind === 'own' ? { holder: 'institution' as const, usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } } : { holder: 'platform' as const };
  await app.services.usBanking.link(id, uuidv7(NOW), input, `link-${n}-key-0001`, '198.51.100.4', NOW);
  const ref = (await app.services.usBanking.account(id))?.ref;
  if (kind === 'own' && ref) await app.services.usBanking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  return id;
}

/** One request id for every call, so two answers that differ, differ in what they say. */
const post = (a: App, who: Student | undefined, url: string, body: unknown, now = NOW) =>
  dispatch(a, { method: 'POST', url, headers: { 'x-request-id': 'same-request-id', ...(who ? { authorization: `Bearer ${who.token}` } : {}) }, rawBody: JSON.stringify(body), now });
const resolve = (who: Student | undefined, body: unknown, o: { enrolment?: string; app?: App; now?: Date } = {}) =>
  post(o.app ?? app, who, `/v1/per-diem/${o.enrolment ?? who?.enrolment ?? uuidv7(NOW)}/recipients/resolve`, body, o.now);
const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;
const bytes = (r: unknown) => JSON.stringify(r);
const refusal = async (p: Promise<unknown>): Promise<unknown> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof DomainError)) throw new Error('expected a refusal');
  return [e.code, e.message, e.extra];
};

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const platform = await host.simulators['institution-banking'].createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  host.simulators['institution-banking'].decide(platform.entityRef);
  platformEntityRef = platform.entityRef;
  const signingKey = await generateSigningKey();
  const build = (registry: SimulatorHost['registry'], p2p: boolean, perDiem: boolean) =>
    createApp({ db, registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'p2p.enabled': p2p, 'wallet.perDiem': perDiem, 'institutions.usBanking': true }), usBankingPlatformEntityRef: platformEntityRef });
  host.registry.register('member-account', PROVIDER, () => sim);
  host.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  app = build(host.registry, true, true);
  p2pOff = build(host.registry, false, true);
  perDiemOff = build(host.registry, true, false);
  unbound = build(new SimulatorHost().registry, true, true);
  INST = await institution('own');
  OTHER = await institution('own');
  HOMELESS = await institution('platform');
  const homeOf = perDiemHome({ banking: app.services.usBanking, kyb: app.services.kybGate, provider: PROVIDER });
  recipients = new PerDiemRecipients({ db, provider: PROVIDER, homeOf, identity, kyc: app.services.kyc });
}, 120_000);
afterAll(async () => db.close());

describe('TST-PAY-001: who a per-diem can pay (T-1732)', () => {
  it('two students of one institution find each other by phone and by member id, with and without a name', async () => {
    const noa = await student();
    const avi = await student({ name: 'Avi', enrolment: 'verified' });
    const byPhone = await resolve(noa, { phone: avi.phone });
    expect(byPhone.status).toBe(200);
    expect(byPhone.body).toStrictEqual({ partyId: avi.partyId, displayName: 'Avi E.' });
    expect((await resolve(noa, { memberId: avi.partyId })).body).toStrictEqual(byPhone.body);
    const back = await resolve(avi, { phone: noa.phone });
    expect(back.status).toBe(200);
    expect(back.body).toStrictEqual({ partyId: noa.partyId });
    expect((await resolve(avi, { memberId: noa.partyId })).body).toStrictEqual(back.body);
  });

  it('everyone who cannot be paid gets the same answer, byte for byte, by phone and by member id, and from the function the send calls', async () => {
    const noa = await student();
    const unknown = await resolve(noa, { phone: '+972501259999' });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toStrictEqual({ type: 'https://api.zuz.example/errors/not-found', title: 'Not found', status: 404, code: 'NOT_FOUND', detail: 'No member to pay there', traceId: 'same-request-id' });
    expect(bytes(await resolve(noa, { memberId: uuidv7(NOW) }))).toBe(bytes(unknown));
    const sender = await recipients.senderEnrolment(noa.partyId, noa.enrolment);
    const direct = await refusal(recipients.recipientEnrolment(sender, uuidv7(NOW)));
    expect(direct).toStrictEqual(['NOT_FOUND', 'No member to pay there', {}]);
    expect(await refusal(recipients.recipientEnrolment(sender, 'not-an-id'))).toStrictEqual(direct);

    const table: [string, StudentSpec][] = [
      ['a closed account', { account: 'closed' }],
      ['a pending account', { account: 'pending' }],
      ['no T1', { t1: false }],
      ['no enrolment', { enrolment: null }],
      ['an invited enrolment', { enrolment: 'invited' }],
      ['a declined enrolment', { enrolment: 'declined' }],
      ['a removed enrolment', { enrolment: 'removed' }],
      ['no per-diem account', { ref: null }],
      ['an account of another provider', { ref: 'other-provider' }],
      ['another institution', { institution: OTHER }],
    ];
    for (const [what, spec] of table) {
      const them = await student({ name: 'Dan', ...spec });
      expect(bytes(await resolve(noa, { phone: them.phone })), what).toBe(bytes(unknown));
      expect(bytes(await resolve(noa, { memberId: them.partyId })), what).toBe(bytes(unknown));
      expect(await refusal(recipients.recipientEnrolment(sender, them.partyId)), what).toStrictEqual(direct);
    }

    // An institution with no home: both are its students, and nothing else is wrong with either.
    const lone = await student({ institution: HOMELESS });
    const peer = await student({ institution: HOMELESS });
    expect(bytes(await resolve(lone, { phone: peer.phone }))).toBe(bytes(unknown));
    expect(bytes(await resolve(lone, { memberId: peer.partyId }))).toBe(bytes(unknown));
    expect(await refusal(recipients.recipientEnrolment(await recipients.senderEnrolment(lone.partyId, lone.enrolment), peer.partyId))).toStrictEqual(direct);
  });

  it('with more than one enrolment in the institution, the oldest that can be paid is the one, then the lower id', async () => {
    const noa = await student();
    const sender = await recipients.senderEnrolment(noa.partyId, noa.enrolment);
    const two = await student({ enrolment: null });
    // Inserted newest first, so neither insertion order nor id order is the answer; the oldest of all has no account.
    await enrol(two.partyId, INST, 'active', PROVIDER, { createdAt: '2026-03-01T00:00:00Z' });
    const oldest = await enrol(two.partyId, INST, 'verified', PROVIDER, { createdAt: '2026-02-01T00:00:00Z' });
    await enrol(two.partyId, INST, 'active', null, { createdAt: '2026-01-01T00:00:00Z' });
    await enrol(two.partyId, OTHER, 'active', PROVIDER, { createdAt: '2025-01-01T00:00:00Z' });
    expect(await recipients.recipientEnrolment(sender, two.partyId)).toStrictEqual({ enrolmentId: oldest, partyId: two.partyId, accountRef: `d:test:${oldest}` });

    const tie = await student({ enrolment: null });
    const low = '00000000-0000-7000-8000-000000000001';
    await enrol(tie.partyId, INST, 'active', PROVIDER, { id: '00000000-0000-7000-8000-000000000002' });
    await enrol(tie.partyId, INST, 'active', PROVIDER, { id: low });
    expect((await recipients.recipientEnrolment(sender, tie.partyId)).enrolmentId).toBe(low);
  });

  it("the sender's side: only the caller's own open enrolment with an account, else 404 before any lookup", async () => {
    const noa = await student();
    const avi = await student();
    const invited = await student({ enrolment: 'invited' });
    const bare = await student({ ref: null });
    const elsewhere = await student({ ref: 'other-provider' });
    const lookup = vi.spyOn(app.services.recipients, 'resolve');
    const first = await resolve(noa, { phone: avi.phone }, { enrolment: avi.enrolment });
    expect(first.status).toBe(404);
    expect(first.body).toMatchObject({ code: 'NOT_FOUND', detail: 'Enrolment not found' });
    for (const [who, enrolment] of [
      [noa, 'not-an-id'],
      [noa, uuidv7(NOW)],
      [invited, invited.enrolment],
      [bare, bare.enrolment],
      [elsewhere, elsewhere.enrolment],
    ] as const) {
      expect(bytes(await resolve(who, { phone: avi.phone }, { enrolment }))).toBe(bytes(first));
    }
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
    expect((await resolve(noa, { phone: avi.phone }, { enrolment: noa.enrolment.toUpperCase() })).status).toBe(200);
    expect(await recipients.senderEnrolment(noa.partyId, noa.enrolment)).toStrictEqual({ enrolmentId: noa.enrolment, partyId: noa.partyId, institutionId: INST, accountRef: `d:test:${noa.enrolment}` });
  });

  it("the caller's own phone and member id are refused in the send's words, and each counts as a lookup", async () => {
    const noa = await student();
    const own = await resolve(noa, { phone: noa.phone });
    expect(own.status).toBe(422);
    expect(own.body).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'You cannot send money to yourself' });
    expect(bytes(await resolve(noa, { memberId: noa.partyId }))).toBe(bytes(own));
    const sender: SenderEnrolment = await recipients.senderEnrolment(noa.partyId, noa.enrolment);
    for (const id of [noa.partyId, noa.partyId.toUpperCase()]) {
      expect(await refusal(recipients.recipientEnrolment(sender, id))).toStrictEqual(['VALIDATION_FAILED', 'You cannot send money to yourself', {}]);
    }
    for (let i = 2; i < LOOKUPS_PER_MINUTE; i++) await resolve(noa, { memberId: noa.partyId });
    expect(code(await resolve(noa, { memberId: noa.partyId }))).toBe('RATE_LIMITED');
  });

  it('the 30 lookups a minute are one count over both lookups, and a refused one counts', async () => {
    const noa = await student();
    const avi = await student();
    for (let i = 0; i < LOOKUPS_PER_MINUTE / 2; i++) {
      expect((await resolve(noa, { phone: '+972501259999' })).status).toBe(404);
      expect((await post(app, noa, '/v1/p2p/recipients/resolve', { phone: avi.phone })).status).toBe(200);
    }
    for (const r of [await resolve(noa, { phone: avi.phone }), await post(app, noa, '/v1/p2p/recipients/resolve', { phone: avi.phone })]) {
      expect([r.status, code(r)]).toEqual([429, 'RATE_LIMITED']);
    }
    expect((await resolve(noa, { phone: avi.phone }, { now: new Date(NOW.getTime() + 61_000) })).status).toBe(200);
  });

  it('takes exactly one of phone or memberId, and needs a bearer', async () => {
    const noa = await student();
    for (const body of [{}, { phone: noa.phone, memberId: noa.partyId }, { phone: '0501234567' }, { memberId: 'nope' }]) {
      expect((await resolve(noa, body)).status).toBe(422);
    }
    expect((await resolve(undefined, { phone: noa.phone })).status).toBe(401);
  });

  it('either flag off, or no per-diem binding, is FEATURE_OFF before anything is read', async () => {
    const noa = await student();
    const avi = await student();
    const query = vi.spyOn(db, 'query');
    for (const a of [p2pOff, perDiemOff, unbound]) {
      const own = vi.spyOn(a.services.recipients, 'resolve');
      for (const body of [{ phone: avi.phone }, {}]) {
        const r = await resolve(noa, body, { app: a });
        expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
      }
      expect(own).not.toHaveBeenCalled();
    }
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('org.member'))).toEqual([]);
    query.mockRestore();
  });

  it('never asked the bank', () => {
    for (const spy of port) expect(spy).not.toHaveBeenCalled();
  });
});
