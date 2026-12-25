// AiraloEsimAdapter: EsimPort on the Airalo Partner API v2 (T-0710, REQ-ESIM-001).
//   GET  /v2/packages?filter[type]=local&filter[country]=IL   -> EsimPackage[] (cost: USD minor units)
//   POST /v2/orders   (package_id, quantity=1, type=sim)      -> EsimOrder (LPA + iOS 17.4 universal link)
//   GET  /v2/sims/{iccid}/usage                                -> EsimUsage (MB)
//   POST /v2/orders/topups (package_id, iccid)                -> then usage
// Airalo has no idempotency header, so mutating calls are guarded by a local IdempotencyStore keyed
// by the workflow's key (also sent as the order `description` for reconciliation). No retries here.
// An order key whose request may have reached Airalo is not sent again (in memory; see EsimPort.order); a top-up key likewise (T-2173).
import type { Currency } from '@zuz/domain';
import { type Clock, EsimError, type EsimOrder, type EsimOutcome, type EsimPackage, type EsimPort, type EsimUsage, IdempotencyStore } from '@zuz/ports';
import { isRecord, str } from '../json.ts';
import { AiraloApiError, AiraloClient, AiraloTransportError, num, wasNotSent } from './client.ts';
import { decimalToMinor } from './money.ts';

export interface AiraloEsimOptions {
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Airalo bills partners in USD; override only if the contract says otherwise. */
  currency?: Currency;
}

const MB_PER_GB = 1024;

/** Statuses that, answering the order or top-up request, say Airalo bought nothing. Any other is unknown. */
const REFUSED_ORDER_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 422, 429]);

/** Whether a purchase request's failure says Airalo bought nothing: it was never sent, or it was refused. */
const boughtNothing = (e: unknown): boolean => wasNotSent(e) || (e instanceof AiraloApiError && REFUSED_ORDER_STATUSES.has(e.status));

/** iOS 17.4+ one-tap install (REQ-ESIM-001); Android reads the QR derived from the same LPA string. */
export const appleInstallUrl = (lpa: string): string => `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(lpa)}`;

export class AiraloEsimAdapter implements EsimPort {
  private readonly client: AiraloClient;
  private readonly currency: Currency;
  private readonly orders = new IdempotencyStore<EsimOrder>();
  private readonly topUps = new IdempotencyStore<EsimUsage>();
  /** Order calls in flight, so that concurrent calls with one key share one request and one answer. */
  private readonly ordering = new Map<string, Promise<EsimOrder>>();
  /** Keys whose order request may have reached Airalo. Only that request's own refusal removes one. */
  private readonly sent = new Set<string>();
  /** The same two for top-ups, whose keys are their own. */
  private readonly toppingUp = new Map<string, Promise<EsimUsage>>();
  private readonly sentTopUps = new Set<string>();

