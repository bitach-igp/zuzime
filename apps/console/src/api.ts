// The console's server-side API calls (T-0608). The browser never holds a token: the console's server
// relays the passkey ceremony, keeps the pair in httpOnly cookies and calls the API with them.
import { ApiError, createClient, type Schemas } from '@zuz/sdk';

export type MyInstitution = Schemas['MyInstitution'];

/** A server action's answer: the API's body, or its error code. Server actions do not throw across the wire. */
export type Result<T> = { ok: true; value: T } | { ok: false; code: string };
export type TokenPair = Schemas['TokenPair'];

/**
 * How long a call to the API waits for its answer, reads included (T-2201); a shorter signal of a caller's own still ends first.
 * The calls `institutionApi` makes on its `unlimited` client are not on this clock, and those on its `patient` one have their own.
 */
export const API_TIMEOUT_MS = 20_000;
/** A withdrawal, a bank pull (T-2222), a new schedule (T-2223) and a fee bill (T-2224): under the load balancer's 60 seconds, so that the browser gets this server's answer. */
export const WRITE_TIMEOUT_MS = 50_000;

/** What the session needs from the API; tests pass a fake. */
export interface ConsoleApi {
  myInstitution(accessToken: string): Promise<MyInstitution>;
  refresh(refreshToken: string, deviceId: string): Promise<TokenPair>;
}

export interface SignInApi {
  /** Without a response: the discoverable-credential options. With one: the pair, once verified. */
  authenticate(deviceId: string, response?: unknown, opts?: { clientIp?: string }): Promise<{ options?: unknown; tokens?: TokenPair }>;
}

/** `fetch` that sends the browser's address as the only `x-forwarded-for` entry (T-0069, T-1231); without one, `fetch` as given. */
export function forwardingFetch(base: typeof fetch | undefined, clientIp: string | undefined): typeof fetch | undefined {
  if (!clientIp) return base;
  const inner = base ?? fetch;
  return (input, init) => inner(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), 'x-forwarded-for': clientIp } });
}

export function consoleApi(baseUrl: string, fetchImpl?: typeof fetch): ConsoleApi & SignInApi {
  const client = (token?: string, clientIp?: string) => {
    const f = forwardingFetch(fetchImpl, clientIp);
    return createClient({ baseUrl, timeoutMs: API_TIMEOUT_MS, ...(f ? { fetch: f } : {}), ...(token ? { getAccessToken: () => token } : {}) });
  };
  return {
    myInstitution: (accessToken) => client(accessToken).get('/me/institution'),
    refresh: (refreshToken, deviceId) => client(refreshToken).post('/auth/token/refresh', { body: { deviceId } }),
    async authenticate(deviceId, response, opts = {}) {
      const r = await client(undefined, opts.clientIp).post('/auth/passkeys/authenticate', { body: { deviceId, ...(response ? { response: response as Record<string, never> } : {}) } });
      return { ...(r.options ? { options: r.options } : {}), ...(r.tokens ? { tokens: r.tokens } : {}) };
    },
  };
}

/** The browser's address as this server's own proxy saw it: the last X-Forwarded-For entry (one internet-facing hop in front of the console). The API gets it as the only entry the console sends (T-0069). */
export const browserIp = (forwardedFor: string | null): string | undefined => {
  const last = (forwardedFor ?? '').split(',').pop()?.trim();
  return last && /^[0-9a-f.:]{3,45}$/i.test(last) ? last : undefined;
};

export const statusOf = (e: unknown): number | undefined => (e instanceof ApiError ? e.status : undefined);

