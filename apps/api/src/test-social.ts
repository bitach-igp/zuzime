// T-1916: a browser sign-in with Apple or Google driven through the app as the phone and the browser drive it, against the FederatedIdPPort simulator.
import { randomBytes } from 'node:crypto';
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