  constructor(opts: AiraloEsimOptions) {
    this.client = new AiraloClient({ clientId: opts.clientId, clientSecret: opts.clientSecret, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.clock ? { clock: opts.clock } : {}) });
    this.currency = opts.currency ?? 'USD';
  }

  async listPackages(country: string): Promise<EsimPackage[]> {
    const body = await this.call(() => this.client.get('/v2/packages', { 'filter[type]': 'local', 'filter[country]': country, limit: '100' }));
    const out: EsimPackage[] = [];
    for (const entry of listOf(body['data'])) {
      const countryCode = str(entry['country_code']) ?? country;
      if (countryCode.toUpperCase() !== country.toUpperCase()) continue;
      for (const operator of listOf(entry['operators'])) {
        for (const pkg of listOf(operator['packages'])) {
          const mapped = this.mapPackage(pkg, countryCode.toUpperCase());
          if (mapped) out.push(mapped);
        }
      }
    }
    return out;
  }

  async order(sku: string, idempotencyKey: string): Promise<EsimOrder> {
    const running = this.ordering.get(idempotencyKey);
    if (running) return running;
    const attempt = this.orders.run(idempotencyKey, () => this.placeOrder(sku, idempotencyKey)).finally(() => this.ordering.delete(idempotencyKey));
    this.ordering.set(idempotencyKey, attempt);
    return attempt;
  }

  private async placeOrder(sku: string, idempotencyKey: string): Promise<EsimOrder> {
    if (this.sent.has(idempotencyKey)) throw new EsimError('PROVIDER_UNAVAILABLE', 'An earlier Airalo order for this key has no known outcome', 'unknown');
    this.sent.add(idempotencyKey);
    let body;
    try {
      body = await this.call(() => this.client.post('/v2/orders', { package_id: sku, quantity: '1', type: 'sim', description: idempotencyKey }, { redirect: 'manual' }), {
        unknownSku: sku,
        purchase: true,
      });
    } catch (e) {
      if (e instanceof EsimError && e.outcome === 'refused') this.sent.delete(idempotencyKey);
      throw e;
    }
    const data = isRecord(body['data']) ? body['data'] : undefined;
    const sim = data ? listOf(data['sims'])[0] : undefined;
    const orderId = data ? idString(data['id']) : undefined;
    const iccid = sim ? str(sim['iccid']) : undefined;
    if (!data || !orderId || !sim || !iccid) throw unexpected('order without id/sims/iccid');
    const lpa = lpaOf(sim);
    return { orderId, sku: str(data['package_id']) ?? sku, iccid, lpa, installUrl: appleInstallUrl(lpa) };
  }

  async topUp(iccid: string, sku: string, idempotencyKey: string): Promise<EsimUsage> {
    const running = this.toppingUp.get(idempotencyKey);
    if (running) return running;
    const attempt = this.topUps.run(idempotencyKey, () => this.placeTopUp(iccid, sku, idempotencyKey)).finally(() => this.toppingUp.delete(idempotencyKey));
    this.toppingUp.set(idempotencyKey, attempt);
    return attempt;
  }

  private async placeTopUp(iccid: string, sku: string, idempotencyKey: string): Promise<EsimUsage> {
    if (this.sentTopUps.has(idempotencyKey)) throw new EsimError('PROVIDER_UNAVAILABLE', 'An earlier Airalo top-up for this key has no known outcome', 'unknown');
    this.sentTopUps.add(idempotencyKey);
    await this.call(
      () =>
        this.client.post('/v2/orders/topups', { package_id: sku, iccid, description: idempotencyKey }, { redirect: 'manual' }).catch((e: unknown) => {
          if (boughtNothing(e)) this.sentTopUps.delete(idempotencyKey);
          throw e;
        }),
      { unknownSku: sku, unknownIccid: iccid },
    );
    return this.getUsage(iccid);
  }

  async getUsage(iccid: string): Promise<EsimUsage> {
    const body = await this.call(() => this.client.get(`/v2/sims/${encodeURIComponent(iccid)}/usage`), { unknownIccid: iccid });
    const data = isRecord(body['data']) ? body['data'] : undefined;
    const total = data ? num(data['total']) : undefined;
    const remaining = data ? num(data['remaining']) : undefined;
    const expiresAt = data ? toIso(data['expired_at']) : undefined;
    if (total === undefined || remaining === undefined || !expiresAt) throw unexpected('usage without total/remaining/expired_at');
    return { iccid, usedMb: Math.max(0, total - remaining), totalMb: total, expiresAt };
  }

  private mapPackage(pkg: Record<string, unknown>, country: string): EsimPackage | undefined {
    const sku = str(pkg['id']);
    const amountMb = num(pkg['amount']);
    const days = num(pkg['day']);
    if (!sku || pkg['is_unlimited'] === true || amountMb === undefined || amountMb <= 0 || days === undefined || days <= 0) return undefined;
    let cost;
    try {
      cost = decimalToMinor(pkg['price'], this.currency);
    } catch {
      throw unexpected(`package ${sku} price`);
    }
    return { sku, country, dataGb: amountMb / MB_PER_GB, days, cost };
  }

  /** Runs one vendor call and maps vendor failures to EsimError. Never retries. Only a purchase is ever `refused`. */
  private async call(fn: () => Promise<Record<string, unknown>>, map: { unknownSku?: string; unknownIccid?: string; purchase?: boolean } = {}): Promise<Record<string, unknown>> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof EsimError) throw e;
      const refused = map.purchase === true && boughtNothing(e);
      const outcome: EsimOutcome = refused ? 'refused' : 'unknown';
      if (e instanceof AiraloTransportError) throw new EsimError('PROVIDER_UNAVAILABLE', e.message, outcome);
      if (e instanceof AiraloApiError) {
        if (e.isOutage) throw new EsimError('PROVIDER_UNAVAILABLE', `Airalo ${e.status}`, outcome);
        if (map.unknownSku && e.hasFieldError('package_id')) throw new EsimError('UNKNOWN_SKU', `Unknown SKU ${map.unknownSku}`, outcome);
        if (map.unknownIccid && (e.status === 404 || e.hasFieldError('iccid'))) throw new EsimError('UNKNOWN_ICCID', `Unknown ICCID ${map.unknownIccid}`, outcome);
        if (map.unknownSku && e.status === 404) throw new EsimError('UNKNOWN_SKU', `Unknown SKU ${map.unknownSku}`, outcome);
        // Any other status (401, 403, an unanticipated 422): fail the call rather than guess (constitution art. 6).
        throw new EsimError('PROVIDER_UNAVAILABLE', `Airalo refused the request (${e.status})`, outcome);
      }
      throw new EsimError('PROVIDER_UNAVAILABLE', 'Unexpected failure talking to Airalo', outcome);
    }
  }
}

const unexpected = (what: string): EsimError => new EsimError('PROVIDER_UNAVAILABLE', `Unexpected Airalo response: ${what}`);
const listOf = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const idString = (v: unknown): string | undefined => (typeof v === 'number' && Number.isInteger(v) ? String(v) : str(v));

/** The LPA activation string: Airalo's `qrcode` holds it; otherwise it is `LPA:1$<smdp>$<matching_id>`. */
function lpaOf(sim: Record<string, unknown>): string {
  const qr = str(sim['qrcode']);
  if (qr && qr.startsWith('LPA:1$')) return qr;
  const smdp = str(sim['lpa']);
  const matchingId = str(sim['matching_id']);
  if (smdp && matchingId) return `LPA:1$${smdp}$${matchingId}`;
  throw unexpected('sim without an LPA activation code');
}

/** Airalo timestamps are "YYYY-MM-DD HH:mm:ss" in UTC; ISO strings pass through. */
function toIso(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const normalised = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const t = Date.parse(normalised);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}
