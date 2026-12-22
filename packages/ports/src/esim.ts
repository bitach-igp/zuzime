// EsimPort (Tab 1 capability ports; REQ-ESIM-001..003). Vendor adapters (Airalo, Holafly)
// implement this interface in packages/adapters and must pass esimContract().

import type { Money } from '@zuz/domain';

export interface EsimPackage {
  sku: string;
  country: string;
  dataGb: number;
  days: number;
  cost: Money;
}

export interface EsimOrder {
  orderId: string;
  sku: string;
  iccid: string;
  /** iOS 17.4+ universal link or Android link; QR is derived from the LPA string. */
  installUrl: string;
  lpa: string;
}

export interface EsimUsage {
  iccid: string;
  usedMb: number;
  totalMb: number;
  expiresAt: string;
}

export interface EsimPort {
  listPackages(country: string): Promise<EsimPackage[]>;
  /**
   * Idempotent by key: the same key returns the same order, and concurrent calls with one key make one purchase.
   * An adapter that cannot look an order up sends nothing for a repeat of a key whose order may have reached the
   * vendor, and answers `unknown`. It holds that in memory: a restart forgets it, and the caller's own record
   * covers that (T-1832).
   */
  order(sku: string, idempotencyKey: string): Promise<EsimOrder>;
  topUp(iccid: string, sku: string, idempotencyKey: string): Promise<EsimUsage>;
  getUsage(iccid: string): Promise<EsimUsage>;
}

/** `refused`: the vendor bought nothing. `unknown`: it may have. */
export type EsimOutcome = 'refused' | 'unknown';

export class EsimError extends Error {
  readonly code: 'UNKNOWN_SKU' | 'UNKNOWN_ICCID' | 'PROVIDER_UNAVAILABLE';
  /** An error that does not say is never read as a refusal. */
  readonly outcome: EsimOutcome;
  constructor(code: 'UNKNOWN_SKU' | 'UNKNOWN_ICCID' | 'PROVIDER_UNAVAILABLE', msg: string, outcome: EsimOutcome = 'unknown') {
    super(msg);
    this.code = code;
    this.outcome = outcome;
    this.name = 'EsimError';
  }
}
