// T-1537 (ADR-019 decision 5, owner decision F8): with billing.monthlyFee off, GET /per-diem/{id}/fee-authorization still answers a LIVE authorization
// (enabled: false, a minimal agreement summary) so the member can see and withdraw it; with nothing live it stays FEATURE_OFF. The grant stays gated.
// FR1 to FR7 are the card's ids. PGlite, the real service and handlers through dispatch(app), a flag store the test can switch.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import type { operations } from '../../../../packages/sdk/src/schema.generated.ts';
import { createApp, type App } from '../app.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import { FEE_FLAG } from './fee-authorization.ts';

const NOW = new Date('2026-12-13T09:00:00Z');
const BEFORE_ANY_VERSION = new Date('2026-12-12T09:00:00Z'); // the seeded version 1 is effective from 2026-12-13T00:00:00Z
const IP = '203.0.113.7';
const KEY = 'fee-key-00000001';

/** A flag store the test can switch while the apps (and their tokens) stay the same. */
class SwitchFlags extends StaticFlags {
  value = true;
  override isOn(key: string): boolean {
    return key === FEE_FLAG ? this.value : super.isOn(key);
  }
}

interface Person {
  partyId: string;
  access: string;
  stepUp: string;
  deviceId: string;
}
interface Env {
  db: TestDatabase;
  app: App;
  flags: SwitchFlags;
  institution: string;
  hash: string;
}
let main: Env;
let alt: Env; // its own database: versions 2 and 3 are published here only
let phones = 0;
const identity = new InMemoryIdentityRepository();

