// What stands in front of every public join operation (T-2076, REQ-INS-031), in this order: the cross-origin headers, the flag and
// environment, the address limit, the link's token.
// - Cross-origin: the page is on the member app's origin. That one origin is named, never `*` and never with credentials, and on errors
//   too, or the page could not read them. A JSON body sent as `text/plain` is a simple request, so there is no preflight and no OPTIONS route.
// - A call with no public address is not counted (`client-ip.ts`). Only the blind index of a counted one is stored.
// - Every link that cannot be used has the one answer below. Nothing here logs, and no error carries a value of the caller's.
import { DomainError } from '@zuz/domain';
import { clientIp, rateBucketOf } from '../../client-ip.ts';
import { route, type Handler, type HttpRequest, type HttpResponse } from '../../http.ts';
import { joinOff, joinOn, type JoinDeps } from './deps.ts';
import { JoinRequestStore, type JoinRequest } from './store.ts';

/** Calls one address may make in a minute, over all the public join operations. */
const CALLS_PER_MINUTE = 30;
const CALLS_BUCKET = 'org.join_request.public';
const TOO_MANY = 'Too many tries from this network; try again in a minute';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The one answer for a link that is malformed, unknown, expired, replaced or used. */
export const deadLink = (): DomainError => new DomainError('NOT_FOUND', 'This link is no longer valid');

export interface JoinCall {
  /** The link's token, of a request that is `open` and within its days. */
  token: string;
  request: JoinRequest;
  store: JoinRequestStore;
  body: Record<string, unknown>;
  now: Date;
}
/** A minute's limit of one operation for one address, beside the shared one. */
export interface OwnLimit {
  bucket: string;
  perMinute: number;
}

/** Wraps one public operation. `own` is counted after the shared limit and before the token is read. */
export function publicJoin(d: JoinDeps, run: (call: JoinCall) => Promise<HttpResponse>, own?: OwnLimit): Handler {
  const guarded = route(async (req) => {
    if (!(await joinOn(d))) throw joinOff();
    const address = clientIp(req);
    if (address !== undefined) {
      const caller = rateBucketOf(address);
      await d.minuteRate.checkKey(caller, CALLS_BUCKET, req.now, TOO_MANY, undefined, CALLS_PER_MINUTE);
      if (own) await d.minuteRate.checkKey(caller, own.bucket, req.now, TOO_MANY, undefined, own.perMinute);
    }
    const store = new JoinRequestStore(d.db, d.pii);
    const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const token = body['token'];
    const request = typeof token === 'string' && TOKEN.test(token) ? await store.live(d.db, token, req.now) : undefined;
    if (!request) throw deadLink();
    return run({ token: token as string, request, store, body, now: req.now });
  });
  return async (req) => {
    const res = await guarded(req);
    return { ...res, headers: { ...res.headers, ...crossOrigin(d, req) } };
  };
}

function crossOrigin(d: JoinDeps, req: HttpRequest): Record<string, string> {
  let page: string | undefined;
  try {
    page = d.webOrigin();
  } catch {
    // No member app origin is configured, so no link was built on one: no origin is named.
  }
  return { vary: 'Origin', ...(page !== undefined && req.headers['origin'] === page ? { 'access-control-allow-origin': page } : {}) };
}
