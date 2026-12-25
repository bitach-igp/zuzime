// One trip through the phone's own sign-in browser (T-1919, REQ-AUTH-004): `ASWebAuthenticationSession` on iOS, a custom tab on Android. The
// app never shows a provider's page inside itself. This file imports only TYPES from expo-web-browser and expo-crypto and takes each module
// as an argument; `native-bindings.native.ts` is the one file that loads them, so Vitest and the web bundle never do.
//
// A flow makes a random verifier, hands its S256 challenge to the caller's `begin`, opens the address `begin` answers, and gives back the
// one-time code with the verifier. What the two are redeemed for is the caller's business. The verifier lives in the flow's own scope and
// goes with it: neither it nor the code is stored, logged or put in a route or an error.
import { createContext, useContext } from 'react';
import type * as ExpoCrypto from 'expo-crypto';
import type * as ExpoWebBrowser from 'expo-web-browser';
import { SOCIAL_RETURN_ADDRESS } from './deep-links.ts';

/** What this app uses of `expo-web-browser`. */
export type BrowserModule = Pick<typeof ExpoWebBrowser, 'openAuthSessionAsync' | 'dismissAuthSession'>;
/** What this app uses of `expo-crypto`. `getRandomBytes` is left out: in a development build it can answer from `Math.random`. */
export type CryptoModule = Pick<typeof ExpoCrypto, 'getRandomBytesAsync' | 'digestStringAsync' | 'CryptoDigestAlgorithm' | 'CryptoEncoding'>;

export type BrowserAnswer = { status: 'code'; code: string; verifier: string } | { status: 'cancelled' } | { status: 'refused' } | { status: 'unavailable' };

export interface BrowserSignIn {
  /**
   * Opens the https address that `begin` answers for this flow's challenge. A `begin` that fails rejects with its own error, and no browser
   * opens. A second call ends the first, which answers `cancelled`.
   */
  run(begin: (challenge: string) => Promise<string>): Promise<BrowserAnswer>;
  /** Ends the open flow, if there is one: it answers `cancelled`, and whatever it still brings is dropped. */
  end(): void;
}

const VERIFIER_BYTES = 32;
/** The first iOS whose sign-in browser can end on an https address (T-2129). */
const IOS_HTTPS_RETURN = { release: 17, point: 4 };
/** The one-time code of the API: 43 characters of base64url. */
const CODE = /^[A-Za-z0-9_-]{43}$/;

const base64url = (base64: string): string => base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** Reads the address the browser ended on: exactly the return address, with exactly one `code` or `error`. A fragment is not read. */
function outcomeOf(address: string | undefined): { status: 'code'; code: string } | { status: 'cancelled' | 'refused' | 'unavailable' } {
  if (!address?.startsWith(`${SOCIAL_RETURN_ADDRESS}?`)) return { status: 'refused' };
  const query = new URLSearchParams(address.slice(SOCIAL_RETURN_ADDRESS.length + 1).split('#', 1)[0]);
  const [codes, errors] = [query.getAll('code'), query.getAll('error')];
  if (codes.length + errors.length !== 1) return { status: 'refused' };
  const [code, error] = [codes[0], errors[0]];
  if (code !== undefined) return CODE.test(code) ? { status: 'code', code } : { status: 'refused' };
  return { status: error === 'cancelled' || error === 'unavailable' ? error : 'refused' };
}

export function createBrowserSignIn(browser: BrowserModule, crypto: CryptoModule): BrowserSignIn {
  let current: { end(): void } | undefined;
  const end = () => current?.end();

  const run = async (begin: (challenge: string) => Promise<string>): Promise<BrowserAnswer> => {
    end();
    let ended = false;
    let open = false;
    let cancel!: (answer: BrowserAnswer) => void;
    const cancelled = new Promise<BrowserAnswer>((resolve) => (cancel = resolve));
    const flow = {
      end: () => {
        ended = true;
        current = undefined;
        cancel({ status: 'cancelled' });
        if (!open) return;
        try {
          browser.dismissAuthSession();
        } catch {
          // Android cannot close the tab; the person does.
        }
      },
    };
    current = flow;

    const trip = async (): Promise<BrowserAnswer> => {
      let verifier: string;
      let challenge: string;
      try {
        const bytes = await crypto.getRandomBytesAsync(VERIFIER_BYTES);
        if (bytes.length !== VERIFIER_BYTES) return { status: 'unavailable' };
        verifier = base64url(btoa(String.fromCharCode(...bytes)));
        challenge = base64url(await crypto.digestStringAsync(crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: crypto.CryptoEncoding.BASE64 }));
      } catch {
        return { status: 'unavailable' };
      }
      if (ended) return { status: 'cancelled' };
      const url = await begin(challenge);
      if (ended) return { status: 'cancelled' };
      if (!url.startsWith('https://')) return { status: 'unavailable' };
      let result: { type: string; url?: string };
      open = true;
      try {
        // On iOS the option is what makes the browser end on an https address; Android answers when the app is opened by it.
        result = await browser.openAuthSessionAsync(url, SOCIAL_RETURN_ADDRESS, { preferUniversalLinks: true });
      } catch {
        return { status: 'unavailable' };
      } finally {
        open = false;
      }
      if (result.type === 'cancel' || result.type === 'dismiss') return { status: 'cancelled' };
      if (result.type !== 'success') return { status: 'unavailable' };
      const outcome = outcomeOf(result.url);
      return outcome.status === 'code' ? { ...outcome, verifier } : { status: outcome.status };
    };

    try {
      return await Promise.race([cancelled, trip()]);
    } finally {
      if (current === flow) current = undefined;
    }
  };

  return { run, end };
}

/**
 * The browser sign-in of this phone, only where it can take the https return (T-2129): Android, and iOS 17.4 or later. `platform` is React
 * Native's `Platform`.
 */
export function phoneBrowserSignIn(platform: { OS: string; Version?: string | number }, browser: BrowserModule, crypto: CryptoModule): BrowserSignIn | undefined {
  if (platform.OS === 'android') return createBrowserSignIn(browser, crypto);
  if (platform.OS !== 'ios') return undefined;
  const [release = 0, point = 0] = String(platform.Version).split('.').map(Number);
  const takes = release > IOS_HTTPS_RETURN.release || (release === IOS_HTTPS_RETURN.release && point >= IOS_HTTPS_RETURN.point);
  return takes ? createBrowserSignIn(browser, crypto) : undefined;
}

/** Absent on web, on a phone that cannot take the https return and in a build without the browser: a screen then offers nothing that needs it. */
export const BrowserSignInContext = createContext<BrowserSignIn | undefined>(undefined);
export const BrowserSignInProvider = BrowserSignInContext.Provider;
export const useBrowserSignIn = (): BrowserSignIn | undefined => useContext(BrowserSignInContext);