/** The API as the signed-in staff member, for pages and server actions; the step-up token comes from its httpOnly cookie. */
export function institutionApi(baseUrl: string, accessToken: string, stepUpToken?: string, opts: { clientIp?: string; fetch?: typeof fetch } = {}) {
  // The API reads the person's address from X-Forwarded-For (the bank's application form wants it): the console's server forwards the browser's, and
  // CONSOLE_API_URL is the internal ALB (T-0069), which appends this task's private address after it; the API skips that one private hop.
  const forwarding = forwardingFetch(opts.fetch, opts.clientIp);
  const options = {
    baseUrl,
    ...(forwarding ? { fetch: forwarding } : {}),
    getAccessToken: () => accessToken,
    // A preview sends an empty header and the API ignores it; a money action without a fresh token answers STEP_UP_REQUIRED.
    getStepUpToken: () => stepUpToken ?? '',
    newIdempotencyKey: () => {
      throw new Error('Every console call that takes an idempotency key names it');
    },
  };
  const c = createClient({ ...options, timeoutMs: API_TIMEOUT_MS });
  // No limit of the client's own: a US collection ends at the longer signal its caller gives.
  const unlimited = createClient(options);
  const patient = createClient({ ...options, timeoutMs: WRITE_TIMEOUT_MS });
  return {
    schedules: (id: string) => c.get('/institutions/{id}/allowance-schedules', { path: { id } }),
    createSchedule: (id: string, body: Schemas['AllowanceScheduleRequest'], idempotencyKey: string) => patient.post('/institutions/{id}/allowance-schedules', { path: { id }, body, idempotencyKey }),
    /** T-1812: no body, no key and no step-up; stopping a stopped schedule answers the same. */
    stopSchedule: (id: string, scheduleId: string) => c.post('/institutions/{id}/allowance-schedules/{scheduleId}/stop', { path: { id, scheduleId } }),
    runs: (id: string) => c.get('/institutions/{id}/allowance-runs', { path: { id } }),
    runAllowance: (id: string, body: Schemas['AllowanceRunRequest'], idempotencyKey: string) => c.post('/institutions/{id}/allowance-runs', { path: { id }, body, idempotencyKey }),
    stepUp: (response?: unknown) => c.post('/auth/step-up', { body: response ? { response: response as Record<string, never> } : {} }),
    collections: (id: string, month: string) => c.get('/institutions/{id}/collections', { path: { id }, query: { month } }),
    billMembers: (id: string, body: Schemas['FeeBillRequest'], idempotencyKey: string) => patient.post('/institutions/{id}/fee-items', { path: { id }, body, idempotencyKey }),
    /** T-1813: the body holds the funders' contacts; they are in nothing else of the call. */
    collectFeeBatchInUs: (id: string, batchId: string, funders: { feeItemId: string; name: string; email: string; mobile: string }[], idempotencyKey: string, signal: AbortSignal) =>
      unlimited.post('/institutions/{id}/fee-batches/{batchId}/us-collection', { path: { id, batchId }, body: { funders }, idempotencyKey, signal }),
    exportCollections: (id: string, month: string, format: 'csv' | 'xlsx') => c.get('/institutions/{id}/collections/export', { path: { id }, query: { month, format } }),
    payouts: (id: string, cursor?: string) => c.get('/institutions/{id}/payouts', { path: { id }, query: cursor ? { cursor } : {} }),
    payoutAccount: (id: string) => c.get('/institutions/{id}/payout-account', { path: { id } }),
    createPayout: (id: string, body: Schemas['InstitutionPayoutRequest'], idempotencyKey: string) => patient.post('/institutions/{id}/payouts', { path: { id }, body, idempotencyKey }),
    approvePayout: (id: string, idempotencyKey: string) => c.post('/payouts/{id}/approve', { path: { id }, idempotencyKey }),
    rejectPayout: (id: string, reason: string, idempotencyKey: string) => c.post('/payouts/{id}/reject', { path: { id }, body: { reason }, idempotencyKey }),
    achPulls: (id: string) => c.get('/institutions/{id}/ach-pulls', { path: { id } }),
    dashboard: (id: string) => c.get('/institutions/{id}/dashboard', { path: { id } }),
    cohorts: (id: string) => c.get('/institutions/{id}/cohorts', { path: { id } }),
    statement: (id: string, month: string, currency: 'ILS' | 'USD') => c.get('/institutions/{id}/statement', { path: { id }, query: { month, currency } }),
    exportStatement: (id: string, month: string, currency: 'ILS' | 'USD', format: 'csv' | 'xlsx') => c.get('/institutions/{id}/statement/export', { path: { id }, query: { month, currency, format } }),
    student: (id: string, memberId: string) => c.get('/institutions/{id}/members/{memberId}', { path: { id, memberId } }),
    roster: (id: string, query: { status?: 'invited' | 'verified' | 'active' | 'declined' | 'removed'; cohort?: string; cursor?: string }) => c.get('/institutions/{id}/members', { path: { id }, query }),
    placeInCohort: (id: string, cohortId: string, memberIds: string[], idempotencyKey: string) => c.post('/institutions/{id}/cohorts/{cohortId}/members', { path: { id, cohortId }, body: { memberIds }, idempotencyKey }),
    importRoster: (id: string, body: Schemas['RosterImportRequest'], idempotencyKey: string) => c.post('/institutions/{id}/rosters', { path: { id }, body, idempotencyKey }),
    createCohort: (id: string, body: { name: string; startsOn: string; endsOn: string }, idempotencyKey: string) => c.post('/institutions/{id}/cohorts', { path: { id }, body, idempotencyKey }),
    createAchPull: (id: string, body: Schemas['InstitutionAchPullRequest'], idempotencyKey: string) => patient.post('/institutions/{id}/ach-pulls', { path: { id }, body, idempotencyKey }),
    usBanking: (id: string, signal?: AbortSignal) => c.get('/institutions/{id}/us-banking', { path: { id }, ...(signal ? { signal } : {}) }),
    startUsBanking: (id: string, body: { holder: 'platform' | 'institution'; usEntity?: { legalName: string; ein: string } }, idempotencyKey: string) => c.post('/institutions/{id}/us-banking', { path: { id }, body, idempotencyKey }),
    usFunding: (id: string) => c.get('/institutions/{id}/us-funding', { path: { id } }),
    quoteUsFunding: (id: string, amount: Schemas['Money']) => c.post('/institutions/{id}/us-funding/quote', { path: { id }, body: { amount } }),
    requestUsFunding: (id: string, quoteId: string, idempotencyKey: string) => c.post('/institutions/{id}/us-funding', { path: { id }, body: { quoteId }, idempotencyKey }),
    approveUsFunding: (id: string, requestId: string) => c.post('/institutions/{id}/us-funding/{requestId}/approve', { path: { id, requestId } }),
    cancelUsFunding: (id: string, requestId: string) => c.post('/institutions/{id}/us-funding/{requestId}/cancel', { path: { id, requestId } }),
    webhookEndpoints: (id: string) => c.get('/institutions/{id}/webhook-endpoints', { path: { id } }),
    webhookDeliveries: (id: string) => c.get('/institutions/{id}/webhook-deliveries', { path: { id } }),
    createWebhookEndpoint: (id: string, body: { url: string; eventTypes: Schemas['WebhookEventType'][] }, idempotencyKey: string) => c.post('/institutions/{id}/webhook-endpoints', { path: { id }, body, idempotencyKey }),
    rotateWebhookSecret: (id: string, endpointId: string, idempotencyKey: string) => c.patch('/institutions/{id}/webhook-endpoints/{endpointId}', { path: { id, endpointId }, body: { rotateSecret: true }, idempotencyKey }),
    deleteWebhookEndpoint: (id: string, endpointId: string) => c.delete('/institutions/{id}/webhook-endpoints/{endpointId}', { path: { id, endpointId } }),
    team: (id: string) => c.get('/institutions/{id}/team', { path: { id } }),
    /** T-1815: links the signed-in person's own account; the step-up token goes with it, and the answer's cookie binds this browser. */
    linkSso: (id: string, challenge: string) => c.post('/institutions/{id}/sso/link/start', { path: { id }, body: { challenge } }),
    inviteStaff: (id: string, body: { role: 'staff' | 'finance' | 'admin'; email?: string; phone?: string }, idempotencyKey: string) =>
      c.post('/institutions/{id}/staff-invites', { path: { id }, body, idempotencyKey }),
    changeStaff: (id: string, partyId: string, body: { role?: 'staff' | 'finance' | 'admin'; active?: false }, idempotencyKey: string) =>
      c.patch('/institutions/{id}/team/{partyId}', { path: { id, partyId }, body, idempotencyKey }),
    /** T-1376: no body and no address; the API reads the roster's parent email itself. */
    sendMemberFunderLink: (id: string, memberId: string, idempotencyKey: string) => c.post('/institutions/{id}/members/{memberId}/funder-link', { path: { id, memberId }, idempotencyKey }),
    /** T-1807: no key and no step-up; a second cancel answers 409 `no_open_link`. */
    cancelMemberFunderLink: (id: string, memberId: string) => c.post('/institutions/{id}/members/{memberId}/funder-link/cancel', { path: { id, memberId } }),
    /** T-1806: no body; the step-up token goes with it. */
    openMemberPerDiem: (id: string, memberId: string, idempotencyKey: string) => c.post('/institutions/{id}/members/{memberId}/per-diem', { path: { id, memberId }, idempotencyKey }),
    /** T-2081: the staff calls of a join request (REQ-INS-031). A link is in the answer that makes it only; the approval and the invite (T-2301) take the step-up token. */
    joinRequests: (id: string, query: { status?: Schemas['JoinRequestStatus']; place?: 'free'; cursor?: string }) => c.get('/institutions/{id}/join-requests', { path: { id }, query }),
    createJoinRequest: (id: string, name: string, idempotencyKey: string) => c.post('/institutions/{id}/join-requests', { path: { id }, body: { name }, idempotencyKey }),
    renewJoinLink: (id: string, requestId: string, idempotencyKey: string) => c.post('/institutions/{id}/join-requests/{requestId}/link', { path: { id, requestId }, idempotencyKey }),
    refuseJoinRequest: (id: string, requestId: string, reason: 'not_known' | 'wrong_details' | 'duplicate', idempotencyKey: string) =>
      c.post('/institutions/{id}/join-requests/{requestId}/refuse', { path: { id, requestId }, body: { reason }, idempotencyKey }),
    approveJoinRequest: (id: string, requestId: string, idempotencyKey: string) => c.post('/institutions/{id}/join-requests/{requestId}/approve', { path: { id, requestId }, idempotencyKey }),
    inviteFromJoinRequest: (id: string, requestId: string, idempotencyKey: string) => c.post('/institutions/{id}/join-requests/{requestId}/invite', { path: { id, requestId }, idempotencyKey }),
    approveStaffGrant: (id: string, grantId: string) => c.post('/institutions/{id}/staff-grants/{grantId}/approve', { path: { id, grantId } }),
  };
}

