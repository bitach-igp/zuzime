// T-0692 (REQ-AUTH-005): the revoker of a member's Apple token alone; the closure tests cover the rest end to end. The sign-in itself is in
// social-flow.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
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
    expect(rows).toEqual([{ payload: { partyId, provider: 'apple', failure: 'REVOKE_FAILED' } }]);
  });
});
