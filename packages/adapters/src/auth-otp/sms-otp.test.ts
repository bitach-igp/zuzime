// T-1692 (REQ-AUTH-001, TST-AUTH-001): the SMS one-time-code leg. The AuthPort OTP contract runs on it over the notify simulator; the guards
// (expiry, attempt cap, hash compare, a failed send leaves nothing usable, no code or phone outside the SMS) each have a test that turns red
// when the guard is removed. No AWS call: the SMS goes through the notify simulator, or the End User Messaging adapter over a fake client.
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AUTH_OTP_TEMPLATE, AuthError, InMemoryOtpChallengeStore, NotifySimulator, fixedClock, type AdvanceableClock, type AuthPort, type Notification, type NotifyPort } from '@zuz/ports';
import { otpContract } from '@zuz/ports/contracts';
import { EumSmsNotifyAdapter } from '../eum-sms/index.ts';
import { SmsOtpLeg } from './sms-otp.ts';

const PHONE = '+972501234567';
const OUTAGE = '+15550000001';
const key = Buffer.from('k'.repeat(32));
const hash = (otpId: string, code: string): Uint8Array => createHmac('sha256', key).update(`${otpId}:${code}`).digest();

function build(over: { sms?: NotifyPort; allowedPrefixes?: readonly string[]; phoneDailyCap?: number; hourlyCeiling?: number; onCeilingRefused?: () => void } = {}) {
  const clock = fixedClock() as AdvanceableClock;
  const sim = new NotifySimulator();
  const store = new InMemoryOtpChallengeStore();
  const leg = new SmsOtpLeg({ sms: over.sms ?? sim, store, clock, hash, allowedPrefixes: over.allowedPrefixes ?? ['+972', '+1'], phoneDailyCap: over.phoneDailyCap ?? 100_000, hourlyCeiling: over.hourlyCeiling ?? 100_000, ...(over.onCeilingRefused ? { onCeilingRefused: over.onCeilingRefused } : {}) });
  const lastCode = (): string => sim.sent.at(-1)!.data['code']!;
  return { leg, sim, store, clock, lastCode };
}

let current = build();
otpContract('SMS one-time-code leg', () => (current = build()).leg as unknown as AuthPort, {
  otpCode: () => current.lastCode(),
  now: () => current.clock.now(),
  outagePhone: OUTAGE,
});

