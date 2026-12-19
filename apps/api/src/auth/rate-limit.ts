// A per-source-address limit on the passkey ceremony routes (T-1229; REQ-AUTH-001, REQ-AUTH-002, REQ-AUTH-006): registerPasskey,
// authenticatePasskey and stepUp, options and verify calls alike, share ONE count per address. Fixed windows of one clock minute, counted
// in Postgres by `IdentityRepository.hitAuthRate` (one atomic upsert-increment), so the limit holds across API instances.
//
// Why: `authenticatePasskey` without a `response` is public and saves a ceremony under any deviceId the caller picks, and every failing
// response lands in the WebAuthn adapter's per-process consumed-challenge set, which fails closed when full. Without a limit one caller
// could make every sign-in on an instance fail for up to a minute.
//
// Privacy (AGENTS.md: never log PII): an IP address is personal data. Only its blind index (`pii.index`: HMAC-SHA256 under the index key,
// so the IPv4 space cannot be enumerated back) reaches the repository and the table. This file logs nothing; the address limit's 429 detail is fixed copy, and a `checkKey` caller's detail is its own
// fixed copy too: it never carries the subject or other PII.
//
// A caller inside a transaction passes its client to `checkKey` (T-1412): the hit then commits or rolls back with that transaction, and does not sweep.
//
// A request with no public address (`clientIp` is undefined) is not counted: lumping those into one shared bucket would let one caller
// lock out every in-network test and job. It is NOT proof the caller is internal: a server that relays a member's ceremony through the
// internal ALB (the staff console) must forward the browser's address, or its callers go uncounted (T-1231).
import { DomainError } from '@zuz/domain';
import { clientIp, rateBucketOf } from '../client-ip.ts';
import type { SqlClient } from '../db.ts';
import type { HttpRequest } from '../http.ts';
import type { IdentityRepository } from './repository.ts';

const WINDOW_MS = 60_000;
const INDEX_CONTEXT = 'identity.auth_rate_bucket.address';

export interface CeremonyRateLimiterOptions {
  repo: Pick<IdentityRepository, 'hitAuthRate'>;
  /** The PII blind index (`PiiCipher.index`). */
  index: (value: string, context: string) => Uint8Array;
  limitPerMinute: number;
  /** The blind-index context of the per-address bucket; staff ceremonies pass their own so member and staff traffic never share a count (T-1509). */
  bucketContext?: string;
}

export class CeremonyRateLimiter {
  private readonly o: CeremonyRateLimiterOptions;
  constructor(o: CeremonyRateLimiterOptions) {
    this.o = o;
  }

  /** Counts this call against its source address; throws RATE_LIMITED (429) with `retryAfterSeconds` once the minute's limit is passed. */
  async check(req: HttpRequest): Promise<void> {
    const address = clientIp(req);
    if (address === undefined) return;
    await this.checkKey(rateBucketOf(address), this.o.bucketContext ?? INDEX_CONTEXT, req.now, 'Too many sign-in attempts from this network; try again in a minute');
  }

  /** Counts `subject` under `context` in the same one-minute window (a party id and an address never share a bucket); throws RATE_LIMITED with `detail` past the limit. With `via` the hit runs on that transaction client; `limit` overrides the limiter's own (T-1509: invite codes, 5). `detail` is fixed copy: never the subject or other PII. */
  async checkKey(subject: string, context: string, now: Date, detail: string, via?: SqlClient, limit: number = this.o.limitPerMinute): Promise<void> {
    const at = now.getTime();
    const start = Math.floor(at / WINDOW_MS) * WINDOW_MS;
    const hits = await this.o.repo.hitAuthRate(this.o.index(subject, context), new Date(start).toISOString(), new Date(start - 2 * WINDOW_MS).toISOString(), via);
    if (hits > limit) {
      throw new DomainError('RATE_LIMITED', detail, { retryAfterSeconds: Math.max(1, Math.ceil((start + WINDOW_MS - at) / 1000)) });
    }
  }
}