async function env(db: TestDatabase, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<Env> {
  const flags = new SwitchFlags(undefined, { [FEE_FLAG]: true });
  const app = await createApp({ db, registry: new SimulatorHost().registry, market: 'US', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, appEnv: 'test', flags });
  const institution = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Test school', 'US')`, [institution]);
  const hash = (await db.query<{ hash: string }>(`select hash from billing.fee_agreement_version where version = 1`)).rows[0]!.hash;
  return { db, app, flags, institution, hash };
}

async function person(): Promise<Person> {
  const phone = `+97250177${String(1000 + ++phones)}`;
  const s = main.app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const deviceId = `web-${phone}`;
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, deviceId, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

async function enrol(x: Env, partyId: string): Promise<string> {
  const id = uuidv7(NOW);
  await x.db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Kid', $3, 'active')`, [id, x.institution, partyId]);
  return id;
}

const call = (x: Env, who: Person, method: string, url: string, o: { stepUp?: boolean; now?: Date; body?: unknown } = {}) =>
  dispatch(x.app, {
    method,
    url: `/v1${url}`,
    headers: {
      authorization: `Bearer ${who.access}`,
      ...(method === 'POST' ? { 'idempotency-key': KEY } : {}),
      ...(o.stepUp !== false && method === 'POST' ? { 'x-step-up': who.stepUp } : {}),
      'x-forwarded-for': IP,
    },
    rawBody: o.body === undefined ? '' : JSON.stringify(o.body),
    now: o.now ?? NOW,
  });
const base = (e: string) => `/per-diem/${e}/fee-authorization`;
const read = (x: Env, who: Person, e: string, now?: Date) => call(x, who, 'GET', base(e), now ? { now } : {});
const grant = (x: Env, who: Person, e: string, o: { stepUp?: boolean } = {}) => call(x, who, 'POST', base(e), { ...o, body: { agreementVersion: 1, agreementHash: x.hash, locale: 'en' } });
const revoke = (x: Env, who: Person, e: string) => dispatch(x.app, { method: 'POST', url: `/v1${base(e)}/revoke`, headers: { authorization: `Bearer ${who.access}`, 'idempotency-key': 'revoke-key-fr-0001', 'x-forwarded-for': IP }, rawBody: '', now: NOW });
const code = (r: { body?: unknown }) => (r.body as { code?: string }).code;
const rows = async (x: Env, table = 'fee_authorization') => Number((await x.db.query<{ n: string }>(`select count(*) as n from billing.${table}`)).rows[0]!.n);
type Ok = operations['getFeeAuthorization']['responses'][200]['content']['application/json'];

beforeAll(async () => {
  const signingKey = await generateSigningKey();
  main = await env(await createTestDatabase(), signingKey);
  alt = await env(await createTestDatabase(), signingKey);
}, 120_000);
afterAll(async () => {
  await main.db.close();
  await alt.db.close();
});

describe('fee authorization read with the flag off (T-1537)', () => {
  it('FR1 flag on, nothing granted: 200 enabled true, the full agreement, live null', async () => {
    main.flags.value = true;
    const m = await person();
    const e = await enrol(main, m.partyId);
    const r = await read(main, m, e);
    expect(r.status).toBe(200);
    const b = r.body as Ok;
    expect(b.enabled).toBe(true);
    expect(b.agreement).toMatchObject({ version: 1, hash: main.hash, placeholder: true, fee: { minor: '0', currency: 'USD' } });
    expect(Object.keys(b.agreement)).toEqual(expect.arrayContaining(['body', 'title', 'hash', 'placeholder', 'effectiveAt']));
    expect(b.live).toBeNull();
  });

  it('FR2 granted with the flag on, then the flag off: 200 enabled false, a minimal agreement summary and the live authorization without signer, address or device', async () => {
    main.flags.value = true;
    const m = await person();
    const e = await enrol(main, m.partyId);
    const g = await grant(main, m, e);
    expect(g.status).toBe(201);
    main.flags.value = false;
    const r = await read(main, m, e);
    expect(r.status).toBe(200);
    const b = r.body as Ok;
    expect(b.enabled).toBe(false);
    expect(Object.keys(b.agreement).sort()).toEqual(['fee', 'title', 'version']);
    expect(b.agreement).toMatchObject({ version: 1, fee: { minor: '0', currency: 'USD' } });
    expect(b.live).toMatchObject({ id: (g.body as { id: string }).id, agreementVersion: 1 });
    const s = JSON.stringify(r.body);
    for (const secret of [IP, m.deviceId, m.partyId, 'signer', 'deviceId', '"ip"', 'holder', 'institution']) expect(s).not.toContain(secret);
    main.flags.value = true;
  });

  it('FR3 flag off and nothing live (never granted, revoked, or no agreement in force at all): 404 FEATURE_OFF, never NOT_FOUND for the own enrolment', async () => {
    main.flags.value = true;
    const m = await person();
    const e = await enrol(main, m.partyId);
    main.flags.value = false;
    const never = await read(main, m, e);
    expect([never.status, code(never)]).toEqual([404, 'FEATURE_OFF']);
    main.flags.value = true;
    await grant(main, m, e);
    expect((await revoke(main, m, e)).status).toBe(200);
    main.flags.value = false;
    const revoked = await read(main, m, e);
    expect([revoked.status, code(revoked)]).toEqual([404, 'FEATURE_OFF']);
    const none = await read(main, m, e, BEFORE_ANY_VERSION); // no version effective yet
    expect([none.status, code(none)]).toEqual([404, 'FEATURE_OFF']);
    main.flags.value = true;
  });

  it("FR4 flag off: another member's enrolment is 404 NOT_FOUND whether or not it holds a live authorization; an unknown id is NOT_FOUND", async () => {
    main.flags.value = true;
    const a = await person();
    const b = await person();
    const withLive = await enrol(main, a.partyId);
    const without = await enrol(main, a.partyId);
    await grant(main, a, withLive);
    main.flags.value = false;
    for (const e of [withLive, without, uuidv7(NOW)]) {
      const r = await read(main, b, e);
      expect([r.status, code(r)]).toEqual([404, 'NOT_FOUND']);
    }
    main.flags.value = true;
  });

  it('FR5 flag off, live: the grant is still 404 FEATURE_OFF (with or without a step-up) and writes nothing; the revoke is 200 and a GET after it is FEATURE_OFF', async () => {
    main.flags.value = true;
    const m = await person();
    const e = await enrol(main, m.partyId);
    await grant(main, m, e);
    main.flags.value = false;
    const before = [await rows(main), await rows(main, 'fee_authorization_revocation')];
    for (const stepUp of [true, false]) {
      const g = await grant(main, m, e, { stepUp });
      expect([g.status, code(g)]).toEqual([404, 'FEATURE_OFF']);
    }
    expect([await rows(main), await rows(main, 'fee_authorization_revocation')]).toEqual(before);
    const r = await revoke(main, m, e);
    expect(r.status).toBe(200);
    const after = await read(main, m, e);
    expect([after.status, code(after)]).toEqual([404, 'FEATURE_OFF']);
    main.flags.value = true;
  });

  it('FR6 flag off, live on version 2, version 3 published: nothing is live (T-1524), so GET is FEATURE_OFF', async () => {
    alt.flags.value = true;
    await alt.db.query(
      `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
       values (2, 'Fee v2', 'v2', 'b', 'b', 500, 'USD', $1, false, '2026-12-13T08:00:00Z', '2026-12-13T08:00:00Z')`,
      ['b'.repeat(64)],
    );
    const m = await person();
    const e = await enrol(alt, m.partyId);
    const g = await call(alt, m, 'POST', base(e), { body: { agreementVersion: 2, agreementHash: 'b'.repeat(64), locale: 'en' } });
    expect(g.status).toBe(201);
    alt.flags.value = false;
    const seen = await read(alt, m, e);
    expect([seen.status, (seen.body as Ok).enabled]).toEqual([200, false]);
    expect((seen.body as Ok).agreement.version).toBe(2);
    await alt.db.query(
      `insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
       values (3, 'Fee v3', 'v3', 'b', 'b', 600, 'USD', $1, false, '2026-12-13T08:30:00Z', '2026-12-13T08:30:00Z')`,
      ['c'.repeat(64)],
    );
    const r = await read(alt, m, e);
    expect([r.status, code(r)]).toEqual([404, 'FEATURE_OFF']);
  });

  it('FR7 the generated 200 type of getFeeAuthorization carries both bodies, and enabled === false narrows live to non-null and the agreement to a summary', () => {
    const on: Ok = {
      enabled: true,
      agreement: { version: 1, title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' }, fee: { minor: '0', currency: 'USD' }, hash: 'a'.repeat(64), placeholder: true, effectiveAt: '2026-12-13T00:00:00Z' },
      live: null,
    };
    const off: Ok = { enabled: false, agreement: { version: 1, title: { en: 't', he: 't' }, fee: { minor: '0', currency: 'USD' } }, live: { id: uuidv7(NOW), agreementVersion: 1, fee: { minor: '0', currency: 'USD' }, grantedAt: '2026-12-13T09:00:00Z' } };
    for (const b of [on, off]) {
      if (b.enabled === false) {
        expect(b.live.agreementVersion).toBe(1);
        // @ts-expect-error the summary has no body
        expect(b.agreement.body).toBeUndefined();
      } else {
        expect(b.agreement.body.en).toBe('b');
      }
    }
  });
});