describe('SmsOtpLeg', () => {
  it('sends one security SMS with the fixed template and the code as its only data, to the number asked', async () => {
    const { leg, sim } = build();
    await leg.startOtp(PHONE, 'he');
    expect(sim.sent).toHaveLength(1);
    expect(sim.sent[0]).toMatchObject({ channel: 'sms', to: PHONE, template: AUTH_OTP_TEMPLATE, locale: 'he', category: 'security' });
    expect(Object.keys(sim.sent[0]!.data)).toEqual(['code']);
    expect(sim.sent[0]!.data['code']).toMatch(/^\d{6}$/);
  });

  it('draws a fresh code every time, left-padded to six digits', async () => {
    const { leg, sim } = build();
    for (let i = 0; i < 200; i++) await leg.startOtp(PHONE);
    const codes = sim.sent.map((n) => n.data['code']!);
    expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(150);
    expect(codes.some((c) => c.startsWith('0'))).toBe(true);
    const otpIds = new Set<string>();
    for (let i = 0; i < 5; i++) otpIds.add((await leg.startOtp(PHONE)).otpId);
    expect(otpIds.size).toBe(5);
  });

  it('keeps only a keyed hash: the stored value is not the code, and the same code under another challenge hashes differently', async () => {
    const { leg, store, lastCode } = build();
    const a = await leg.startOtp(PHONE);
    const code = lastCode();
    const stored = Buffer.from(store.hashOf(a.otpId)!);
    expect(stored).toHaveLength(32);
    expect(stored.toString('utf8')).not.toContain(code);
    expect(stored.toString('hex')).not.toContain(code);
    expect(stored.equals(Buffer.from(hash(a.otpId, code)))).toBe(true);
    expect(stored.equals(Buffer.from(hash('otp_other', code)))).toBe(false);
  });

  it('expires after five minutes: the right code is refused as expired from then on, and nothing is left to retry', async () => {
    const { leg, clock, store, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const code = lastCode();
    clock.advance(5 * 60_000 + 1);
    await expect(leg.verifyOtp(otpId, code)).rejects.toMatchObject({ code: 'OTP_EXPIRED' });
    expect(store.isOpen(otpId)).toBe(false);
    await expect(leg.verifyOtp(otpId, code)).rejects.toMatchObject({ code: 'OTP_UNKNOWN' });
  });

  it('still takes the code at the last moment of its five minutes', async () => {
    const { leg, clock, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    clock.advance(5 * 60_000);
    expect((await leg.verifyOtp(otpId, lastCode())).verified).toBe(true);
  });

  it('caps the attempts per challenge: after five wrong codes even the right one is refused', async () => {
    const { leg, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const right = lastCode();
    const wrong = right === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) expect((await leg.verifyOtp(otpId, wrong)).verified).toBe(false);
    await expect(leg.verifyOtp(otpId, wrong)).rejects.toMatchObject({ code: 'OTP_ATTEMPTS_EXHAUSTED' });
    await expect(leg.verifyOtp(otpId, right)).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses a wrong code that differs in one digit, and a code of the wrong shape, without verifying', async () => {
    const { leg, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const right = lastCode();
    const off = `${right.slice(0, 5)}${(Number(right[5]) + 1) % 10}`;
    for (const bad of [off, '', right.slice(1), `${right} `]) expect((await leg.verifyOtp(otpId, bad)).verified).toBe(false);
  });

  it('is single use under concurrency: two requests with the right code give exactly one verification', async () => {
    const { leg, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const code = lastCode();
    const results = await Promise.allSettled([leg.verifyOtp(otpId, code), leg.verifyOtp(otpId, code)]);
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.verified)).toHaveLength(1);
  });

  it('proves the phone in the token the service reads, and the token carries no code', async () => {
    const { leg, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const code = lastCode();
    const v = await leg.verifyOtp(otpId, code);
    expect(v.otpSessionToken).toMatch(/(\+[1-9]\d{6,14})$/);
    expect(v.otpSessionToken!.endsWith(PHONE)).toBe(true);
    expect(v.otpSessionToken).not.toContain(code);
  });

  it('a send that fails leaves no usable code: PROVIDER_UNAVAILABLE, and the code that would have been sent is refused', async () => {
    const seen: Notification[] = [];
    const down: NotifyPort = { send: async (n) => (seen.push(n), Promise.reject(new Error(`boom for ${n.to}`))), getDelivery: async () => Promise.reject(new Error('none')) };
    const { leg, store } = build({ sms: down });
    await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: expect.not.stringContaining(PHONE) });
    const code = seen[0]!.data['code']!;
    expect(code).toMatch(/^\d{6}$/);
    // The challenge id never reached the caller, so find it the only way a test can: it is the one the store holds.
    const id = store.ids()[0]!;
    expect(store.isOpen(id)).toBe(false);
    await expect(leg.verifyOtp(id, code)).rejects.toMatchObject({ code: 'OTP_UNKNOWN' });
  });

  it('the simulator outage number is the same failure, and a delivery the vendor reports as failed is one too', async () => {
    const { leg, store } = build();
    await expect(leg.startOtp(OUTAGE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(store.ids()).toHaveLength(1);
    expect(store.openCount()).toBe(0);
    const failed: NotifyPort = { send: async () => ({ messageId: 'm1', channel: 'sms', status: 'failed', failureCode: 'UNSUBSCRIBED' }), getDelivery: async () => Promise.reject(new Error('none')) };
    const b = build({ sms: failed });
    await expect(b.leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(b.store.ids()).toHaveLength(1);
    expect(b.store.openCount()).toBe(0);
  });

  it('refuses a number that is not E.164 before anything is stored or sent: no spaces, no 00 prefix, no missing plus', async () => {
    const { leg, sim, store } = build();
    for (const bad of ['0501234567', '+972 50 123 4567', '+972-501234567', '00972501234567', '972501234567', '+0501234567', '+9725012345678901', '']) {
      await expect(leg.startOtp(bad), bad).rejects.toMatchObject({ code: 'OTP_DESTINATION_INVALID' });
    }
    expect(sim.sent).toHaveLength(0);
    expect(store.ids()).toHaveLength(0);
  });

  it('the destination allow-list: a number under a listed prefix is sent to, any other well-formed number is refused as unsupported (not as malformed), and nothing is stored or sent', async () => {
    const { leg, sim, store } = build({ allowedPrefixes: ['+972', '+1'] });
    for (const ok of ['+972501234567', '+14155550123']) await leg.startOtp(ok);
    expect(sim.sent.map((n) => n.to)).toEqual(['+972501234567', '+14155550123']);
    const unlisted = await leg.startOtp('+447911123456').catch((e: AuthError) => e);
    const malformed = await leg.startOtp('0501234567').catch((e: AuthError) => e);
    expect(unlisted).toBeInstanceOf(AuthError);
    expect(unlisted).toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' });
    expect(malformed).toMatchObject({ code: 'OTP_DESTINATION_INVALID' });
    expect((unlisted as AuthError).message).not.toBe((malformed as AuthError).message);
    for (const other of ['+97150123', '+49301234567', '+8613800138000', '+37255512345']) await expect(leg.startOtp(other), other).rejects.toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' });
    expect(sim.sent).toHaveLength(2);
    expect(store.ids()).toHaveLength(2);
  });

  it('neither destination refusal reveals the allow-list: no listed prefix, no list, no count, and the same text whichever number was refused', async () => {
    const { leg } = build({ allowedPrefixes: ['+972', '+1', '+4477'] });
    const texts = new Set<string>();
    for (const n of ['+447911123456', '+49301234567', '+8613800138000']) {
      const e = (await leg.startOtp(n).catch((x: AuthError) => x)) as AuthError;
      expect(e.code).toBe('OTP_DESTINATION_UNSUPPORTED');
      const shown = JSON.stringify(e) + e.message + String(e.stack ?? '').split('\n')[0];
      for (const p of ['972', '+1', '4477', n.slice(0, 5)]) expect(shown, `${n} ${p}`).not.toContain(p);
      texts.add(e.message);
    }
    expect(texts.size).toBe(1);
    const bad = (await leg.startOtp('0501234567').catch((x: AuthError) => x)) as AuthError;
    for (const p of ['972', '+1', '4477']) expect(bad.message).not.toContain(p);
  });

  it('a prefix is matched at the start of the number: an allowed prefix elsewhere in it does not admit it', async () => {
    const { leg, sim } = build({ allowedPrefixes: ['+972'] });
    await expect(leg.startOtp('+449725550123')).rejects.toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' });
    expect(sim.sent).toHaveLength(0);
  });

  it('a daily cap per phone: the next start is refused as OTP_REFUSED, sends nothing and leaves no row; another phone and the next day are untouched', async () => {
    const { leg, sim, store, clock } = build({ phoneDailyCap: 3 });
    for (let i = 0; i < 3; i++) await leg.startOtp(PHONE);
    const capped = await leg.startOtp(PHONE).catch((e: AuthError) => e);
    expect(capped).toMatchObject({ code: 'OTP_REFUSED', message: 'The code could not be issued' }); // the cap does not name itself
    expect(sim.sent).toHaveLength(3);
    expect(store.ids()).toHaveLength(3);
    await leg.startOtp('+972501234568');
    clock.advance(2 * 3_600_000); // still inside the day
    await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'OTP_REFUSED' });
    clock.advance(22 * 3_600_000 + 1);
    await leg.startOtp(PHONE);
    expect(sim.sent).toHaveLength(5);
  });

  it('a send that failed counts against the daily cap of its phone', async () => {
    let down = true;
    const sms: NotifyPort = { send: async () => (down ? Promise.reject(new Error('x')) : { messageId: 'm', channel: 'sms', status: 'sent' }), getDelivery: async () => Promise.reject(new Error('none')) };
    const { leg } = build({ sms, phoneDailyCap: 2 });
    for (let i = 0; i < 2; i++) await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down = false;
    await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'OTP_REFUSED' });
  });

  it('a global ceiling per hour: past it a start answers OTP_SATURATED and sends nothing, whoever asks; an hour later it reopens', async () => {
    const { leg, sim, store, clock } = build({ hourlyCeiling: 4 });
    for (let i = 0; i < 4; i++) await leg.startOtp(`+97250123456${i}`);
    await expect(leg.startOtp('+972501234569')).rejects.toMatchObject({ code: 'OTP_SATURATED' });
    expect(sim.sent).toHaveLength(4);
    expect(store.ids()).toHaveLength(4);
    clock.advance(3_600_000 + 1);
    await leg.startOtp('+972501234569');
    expect(sim.sent).toHaveLength(5);
  });

  it('T-1700: every start the ceiling refuses is reported once to onCeilingRefused, and nothing else is: not a send, not the daily cap, not a destination refusal, not a failed send', async () => {
    const seen: string[] = [];
    const { leg, clock } = build({ hourlyCeiling: 2, phoneDailyCap: 1, onCeilingRefused: () => void seen.push('ceiling') });
    await leg.startOtp('+972501234560');
    await expect(leg.startOtp('+972501234560')).rejects.toMatchObject({ code: 'OTP_REFUSED' }); // daily cap of that phone, ceiling not reached
    await expect(leg.startOtp('+447911123456')).rejects.toMatchObject({ code: 'OTP_DESTINATION_UNSUPPORTED' });
    await expect(leg.startOtp('0501234567')).rejects.toMatchObject({ code: 'OTP_DESTINATION_INVALID' });
    expect(seen).toEqual([]);
    await leg.startOtp('+972501234561');
    await expect(leg.startOtp('+972501234562')).rejects.toMatchObject({ code: 'OTP_SATURATED' });
    await expect(leg.startOtp('+972501234563')).rejects.toMatchObject({ code: 'OTP_SATURATED' });
    expect(seen).toEqual(['ceiling', 'ceiling']);
    clock.advance(3_600_000 + 1);
    await leg.startOtp('+972501234562');
    expect(seen).toHaveLength(2);
  });

  it('T-1700: a failed send is not a ceiling refusal and is not reported as one', async () => {
    const seen: string[] = [];
    const sms: NotifyPort = { send: async () => Promise.reject(new Error('x')), getDelivery: async () => Promise.reject(new Error('none')) };
    const { leg } = build({ sms, onCeilingRefused: () => void seen.push('ceiling') });
    await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(seen).toEqual([]);
  });

  it('T-1700: a hook that throws changes nothing: the start is still refused with the same answer and sends nothing', async () => {
    const { leg, sim } = build({
      hourlyCeiling: 1,
      onCeilingRefused: () => {
        throw new Error('metrics down');
      },
    });
    await leg.startOtp(PHONE);
    await expect(leg.startOtp('+972501234568')).rejects.toMatchObject({ code: 'OTP_SATURATED', message: 'The code could not be sent' });
    expect(sim.sent).toHaveLength(1);
  });

  it('under parallel starts no more than the cap is ever sent: one phone against its daily cap, many phones against the ceiling', async () => {
    const onePhone = build({ phoneDailyCap: 3 });
    const a = await Promise.allSettled(Array.from({ length: 20 }, () => onePhone.leg.startOtp(PHONE)));
    expect(a.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(3);
    expect(onePhone.sim.sent.length).toBeLessThanOrEqual(3);
    const many = build({ hourlyCeiling: 5 });
    const b = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => many.leg.startOtp(`+9725012345${String(10 + i)}`)));
    expect(b.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(5);
    expect(many.sim.sent.length).toBeLessThanOrEqual(5);
  });

  it('writes nothing to the console and no error carries the phone or the code', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
    const { leg, lastCode } = build();
    const { otpId } = await leg.startOtp(PHONE);
    const code = lastCode();
    const errors: string[] = [];
    for (const attempt of [() => leg.verifyOtp(otpId, '999999'), () => leg.verifyOtp('otp_nope', code), () => leg.startOtp('+1')]) {
      try {
        await attempt();
      } catch (e) {
        errors.push(String((e as Error).message));
      }
    }
    expect(errors.join('\n')).not.toContain(PHONE);
    expect(errors.join('\n')).not.toContain(code);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('SmsOtpLeg over the End User Messaging adapter (a fake client, no AWS)', () => {
  const templates = { [AUTH_OTP_TEMPLATE]: { en: 'Your Zuz code is {{code}}', he: 'קוד ZuZ שלך: {{code}}' } };
  const make = (client: ConstructorParameters<typeof EumSmsNotifyAdapter>[0]['client']) => {
    const store = new InMemoryOtpChallengeStore();
    const sms = new EumSmsNotifyAdapter({ client, originationIdentity: 'pool-0123', templates });
    return { store, leg: new SmsOtpLeg({ sms, store, clock: fixedClock(), hash, allowedPrefixes: ['+972'], phoneDailyCap: 100, hourlyCeiling: 100 }) };
  };

  it('renders the template with the code and sends exactly one message, as transactional; the code the member reads verifies', async () => {
    const sent: { MessageBody: string; MessageType: string; DestinationPhoneNumber: string }[] = [];
    const { leg } = make({ sendTextMessage: async (i) => (sent.push(i), { messageId: 'eum-1' }) });
    const { otpId } = await leg.startOtp(PHONE, 'en');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ MessageType: 'TRANSACTIONAL', DestinationPhoneNumber: PHONE });
    const code = /(\d{6})/.exec(sent[0]!.MessageBody)![1]!;
    expect(sent[0]!.MessageBody).toBe(`Your Zuz code is ${code}`);
    expect((await leg.verifyOtp(otpId, code)).verified).toBe(true);
  });

  it('a vendor outage is PROVIDER_UNAVAILABLE with nothing usable left, and a retry is a new challenge with a new code', async () => {
    let down = true;
    const bodies: string[] = [];
    const { leg, store } = make({ sendTextMessage: async (i) => (down ? Promise.reject(Object.assign(new Error(`fetch failed ${i.DestinationPhoneNumber}`), { name: 'ThrottlingException' })) : (bodies.push(i.MessageBody), { messageId: 'eum-2' })) });
    await expect(leg.startOtp(PHONE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(store.ids()).toHaveLength(1);
    expect(store.openCount()).toBe(0);
    down = false;
    const { otpId } = await leg.startOtp(PHONE);
    expect((await leg.verifyOtp(otpId, /(\d{6})/.exec(bodies[0]!)![1]!)).verified).toBe(true);
  });
});
