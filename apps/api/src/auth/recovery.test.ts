// TST-AUTH-003: recovery via OTP puts the account in a 24 h restricted state (no money out, no new
// payees, no agent grants) and notifies all bound devices. Within the hold, P2P send is refused
// with RECOVERY_HOLD.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Secret, uuidv7 } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthSimulator, FederatedIdPError, NotifySimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { codeHash } from '../oauth/consent.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { socialBrowser, SOCIAL_TEST } from '../test-social.ts';
import { AuthEventDelivery, AuthEventOutbox } from './auth-events.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { RecoveryService, assertNotRestricted, inGoodStanding, RECOVERY_HOLD_MS } from './recovery.ts';
import { SocialTokenRevoker } from './social.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

async function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  const notify = new NotifySimulator();
  const otp = new OtpService(port, repo, clock);
  const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
  const recovery = new RecoveryService(repo, otp, passkeys, tokens, notify, clock);
  // An existing member with one passkey on iphone-1 and a push token for that device.
  const { otpId } = await otp.start({ phone: '+972501234567', locale: 'en' });
  const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const oldDevice = new SimPasskeyDevice();
  const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'old' });
  const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'old', response: await oldDevice.register(s1.options!) });
  const partyId = (await repo.findUserByPhone('+972501234567'))!.partyId;
  await repo.upsertDevice({ partyId, deviceId: 'iphone-1', firstSeenAt: 'x', lastSeenAt: 'x', pushToken: 'ExponentPushToken[old]' });
  return { clock, repo, port, otp, tokens, passkeys, recovery, notify, partyId, oldTokens: s2.tokens! };
}

async function recover(s: Awaited<ReturnType<typeof setup>>, deviceId = 'iphone-new') {
  const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
  const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' });
  const device = new SimPasskeyDevice();
  const step1 = await s.recovery.recover({ otpSessionToken: v.otpSessionToken!, deviceId, deviceName: 'new phone' });
  return s.recovery.recover({ otpSessionToken: v.otpSessionToken!, deviceId, deviceName: 'new phone', response: await device.register(step1.options!) });
}

