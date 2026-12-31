// HTTP handlers for the auth operations in contracts/openapi.yaml (startOtp, verifyOtp,
// registerPasskey, authenticatePasskey, refreshToken, signOut, stepUp) plus the bearer middleware every
// other module uses. Handlers are pure functions over HttpRequest; see ../http.ts.
import { DomainError } from '@zuz/domain';
import type { PasskeyAuthenticationResponse, PasskeyRegistrationResponse } from '@zuz/ports';
import { clientIp, rateBucketOf } from '../client-ip.ts';
import { created, noContent, ok, requirePrincipal, route, type Handler, type HttpRequest, type Principal } from '../http.ts';
import type { CeremonyRateLimiter } from './rate-limit.ts';
import { firstSignInDate } from './first-sign-in.ts';
import type { OtpService } from './otp.ts';
import type { PasskeyService } from './passkeys.ts';
import type { RecoveryService } from './recovery.ts';
import { requireStepUp, type StepUpService } from './step-up.ts';
import type { TokenService } from './tokens.ts';

/** The per-address bucket and limit of `startOtp` (T-1692). */
const OTP_START_BUCKET = 'identity.auth_rate_bucket.otp_start';
const OTP_STARTS_PER_MINUTE = 10;
/** The per-address bucket of `signOut` (T-1742): its own, so signing out and signing in never use up each other's calls. */
const SIGN_OUT_BUCKET = 'identity.auth_rate_bucket.sign_out';
/** A sign-out sends nothing and costs one lookup, and many members can share one address: the limit is wider than that of a sign-in. */
export const SIGN_OUTS_PER_MINUTE = 300;

export interface AuthDeps {
  otp: OtpService;
  passkeys: PasskeyService;
  recovery: RecoveryService;
  tokens: TokenService;
  stepUp: StepUpService;
  /** The per-address limit shared by registerPasskey, authenticatePasskey and stepUp (T-1229); `startOtp` and `signOut` count in buckets of their own through `checkKey`. */
  ceremonyRate: CeremonyRateLimiter;
}

/**
 * Reads `Authorization: Bearer …`. An access JWT (three segments) is verified and becomes the
 * principal; a failing JWT is a hard 401. Opaque bearers (otp-session `otps_…`, refresh `rt_…`) are
 * left for the one handler that consumes them, so a public route never 401s on them by accident.
 */
export function bearerMiddleware(tokens: TokenService) {
  return async (req: HttpRequest): Promise<HttpRequest> => {
    const h = req.headers['authorization'];
    if (!h) return req;
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) throw new DomainError('UNAUTHENTICATED', 'Malformed Authorization header');
    if (m[1]!.split('.').length !== 3) return req;
    const principal: Principal = await tokens.verifyAccess(m[1]!);
    return { ...req, principal };
  };
}

const bearerToken = (req: HttpRequest): string => {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers['authorization'] ?? '');
  if (!m) throw new DomainError('UNAUTHENTICATED', 'Bearer token required');
  return m[1]!;
};

/**
 * The install id both passkey ceremonies are keyed by (and refresh later names). Without it every
 * device would share one pending challenge and one device row, so it is refused, never defaulted.
 */
const deviceIdOf = (body: { deviceId?: unknown } | undefined): string => {
  const id = body?.deviceId;
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) throw new DomainError('VALIDATION_FAILED', 'deviceId is required: 1 to 128 characters');
  return id;
};

