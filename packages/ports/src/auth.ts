// AuthPort (REQ-AUTH-001/002/003/006/007): phone OTP and WebAuthn passkeys. The API's auth module
// talks to this port; the live adapter is SimpleWebAuthn + Twilio Verify.

export interface OtpStart {
  otpId: string;
  /** ISO time; 5 minutes after start (REQ-AUTH-001). */
  expiresAt: string;
  attemptsAllowed: number;
}

export interface OtpVerify {
  verified: boolean;
  attemptsLeft: number;
  /** Set only when verified: proves the phone for the next step (passkey registration). */
  otpSessionToken?: string;
}

/**
 * Registration options: a superset. The WebAuthn JSON members (`rp`, `user`, `timeout`, `attestation`,
 * with `challenge`, `pubKeyCredParams` and `authenticatorSelection`) are what
 * `PublicKeyCredential.parseCreationOptionsFromJSON` reads; the flat members (`rpId`, `rpName`,
 * `userId`, `userName`, `timeoutMs`) stay for stored ceremonies and current callers.
 */
export interface PasskeyRegistrationOptions {
  /** base64url. */
  challenge: string;
  rpId: string;
  rpName: string;
  userId: string;
  userName: string;
  rp: { id: string; name: string };
  /** `id` is the base64url of the UTF-8 user id. */
  user: { id: string; name: string; displayName: string };
  attestation: 'none';
  timeout: number;
  /** Allowed algorithms: ES256 (-7) and EdDSA (-8) only; no RS256 (Tab 3 §8 weak-crypto gate). */
  pubKeyCredParams: readonly { type: 'public-key'; alg: -7 | -8 }[];
  timeoutMs: number;
  authenticatorSelection: { residentKey: 'required'; userVerification: 'required' };
}

/** The simulator's private registration form (SimPasskeyDevice, SeededPasskey). */
export interface SimulatorRegistrationResponse {
  credentialId: string;
  /** COSE/SPKI public key, base64url. */
  publicKey: string;
  clientDataJSON: string;
  /** Signature over challenge by the new key, base64url (simulator) or attestation object (live). */
  attestation: string;
  transports?: readonly string[];
}

/** `PublicKeyCredential.toJSON()` of a created credential (RegistrationResponseJSON). */
export interface WebAuthnRegistrationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports?: readonly string[] };
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
}

export type PasskeyRegistrationResponse = SimulatorRegistrationResponse | WebAuthnRegistrationJSON;

export interface PasskeyCredential {
  credentialId: string;
  publicKey: string;
  counter: number;
  userId: string;
  deviceName?: string;
  createdAt: string;
}

/** Authentication options: a superset, as for registration (`timeout` is the JSON member, `timeoutMs` stays). */
export interface PasskeyAuthenticationOptions {
  /** base64url. */
  challenge: string;
  rpId: string;
  timeoutMs: number;
  /** Every options object the port issues carries it; optional in the type so a hand-built options object of the earlier shape (a mobile test fixture) still types. */
  timeout?: number;
  userVerification: 'required';
  allowCredentials: readonly { id: string; type: 'public-key' }[];
}

/** The simulator's private assertion form; `counter` exists only here. */
export interface SimulatorAuthenticationResponse {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  counter: number;
}

/** `PublicKeyCredential.toJSON()` of an assertion (AuthenticationResponseJSON). */
export interface WebAuthnAuthenticationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
}

export type PasskeyAuthenticationResponse = SimulatorAuthenticationResponse | WebAuthnAuthenticationJSON;

/** Each base64url member of a response is at most this long (16 KiB); longer is refused before any parse. */
export const MAX_WEBAUTHN_MEMBER_CHARS = 16 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isMember = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_WEBAUTHN_MEMBER_CHARS;
const isOptionalMember = (v: unknown): boolean => v === undefined || isMember(v);
const isTransports = (t: unknown): boolean => t === undefined || (Array.isArray(t) && t.length <= 16 && t.every((x) => typeof x === 'string' && x.length <= 32));
const isWebAuthnEnvelope = (r: unknown): r is Record<string, unknown> & { response: Record<string, unknown> } =>
  isObject(r) && r['type'] === 'public-key' && isMember(r['id']) && isMember(r['rawId']) && isObject(r['response']) && isMember(r['response']['clientDataJSON']) && isObject(r['clientExtensionResults']) && isOptionalMember(r['authenticatorAttachment']);

