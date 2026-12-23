// The phone's passkeys behind `Authenticator` (T-1252): iOS AuthenticationServices and Android Credential Manager through
// react-native-passkey. This file imports only TYPES from the library and takes the module as an argument; `native-bindings.native.ts`
// is the one file that imports the native code, so Vitest and the web bundle never load it.
//
// The relying party is the build's own and nothing the API says can change it: options for any other rpId are refused before the
// system sheet can open, and a missing rpId is refused, never defaulted. Options go to the module exactly as the server made them.
import type { Passkey } from 'react-native-passkey';
import type { AppEnv } from './config.ts';
import { NoPasskey, PasskeyCancelled, PasskeyExists, type Authenticator } from './passkeys.ts';

/** The three static methods of `Passkey` this app uses; the native binding wraps them, tests fake them. */
export type NativePasskeyModule = Pick<typeof Passkey, 'isSupported' | 'create' | 'get'>;

/**
 * The relying party a build creates and uses passkeys for. It is the same host as `AUTH_RP_IDS` in apps/api/src/config.ts and as the
 * associated domains in app.json / app.config.ts (a test compares them). `preview` is `app.zuzime.com` (T-1253, owner decision
 * 2026-12-13); `staging` and `development` are `staging.zuzime.com` (development is seeded personas on a local stack).
 */
export function expectedRpId(appEnv: AppEnv): string {
  if (appEnv === 'prod') return 'zuzime.com';
  return appEnv === 'preview' ? 'app.zuzime.com' : 'staging.zuzime.com';
}

const CANCELLED = new Set(['UserCancelled', 'NotAllowed', 'NotAllowedError', 'AbortError']);
const NO_PASSKEY = new Set(['NotSupported', 'NoCredentials', 'NoCreateOption', 'NotConfigured', 'BadConfiguration']);
// iOS and Android both answer a domain the OS will not vouch for as `RequestFailed`; its message is the only thing that tells it apart.
// Android's SecurityError wording varies ("not associated with the requested RP ID", "RP ID cannot be validated", "unable to verify the association").
const DOMAIN_REFUSED = /associat|cannot be validated|unable to verify|rp[ _-]?id/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The library's error code (`{ error, message }`), or undefined for anything else. Never the message. */
function codeOf(e: unknown): string | undefined {
  return isRecord(e) && typeof e['error'] === 'string' ? e['error'] : undefined;
}

/** What the caller sees: cancel, no passkey, one that is there already, or a generic error that names only the library's own code. */
function translate(e: unknown, kind: 'create' | 'get'): Error {
  const code = codeOf(e);
  if (code !== undefined) {
    if (CANCELLED.has(code)) return new PasskeyCancelled();
    if (NO_PASSKEY.has(code)) return new NoPasskey();
    if (kind === 'create' && code === 'CredentialAlreadyExists') return new PasskeyExists();
    const message = isRecord(e) && typeof e['message'] === 'string' ? e['message'] : '';
    if (code === 'RequestFailed' && DOMAIN_REFUSED.test(message)) return new NoPasskey();
    return new Error(`Passkey ceremony failed (${code})`);
  }
  if (e instanceof PasskeyCancelled || e instanceof NoPasskey) return e;
  return new Error('Passkey ceremony failed');
}

/** Standard base64 or base64url in, unpadded base64url out. */
const b64url = (s: string): string => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const MALFORMED = 'Passkey result malformed';

/** The pieces the platform may omit are left out, not set to `undefined`. */
function optional<T extends Record<string, unknown>>(entries: T): Partial<T> {
  return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The library's result as `PublicKeyCredential.toJSON()` would make it, for the API's WebAuthn JSON parser (T-1210). */
function toCredentialJSON(result: unknown, kind: 'create' | 'get'): Record<string, unknown> {
  if (!isRecord(result) || !isRecord(result['response'])) throw new Error(MALFORMED);
  const id = str(result['id']);
  const r = result['response'];
  if (id === undefined) throw new Error(MALFORMED);
  const field = (name: string): string => {
    const v = str(r[name]);
    if (v === undefined) throw new Error(MALFORMED);
    return b64url(v);
  };
  const opt = (name: string): string | undefined => {
    const v = str(r[name]);
    return v === undefined ? undefined : b64url(v);
  };
  const response =
    kind === 'create'
      ? {
          clientDataJSON: field('clientDataJSON'),
          attestationObject: field('attestationObject'),
          ...optional({
            authenticatorData: opt('authenticatorData'),
            transports: Array.isArray(r['transports']) ? r['transports'] : undefined,
            publicKeyAlgorithm: typeof r['publicKeyAlgorithm'] === 'number' ? r['publicKeyAlgorithm'] : undefined,
            publicKey: opt('publicKey'),
          }),
        }
      : {
          authenticatorData: field('authenticatorData'),
          clientDataJSON: field('clientDataJSON'),
          signature: field('signature'),
          ...optional({ userHandle: opt('userHandle') }),
        };
  const attachment = str(result['authenticatorAttachment']);
  return {
    id: b64url(id),
    rawId: b64url(str(result['rawId']) ?? id),
    type: 'public-key',
    response,
    clientExtensionResults: isRecord(result['clientExtensionResults']) ? result['clientExtensionResults'] : {},
    ...(attachment ? { authenticatorAttachment: attachment } : {}),
  };
}

/**
 * The platform authenticator through `module`, bound to `rpId`. Options for any other relying party are `NoPasskey` before the module
 * is called; a dismissed sheet is `PasskeyCancelled`; a device or account with no passkey, or a domain the OS refuses, is `NoPasskey`.
 */
export function nativeAuthenticator(module: NativePasskeyModule, rpId: string): Authenticator {
  const ceremony = async (options: unknown, kind: 'create' | 'get'): Promise<unknown> => {
    // Check and send one JSON snapshot, so a getter, a Proxy or a custom toJSON cannot make the value checked differ from the value sent.
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(JSON.stringify(options));
    } catch {
      throw new NoPasskey();
    }
    const claimed = !isRecord(snapshot)
      ? undefined
      : kind === 'create'
        ? isRecord(snapshot['rp'])
          ? snapshot['rp']['id']
          : undefined
        : snapshot['rpId'];
    if (claimed !== rpId) throw new NoPasskey();
    if (!module.isSupported()) throw new NoPasskey();
    let result: unknown;
    try {
      result = await (kind === 'create' ? module.create(snapshot as never) : module.get(snapshot as never));
    } catch (e) {
      throw translate(e, kind);
    }
    return toCredentialJSON(result, kind);
  };
  return { supported: () => module.isSupported(), create: (options) => ceremony(options, 'create'), get: (options) => ceremony(options, 'get') };
}
