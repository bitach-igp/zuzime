// Typed client over contracts/openapi.yaml (T-0007). Paths, methods, bodies and responses come
// from the generated schema; this file adds auth headers, step-up, idempotency keys, problem+json
// mapping and bigint-safe Money. Runtime dependency: `fetch` only.
import type { ErrorCode } from '@zuz/domain';
import type { components, paths } from './schema.generated.ts';

export type Schemas = components['schemas'];
export type Problem = Schemas['Problem'];
/** A problem as received: the generated members keep their types, extension members (RFC 9457 section 3.2: `reason`, `field`, `expiresAt`, ...) read as `unknown`. */
export type ApiProblem = Problem & { readonly [extension: string]: unknown };
type Paths = paths;
export type Path = keyof Paths;
export type HttpMethod = 'get' | 'post' | 'patch' | 'delete';
/** Paths that implement a method (openapi-typescript types the others as `never`). */
export type PathsWith<M extends HttpMethod> = { [P in Path]: Paths[P][M] extends undefined ? never : P }[Path];
export type Method<P extends Path> = { [M in HttpMethod]: Paths[P][M] extends undefined ? never : M }[HttpMethod];

type Op<P extends Path, M extends HttpMethod> = NonNullable<Paths[P][M]>;
type ParamsOf<P extends Path, M extends HttpMethod> = Op<P, M> extends { parameters: infer X } ? X : never;
type PathParams<P extends Path, M extends HttpMethod> = ParamsOf<P, M> extends { path: infer X } ? (X extends undefined ? Record<string, never> : X) : Record<string, never>;
type QueryParams<P extends Path, M extends HttpMethod> = ParamsOf<P, M> extends { query?: infer X } ? (X extends undefined ? Record<string, never> : X) : Record<string, never>;
type BodyOf<P extends Path, M extends HttpMethod> = Op<P, M> extends { requestBody: { content: { 'application/json': infer B } } } ? B : Op<P, M> extends { requestBody?: { content: { 'application/json': infer B } } } ? B | undefined : undefined;
type Responses<P extends Path, M extends HttpMethod> = Op<P, M> extends { responses: infer R } ? R : never;
type SuccessCode<R> = Extract<keyof R, 200 | 201 | 204>;
type JsonOf<R, C extends keyof R> = R[C] extends { content: { 'application/json': infer J } } ? J : void;
export type Result<P extends Path, M extends HttpMethod> = JsonOf<Responses<P, M>, SuccessCode<Responses<P, M>>>;

export interface RequestOptions<P extends Path, M extends HttpMethod> {
  path?: PathParams<P, M>;
  query?: QueryParams<P, M>;
  body?: BodyOf<P, M>;
  /** Supplied by the caller for retries so a double-tap never creates two transfers (REQ-PAY-005). */
  idempotencyKey?: string;
  /**
   * Ask for a fresh `X-Step-Up` on an operation whose contract declares it optional ('when-asked').
   * Throws on an operation whose contract has no such header; no effect where it is always sent.
   */
  stepUp?: true;
  /** The staff session secret, sent as `x-staff-session` on the operations whose contract declares X-Staff-Session (T-1624); required there. */
  staffSession?: string;
  signal?: AbortSignal;
}

export class ApiError extends Error {
  readonly status: number;
  readonly problem: ApiProblem;
  constructor(
    status: number,
    problem: ApiProblem,
  ) {
    super(problem.detail ?? problem.title);
    this.status = status;
    this.problem = problem;
    this.name = 'ApiError';
  }
  get code(): ErrorCode | Problem['code'] {
    return this.problem.code;
  }
}

