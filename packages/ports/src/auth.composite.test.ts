// T-1213 (a): the composite sends each method to its own leg and nothing crosses.
import { describe, expect, it, vi } from 'vitest';
import type { PasskeyAuthenticationOptions, PasskeyAuthenticationResponse, PasskeyCredential, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from './auth.ts';
import { CompositeAuthPort, type OtpLeg, type PasskeyLeg } from './auth.composite.ts';

const legs = () => {
  const otp = {
    startOtp: vi.fn(async () => ({ otpId: 'o1', expiresAt: '2026-12-07T00:05:00.000Z', attemptsAllowed: 5 })),
    verifyOtp: vi.fn(async () => ({ verified: true, attemptsLeft: 5, otpSessionToken: 't' })),
  } satisfies OtpLeg;
  const passkey = {
    registrationOptions: vi.fn(async () => ({ challenge: 'c' }) as unknown as PasskeyRegistrationOptions),
    verifyRegistration: vi.fn(async () => ({ credentialId: 'cr' }) as unknown as PasskeyCredential),
    authenticationOptions: vi.fn(async () => ({ challenge: 'a' }) as unknown as PasskeyAuthenticationOptions),
    verifyAuthentication: vi.fn(async () => ({ verified: true as const, newCounter: 3 })),
  } satisfies PasskeyLeg;
  return { otp, passkey, port: new CompositeAuthPort({ otp, passkey }) };
};

const untouched = (spies: Record<string, ReturnType<typeof vi.fn>>): void => {
  for (const [name, spy] of Object.entries(spies)) expect(spy, name).not.toHaveBeenCalled();
};

describe('CompositeAuthPort (T-1213)', () => {
  it('the OTP methods go to the OTP leg only, with the same arguments and result', async () => {
    const { otp, passkey, port } = legs();
    expect(await port.startOtp('+972501234567')).toMatchObject({ otpId: 'o1' });
    expect(await port.verifyOtp('o1', '246810')).toMatchObject({ verified: true, otpSessionToken: 't' });
    expect(otp.startOtp).toHaveBeenCalledTimes(1);
    expect(otp.startOtp).toHaveBeenCalledWith('+972501234567');
    await port.startOtp('+972501234567', 'he'); // T-1692: the locale travels to the leg
    expect(otp.startOtp).toHaveBeenLastCalledWith('+972501234567', 'he');
    expect(otp.verifyOtp).toHaveBeenCalledTimes(1);
    expect(otp.verifyOtp).toHaveBeenCalledWith('o1', '246810');
    untouched(passkey);
  });

  it('the four passkey methods go to the passkey leg only, with the same arguments and result', async () => {
    const { otp, passkey, port } = legs();
    const user = { id: 'u1', name: 'noa' };
    const reg = { challenge: 'c' } as unknown as PasskeyRegistrationOptions;
    const regResponse = { id: 'x' } as unknown as PasskeyRegistrationResponse;
    const stored = { credentialId: 'cr' } as unknown as PasskeyCredential;
    const authOptions = { challenge: 'a' } as unknown as PasskeyAuthenticationOptions;
    const authResponse = { id: 'x' } as unknown as PasskeyAuthenticationResponse;
    await port.registrationOptions(user);
    await port.verifyRegistration(reg, regResponse);
    await port.authenticationOptions([stored]);
    expect(await port.verifyAuthentication(authOptions, authResponse, stored)).toEqual({ verified: true, newCounter: 3 });
    expect(passkey.registrationOptions).toHaveBeenCalledWith(user);
    expect(passkey.verifyRegistration).toHaveBeenCalledWith(reg, regResponse);
    expect(passkey.authenticationOptions).toHaveBeenCalledWith([stored]);
    expect(passkey.verifyAuthentication).toHaveBeenCalledWith(authOptions, authResponse, stored);
    for (const spy of Object.values(passkey)) expect(spy).toHaveBeenCalledTimes(1);
    untouched(otp);
  });

  it('an error from a leg reaches the caller unchanged and the other leg stays untouched', async () => {
    const { otp, passkey, port } = legs();
    const boom = new Error('leg failed');
    otp.startOtp.mockRejectedValueOnce(boom);
    passkey.verifyRegistration.mockRejectedValueOnce(boom);
    await expect(port.startOtp('+972501234567')).rejects.toBe(boom);
    await expect(port.verifyRegistration({} as PasskeyRegistrationOptions, {} as PasskeyRegistrationResponse)).rejects.toBe(boom);
    expect(passkey.registrationOptions).not.toHaveBeenCalled();
    expect(otp.verifyOtp).not.toHaveBeenCalled();
  });

  it('has exactly the six AuthPort methods', () => {
    const { port } = legs();
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(port)).filter((n) => n !== 'constructor').sort();
    expect(methods).toEqual(['authenticationOptions', 'registrationOptions', 'startOtp', 'verifyAuthentication', 'verifyOtp', 'verifyRegistration']);
  });
});
