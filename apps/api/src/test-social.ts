// T-1916: a browser sign-in with Apple or Google driven through the app as the phone and the browser drive it, against the FederatedIdPPort simulator.
// T-1918: a signed-in member's phone that links and unlinks one.
import { randomBytes } from 'node:crypto';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import type { App } from './app.ts';
import { sha256Url } from './crypto/hash.ts';
import type { HttpResponse } from './http.ts';
import { dispatch } from './server.ts';

/** What `createApp` takes as `social`: the address both providers send the browser back to. */
export const SOCIAL_TEST = { callbackUrl: 'https://api.zuz.example/auth/social/callback' };

type Provider = 'apple' | 'google';
export interface SocialFlowStarted {
  verifier: string;
  state: string;
  nonce: string;
}

export function socialBrowser(app: App, headers: Record<string, string> = {}) {
  const post = (path: string, body: unknown): Promise<HttpResponse> => dispatch(app, { method: 'POST', url: `/v1/auth/social/${path}`, headers, rawBody: JSON.stringify(body) });
  const callback = (query: Record<string, string>): Promise<HttpResponse> => dispatch(app, { method: 'GET', url: `/auth/social/callback?${new URLSearchParams(query)}`, headers, rawBody: '' });
  const start = async (provider: Provider, deviceId: string): Promise<SocialFlowStarted> => {
    const verifier = randomBytes(32).toString('base64url');
    const r = await post('start', { provider, deviceId, challenge: sha256Url(verifier) });
    if (r.status !== 200) throw new Error(`start answered ${r.status}`);
    const q = new URL((r.body as { url: string }).url).searchParams;
    return { verifier, state: q.get('state')!, nonce: q.get('nonce')! };
  };
  /** Start and callback for the simulator's person `name`: the app's one-time code and its verifier. */
  const code = async (provider: Provider, name: string, deviceId: string): Promise<{ code: string; verifier: string; deviceId: string }> => {
    const flow = await start(provider, deviceId);
    const r = await callback({ state: flow.state, code: `ok:${name}` });
    return { code: new URL(r.headers!['location']!).searchParams.get('code')!, verifier: flow.verifier, deviceId };
  };
  const exchange = (body: unknown): Promise<HttpResponse> => post('exchange', body);
  /** The whole path; the answer is the exchange's. */
  const signIn = async (provider: Provider, name: string, deviceId: string): Promise<HttpResponse> => exchange(await code(provider, name, deviceId));
  return { post, callback, start, code, exchange, signIn };
}

/** One signed-in session of a member: what the phone holds. */
export interface PhoneSession {
  partyId: string;
  phone: string;
  passkey: SimPasskeyDevice;
  deviceId: string;
  bearer: string;
  stepUp: string;
}

async function withStepUp(app: App, s: Omit<PhoneSession, 'partyId' | 'stepUp'>): Promise<PhoneSession> {
  const principal = await app.services.tokens.verifyAccess(s.bearer);
  const { options } = await app.services.stepUp.start(principal);
  const { stepUpToken } = await app.services.stepUp.complete(principal, await s.passkey.authenticate(options));
  return { ...s, partyId: principal.partyId, stepUp: stepUpToken };
}

/** Signs a new member up on `deviceId`, with a fresh step-up. */
export async function signUpPhone(app: App, phone: string, deviceId: string): Promise<PhoneSession> {
  const { otp, passkeys } = app.services;
  const started = await dispatch(app, { method: 'POST', url: '/v1/auth/otp', headers: {}, rawBody: JSON.stringify({ phone }) });
  const { otpId } = started.body as { otpId: string };
  const { otpSessionToken } = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const signUp = { otpSessionToken: otpSessionToken!, deviceId, deviceName: 'Phone' };
  const passkey = new SimPasskeyDevice();
  const done = await passkeys.register({ ...signUp, response: await passkey.register((await passkeys.register(signUp)).options!) });
  return withStepUp(app, { phone, passkey, deviceId, bearer: done.tokens!.accessToken });
}

/** Another session of the same member, on `deviceId`, with a step-up of its own. */
export async function signInPhone(app: App, of: PhoneSession, deviceId: string): Promise<PhoneSession> {
  const { passkeys } = app.services;
  const done = await passkeys.authenticate({ deviceId, response: await of.passkey.authenticate((await passkeys.authenticate({ deviceId })).options!) });
  return withStepUp(app, { phone: of.phone, passkey: of.passkey, deviceId, bearer: done.tokens!.accessToken });
}

/** The phone of `s` against the linking operations; `headers` replace the ones it sends (an empty value sends none). */
export function linkingPhone(app: App, s: { bearer: string; stepUp?: string }, headers: Record<string, string> = {}) {
  const sent = Object.fromEntries(Object.entries({ authorization: `Bearer ${s.bearer}`, ...(s.stepUp ? { 'x-step-up': s.stepUp } : {}), ...headers }).filter(([, v]) => v !== ''));
  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<HttpResponse> => dispatch(app, { method, url: `/v1/me/${path}`, headers: sent, rawBody: body === undefined ? '' : JSON.stringify(body) });
  const methods = (): Promise<HttpResponse> => call('GET', 'sign-in-methods');
  const start = (body: unknown): Promise<HttpResponse> => call('POST', 'social-links', body);
  const complete = (body: unknown): Promise<HttpResponse> => call('POST', 'social-links/complete', body);
  const unlink = (provider: string): Promise<HttpResponse> => call('DELETE', `social-links/${provider}`);
  const started = async (provider: Provider): Promise<SocialFlowStarted> => {
    const verifier = randomBytes(32).toString('base64url');
    const r = await start({ provider, challenge: sha256Url(verifier) });
    if (r.status !== 200) throw new Error(`link start answered ${r.status}`);
    const q = new URL((r.body as { url: string }).url).searchParams;
    return { verifier, state: q.get('state')!, nonce: q.get('nonce')! };
  };
  /** Start and callback for the simulator's person `name`: what the app completes the link with. */
  const code = async (provider: Provider, name: string): Promise<{ code: string; verifier: string }> => {
    const flow = await started(provider);
    const r = await socialBrowser(app).callback({ state: flow.state, code: `ok:${name}` });
    return { code: new URL(r.headers!['location']!).searchParams.get('code')!, verifier: flow.verifier };
  };
  const link = async (provider: Provider, name: string): Promise<HttpResponse> => complete(await code(provider, name));
  return { methods, start, started, code, complete, link, unlink };
}