export interface ClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  /** Access token (10-minute). Return undefined for public calls. */
  getAccessToken?: () => Promise<string | undefined> | string | undefined;
  /** Step-up token younger than 5 minutes; asked only for operations whose contract declares X-Step-Up. */
  getStepUpToken?: () => Promise<string> | string;
  /** Idempotency keys for operations that declare Idempotency-Key, when the caller passes none. */
  newIdempotencyKey?: () => string;
  /** Trace id propagated as `traceparent` (NFR-007). */
  traceparent?: () => string | undefined;
  /**
   * The longest a call waits for the answer and the reading of its body (T-2201). It counts from the send, so the access token and
   * the step-up token (a passkey sheet) are not on the clock. A call that runs out throws an error that is not an `ApiError`: no
   * answer, so the outcome of a write is not known and its key is kept. Absent: no limit.
   */
  timeoutMs?: number;
}

/**
 * Operations whose contract declares Idempotency-Key / X-Step-Up. A test keeps this in sync with the YAML.
 * `stepUp: 'when-asked'` marks the header declared inline as optional: sent only when the caller passes `stepUp: true`.
 * `staffSession: true` marks the operations that declare X-Staff-Session (the staff session secret, T-1624); the field is absent elsewhere.
 */
const HEADER_OPS: Record<string, { idempotency: boolean; stepUp: boolean | 'when-asked'; staffSession?: true }> = {
  'get /admin/auth/session': { idempotency: false, stepUp: false, staffSession: true },
  'delete /admin/auth/session': { idempotency: false, stepUp: false, staffSession: true },
  'post /auth/passkeys/register': { idempotency: false, stepUp: 'when-asked' },
  'post /memberships': { idempotency: true, stepUp: true },
  'post /memberships/{id}/cancel': { idempotency: true, stepUp: false },
  'post /me/qualification/evidence': { idempotency: true, stepUp: false },
  'post /per-diem/{id}/funder': { idempotency: true, stepUp: true },
  'post /per-diem/{id}/fee-authorization': { idempotency: true, stepUp: true },
  'post /per-diem/{id}/fee-authorization/revoke': { idempotency: true, stepUp: false },
  'post /per-diem/{id}/card/details-token': { idempotency: false, stepUp: true },
  'post /per-diem/{id}/card/status': { idempotency: true, stepUp: 'when-asked' },
  'post /per-diem/{id}/sends': { idempotency: true, stepUp: true },
  'post /per-diem/{id}/sends/{sendId}/cancel': { idempotency: true, stepUp: false },
  'post /per-diem-sends/close': { idempotency: true, stepUp: false },
  'post /institutions/{id}/members/{memberId}/per-diem': { idempotency: true, stepUp: true },
  'post /institutions/{id}/members/{memberId}/funder-link': { idempotency: true, stepUp: false },
  'post /institutions/{id}/join-requests': { idempotency: true, stepUp: false },
  'post /institutions/{id}/join-requests/{requestId}/link': { idempotency: true, stepUp: false },
  'post /institutions/{id}/join-requests/{requestId}/refuse': { idempotency: true, stepUp: false },
  'post /institutions/{id}/join-requests/{requestId}/approve': { idempotency: true, stepUp: true },
  'post /institutions/{id}/join-requests/{requestId}/invite': { idempotency: true, stepUp: true },
  'post /help/cases': { idempotency: true, stepUp: false },
  'post /help/cases/{id}/messages': { idempotency: true, stepUp: false },
  'post /institution-applications': { idempotency: true, stepUp: false },
  'post /institution-applications/{id}/signatories': { idempotency: true, stepUp: false },
  'post /institutions/{id}/cohorts': { idempotency: true, stepUp: false },
  'post /institutions/{id}/staff-invites': { idempotency: true, stepUp: false },
  'post /institutions/{id}/sso/link/start': { idempotency: false, stepUp: true },
  'post /institutions/{id}/us-banking': { idempotency: true, stepUp: true },
  'post /institutions/{id}/us-funding': { idempotency: true, stepUp: true },
  'post /institutions/{id}/us-funding/{requestId}/approve': { idempotency: false, stepUp: true },
  'post /institutions/{id}/us-funding/{requestId}/cancel': { idempotency: false, stepUp: true },
  'post /institutions/{id}/fee-batches/{batchId}/us-collection': { idempotency: true, stepUp: false },
  'patch /institutions/{id}/team/{partyId}': { idempotency: true, stepUp: false },
  'post /institutions/{id}/webhook-endpoints': { idempotency: true, stepUp: false },
  'patch /institutions/{id}/webhook-endpoints/{endpointId}': { idempotency: true, stepUp: false },
  'post /admin/webhook-deliveries/{id}/replay': { idempotency: true, stepUp: true },
  'post /admin/assistant-clients/block': { idempotency: true, stepUp: true },
  'post /admin/assistant-clients/unblock': { idempotency: true, stepUp: true },
  'post /admin/customers/{id}/agent-grants/{grantId}/revoke': { idempotency: true, stepUp: true },
  'post /admin/auth/passkeys': { idempotency: false, stepUp: true },
  'delete /admin/auth/passkeys/{credentialId}': { idempotency: false, stepUp: true },
  'post /admin/team': { idempotency: true, stepUp: true },
  'patch /admin/team/{id}': { idempotency: true, stepUp: true },
  'post /admin/team/{id}/removals': { idempotency: true, stepUp: true },
  'post /admin/team/{id}/reenrolments': { idempotency: true, stepUp: true },
  'post /admin/team/{id}/reinstatements': { idempotency: true, stepUp: true },
  'post /admin/team/{id}/suspensions': { idempotency: true, stepUp: true },
  'post /admin/team-changes/{id}/approve': { idempotency: true, stepUp: true },
  'post /admin/team-changes/{id}/reject': { idempotency: true, stepUp: true },
  'post /institutions/{id}/staff-grants/{grantId}/approve': { idempotency: false, stepUp: true },
  'post /institutions/{id}/cohorts/{cohortId}/members': { idempotency: true, stepUp: false },
  'post /funder-invites': { idempotency: true, stepUp: false },
  'post /funder-invites/{token}/accept': { idempotency: true, stepUp: false },
  'post /funding-link-invites': { idempotency: true, stepUp: false },
  'post /funding-link-invites/{token}/accept': { idempotency: true, stepUp: false },
  'post /kyc/sessions': { idempotency: true, stepUp: false },
  'post /loads': { idempotency: true, stepUp: true },
  'post /accounts/{id}/auto-reload': { idempotency: true, stepUp: true },
  'post /me/social-links': { idempotency: false, stepUp: true },
  'delete /me/social-links/{provider}': { idempotency: false, stepUp: true },
  'delete /me/passkeys/{credentialId}': { idempotency: false, stepUp: true },
  'delete /me/devices/{deviceId}': { idempotency: false, stepUp: true },
  'post /me/closure': { idempotency: true, stepUp: true },
  'post /transfers': { idempotency: true, stepUp: true },
  'post /transfers/{id}/cancel': { idempotency: true, stepUp: false },
  'post /requests': { idempotency: true, stepUp: false },
  'post /splits': { idempotency: true, stepUp: false },
  'post /requests/{id}/pay': { idempotency: true, stepUp: true },
  'post /requests/{id}/decline': { idempotency: true, stepUp: false },
  'post /requests/{id}/cancel': { idempotency: true, stepUp: false },
  'post /fx/quotes': { idempotency: true, stepUp: false },
  'post /fx/conversions': { idempotency: true, stepUp: true },
  'post /fx/conversions/close': { idempotency: true, stepUp: false },
  'post /cards/physical': { idempotency: true, stepUp: false },
  'post /cards/virtual': { idempotency: true, stepUp: true },
  'post /cards/{id}/activate': { idempotency: true, stepUp: true },
  'post /cards/{id}/status': { idempotency: true, stepUp: 'when-asked' },
  'post /cards/{id}/details-token': { idempotency: false, stepUp: true },
  'patch /cards/{id}/controls': { idempotency: true, stepUp: false },
  'post /cards/{id}/provisioning/{wallet}': { idempotency: true, stepUp: true },
  'post /addon-orders': { idempotency: true, stepUp: true },
  'post /institutions/{id}/rosters': { idempotency: true, stepUp: false },
  'post /invites/{token}/accept': { idempotency: true, stepUp: false },
  'post /institutions/{id}/allowance-schedules': { idempotency: true, stepUp: true },
  'post /institutions/{id}/fee-items': { idempotency: true, stepUp: false },
  'post /institutions/{id}/allowance-runs': { idempotency: true, stepUp: true },
  'post /admin/institutions': { idempotency: true, stepUp: false },
  'post /admin/addon-orders/{id}/resolution': { idempotency: true, stepUp: true },
  'post /admin/addon-orders/{id}/resolution/approve': { idempotency: true, stepUp: true },
  'post /admin/addon-orders/{id}/resolution/reject': { idempotency: true, stepUp: true },
  'post /admin/closure-refunds/{id}/resolution': { idempotency: true, stepUp: true },
  'post /admin/closure-refunds/{id}/resolution/approve': { idempotency: true, stepUp: true },
  'post /admin/closure-refunds/{id}/resolution/reject': { idempotency: true, stepUp: true },
  'post /admin/payouts/{id}/end-proposals': { idempotency: true, stepUp: true },
  'post /admin/payouts/{id}/end-proposals/approve': { idempotency: true, stepUp: true },
  'post /admin/payouts/{id}/end-proposals/reject': { idempotency: true, stepUp: true },
  'post /admin/loads/{id}/topup-end-proposals': { idempotency: true, stepUp: true },
  'post /admin/loads/{id}/topup-end-proposals/approve': { idempotency: true, stepUp: true },
  'post /admin/loads/{id}/topup-end-proposals/reject': { idempotency: true, stepUp: true },
  'post /admin/ledger-corrections': { idempotency: true, stepUp: true },
  'post /admin/fx/conversion-ends': { idempotency: true, stepUp: true },
  'post /admin/fx/conversion-ends/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/fx/conversion-ends/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/institutions/{id}/staff': { idempotency: true, stepUp: true },
  'post /admin/institutions/{id}/deposits': { idempotency: true, stepUp: true },
  'post /admin/institutions/{id}/credit-limits': { idempotency: true, stepUp: true },
  'post /admin/institutions/{id}/kyb/people': { idempotency: true, stepUp: false },
  'post /admin/institutions/{id}/kyb/identity-checks': { idempotency: true, stepUp: false },
  'post /admin/institutions/{id}/kyb/decisions': { idempotency: true, stepUp: true },
  'post /admin/institutions/{id}/payout-accounts': { idempotency: true, stepUp: true },
  'post /admin/fx/rates': { idempotency: false, stepUp: true },
  'post /admin/fx/rates/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/fx/rates/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/ledger-corrections/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/ledger-corrections/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/price-rules': { idempotency: false, stepUp: true },
  'post /admin/price-rules/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/price-rules/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/plans': { idempotency: false, stepUp: true },
  'post /admin/plans/{code}/versions/{version}/approve': { idempotency: false, stepUp: true },
  'post /admin/plans/{code}/versions/{version}/reject': { idempotency: false, stepUp: true },
  'post /admin/legal/documents': { idempotency: false, stepUp: true },
  'post /admin/legal/documents/{requestId}/approve': { idempotency: false, stepUp: true },
  'post /admin/flags/{key}/flips': { idempotency: false, stepUp: true },
  'post /admin/flags/{key}/gates': { idempotency: true, stepUp: true },
  'post /admin/flag-flips/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/deposits/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/deposits/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/customers/{id}/risk-tier': { idempotency: true, stepUp: true },
  'post /admin/risk-tiers/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/risk-tiers/{id}/reject': { idempotency: false, stepUp: true },
  'post /admin/institutions/{id}/staff/{partyId}/remove': { idempotency: false, stepUp: true },
  'post /admin/institutions/{id}/staff/{partyId}/sso-unlink': { idempotency: false, stepUp: true },
  'post /admin/staff-grants/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/credit-limits/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/kyb/decisions/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/payout-accounts/{id}/approve': { idempotency: false, stepUp: true },
  'post /admin/mobile-releases': { idempotency: false, stepUp: true },
  'post /admin/qualifications/{id}/decisions': { idempotency: false, stepUp: true },
  'get /admin/qualifications/{id}/evidence/{documentId}': { idempotency: false, stepUp: true },
  'post /payouts': { idempotency: true, stepUp: true },
  'post /institutions/{id}/payouts': { idempotency: true, stepUp: true },
  'post /institutions/{id}/ach-pulls': { idempotency: true, stepUp: true },
  'post /oauth/requests/{id}/approve': { idempotency: false, stepUp: true },
  'post /payouts/{id}/approve': { idempotency: true, stepUp: true },
  'post /payouts/{id}/reject': { idempotency: true, stepUp: true },
  'post /payouts/{id}/cancel': { idempotency: true, stepUp: false },
  'post /fee-items/{id}/pay': { idempotency: true, stepUp: true },
  'post /intents/{id}/approve': { idempotency: true, stepUp: true },
  'post /intents/{id}/decline': { idempotency: true, stepUp: false },
};