/** True for a well-formed WebAuthn JSON creation response. The body is untrusted: types and sizes are checked here. */
export function isWebAuthnRegistrationJSON(r: unknown): r is WebAuthnRegistrationJSON {
  return isWebAuthnEnvelope(r) && isMember(r.response['attestationObject']) && isTransports(r.response['transports']);
}

/** True for a well-formed WebAuthn JSON assertion. */
export function isWebAuthnAuthenticationJSON(r: unknown): r is WebAuthnAuthenticationJSON {
  return isWebAuthnEnvelope(r) && isMember(r.response['authenticatorData']) && isMember(r.response['signature']) && isOptionalMember(r.response['userHandle']);
}

/** True when the response is in the WebAuthn JSON form (either ceremony). */
export function isWebAuthnJSON(r: unknown): r is WebAuthnRegistrationJSON | WebAuthnAuthenticationJSON {
  return isWebAuthnRegistrationJSON(r) || isWebAuthnAuthenticationJSON(r);
}

/** True for a well-formed simulator creation response. */
export function isSimulatorRegistration(r: unknown): r is SimulatorRegistrationResponse {
  return isObject(r) && isMember(r['credentialId']) && isMember(r['publicKey']) && isMember(r['clientDataJSON']) && isMember(r['attestation']) && isTransports(r['transports']);
}

/** True for a well-formed simulator assertion. */
export function isSimulatorAuthentication(r: unknown): r is SimulatorAuthenticationResponse {
  return isObject(r) && isMember(r['credentialId']) && isMember(r['clientDataJSON']) && isMember(r['authenticatorData']) && isMember(r['signature']) && typeof r['counter'] === 'number' && Number.isSafeInteger(r['counter']);
}

/**
 * The credential id a response names: `id` for WebAuthn JSON, `credentialId` for the simulator form,
 * `undefined` for anything else (the body is untrusted, so callers treat that as an unknown passkey).
 */
export function passkeyCredentialId(r: unknown): string | undefined {
  if (isWebAuthnJSON(r)) return r.id;
  if (isObject(r) && isMember(r['credentialId'])) return r['credentialId'];
  return undefined;
}

export interface AuthPort {
  /** `locale` picks the language of the SMS a real leg sends; the simulator ignores it. */
  startOtp(phoneE164: string, locale?: 'en' | 'he'): Promise<OtpStart>;
  verifyOtp(otpId: string, code: string): Promise<OtpVerify>;
  registrationOptions(user: { id: string; name: string }): Promise<PasskeyRegistrationOptions>;
  verifyRegistration(options: PasskeyRegistrationOptions, response: PasskeyRegistrationResponse): Promise<PasskeyCredential>;
  authenticationOptions(allow: readonly PasskeyCredential[]): Promise<PasskeyAuthenticationOptions>;
  /** Verifies the assertion against the stored credential; returns the new counter. Replayed counters fail. */
  verifyAuthentication(
    options: PasskeyAuthenticationOptions,
    response: PasskeyAuthenticationResponse,
    stored: PasskeyCredential,
  ): Promise<{ verified: true; newCounter: number } | { verified: false; reason: string }>;
}

export type AuthErrorCode = 'OTP_EXPIRED' | 'OTP_ATTEMPTS_EXHAUSTED' | 'OTP_UNKNOWN' | 'CHALLENGE_MISMATCH' | 'BAD_SIGNATURE' | 'UNSUPPORTED_ALGORITHM' | 'PROVIDER_UNAVAILABLE' | 'OTP_REFUSED' | 'OTP_DESTINATION_INVALID' | 'OTP_DESTINATION_UNSUPPORTED' | 'OTP_SATURATED';

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  constructor(
    code: AuthErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'AuthError';
  }
}
