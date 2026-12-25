// T-0692 (REQ-AUTH-005): the revoker of a member's Apple token alone; the closure tests cover the rest end to end. The sign-in itself is in
// social-flow.test.ts.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppleFederatedIdPAdapter } from '@zuz/adapters';
import { FederatedIdPError, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { SocialTokenRevoker } from './social.ts';
import { generateSigningKey } from './tokens.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');

async function member(phone: string): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `first-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `first-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
}
beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
}, 60_000);
afterAll(async () => db.close());

describe('T-0692: the token revoke at closure', () => {
  // T-0692: the revoker alone, on a token that cannot be opened (the closure tests cover the rest end to end).
  it('SocialTokenRevoker: a stored token that cannot be unsealed opens the case with a code only and is erased; with none it does nothing', async () => {
    const partyId = await member('+972501260004');
    const revoker = new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => host.simulators['federated-idp'] });
    await revoker.revokeForClosure(partyId, NOW);
    expect((await db.query(`select 1 from ops.case where dedupe_key = $1`, [`apple-revoke:${partyId}`])).rows).toHaveLength(0);

    await app.services.identity.linkFederated({ partyId, provider: 'apple', subject: `apple:${partyId}`, refreshTokenSealed: new Uint8Array(40).fill(7), createdAt: NOW.toISOString() });
    const before = host.simulators['federated-idp'].revoked.length;
    await revoker.revokeForClosure(partyId, NOW);
    await revoker.revokeForClosure(partyId, NOW);
    expect(host.simulators['federated-idp'].revoked.length).toBe(before);
    expect(await app.services.identity.findFederatedToken(partyId, 'apple')).toBeUndefined();
    const rows = (await db.query<{ payload: unknown }>(`select payload from ops.case where dedupe_key = $1`, [`apple-revoke:${partyId}`])).rows;
    expect(rows).toEqual([{ payload: { partyId, provider: 'apple', failure: 'REVOKE_FAILED', lastTriedAt: NOW.toISOString() } }]);
  });
});

// T-2169 (REQ-AUTH-004, REQ-AUTH-005): the app's own services with a provider that does not answer. The flag is off throughout.
describe('a provider that does not answer (T-2169, TST-AUTH-004, TST-AUTH-005)', () => {
  const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  const idp = () => host.simulators['federated-idp'];
  const revoker = () => new SocialTokenRevoker({ db, links: app.services.socialLinks, port: idp });
  const silent = () => vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', 'down'));
  const cases = async (partyId: string) => (await db.query<{ dedupe_key: string; payload: { lastTriedAt: string } }>(`select dedupe_key, payload from ops.case where payload->>'partyId' = $1`, [partyId])).rows;
  const linked = async (phone: string) => {
    const partyId = await member(phone);
    await app.services.socialLinks.link(partyId, 'apple', { subject: `apple:${partyId}`, refreshToken: `rt-${partyId}` });
    return partyId;
  };
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.query('delete from identity.social_revocation');
  });

  it('a closure ends the link at once; the case opens after the last try, under the closure key', async () => {
    const partyId = await linked('+972501260011');
    const spy = silent();
    await revoker().revokeForClosure(partyId, NOW);
    expect(await app.services.identity.listSocialLinks(partyId)).toEqual([]);
    expect(await cases(partyId)).toEqual([]);
    for (const at of [10, 70, 430]) await revoker().sweep(after(at));
    expect(new Set(spy.mock.calls.map((c) => c[2]))).toEqual(new Set([`closure:${partyId}:apple-revoke`]));
    expect(spy).toHaveBeenCalledTimes(6);
    expect((await cases(partyId)).map((c) => [c.dedupe_key, c.payload.lastTriedAt])).toEqual([[`apple-revoke:${partyId}`, after(430).toISOString()]]);
  });

  it('a link flow left with a token is taken 10 minutes after it expired, without another start, and revoked', async () => {
    const partyId = await member('+972501260012');
    const flow = { flowId: randomUUID(), state: `st-${partyId}`, mode: 'link' as const, provider: 'apple' as const, deviceId: 'd', challenge: 'c', nonce: 'n', partyId, sessionId: randomUUID() };
    const repo = app.services.identity;
    await repo.saveSocialFlow(flow, NOW.toISOString());
    await repo.takeSocialState(flow.state, NOW.toISOString());
    // The code is good for 60 seconds, so the flow expires a minute after NOW.
    await repo.saveSocialCode(flow.flowId, { code: `code-${partyId}`, subject: 's', refreshTokenSealed: app.services.socialLinks.sealFlowToken('rt-left') }, NOW.toISOString());
    const spy = vi.spyOn(idp(), 'revoke');
    expect(await revoker().sweep(after(10))).toMatchObject({ flows: 0 });
    expect(spy).not.toHaveBeenCalled();
    expect(await revoker().sweep(after(11))).toEqual({ flows: 1, retried: 0, revoked: 1, cases: 0, waiting: 0, errors: 0 });
    expect(spy.mock.calls.map((c) => c[1])).toEqual(['rt-left']);
    expect((await db.query('select 1 from identity.social_flow where party_id = $1', [partyId])).rows).toEqual([]);
    expect(await cases(partyId)).toEqual([]);
  });

  it('our own credentials refused by Apple: the token is kept and tried on the schedule, with no case', async () => {
    const partyId = await linked('+972501260014');
    let refused = true;
    const asked: string[] = [];
    const apple = new AppleFederatedIdPAdapter({
      clientId: 'com.zuzime.app',
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKeyPem: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      fetch: async (url) => (asked.push(String(url)), refused ? new Response('{"error":"invalid_client"}', { status: 400 }) : new Response(null, { status: 200 })),
    });
    const real = new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => apple });
    await real.revokeForClosure(partyId, NOW);
    expect(await real.sweep(after(10))).toMatchObject({ retried: 1, waiting: 1, cases: 0 });
    refused = false;
    expect(await real.sweep(after(70))).toMatchObject({ retried: 1, revoked: 1, cases: 0 });
    expect(asked).toHaveLength(5);
    expect(await cases(partyId)).toEqual([]);
  });

  it('a try whose record cannot be written counts as an error and stays for the next one', async () => {
    const partyId = await linked('+972501260013');
    const sealed = (await app.services.identity.findFederatedToken(partyId, 'apple'))!;
    const spy = silent();
    await revoker().revokeEnded(partyId, sealed, NOW);
    spy.mockResolvedValue({ revoked: true, auditRef: 'a' });
    const broken = vi.spyOn(app.services.socialLinks, 'dropRevocation').mockRejectedValueOnce(new Error('connection lost'));
    expect(await revoker().sweep(after(10))).toMatchObject({ retried: 1, revoked: 0, errors: 1 });
    broken.mockRestore();
    expect(await revoker().sweep(after(70))).toMatchObject({ retried: 1, revoked: 1, errors: 0 });
  });
});