/**
 * Operations where the Idempotency-Key is the caller's record of a payment, so none is generated here (T-1735, REQ-PAY-005): the start of a
 * per-diem send, whose key the caller keeps until an answer arrives, and the closes, which settle the key they are given (T-1965 for a
 * conversion: a generated key would close one nobody used and answer `closed: true`).
 */
const CALLER_KEY_OPS: ReadonlySet<string> = new Set(['post /per-diem/{id}/sends', 'post /per-diem-sends/close', 'post /fx/conversions/close']);

export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch;
  const newKey = options.newIdempotencyKey ?? (() => globalThis.crypto.randomUUID());

  async function request<M extends HttpMethod, P extends PathsWith<M>>(method: M, path: P, opts: RequestOptions<P, M> = {}): Promise<Result<P, M>> {
    const url = new URL(options.baseUrl.replace(/\/$/, '') + interpolate(path, (opts.path ?? {}) as Record<string, string>));
    for (const [k, v] of Object.entries((opts.query ?? {}) as Record<string, unknown>)) if (v !== undefined) url.searchParams.set(k, String(v));

    const headers: Record<string, string> = { accept: 'application/json, application/problem+json' };
    const token = await options.getAccessToken?.();
    if (token) headers['authorization'] = `Bearer ${token}`;
    const tp = options.traceparent?.();
    if (tp) headers['traceparent'] = tp;
    const op = `${String(method)} ${path}`;
    const needs = HEADER_OPS[op];
    if (opts.stepUp && !needs?.stepUp) throw new Error(`${op} does not take a step-up token (no X-Step-Up in the contract)`);
    if (needs?.staffSession) {
      if (!opts.staffSession) throw new Error(`${op} needs a staff session secret (X-Staff-Session)`);
      headers['x-staff-session'] = opts.staffSession;
    } else if (opts.staffSession !== undefined) throw new Error(`${op} does not take a staff session secret (no X-Staff-Session in the contract)`);
    if (CALLER_KEY_OPS.has(op) && !opts.idempotencyKey) throw new Error(`${op} needs the caller's Idempotency-Key`);
    if (needs?.idempotency) headers['idempotency-key'] = opts.idempotencyKey ?? newKey();
    if (needs?.stepUp === true || (needs?.stepUp === 'when-asked' && opts.stepUp)) {
      if (!options.getStepUpToken) throw new Error(`${String(method)} ${path} needs a step-up token (REQ-AUTH-006)`);
      headers['x-step-up'] = await options.getStepUpToken();
    }
    const init: RequestInit = { method: String(method).toUpperCase(), headers };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    const send = async (signal: AbortSignal | undefined): Promise<Result<P, M>> => {
      const res = await doFetch(url, signal ? { ...init, signal } : init);
      if (res.status === 204) return undefined as Result<P, M>;
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : undefined) as Result<P, M>;
      throw new ApiError(res.status, parseProblem(res.status, text));
    };
    return options.timeoutMs === undefined ? send(opts.signal) : limited(options.timeoutMs, opts.signal, send);
  }

  return {
    request,
    get: <P extends PathsWith<'get'>>(path: P, opts?: RequestOptions<P, 'get'>) => request('get', path, opts),
    post: <P extends PathsWith<'post'>>(path: P, opts?: RequestOptions<P, 'post'>) => request('post', path, opts),
    patch: <P extends PathsWith<'patch'>>(path: P, opts?: RequestOptions<P, 'patch'>) => request('patch', path, opts),
    delete: <P extends PathsWith<'delete'>>(path: P, opts?: RequestOptions<P, 'delete'>) => request('delete', path, opts),
  };
}