/**
 * The API as the signed-in person themselves, for I01 (T-0633): someone with no institution yet applies with
 * their member token. Nothing here reaches institution data.
 */
export function memberApi(baseUrl: string, accessToken: string, opts: { fetch?: typeof fetch } = {}) {
  const c = createClient({
    baseUrl,
    timeoutMs: API_TIMEOUT_MS,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    getAccessToken: () => accessToken,
    newIdempotencyKey: () => {
      throw new Error('Every console call that takes an idempotency key names it');
    },
  });
  return {
    capabilities: (signal?: AbortSignal) => c.get('/me/capabilities', signal ? { signal } : {}),
    /** The account's appearance and receiving currency (T-1020); the layout reads it on every page, with a signal that ends a slow call (T-1022). */
    preferences: (signal?: AbortSignal) => c.get('/me/preferences', signal ? { signal } : {}),
    setTheme: (theme: Schemas['Preferences']['theme']) => c.patch('/me/preferences', { body: { theme } }),
    myApplication: () => c.get('/me/institution-application'),
    /** T-1896: what a staff invite is for, before the person accepts it. */
    staffInvite: (token: string, signal?: AbortSignal) => c.get('/staff-invites/{token}', { path: { token }, ...(signal ? { signal } : {}) }),
    /** T-1802: the person joins an institution's staff with their own token. */
    acceptStaffInvite: (token: string, signal?: AbortSignal) => c.post('/staff-invites/{token}/accept', { path: { token }, ...(signal ? { signal } : {}) }),
    createApplication: (body: Schemas['InstitutionApplicationRequest'], idempotencyKey: string) => c.post('/institution-applications', { body, idempotencyKey }),
    addSignatory: (id: string, body: { fullName: string; roles: ('board' | 'control' | 'signatory')[]; self?: boolean }, idempotencyKey: string) => c.post('/institution-applications/{id}/signatories', { path: { id }, body, idempotencyKey }),
    proposeAccount: (id: string, body: { holderName: string; iban?: string; routingNumber?: string; accountNumber?: string }) => c.post('/institution-applications/{id}/account', { path: { id }, body }),
    submitApplication: (id: string) => c.post('/institution-applications/{id}/submit', { path: { id } }),
  };
}

/** The problem's `problems` list, when the API named what was wrong (an account, a missing step). */
export const problemsOf = (e: unknown): string[] | undefined => {
  if (!(e instanceof ApiError)) return undefined;
  const p = e.problem['problems'] ?? e.problem['missing'];
  return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : undefined;
};

/** The API's error code, for a server action to hand back; undefined for anything that is not an API answer. */
export const codeOf = (e: unknown): string | undefined => (e instanceof ApiError ? String(e.code ?? e.status) : undefined);
