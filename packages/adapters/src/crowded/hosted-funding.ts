// CrowdedHostedFunding (T-1452, REQ-WAL-002, REQ-WAL-003): a FundingPort over one `CrowdedFunding` per chapter. A hosted load pays into
// the chapter of its per-diem owner (`customerId` = `o:<chapter>:<contact>`, DECIDED "Institution chapter", F1) and a load is read in the
// chapter its id names. `CrowdedFunding` is unchanged: this only picks which of its instances serves a call.
//
// - One client, one key ledger and one HMAC key serve every instance. Each instance sees the ledger through a `chapter:<id>:` prefix, so
//   its `load:*` and `refund:*` keys cannot meet another chapter's, whatever Crowded's id scheme is.
// - One key, one chapter, durably: before delegating, `hosted:key:<key>` -> chapter is claimed with `putIfAbsent` on the shared ledger.
//   `CrowdedFunding`'s own mac does not cover the chapter, so without the claim a key reused for another chapter would read UNKNOWN_LOAD
//   or, across two processes, make two intents. The ledger must therefore offer `putIfAbsent` (T-1453 gives the Postgres one it).
// - A load id of a chapter never seen goes to an UNCACHED instance, which finds no record in the ledger: UNKNOWN_LOAD, no request, no
//   write, no cache growth. After a restart the ledger records, not the cache, make a load known.
// - Not a FundingCreditPort (no `creditWallet`): the credit books through MirrorPort. No personal data in any message.
import { FundingError, type FundingPort } from '@zuz/ports';
import { CrowdedFunding, type CrowdedFundingOptions, type CrowdedLoad } from './funding.ts';
import { guardLedger, InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { parsePerDiemRef } from './map.ts';

export type CrowdedHostedFundingOptions = Omit<CrowdedFundingOptions, 'chapterId' | 'contactOf' | 'credit'>;

const ID = /^[A-Za-z0-9_-]+$/;
const fail = (code: ConstructorParameters<typeof FundingError>[0], message: string): never => {
  throw new FundingError(code, message);
};

export class CrowdedHostedFunding implements FundingPort {
  private readonly base: CrowdedHostedFundingOptions;
  private readonly ledger: KeyLedger;
  private readonly chapters = new Map<string, CrowdedFunding>();
  /** Instances with a create in flight, by chapter, so concurrent creates share one `CrowdedFunding` (and its in-flight map). Never read as a cache. */
  private readonly creating = new Map<string, { f: CrowdedFunding; n: number }>();

  constructor(opts: CrowdedHostedFundingOptions) {
    const { client, hmacKey, achHoldDays, redirectHosts, embedHosts, pageTtlMs, now } = opts;
    this.base = { client, hmacKey, achHoldDays, redirectHosts, ...(embedHosts ? { embedHosts } : {}), ...(pageTtlMs === undefined ? {} : { pageTtlMs }), ...(now ? { now } : {}) };
    // The options are checked by `CrowdedFunding` itself (a throwaway instance on a placeholder chapter), so a bad config fails at boot.
    new CrowdedFunding({ ...this.base, chapterId: 'placeholder' });
    const shared = opts.ledger ?? new InMemoryKeyLedger();
    if (typeof shared.putIfAbsent !== 'function') throw new Error('CrowdedHostedFunding needs a key ledger with putIfAbsent');
    this.ledger = guardLedger(shared, () => fail('PROVIDER_UNAVAILABLE', 'The funding provider is not available'));
  }

  /** The number of cached per-chapter instances (for tests). */
  get chapterCount(): number {
    return this.chapters.size;
  }

  /** The instance for a chapter, its keys under `chapter:<id>:`; built each time unless cached. */
  private instance(chapterId: string): CrowdedFunding {
    const cached = this.chapters.get(chapterId);
    if (cached) return cached;
    const prefix = `chapter:${chapterId}:`;
    const view: KeyLedger = {
      get: (k) => this.ledger.get(prefix + k),
      put: (k, e) => this.ledger.put(prefix + k, e),
      putIfAbsent: (k, e) => this.ledger.putIfAbsent!(prefix + k, e),
    };
    return new CrowdedFunding({ ...this.base, chapterId, ledger: view });
  }

  private remember(chapterId: string, f: CrowdedFunding): void {
    if (!this.chapters.has(chapterId)) this.chapters.set(chapterId, f);
  }

  /** The chapter inside `crowded:<chapter>:<id>`, or UNKNOWN_LOAD with no request. */
  private chapterOf(loadId: unknown): string {
    const p = typeof loadId === 'string' ? loadId.split(':') : [];
    return p.length === 3 && p[0] === 'crowded' && ID.test(p[1]!) && ID.test(p[2]!) ? p[1]! : fail('UNKNOWN_LOAD', 'Unknown load');
  }

  async createLoad(input: Parameters<FundingPort['createLoad']>[0], idempotencyKey: string): Promise<CrowdedLoad> {
    if (input.method !== 'hosted') return fail('UNSUPPORTED_METHOD', 'Crowded loads are hosted only');
    const owner = parsePerDiemRef('o', (input as { customerId?: unknown }).customerId);
    if (!owner) return fail('VALIDATION_FAILED', 'customerId must name a per-diem owner');
    // A create in flight shares its instance with a concurrent one, so one key makes one load in this process (`CrowdedFunding` joins them).
    const slot = this.creating.get(owner.chapterId) ?? { f: this.instance(owner.chapterId), n: 0 };
    this.creating.set(owner.chapterId, slot);
    slot.n++;
    try {
      // A key `CrowdedFunding` would refuse is not claimed: it answers the refusal itself.
      if (typeof idempotencyKey === 'string' && idempotencyKey.length >= 1 && idempotencyKey.length <= 128) {
        const k = `hosted:key:${idempotencyKey}`;
        if (!(await this.ledger.putIfAbsent!(k, { body: owner.chapterId, result: owner.chapterId })) && (await this.ledger.get(k))?.result !== owner.chapterId) {
          return fail('VALIDATION_FAILED', 'The idempotency key was used with different input');
        }
      }
      const load = await slot.f.createLoad({ ...input, customerId: `c:${owner.id}` }, idempotencyKey);
      this.remember(owner.chapterId, slot.f);
      return load;
    } finally {
      if (--slot.n === 0 && this.creating.get(owner.chapterId) === slot) this.creating.delete(owner.chapterId);
    }
  }

  async getLoad(loadId: string): Promise<CrowdedLoad> {
    const chapterId = this.chapterOf(loadId);
    const f = this.instance(chapterId);
    const load = await f.getLoad(loadId);
    this.remember(chapterId, f);
    return load;
  }

  async refund(input: Parameters<FundingPort['refund']>[0], idempotencyKey: string): ReturnType<FundingPort['refund']> {
    return this.instance(this.chapterOf((input as { loadId?: unknown }).loadId)).refund(input, idempotencyKey);
  }

  getRefund: FundingPort['getRefund'] = () => Promise.reject(new FundingError('UNSUPPORTED_METHOD', 'Refunds of Crowded loads are not built yet'));

  parseWebhook: FundingPort['parseWebhook'] = () => Promise.reject(new FundingError('BAD_SIGNATURE', 'Crowded deliveries go to /webhooks/crowded'));
}
