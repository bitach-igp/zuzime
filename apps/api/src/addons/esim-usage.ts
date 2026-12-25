// What an assistant reads of a member's eSIMs (T-1870, REQ-AGT-007, REQ-ESIM-003): the member's own fulfilled
// orders, newest first, as the usage job last wrote them. The named keys are the only ones selected: the rest of
// `fulfilment` (install link, activation code) stays in the database. A stored value of the wrong type is left
// out, and a date is re-written from its instant, so no other text travels with it.
import type { SqlClient } from '../db.ts';

export interface EsimUsageRow {
  iccid: string;
  usedMb?: number;
  totalMb?: number;
  expiresAt?: string;
  polledAt?: string;
}

const MOST = 20;

/** The part of a data plan that is left, in whole percent: never below 0, and 0 for a plan of no data. */
export const leftPct = (usedMb: number, totalMb: number): number => (totalMb > 0 ? Math.max(0, Math.floor(((totalMb - usedMb) / totalMb) * 100)) : 0);

const megabytes = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const instant = (v: unknown): string | undefined => {
  const t = typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

export async function esimUsageFor(db: SqlClient, partyId: string): Promise<EsimUsageRow[]> {
  const r = await db.query<{ iccid: string; used_mb: unknown; total_mb: unknown; expires_at: unknown; polled_at: unknown }>(
    `select fulfilment->>'iccid' as iccid, fulfilment->'usedMb' as used_mb, fulfilment->'totalMb' as total_mb, fulfilment->'expiresAt' as expires_at, fulfilment->'polledAt' as polled_at
     from addons.addon_order
     where member_party_id = $1 and kind = 'esim' and state = 'fulfilled' and jsonb_typeof(fulfilment->'iccid') = 'string'
     order by created_at desc, id desc limit $2`,
    [partyId, MOST],
  );
  return r.rows.map((o) => {
    const usedMb = megabytes(o.used_mb);
    const totalMb = megabytes(o.total_mb);
    const expiresAt = instant(o.expires_at);
    const polledAt = instant(o.polled_at);
    return { iccid: o.iccid, ...(usedMb === undefined ? {} : { usedMb }), ...(totalMb === undefined ? {} : { totalMb }), ...(expiresAt ? { expiresAt } : {}), ...(polledAt ? { polledAt } : {}) };
  });
}