describe('RecoveryService (REQ-AUTH-003)', () => {
  it('recovery enrols a new passkey, drops the old ones, and the tokens carry a 24 h hold', async () => {
    const s = await setup();
    const result = await recover(s);
    expect(result.tokens?.restrictedUntil).toBe(new Date(s.clock.now().getTime() + RECOVERY_HOLD_MS).toISOString());
    const creds = await s.repo.listPasskeys(s.partyId);
    expect(creds.map((c) => c.deviceId)).toEqual(['iphone-new']);
    expect((await s.repo.getRestriction(s.partyId))?.reason).toBe('otp_recovery');
  });

  it('a date of birth changes nothing where no first sign-in is known: the hold applies (T-2302)', async () => {
    const s = await setup();
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' });
    const input = { otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-new', deviceName: 'new phone', dateOfBirth: '2001-02-03' };
    const step1 = await s.recovery.recover(input);
    expect(Object.keys(step1)).toEqual(['options']);
    const done = await s.recovery.recover({ ...input, response: await new SimPasskeyDevice().register(step1.options!) });
    expect(done.tokens?.restrictedUntil).toBe(new Date(s.clock.now().getTime() + RECOVERY_HOLD_MS).toISOString());
  });

  it('every previously bound device is signed out and notified', async () => {
    const s = await setup();
    await recover(s);
    await expect(s.tokens.verifyAccess(s.oldTokens.accessToken)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const pushes = s.notify.sent.filter((n) => n.channel === 'push');
    expect(pushes.length).toBe(1);
    expect(pushes[0]).toMatchObject({ to: 'ExponentPushToken[old]', template: 'security.account_recovered', category: 'security' });
  });

  it('within 24 h, money out, new payees and agent grants are refused with RECOVERY_HOLD', async () => {
    const s = await setup();
    const result = await recover(s);
    const principal = await s.tokens.verifyAccess(result.tokens!.accessToken);
    for (const action of ['p2p_send', 'payout', 'new_payee', 'agent_grant', 'card_push_provisioning', 'card_details'] as const) {
      expect(() => assertNotRestricted(principal, action, s.clock.now())).toThrow(expect.objectContaining({ code: 'RECOVERY_HOLD' }));
    }
    expect(() => assertNotRestricted(principal, 'load', s.clock.now())).not.toThrow();
    expect(() => assertNotRestricted(principal, 'card_freeze', s.clock.now())).not.toThrow();
  });

  it('unfreezing a card, raising its limit, replacing a closed one, ordering a physical one and activating one are held to the last millisecond of the 24 hours, and open from its end (T-2122, T-2141, T-2256)', () => {
    const now = new Date('2026-11-10T09:00:00Z');
    const restrictedUntil = new Date(now.getTime() + RECOVERY_HOLD_MS).toISOString();
    const at = (ms: number) => new Date(now.getTime() + ms);
    for (const action of ['card_unfreeze', 'card_limit_raise', 'card_replace', 'card_physical_order', 'card_activate'] as const) {
      for (const inHold of [at(0), at(RECOVERY_HOLD_MS - 1)]) expect(() => assertNotRestricted({ restrictedUntil }, action, inHold), action).toThrow(expect.objectContaining({ code: 'RECOVERY_HOLD', extra: { restrictedUntil } }));
      expect(() => assertNotRestricted({ restrictedUntil }, action, at(RECOVERY_HOLD_MS)), action).not.toThrow();
      expect(() => assertNotRestricted({}, action, at(0)), action).not.toThrow();
    }
  });

  it('after 24 h the hold lifts and new tokens no longer carry it', async () => {
    const s = await setup();
    const result = await recover(s);
    s.clock.advance(RECOVERY_HOLD_MS + 1);
    const principal = await s.tokens.verifyAccess(result.tokens!.accessToken).catch(() => undefined);
    // The access token itself expired (10 min); refresh gives a clean one.
    expect(principal).toBeUndefined();
    const fresh = await s.tokens.refresh(result.tokens!.refreshToken, 'iphone-new');
    expect(fresh.restrictedUntil).toBeUndefined();
    const p = await s.tokens.verifyAccess(fresh.accessToken);
    expect(() => assertNotRestricted(p, 'p2p_send', s.clock.now())).not.toThrow();
  });

  it('an otp-session verified for registration cannot be used for recovery', async () => {
    const s = await setup();
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await expect(s.recovery.recover({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('recovery for an unknown phone is refused without revealing whether the phone exists', async () => {
    const s = await setup();
    const { otpId } = await s.otp.start({ phone: '+972509999999', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'recovery' });
    await expect(s.recovery.recover({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: expect.not.stringMatching(/not found|unknown phone/i) });
  });
});

describe('an account\'s standing after a recovery (T-2127, TST-AUTH-003)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  const from = (ms: number) => new Date(NOW.getTime() + ms);

  it('an active account is in good standing; a pending or closed one is not, whatever hold is on record', async () => {
    const repo = new InMemoryIdentityRepository();
    const partyId = randomUUID();
    expect(await inGoodStanding(repo, { partyId, status: 'active' }, NOW)).toBe(true);
    await repo.setRestriction(partyId, from(-1000).toISOString(), 'otp_recovery');
    expect(await inGoodStanding(repo, { partyId, status: 'pending' }, NOW)).toBe(false);
    expect(await inGoodStanding(repo, { partyId, status: 'closed' }, NOW)).toBe(false);
  });

  it('a restricted account is not in good standing during its hold, and is from the end of it', async () => {
    const repo = new InMemoryIdentityRepository();
    const user = { partyId: randomUUID(), status: 'restricted' as const };
    await repo.setRestriction(user.partyId, from(RECOVERY_HOLD_MS).toISOString(), 'otp_recovery');
    expect(await inGoodStanding(repo, user, NOW)).toBe(false);
    expect(await inGoodStanding(repo, user, from(RECOVERY_HOLD_MS - 1))).toBe(false);
    expect(await inGoodStanding(repo, user, from(RECOVERY_HOLD_MS))).toBe(true);
    expect(await inGoodStanding(repo, user, from(RECOVERY_HOLD_MS + 1000))).toBe(true);
  });

  it('a restricted account with no hold on record is not in good standing', async () => {
    const repo = new InMemoryIdentityRepository();
    expect(await inGoodStanding(repo, { partyId: randomUUID(), status: 'restricted' }, NOW)).toBe(false);
  });

  it('the account a recovery leaves is in good standing once its hold is over', async () => {
    const s = await setup();
    await recover(s);
    const user = (await s.repo.findUser(s.partyId))!;
    expect(await inGoodStanding(s.repo, user, s.clock.now())).toBe(false);
    s.clock.advance(RECOVERY_HOLD_MS);
    expect(await inGoodStanding(s.repo, user, s.clock.now())).toBe(true);
  });
});

// T-1884: the two steps of a recovery may reach two instances, and the account changes all at once or not at all.
describe('RecoveryService completes on any instance, all or nothing (T-1884, REQ-AUTH-003)', () => {
  let db: TestDatabase;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  type Repo = InMemoryIdentityRepository | PostgresIdentityRepository;
  const kinds: [string, () => () => Repo][] = [
    [
      'in memory',
      () => {
        const shared = new InMemoryIdentityRepository();
        return () => shared;
      },
    ],
    ['Postgres (PGlite)', () => () => new PostgresIdentityRepository(db, pii)],
  ];
  let seq = 0;

  async function stackOn(open: () => Repo) {
    const clock = fixedClock() as AdvanceableClock;
    const port = new AuthSimulator(clock);
    const notify = new NotifySimulator();
    const key = await generateSigningKey();
    const instance = (repo: Repo = open()) => {
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
      return { repo, otp, tokens, passkeys, recovery: new RecoveryService(repo, otp, passkeys, tokens, notify, clock) };
    };
    const a = instance();
    const phone = `+97250${String(6_000_000 + ++seq)}`;
    const session = async (purpose: 'register' | 'recovery' = 'recovery'): Promise<string> => {
      const { otpId } = await a.otp.start({ phone, locale: 'en' });
      return (await a.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUpToken = await session('register');
    const base = { otpSessionToken: signUpToken, deviceId: 'iphone-1', deviceName: 'old' };
    const s1 = await a.passkeys.register(base);
    const oldTokens = (await a.passkeys.register({ ...base, response: await new SimPasskeyDevice().register(s1.options!) })).tokens!;
    const partyId = (await a.repo.findUserByPhone(phone))!.partyId;
    await a.repo.upsertDevice({ partyId, deviceId: 'iphone-1', firstSeenAt: clock.now().toISOString(), lastSeenAt: clock.now().toISOString(), pushToken: 'ExponentPushToken[old]' });
    /** Everything a recovery may change, read through a plain repository. */
    const account = async () => ({
      status: (await a.repo.findUser(partyId))!.status,
      hold: (await a.repo.getRestriction(partyId))?.until,
      passkeys: (await a.repo.listPasskeys(partyId)).map((p) => p.deviceId).sort(),
      devices: (await a.repo.listDevices(partyId)).map((d) => d.deviceId).sort(),
      sessions: (await a.repo.listSessions(partyId)).map((s) => `${s.deviceId}:${s.revokedAt ? 'revoked' : 'live'}`).sort(),
    });
    const input = (token: string, deviceId = 'iphone-new') => ({ otpSessionToken: token, deviceId, deviceName: 'new phone' });
    /** Options on one instance and the authenticator's answer to them. */
    const begin = async (i: ReturnType<typeof instance>, token: string, deviceId?: string) => {
      const step = await i.recovery.recover(input(token, deviceId));
      return { ...input(token, deviceId), response: await new SimPasskeyDevice().register(step.options!) };
    };
    return { clock, port, notify, instance, a, partyId, oldTokens, session, account, input, begin };
  }

  const before = { status: 'active', hold: undefined, passkeys: ['iphone-1'], devices: ['iphone-1'], sessions: ['iphone-1:live'] };

  for (const [name, make] of kinds) {
    describe(name, () => {
      it('options on one instance, completion on the second; the tokens carry the hold and the old refresh token is refused', async () => {
        const s = await stackOn(make());
        const b = s.instance();
        const done = await b.recovery.recover(await s.begin(s.a, await s.session()));
        const until = new Date(s.clock.now().getTime() + RECOVERY_HOLD_MS).toISOString();
        expect(done.tokens?.restrictedUntil).toBe(until);
        expect((await b.tokens.verifyAccess(done.tokens!.accessToken)).restrictedUntil).toBe(until);
        await expect(s.a.tokens.refresh(s.oldTokens.refreshToken, 'iphone-1')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        expect(await s.account()).toEqual({ status: 'restricted', hold: until, passkeys: ['iphone-new'], devices: ['iphone-1', 'iphone-new'], sessions: ['iphone-1:revoked', 'iphone-new:live'] });
      });

      it('a response that does not verify leaves passkeys, sessions, status and hold unchanged, and the same OTP session then succeeds', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        const completion = await s.begin(s.a, token);
        const verify = vi.spyOn(s.port, 'verifyRegistration').mockRejectedValueOnce(new Error('rejected'));
        await expect(s.a.recovery.recover(completion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        verify.mockRestore();
        expect(await s.account()).toEqual(before);
        expect(s.notify.sent.filter((n) => n.channel === 'push')).toEqual([]);
        expect((await s.a.recovery.recover(await s.begin(s.a, token))).tokens).toBeDefined();
      });

      it.each(['takeOtpSession', 'setRestriction', 'setUserStatus', 'removePasskeys', 'revokeSession', 'addPasskey', 'upsertDevice'] as const)(
        'a failure at %s changes nothing, sends nothing, and the same OTP session then succeeds',
        async (method) => {
          const open = make();
          const s = await stackOn(open);
          const token = await s.session();
          const flaky = s.instance(Object.assign(Object.create(open()) as Repo, { [method]: async () => Promise.reject(new Error(`injected ${method}`)) }));
          const completion = await s.begin(flaky, token);
          await expect(flaky.recovery.recover(completion)).rejects.toThrow(`injected ${method}`);
          expect(await s.account()).toEqual(before);
          expect(s.notify.sent.filter((n) => n.channel === 'push')).toEqual([]);
          expect((await s.a.recovery.recover(await s.begin(s.a, token))).tokens).toBeDefined();
          expect((await s.account()).passkeys).toEqual(['iphone-new']);
        },
      );

      it('the tokens are issued after the commit: a failure there leaves the recovery in place, under the hold, the other devices told, and the OTP session spent', async () => {
        const open = make();
        const s = await stackOn(open);
        const token = await s.session();
        const i = s.instance();
        const completion = await s.begin(i, token);
        const seen: unknown[] = [];
        vi.spyOn(i.tokens, 'issue').mockImplementation(async () => {
          seen.push(await s.account());
          throw new Error('injected issue');
        });
        await expect(i.recovery.recover(completion)).rejects.toThrow('injected issue');
        const committed = { status: 'restricted', hold: new Date(s.clock.now().getTime() + RECOVERY_HOLD_MS).toISOString(), passkeys: ['iphone-new'], devices: ['iphone-1', 'iphone-new'], sessions: ['iphone-1:revoked'] };
        expect(seen).toEqual([committed]);
        expect(await s.account()).toEqual(committed);
        expect(s.notify.sent.filter((n) => n.channel === 'push').map((n) => n.to)).toEqual(['ExponentPushToken[old]']);
        await expect(s.a.recovery.recover(s.input(token))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      });

      it.each([
        ['one device', 'iphone-new', 'iphone-new'],
        ['two devices', 'iphone-new', 'ipad-new'],
      ])('two concurrent completions of one OTP session on %s: one succeeds, one answers 401, one passkey row', async (_n, first, second) => {
        const s = await stackOn(make());
        const b = s.instance();
        const token = await s.session();
        const one = await s.begin(s.a, token, first);
        const two = first === second ? one : await s.begin(b, token, second);
        const out = await Promise.allSettled([s.a.recovery.recover(one), b.recovery.recover(two)]);
        expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        expect(out.find((o): o is PromiseRejectedResult => o.status === 'rejected')!.reason).toMatchObject({ code: 'UNAUTHENTICATED' });
        expect((await s.account()).passkeys).toHaveLength(1);
      });

      it('the OTP session is single use', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        await s.a.recovery.recover(await s.begin(s.a, token));
        await expect(s.instance().recovery.recover(s.input(token))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      });

      it('an expired OTP session is refused on both steps and changes nothing', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        s.clock.advance(10 * 60_000 - 1_000);
        const completion = await s.begin(s.a, token);
        s.clock.advance(1_001);
        const verify = vi.spyOn(s.port, 'verifyRegistration');
        await expect(s.a.recovery.recover(completion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        await expect(s.a.recovery.recover(s.input(token))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        expect(verify).not.toHaveBeenCalled();
        expect(await s.account()).toEqual(before);
      });

      it('an account closed between the two steps is refused with the answer of an unknown phone', async () => {
        const s = await stackOn(make());
        const completion = await s.begin(s.a, await s.session());
        await s.a.repo.setUserStatus(s.partyId, 'closed');
        await expect(s.a.recovery.recover(completion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Recovery could not be completed' });
        expect(await s.account()).toEqual({ ...before, status: 'closed' });
      });

      it('an account closed while the credential is being verified is refused inside the transaction and nothing is written', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        const completion = await s.begin(s.a, token);
        const real = s.port.verifyRegistration.bind(s.port);
        const verify = vi.spyOn(s.port, 'verifyRegistration').mockImplementationOnce(async (o, r) => {
          await s.a.repo.setUserStatus(s.partyId, 'closed');
          return real(o, r);
        });
        await expect(s.a.recovery.recover(completion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Recovery could not be completed' });
        expect(await s.account()).toEqual({ ...before, status: 'closed' });
        verify.mockRestore();
      });

      it('a phone that belongs to another party by the completion is refused: neither account changes and the OTP session stays unspent', async () => {
        const open = make();
        const s = await stackOn(open);
        const token = await s.session();
        const completion = await s.begin(s.a, token);
        const other = { partyId: randomUUID(), phone: `+97250${String(7_000_000 + ++seq)}`, status: 'active' as const, roles: ['member'], createdAt: s.clock.now().toISOString() };
        await s.a.repo.createUser(other);
        const moved = s.instance(Object.assign(Object.create(open()) as Repo, { lockUserByPhone: async () => other }));
        await expect(moved.recovery.recover(completion)).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Recovery could not be completed' });
        expect(await s.account()).toEqual(before);
        expect((await s.a.repo.findUser(other.partyId))?.status).toBe('active');
        expect(await s.a.repo.getRestriction(other.partyId)).toBeUndefined();
        expect(await s.a.repo.listPasskeys(other.partyId)).toEqual([]);
        expect((await s.a.repo.findOtpSession(token))?.purpose).toBe('recovery');
      });

      it('a credential that is stored for another account is refused and nothing of either account ends; the same OTP session then recovers with a new one (T-2017)', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        const other = randomUUID();
        const device = new SimPasskeyDevice();
        const stored = { credentialId: device.credentialId, partyId: other, publicKey: 'cGs', counter: 3, deviceId: 'pixel-1', deviceName: 'Pixel', createdAt: s.clock.now().toISOString() };
        await s.a.repo.addPasskey(stored);
        const step = await s.a.recovery.recover(s.input(token));
        await expect(s.a.recovery.recover({ ...s.input(token), response: await device.register(step.options!) })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'That passkey is already on your account' });
        expect(await s.account()).toEqual(before);
        expect(await s.a.repo.listPasskeys(other)).toEqual([stored]);
        expect(s.notify.sent).toEqual([]);
        expect((await s.a.repo.findOtpSession(token))?.purpose).toBe('recovery');

        expect((await s.a.recovery.recover(await s.begin(s.a, token))).tokens?.restrictedUntil).toBeDefined();
        expect((await s.account()).passkeys).toEqual(['iphone-new']);
        expect(await s.a.repo.listPasskeys(other)).toEqual([stored]);
      });

      it('a passkey the recovery ends may be registered in the same recovery (T-2017)', async () => {
        const s = await stackOn(make());
        const device = new SimPasskeyDevice();
        await s.a.repo.addPasskey({ credentialId: device.credentialId, partyId: s.partyId, publicKey: 'cGs', counter: 3, deviceId: 'pixel-1', deviceName: 'Pixel', createdAt: s.clock.now().toISOString() });
        const token = await s.session();
        const step = await s.a.recovery.recover(s.input(token));
        await s.a.recovery.recover({ ...s.input(token), response: await device.register(step.options!) });
        expect((await s.a.repo.listPasskeys(s.partyId)).map((p) => [p.credentialId, p.deviceId])).toEqual([[device.credentialId, 'iphone-new']]);
      });

      it('a passkey removed between the recovery and its session answers 401 and writes no session (T-1889)', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        const step = await s.a.recovery.recover(s.input(token));
        const response = await new SimPasskeyDevice().register(step.options!);
        const partyId = (await s.a.tokens.verifyAccess(s.oldTokens.accessToken)).partyId;
        await s.a.repo.upsertDevice({ partyId, deviceId: 'iphone-1', firstSeenAt: s.clock.now().toISOString(), lastSeenAt: s.clock.now().toISOString(), pushToken: 'ExponentPushToken[t1889]' });
        // The notices go out between the commit and the session.
        const sent = vi.spyOn(s.notify, 'send').mockImplementationOnce(async () => {
          await s.a.repo.removePasskeys(partyId);
          return {} as never;
        });
        await expect(s.a.recovery.recover({ ...s.input(token), response })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
        expect(sent).toHaveBeenCalledTimes(1);
        sent.mockRestore();
        expect((await s.a.repo.listSessions(partyId)).filter((x) => !x.revokedAt)).toEqual([]);
      });

      it('a ceremony started one way is not completed another way with the same device id', async () => {
        const s = await stackOn(make());
        const token = await s.session();
        const principal = await s.a.tokens.verifyAccess(s.oldTokens.accessToken);
        const refused = { code: 'UNAUTHENTICATED' };
        const answer = async (step: { options?: Parameters<SimPasskeyDevice['register']>[0] }) => new SimPasskeyDevice().register(step.options!);
        const device = { deviceId: 'iphone-new', deviceName: 'new phone' };

        const viaRecovery = await answer(await s.a.recovery.recover(s.input(token)));
        await expect(s.a.passkeys.register({ ...device, principal, response: viaRecovery })).rejects.toMatchObject(refused);
        await expect(s.a.passkeys.register({ ...device, otpSessionToken: token, response: viaRecovery })).rejects.toMatchObject(refused);

        const viaAccess = await answer(await s.a.passkeys.register({ ...device, principal }));
        await expect(s.a.recovery.recover({ ...s.input(token), response: viaAccess })).rejects.toMatchObject(refused);

        const other = await s.session();
        const viaOtp = await answer(await s.a.passkeys.register({ ...device, otpSessionToken: other }));
        await expect(s.a.recovery.recover({ ...s.input(other), response: viaOtp })).rejects.toMatchObject(refused);
        expect(await s.account()).toEqual(before);
      });
    });
  }

  // T-2008: from the commit on, a sender that reads the member's devices finds only tokens registered since.
  describe('a recovery leaves no push token behind (T-2008, TST-AUTH-003)', () => {
    const token = (name: string) => `ExponentPushToken[${name}]`;
    const row = (partyId: string, deviceId: string, name: string) => ({ partyId, deviceId, firstSeenAt: '2026-12-01T09:00:00.000Z', lastSeenAt: '2026-12-01T09:00:00.000Z', pushToken: token(name) });
    const tokens = async (repo: Pick<Repo, 'listDevices'>, partyId: string) => Object.fromEntries((await repo.listDevices(partyId)).map((d) => [d.deviceId, d.pushToken]));
    const told = (s: Awaited<ReturnType<typeof stackOn>>) => s.notify.sent.filter((n) => n.channel === 'push').map((n) => [n.to, n.template]).sort();

    /** A member with a phone, a tablet and a row for the device that will recover, each with a push token. */
    async function three(make: () => () => Repo) {
      const open = make();
      const s = await stackOn(open);
      await s.a.repo.upsertDevice(row(s.partyId, 'ipad-1', 'ipad'));
      await s.a.repo.upsertDevice(row(s.partyId, 'iphone-new', 'prior'));
      return { ...s, open };
    }

    for (const [name, make] of kinds) {
      it(`${name}: every device row of the account is without a push token after a recovery, the recovering device's own too, and each other device was told once`, async () => {
        const s = await three(make);
        await s.a.recovery.recover(await s.begin(s.a, await s.session()));
        expect(await tokens(s.a.repo, s.partyId)).toEqual({ 'iphone-1': undefined, 'ipad-1': undefined, 'iphone-new': undefined });
        expect(told(s)).toEqual([[token('ipad'), 'security.account_recovered'], [token('old'), 'security.account_recovered']]);
      });

      it(`${name}: a recovery that rolls back leaves the push tokens and tells nobody`, async () => {
        const s = await three(make);
        const seen: unknown[] = [];
        const flaky = s.instance(
          Object.assign(Object.create(s.open()) as Repo, {
            // `this` is the repository of the recovery's own transaction.
            async upsertDevice(this: Repo) {
              seen.push(await tokens(this, s.partyId));
              throw new Error('injected');
            },
          }),
        );
        await expect(flaky.recovery.recover(await s.begin(flaky, await s.session()))).rejects.toThrow('injected');
        expect(seen).toEqual([{ 'iphone-1': undefined, 'ipad-1': undefined, 'iphone-new': undefined }]);
        expect(await tokens(s.a.repo, s.partyId)).toEqual({ 'iphone-1': token('old'), 'ipad-1': token('ipad'), 'iphone-new': token('prior') });
        expect(told(s)).toEqual([]);
      });

      it(`${name}: another member's push token on the same install stays`, async () => {
        const s = await three(make);
        const other = randomUUID();
        await s.a.repo.upsertDevice(row(other, 'ipad-1', 'theirs'));
        await s.a.recovery.recover(await s.begin(s.a, await s.session()));
        expect(await tokens(s.a.repo, other)).toEqual({ 'ipad-1': token('theirs') });
      });

      it(`${name}: a device whose push token moved to another member of its install before the clear is not told, and the others are`, async () => {
        const s = await three(make);
        const other = randomUUID();
        await s.a.repo.upsertDevice(row(other, 'ipad-1', 'prior'));
        const plain = s.open();
        const moving = s.instance(
          Object.assign(Object.create(plain) as Repo, {
            // `this` is the repository of the recovery's own transaction, which has read the devices by now.
            async takePushToken(this: Repo, partyId: string, deviceId: string) {
              if (deviceId === 'ipad-1') await this.setPushToken(other, deviceId, token('theirs'));
              return plain.takePushToken.call(this, partyId, deviceId);
            },
          }),
        );
        await moving.recovery.recover(await s.begin(moving, await s.session()));
        expect(told(s)).toEqual([[token('old'), 'security.account_recovered']]);
        expect([await tokens(s.a.repo, s.partyId), await tokens(s.a.repo, other)]).toEqual([{ 'iphone-1': undefined, 'ipad-1': undefined, 'iphone-new': undefined }, { 'ipad-1': token('theirs') }]);
      });
    }

    it('an auth event that was waiting at the recovery, and one after it, reach only the device that registered since', async () => {
      const s = await three(kinds[1]![1]);
      const events = new AuthEventOutbox(db);
      const at = s.clock.now().toISOString();
      await events.emit({ type: 'passkey_added', partyId: s.partyId, deviceId: 'elsewhere', at, credentialId: 'waiting' });
      await s.a.recovery.recover(await s.begin(s.a, await s.session()));
      expect(await s.a.repo.setPushToken(s.partyId, 'iphone-new', token('since'))).toBe(true);
      await events.emit({ type: 'passkey_removed', partyId: s.partyId, deviceId: 'elsewhere', at, changeId: 'after' });
      await new AuthEventDelivery({ db, identity: s.a.repo, notify: () => s.notify, clock: s.clock, metrics: { put: () => undefined } }).run();
      expect(told(s)).toEqual([
        [token('ipad'), 'security.account_recovered'],
        [token('old'), 'security.account_recovered'],
        [token('since'), 'security.passkey_added'],
        [token('since'), 'security.passkey_removed'],
      ]);
    });
  });
});

// T-1917: a recovery leaves the new passkey as the only way in.
describe('recovery ends the links (T-1917, TST-AUTH-013)', () => {
  const NOW = new Date('2026-12-22T09:00:00Z');
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const base = new StaticFlags();
  const flags: FeatureFlags = { isOn: (k) => (k === 'auth.social.enabled' ? true : base.isOn(k)), keys: () => base.keys() };
  let db: TestDatabase;
  let host: SimulatorHost;
  let app: App;
  let seq = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    host = new SimulatorHost();
    app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST });
  }, 60_000);
  afterAll(async () => db.close());

  const idp = () => host.simulators['federated-idp'];
  const revoker = () => new SocialTokenRevoker({ db, links: app.services.socialLinks, port: () => idp() });

  async function member() {
    const n = ++seq;
    const phone = `+97250${String(1_917_000 + n)}`;
    const session = async (purpose: 'register' | 'recovery') => {
      const { otpId } = await app.services.otp.start({ phone, locale: 'en' });
      return (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUp = { otpSessionToken: await session('register'), deviceId: `old-${n}`, deviceName: 'old' };
    const step = await app.services.passkeys.register(signUp);
    await app.services.passkeys.register({ ...signUp, response: await new SimPasskeyDevice().register(step.options!) });
    const partyId = (await app.services.identity.findUserByPhone(phone))!.partyId;
    const name = `t1917m${n}`;
    const link = async (token: string | undefined = `apple-token-${n}`) => {
      await app.services.socialLinks.link(partyId, 'apple', { subject: `apple:${name}`, ...(token ? { refreshToken: token } : {}) });
      await app.services.socialLinks.link(partyId, 'google', { subject: `google:${name}` });
    };
    /** Options, then the completion, on `service` (the app's own unless the test brings another). */
    const prepare = async (service: RecoveryService = app.services.recovery) => {
      const input = { otpSessionToken: await session('recovery'), deviceId: `new-${n}-${++seq}`, deviceName: 'new' };
      const options = await service.recover(input);
      const response = await new SimPasskeyDevice().register(options.options!);
      return () => service.recover({ ...input, response });
    };
    const recover = async () => (await prepare())();
    const signIn = async (provider: 'apple' | 'google') => (await socialBrowser(app).signIn(provider, name, `social-${n}`)).status;
    const links = () => app.services.identity.listSocialLinks(partyId);
    return { n, partyId, link, prepare, recover, signIn, links };
  }

  const cases = async (partyId: string) =>
    (await db.query<{ dedupe_key: string; status: string; payload: { provider: string } }>(`select dedupe_key, status, payload from ops.case where kind = 'apple_revoke_failed' and payload->>'partyId' = $1 order by opened_at, id`, [partyId])).rows;
  /** The tokens of a member that wait for a new try (T-2169). */
  const kept = async (partyId: string) => Number((await db.query<{ n: string }>('select count(*) as n from identity.social_revocation where party_id = $1', [partyId])).rows[0]!.n);
  const sealed = async (partyId: string) => (await app.services.identity.findFederatedToken(partyId, 'apple'))!;
  const hashOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

  /** A member whose old device takes pushes and who chose Hebrew. */
  async function hebrewMember() {
    const m = await member();
    const token = `ExponentPushToken[lang-${m.n}]`;
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: `old-${m.n}`, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: token });
    await new PostgresPreferenceStore(db).set(m.partyId, { language: 'he' }, NOW);
    const alerts = (notify: NotifySimulator) => notify.sent.filter((s) => s.to === token).map((s) => [s.template, s.category, s.locale]);
    return { ...m, alerts };
  }

  it('Hebrew for a member who chose it', async () => {
    const m = await hebrewMember();
    await m.recover();
    expect(m.alerts(host.simulators.notify)).toEqual([['security.account_recovered', 'security', 'he']]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('connection lost'))],
    ['does not answer', () => new Promise<never>(() => undefined)],
  ] as const)('English when the read fails, and the alert still goes out in the same run (the read %s)', async (_name, answer) => {
    const m = await hebrewMember();
    const broken: Database = {
      transaction: (fn) => db.transaction(fn),
      query: <R>(text: string, params?: readonly unknown[]) => (text.includes('legal.consent') ? answer() : db.query<R>(text, params)),
    };
    const notify = new NotifySimulator();
    const service = new RecoveryService(app.services.identity, app.services.otp, app.services.passkeys, app.services.tokens, notify, { now: () => NOW }, () => revoker(), broken);
    const complete = await m.prepare(service);
    expect((await complete()).tokens).toBeDefined();
    expect(m.alerts(notify)).toEqual([['security.account_recovered', 'security', 'en']]);
  });

  it('after a recovery neither provider signs the person in, and the unfinished link flow is gone', async () => {
    const m = await member();
    await m.link();
    expect([await m.signIn('apple'), await m.signIn('google')]).toEqual([200, 200]);
    await app.services.identity.saveSocialFlow({ flowId: randomUUID(), state: `st-${m.n}`, mode: 'link', provider: 'google', deviceId: 'd', challenge: 'c', nonce: 'n', partyId: m.partyId, sessionId: randomUUID() }, NOW.toISOString());
    await m.recover();
    expect([await m.signIn('apple'), await m.signIn('google')]).toEqual([404, 404]);
    expect(await m.links()).toEqual([]);
    expect(await app.services.identity.findFederatedToken(m.partyId, 'apple')).toBeUndefined();
    expect(await app.services.identity.takeSocialState(`st-${m.n}`, NOW.toISOString())).toBeUndefined();
  });

  it('a recovery that rolls back keeps both links and opens no case', async () => {
    const m = await member();
    await m.link();
    const identity = app.services.identity;
    const flaky = Object.assign(Object.create(identity) as typeof identity, { upsertDevice: async () => Promise.reject(new Error('injected')) });
    const service = new RecoveryService(flaky, app.services.otp, app.services.passkeys, app.services.tokens, new NotifySimulator(), { now: () => NOW }, () => revoker());
    const complete = await m.prepare(service);
    const revoke = vi.spyOn(idp(), 'revoke');
    await expect(complete()).rejects.toThrow('injected');
    expect(await m.links()).toEqual(['apple', 'google']);
    expect(await cases(m.partyId)).toEqual([]);
    expect(revoke).not.toHaveBeenCalled();
    revoke.mockRestore();
  });

  it('a revoke that succeeds revokes the stored token under a key of this link and leaves no case open', async () => {
    const m = await member();
    await m.link('apple-token-success');
    const key = `link:${hashOf(await sealed(m.partyId))}:apple-revoke`;
    const real = idp().revoke.bind(idp());
    const atRevoke: unknown[] = [];
    const revoke = vi.spyOn(idp(), 'revoke').mockImplementationOnce(async (...args) => {
      atRevoke.push(await m.links(), await kept(m.partyId));
      return real(...args);
    });
    await m.recover();
    expect(revoke.mock.calls).toEqual([['apple', 'apple-token-success', key]]);
    // The link is already gone and the token is already kept when the provider is called.
    expect(atRevoke).toEqual([[], 1]);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 0]);
    revoke.mockRestore();
  });

  it('an Apple revoke with no answer keeps the token and the recovery stands', async () => {
    const m = await member();
    await m.link();
    const revoke = vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', 'down'));
    const done = await m.recover();
    expect(done.tokens).toBeDefined();
    expect(await m.links()).toEqual([]);
    expect(revoke).toHaveBeenCalledTimes(3);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 1]);
    revoke.mockRestore();
  });

  it('a stop between the commit and the revoke keeps the token and the recovery stands', async () => {
    const m = await member();
    await m.link();
    const stop = vi.spyOn(SocialTokenRevoker.prototype, 'revokeEnded').mockRejectedValueOnce(new Error('process stopped'));
    await expect(m.recover()).rejects.toThrow('process stopped');
    stop.mockRestore();
    expect(await m.links()).toEqual([]);
    expect((await app.services.identity.findUser(m.partyId))!.status).toBe('restricted');
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 1]);
  });

  it('an account with no link, and an Apple link with no stored token, recover with no revoke and no case', async () => {
    const revoke = vi.spyOn(idp(), 'revoke');
    const plain = await member();
    expect((await plain.recover()).tokens).toBeDefined();
    const bare = await member();
    await app.services.socialLinks.link(bare.partyId, 'apple', { subject: `apple:bare${bare.n}` });
    await bare.recover();
    expect(await bare.links()).toEqual([]);
    expect(revoke).not.toHaveBeenCalled();
    expect([...(await cases(plain.partyId)), ...(await cases(bare.partyId))]).toEqual([]);
    revoke.mockRestore();
  });

  it('link, recover, link again and recover again revokes two tokens under two keys', async () => {
    const m = await member();
    const revoke = vi.spyOn(idp(), 'revoke');
    await m.link('apple-token-first');
    await m.recover();
    await m.link('apple-token-second');
    await m.recover();
    expect(revoke.mock.calls.map((c) => c[1])).toEqual(['apple-token-first', 'apple-token-second']);
    expect(new Set(revoke.mock.calls.map((c) => c[2])).size).toBe(2);
    expect([await cases(m.partyId), await kept(m.partyId)]).toEqual([[], 0]);
    revoke.mockRestore();
  });

  it('a failed revoke logs no token, subject or party id', async () => {
    const m = await member();
    await m.link('apple-token-unlogged');
    const written: unknown[] = [];
    const keep = (...args: unknown[]) => void written.push(...args);
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((k) => vi.spyOn(console, k).mockImplementation(keep)),
      ...[process.stdout, process.stderr].map((out) => vi.spyOn(out, 'write').mockImplementation((chunk: unknown) => (keep(String(chunk)), true))),
      vi.spyOn(idp(), 'revoke').mockRejectedValue(new FederatedIdPError('PROVIDER_UNAVAILABLE', 'down: apple-token-unlogged')),
    ];
    try {
      await m.recover();
      expect(idp().revoke).toHaveBeenCalledTimes(3);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const text = written.map((w) => (w instanceof Error ? `${w.message} ${w.stack}` : typeof w === 'string' ? w : JSON.stringify(w))).join('\n');
    for (const secret of ['apple-token-unlogged', `t1917m${m.n}`, m.partyId]) expect(text).not.toContain(secret);
  });

  it.each(['in memory', 'Postgres (PGlite)'])('%s: dropping one member\'s flows leaves every other flow', async (kind) => {
    const repo = kind === 'in memory' ? new InMemoryIdentityRepository() : new PostgresIdentityRepository(db, pii);
    const [mine, theirs] = [randomUUID(), randomUUID()];
    const at = NOW.toISOString();
    const save = async (partyId?: string) => {
      const state = `drop-${randomUUID()}`;
      await repo.saveSocialFlow({ flowId: randomUUID(), state, mode: partyId ? 'link' : 'sign_in', provider: 'google', deviceId: 'd', challenge: 'c', nonce: 'n', ...(partyId ? { partyId, sessionId: randomUUID() } : {}) }, at);
      return state;
    };
    const [own, other, signIn] = [await save(mine), await save(theirs), await save()];
    await repo.dropSocialFlows(mine);
    expect(await repo.takeSocialState(own, at)).toBeUndefined();
    expect(await repo.takeSocialState(other, at)).toMatchObject({ partyId: theirs });
    expect(await repo.takeSocialState(signIn, at)).toMatchObject({ mode: 'sign_in' });
  });

  it('the links end also with no revoker wired, on the in-memory repository', async () => {
    const s = await setup();
    await s.repo.linkFederated({ partyId: s.partyId, provider: 'apple', subject: 'a', refreshTokenSealed: Uint8Array.from([1]), createdAt: 'x' });
    await s.repo.linkFederated({ partyId: s.partyId, provider: 'google', subject: 'g', createdAt: 'x' });
    await recover(s);
    expect(await s.repo.listSocialLinks(s.partyId)).toEqual([]);
  });
});

// T-1991: a member who recovers lets each assistant in again, after the hold.
describe('a recovery ends the assistants (T-1991, REQ-AUTH-003)', () => {
  const NOW = new Date('2026-12-23T09:00:00Z');
  const EARLIER = new Date('2026-12-01T09:00:00Z');
  const ISSUER = 'https://api.zuz.example';
  const REDIRECT = 'https://assistant.example/cb';
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let db: TestDatabase;
  let app: App;
  let seq = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: ISSUER, clock: () => NOW, flags: new StaticFlags(undefined, { 'mcp.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
  }, 60_000);
  afterAll(async () => db.close());

  const client = async () => {
    const id = `https://assistant.example/${randomUUID()}`;
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ($1, 'Trip Planner', '{}', $2)`, [id, NOW]);
    return id;
  };
  const grant = async (partyId: string, clientId: string, endedAt?: Date) => {
    const id = uuidv7();
    await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at, revoked_at) values ($1, $2, $3, '{balances:read}', $4, $5, $6)`, [id, clientId, partyId, endedAt ? 'revoked' : 'active', EARLIER, endedAt ?? null]);
    return id;
  };
  /** An authorization request; with a grant it is approved and holds `code`. */
  const request = async (clientId: string, verifier: string, approved?: { partyId: string; grantId: string; code: string }) => {
    const id = uuidv7();
    await db.query(
      `insert into agent.authorization_request (id, client_id, redirect_uri, scopes, state, code_challenge, resource, status, party_id, grant_id, code_hash, code_expires_at, created_at, expires_at)
       values ($1, $2, $3, '{balances:read}', 's', $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [id, clientId, REDIRECT, createHash('sha256').update(verifier).digest('base64url'), `${ISSUER}/mcp`, approved ? 'approved' : 'pending', approved?.partyId ?? null, approved?.grantId ?? null, approved ? codeHash(approved.code) : null, approved ? new Date(NOW.getTime() + 60_000) : null, NOW, new Date(NOW.getTime() + 2 * RECOVERY_HOLD_MS)],
    );
    return id;
  };
  const grants = async (partyId: string, on: SqlClient = db) =>
    (await on.query<{ id: string; status: string; revoked_at: string | Date | null }>('select id, status, revoked_at from agent.grant where party_id = $1 order by id', [partyId])).rows.map((g) => [g.id, g.status, g.revoked_at === null ? null : new Date(g.revoked_at).toISOString()]);

  const token = (fields: Record<string, string>) => dispatch(app, { method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, rawBody: new URLSearchParams(fields).toString(), now: NOW });
  const call = async (access: string) => (await dispatch(app, { method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` }, rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), now: NOW })).status;

  async function member() {
    const n = ++seq;
    const phone = `+97250${String(1_991_000 + n)}`;
    const session = async (purpose: 'register' | 'recovery') => {
      const { otpId } = await app.services.otp.start({ phone, locale: 'en' });
      return (await app.services.otp.verify({ otpId, code: SIM_OTP_CODE, purpose })).otpSessionToken!;
    };
    const signUp = { otpSessionToken: await session('register'), deviceId: `old-${n}`, deviceName: 'old' };
    const step = await app.services.passkeys.register(signUp);
    await app.services.passkeys.register({ ...signUp, response: await new SimPasskeyDevice().register(step.options!) });
    const partyId = (await app.services.identity.findUserByPhone(phone))!.partyId;
    const recover = async (service: RecoveryService = app.services.recovery) => {
      const input = { otpSessionToken: await session('recovery'), deviceId: `new-${n}`, deviceName: 'new' };
      const options = await service.recover(input);
      return service.recover({ ...input, response: await new SimPasskeyDevice().register(options.options!) });
    };
    return { partyId, recover };
  }

  it('every active grant of the member ends; one that ended earlier keeps its time, and another member\'s stays', async () => {
    const [m, other] = [await member(), await member()];
    const [one, two] = [await client(), await client()];
    const active = [await grant(m.partyId, one), await grant(m.partyId, two)];
    const ended = await grant(m.partyId, one, EARLIER);
    const theirs = await grant(other.partyId, one);
    await m.recover();
    const after = await grants(m.partyId);
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining([...active.map((id) => [id, 'revoked', NOW.toISOString()]), [ended, 'revoked', EARLIER.toISOString()]]));
    expect(await grants(other.partyId)).toEqual([[theirs, 'active', null]]);
  });

  it('a token of an ended grant is refused at the next call and at its refresh, and a code not yet traded gives none', async () => {
    const m = await member();
    const clientId = await client();
    const grantId = await grant(m.partyId, clientId);
    const verifier = randomBytes(32).toString('base64url');
    const [traded, waiting] = [randomUUID(), randomUUID()];
    for (const code of [traded, waiting]) await request(clientId, verifier, { partyId: m.partyId, grantId, code });
    const trade = (code: string) => token({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
    const refresh = (t: string) => token({ grant_type: 'refresh_token', refresh_token: t, client_id: clientId });
    const first = (await trade(traded)).body as { refresh_token: string };
    const live = (await refresh(first.refresh_token)).body as { access_token: string; refresh_token: string };
    expect(await call(live.access_token)).toBe(200);

    await m.recover();
    expect(await call(live.access_token)).toBe(401);
    expect(await refresh(live.refresh_token)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await trade(waiting)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('a recovery that fails after the grants end leaves them active', async () => {
    const m = await member();
    const grantId = await grant(m.partyId, await client());
    const seen: unknown[] = [];
    const flaky = Object.assign(Object.create(app.services.identity) as typeof app.services.identity, {
      // `this` is the repository of the recovery's own transaction.
      async upsertDevice(this: { db: SqlClient }) {
        seen.push(await grants(m.partyId, this.db));
        throw new Error('injected');
      },
    });
    const service = new RecoveryService(flaky, app.services.otp, app.services.passkeys, app.services.tokens, new NotifySimulator(), { now: () => NOW });
    await expect(m.recover(service)).rejects.toThrow('injected');
    expect(seen).toEqual([[[grantId, 'revoked', NOW.toISOString()]]]);
    expect(await grants(m.partyId)).toEqual([[grantId, 'active', null]]);
  });

  /** A card change or a card purchase an assistant proposed; an approved one carries the member's decision, a used one its authorisation. */
  const proposal = async (partyId: string, status: 'pending' | 'approved', payload: Record<string, unknown> = { action: 'agent_purchase' }) => {
    const id = uuidv7();
    const decided = status === 'approved';
    await db.query(
      `insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at, decided_at, decided_by) values ($1, $2, $3, 'limit_change', $4, $5, $6, $7, $8)`,
      [id, uuidv7(), partyId, JSON.stringify(payload), status, new Date(NOW.getTime() + 3_600_000), decided ? EARLIER : null, decided ? partyId : null],
    );
    return id;
  };
  const proposals = async (partyId: string, on: SqlClient = db) =>
    Object.fromEntries(
      (await on.query<{ id: string; status: string; decided_at: string | Date | null; decided_by: string | null; used: string | null }>(`select id, status, decided_at, decided_by, payload->>'consumedAuthId' as used from agent.pending_intent where party_id = $1`, [partyId])).rows.map((i) => [
        i.id,
        [i.status, i.decided_at === null ? null : new Date(i.decided_at).toISOString(), i.decided_by, i.used],
      ]),
    );
  const USED = { action: 'agent_purchase', consumedAuthId: 'auth-used' };

  it('every pending card purchase of the member and every approved one no authorisation used reads expired, decided at the recovery; a used one is unchanged (T-2126)', async () => {
    const [m, other] = [await member(), await member()];
    const [pending, approved, used] = [await proposal(m.partyId, 'pending'), await proposal(m.partyId, 'approved'), await proposal(m.partyId, 'approved', USED)];
    const change = await proposal(m.partyId, 'pending', { action: 'unfreeze' });
    const theirs = [await proposal(other.partyId, 'pending'), await proposal(other.partyId, 'approved')];
    await m.recover();
    const ended = ['expired', NOW.toISOString(), null, null];
    expect(await proposals(m.partyId)).toEqual({ [pending]: ended, [approved]: ended, [used]: ['approved', EARLIER.toISOString(), m.partyId, 'auth-used'], [change]: ['pending', null, null, null] });
    expect(await proposals(other.partyId)).toEqual({ [theirs[0]!]: ['pending', null, null, null], [theirs[1]!]: ['approved', EARLIER.toISOString(), other.partyId, null] });
  });

  it('a recovery that is refused ends no card purchase (T-2126)', async () => {
    const m = await member();
    const [pending, approved] = [await proposal(m.partyId, 'pending'), await proposal(m.partyId, 'approved')];
    const before = await proposals(m.partyId);
    const seen: unknown[] = [];
    const flaky = Object.assign(Object.create(app.services.identity) as typeof app.services.identity, {
      async upsertDevice(this: { db: SqlClient }) {
        seen.push(await proposals(m.partyId, this.db));
        throw new Error('injected');
      },
    });
    const service = new RecoveryService(flaky, app.services.otp, app.services.passkeys, app.services.tokens, new NotifySimulator(), { now: () => NOW });
    await expect(m.recover(service)).rejects.toThrow('injected');
    const ended = ['expired', NOW.toISOString(), null, null];
    expect(seen).toEqual([{ [pending]: ended, [approved]: ended }]);
    expect(await proposals(m.partyId)).toEqual(before);
  });

  it('the hold refuses a new grant; after it the member lets the same assistant in again', async () => {
    const m = await member();
    const clientId = await client();
    const old = await grant(m.partyId, clientId);
    const { tokens } = await m.recover();
    const { sessionId } = await app.services.tokens.verifyAccess(tokens!.accessToken);
    const id = await request(clientId, 'v');
    const approve = (at: number) => app.services.consent.approve(id, { partyId: m.partyId, sessionId }, ['balances:read'], new Date(at));
    await expect(approve(NOW.getTime() + RECOVERY_HOLD_MS - 1)).rejects.toMatchObject({ code: 'RECOVERY_HOLD' });
    expect((await grants(m.partyId)).map((g) => g[1])).toEqual(['revoked']);
    await approve(NOW.getTime() + RECOVERY_HOLD_MS);
    const after = await grants(m.partyId);
    expect(after).toHaveLength(2);
    expect(after.find((g) => g[0] === old)).toEqual([old, 'revoked', NOW.toISOString()]);
    expect(after.find((g) => g[0] !== old)?.[1]).toBe('active');
  });
});