export function authHandlers(deps: AuthDeps): Record<string, Handler> {
  const startOtp: Handler<{ phone: string; locale?: 'en' | 'he' }> = async (req) => {
    // T-1692: each start can send a paid SMS, so one address gets OTP_STARTS_PER_MINUTE of them, in a bucket of its own (per phone, `OtpService` caps it too).
    const address = clientIp(req);
    if (address !== undefined) await deps.ceremonyRate.checkKey(rateBucketOf(address), OTP_START_BUCKET, req.now, 'Too many codes requested from this network; try again in a minute', undefined, OTP_STARTS_PER_MINUTE);
    return created(await deps.otp.start({ phone: req.body.phone, locale: req.body.locale ?? 'en' }));
  };

  const verifyOtp: Handler<{ otpId: string; code: string; purpose?: 'register' | 'recovery' }> = async (req) =>
    ok(await deps.otp.verify({ otpId: req.body.otpId, code: req.body.code, purpose: req.body.purpose ?? 'register' }));

  /** otp-session bearer for a new account; access bearer plus a fresh step-up for adding a device; purpose=recovery runs recovery, which reads `dateOfBirth` for a first sign-in (T-2302). */
  const registerPasskey: Handler<{ deviceId: string; deviceName?: string; response?: PasskeyRegistrationResponse; purpose?: 'register' | 'recovery'; referralCode?: unknown; dateOfBirth?: unknown }> = async (req) => {
    await deps.ceremonyRate.check(req);
    const deviceId = deviceIdOf(req.body);
    const deviceName = req.body.deviceName ?? 'This device';
    if (req.principal) {
      // T-1740: adding a device, on both ceremony steps, needs a step-up of this session (REQ-AUTH-006).
      const principal = requirePrincipal(req);
      await requireStepUp(deps.stepUp, req);
      return ok(await deps.passkeys.register({ principal, deviceId, deviceName, ...(req.body.response ? { response: req.body.response } : {}) }));
    }
    const otpSessionToken = bearerToken(req);
    if (req.body.purpose === 'recovery') {
      const dateOfBirth = firstSignInDate(req.body.dateOfBirth);
      return ok(await deps.recovery.recover({ otpSessionToken, deviceId, deviceName, ...(req.body.response ? { response: req.body.response } : {}), ...(dateOfBirth !== undefined ? { dateOfBirth } : {}) }));
    }
    return ok(await deps.passkeys.register({ otpSessionToken, deviceId, deviceName, ...(req.body.response ? { response: req.body.response } : {}), ...(req.body.referralCode !== undefined ? { referralCode: req.body.referralCode } : {}) }));
  };

  const authenticatePasskey: Handler<{ deviceId: string; response?: PasskeyAuthenticationResponse }> = async (req) => {
    await deps.ceremonyRate.check(req);
    return ok(await deps.passkeys.authenticate({ deviceId: deviceIdOf(req.body), ...(req.body.response ? { response: req.body.response } : {}) }));
  };

  const refreshToken: Handler<{ deviceId: string }> = async (req) => ok(await deps.tokens.refresh(bearerToken(req), deviceIdOf(req.body)));

  /** T-1742: one answer whatever the token is; the member and the device come from the stored session, never from the request. */
  const signOut: Handler = async (req) => {
    const address = clientIp(req);
    if (address !== undefined) await deps.ceremonyRate.checkKey(rateBucketOf(address), SIGN_OUT_BUCKET, req.now, 'Too many sign-outs from this network; try again in a minute', undefined, SIGN_OUTS_PER_MINUTE);
    await deps.tokens.signOut(bearerToken(req));
    return noContent();
  };

  const stepUp: Handler<{ response?: PasskeyAuthenticationResponse }> = async (req) => {
    await deps.ceremonyRate.check(req);
    const principal = requirePrincipal(req);
    if (!req.body?.response) return ok(await deps.stepUp.start(principal));
    return ok(await deps.stepUp.complete(principal, req.body.response));
  };

  return {
    startOtp: route(startOtp as Handler),
    verifyOtp: route(verifyOtp as Handler),
    registerPasskey: route(registerPasskey as Handler),
    authenticatePasskey: route(authenticatePasskey as Handler),
    refreshToken: route(refreshToken as Handler),
    signOut: route(signOut),
    stepUp: route(stepUp as Handler),
  };
}