export type Client = ReturnType<typeof createClient>;

/**
 * Runs one send until it settles, `ms` pass or the caller's signal aborts, whichever comes first. The wait itself ends at the limit,
 * so a `fetch` or a body that does not heed the abort ends the call too. The timer and the listener go with the call, however it ends.
 */
async function limited<T>(ms: number, caller: AbortSignal | undefined, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  // Not `AbortSignal.any` or `AbortSignal.timeout`: the phone's runtime has neither.
  const abort = new AbortController();
  const forward = () => abort.abort(caller?.reason);
  if (caller?.aborted) forward();
  else caller?.addEventListener('abort', forward);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('The API did not answer in time'), { name: 'TimeoutError' }));
      abort.abort();
    }, ms);
  });
  try {
    return await Promise.race([send(abort.signal), limit]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', forward);
  }
}

function interpolate(path: string, params: Record<string, string>): string {
  return path.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = params[k];
    if (v === undefined) throw new Error(`Missing path parameter ${k}`);
    return encodeURIComponent(v);
  });
}

function parseProblem(status: number, text: string): ApiProblem {
  try {
    const p: unknown = JSON.parse(text);
    if (p !== null && typeof p === 'object' && !Array.isArray(p) && typeof (p as { code?: unknown }).code === 'string') {
      const src = p as Record<string, unknown>;
      // Extension members are copied key by key into a fresh literal (never Object.assign or spread from the parsed
      // object); `__proto__` is skipped, and the known members are written after, so the body cannot retype them.
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src)) if (k !== '__proto__') out[k] = src[k];
      if (typeof src['detail'] !== 'string') delete out['detail'];
      if (typeof src['traceId'] !== 'string') delete out['traceId'];
      out['type'] = typeof src['type'] === 'string' ? src['type'] : 'about:blank';
      out['title'] = typeof src['title'] === 'string' ? src['title'] : String(status);
      out['status'] = typeof src['status'] === 'number' && Number.isInteger(src['status']) ? src['status'] : status;
      out['code'] = src['code'];
      return out as ApiProblem;
    }
  } catch {
    // fall through: a non-problem body (gateway HTML, empty) still becomes a typed error
  }
  return { type: 'about:blank', title: 'Unexpected response', status, code: status === 401 ? 'UNAUTHENTICATED' : status === 429 ? 'RATE_LIMITED' : status === 503 ? 'PROVIDER_UNAVAILABLE' : 'VALIDATION_FAILED', detail: text.slice(0, 200) };
}

export { HEADER_OPS as operationHeaders };
