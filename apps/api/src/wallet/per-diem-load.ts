// A hosted load on the per-diem rail (T-2087, REQ-WAL-016, REQ-WAL-003): collected, held for the bank's hold days, topped up with `topUpPerDiem`
// (T-2086), then settled. `LoadService` hands `settle`, `hold`, `release` and `fail` of such a load to this file as their first step, so the request's
// replay, the webhook, the sweep and the release job all come through here. No step posts a journal: the bank holds the money throughout.
//
//   submitted --collected--> pending_hold --the date passed and a fresh read says `succeeded`--> pending --the top-up settled--> settled
//
// THE RAIL is chosen once, by `choose`, while the load is `created`, under the lock of its row: a load that was submitted on the purse rail never
// changes rail, and one with the marker keeps it whatever the flags say later.
//
// A PAYMENT THAT COMES BACK fails the load only under its row lock and only while `mayHaveToppedUp` is false. The send turn takes the same lock and
// needs the load `pending`, so one of the two comes first: either the load is failed and nothing is sent, or the failure sees the attempt. Then
// `stopTopUp` stores that the payment came back (T-2270), and from there no bank call for the top-up starts, whatever a later read says:
//   - no payment was asked for: the attempt is ended and the load fails, with no case;
//   - the bank has the payment: a person gets one case and it is read to its end. Sent, the load settles; refused, the load fails;
//   - one was or may have been asked for, with no answer stored: a person gets that one case, and the load stays `pending` with its attempt.
import { DomainError, money, type Money } from '@zuz/domain';
import { FundingError, type Load as VendorLoad } from '@zuz/ports';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import type { Transfer } from '../transfers/service.ts';
import type { TransferEvent, TransferState } from '../transfers/state-machine.ts';
import { ENDED_UNPAID, livePaymentIds, openLateCase, openReturnedCase } from './load-cases.ts';
import { WALLET_FLAG, type LoadInput } from './load-workflow.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import { attemptsOf, ENROLMENT_MARKER, finishTopUp, isPerDiemRail, mayHaveToppedUp, openTopUpCase, PER_DIEM_LOADS_FLAG, PER_DIEM_RAIL, RAIL_MARKER, RETURNED_MARKER, stopTopUp, topUpPerDiem, type PerDiemTopUpDeps } from './per-diem-topup.ts';

/** How long a paid load may wait for the provider to report its fee before a person is asked. */
export const FEE_CASE_AFTER_MS = 24 * 3_600_000;
/** The sweep takes a `pending` rail load, and asks the provider about it, at most this often. */
export const RAIL_RECHECK_MS = 10 * 60_000;
/** A failure that keeps meeting new attempts is left to the next read of the load after this many turns. */
const MAX_TURNS = 5;

/** The per-diem binding of the top-up. */
export type PerDiemRailBinding = Pick<PerDiemTopUpDeps, 'port' | 'provider' | 'homeOf'>;

/** What this rail uses of `LoadService`. */
export interface RailHost {
  vendorLoadOf(transferId: string): Promise<string | undefined>;
  /** One counted `getLoad`. */
  readVendor(loadId: string): Promise<VendorLoad>;
  recordAsked(transferId: string, now: Date): Promise<void>;
  holdUnknown(transfer: Transfer, loadId: string, now: Date): Promise<void>;
  unknownLoadOpen(transferId: string): Promise<boolean>;
}

/** The row was not in the state a step starts from: another run moved it. */
class Moved extends Error {
  readonly transfer: Transfer;
  constructor(transfer: Transfer) {
    super(`The load is already ${transfer.state}`);
    this.transfer = transfer;
  }
}
/** An attempt of the top-up was paid or may yet be, so the load is not failed. */
class MayBePaid extends Error {}

/** What arrived for a paid load after the provider's fee; undefined while the read does not say, or says a fee that leaves nothing. */
export function arrived(vendor: VendorLoad): Money | undefined {
  const { feeMinor, feeCovered } = vendor.metadata ?? {};
  if (feeCovered === 'true') return vendor.amount;
  if (feeCovered !== 'false' || feeMinor === undefined || !/^\d+$/.test(feeMinor)) return undefined;
  const minor = vendor.amount.minor - BigInt(feeMinor);
  return minor > 0n ? money(minor, vendor.amount.currency) : undefined;
}

export class PerDiemLoads {
  private readonly d: PerDiemTopUpDeps;
  private readonly host: RailHost;
  /** With no binding a load is never put on this rail, and one that is on it sends no new top-up. */
  private readonly bound: boolean;
  constructor(d: Pick<PerDiemTopUpDeps, 'db' | 'flags' | 'transfers'>, binding: PerDiemRailBinding | undefined, host: RailHost) {
    this.d = { ...d, ...(binding ?? { port: undefined, provider: 'none', homeOf: async () => undefined }) };
    this.host = host;
    this.bound = binding !== undefined;
  }

  // ---- the choice ----

  /** True when a load begun now from this input goes on the per-diem rail. */
  async wanted(input: LoadInput): Promise<boolean> {
    if (!this.bound || input.method !== 'hosted' || !input.hostedEnrolment) return false;
    for (const flag of [PER_DIEM_LOADS_FLAG, PER_DIEM_FLAG, WALLET_FLAG]) if (!(await this.d.flags.isOn(flag))) return false;
    return true;
  }

  /** Refused before a transfer exists: the rail takes US dollars into a US-dollar account and converts nothing. */
  assertTakes(input: LoadInput): void {
    if (input.amount.currency !== 'USD' || (input.purse ?? 'USD') !== 'USD' || input.quoteId !== undefined) throw new DomainError('VALIDATION_FAILED', 'A load into a per-diem account is in US dollars, with no conversion');
  }

  /** Marks a load that has not begun, before its enrolment is pinned: a run that stops in between is admitted again and keeps this rail. */
  async choose(t: Transfer): Promise<void> {
    if (t.amount.currency !== 'USD' || t.conversion) return;
    await this.d.db.transaction(async (tx) => {
      const state = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [t.id])).rows[0]?.state;
      if (state === 'created' && (await getMarker(tx, ENROLMENT_MARKER, t.id)) === undefined) await putMarker(tx, { kind: RAIL_MARKER, subjectId: t.id, value: PER_DIEM_RAIL });
    });
  }

  async owns(t: Transfer): Promise<boolean> {
    return t.kind === 'load' && (await isPerDiemRail(this.d.db, t.id));
  }

  // ---- the steps ----

  /** `vendor` is a read made for this call. A submitted load was just paid; a `pending` one waits for its top-up. */
  async settle(t: Transfer, vendor: VendorLoad, now: Date): Promise<Transfer> {
    if (t.state === 'pending') return this.goOn(t, vendor, now);
    const held = t.state === 'submitted' ? await this.collect(t, now, vendor, now) : t;
    try {
      return await this.release(held, now);
    } catch (e) {
      // Collected, and the provider does not answer the second read: the hold is due, so the release job asks again.
      if (e instanceof FundingError) return held;
      throw e;
    }
  }

  hold(t: Transfer, holdUntil: string, now: Date): Promise<Transfer> {
    return this.collect(t, new Date(holdUntil), { status: 'on_hold' }, now);
  }

  /** On or after the hold date: the provider is read again, and only `succeeded` goes on. */
  async release(t: Transfer, now: Date): Promise<Transfer> {
    const load = await this.current(t);
    if (load.state !== 'pending_hold' && load.state !== 'pending') return load;
    if (load.state === 'pending_hold' && load.holdReleasesAt && now.getTime() < Date.parse(load.holdReleasesAt)) return load;
    const loadId = await this.host.vendorLoadOf(load.id);
    if (!loadId || (await this.host.unknownLoadOpen(load.id))) return load;
    let vendor: VendorLoad;
    try {
      vendor = await this.host.readVendor(loadId);
    } catch (e) {
      if (!(e instanceof FundingError && e.code === 'UNKNOWN_LOAD')) throw e;
      await this.host.holdUnknown(load, loadId, now);
      return load;
    }
    // Not for a `failed` answer, as in `LoadService.release`: a failure that then throws is asked about again at once.
    if (load.state === 'pending_hold' && vendor.status !== 'failed') await this.host.recordAsked(load.id, now);
    return this.goOn(load, vendor, now);
  }

  async fail(t: Transfer, code: string, now: Date): Promise<Transfer> {
    for (let i = 0; i < MAX_TURNS; i++) {
      try {
        return await this.d.transfers.apply(t.id, 'fail', now, {
          failureCode: code,
          reason: t.state === 'submitted' ? 'vendor' : 'returned during hold',
          guard: async (tx, row) => {
            if (row.state !== 'submitted' && row.state !== 'pending_hold' && row.state !== 'pending') throw new Moved(row);
            if (await mayHaveToppedUp(tx, row.id)) throw new MayBePaid();
          },
        });
      } catch (e) {
        if (e instanceof Moved) {
          if (e.transfer.state === 'settled') await this.returned(t, code, 'after_release', now);
          return e.transfer;
        }
        if (!(e instanceof MayBePaid)) throw e;
      }
      // Nothing was asked of the bank and nothing will be: the load fails above.
      if (await stopTopUp(this.d, t, code, now)) continue;
      await this.returned(t, code, 'after_topup', now);
      const end = await finishTopUp(this.d, t, now);
      if (end) return end.status === 'settled' ? this.finished(t, now) : this.current(t);
      // The bank refused the attempt: nothing was paid, and the load fails above.
    }
    return this.current(t);
  }

  /** From a fresh read of a load that is held past its date, or `pending`. */
  private async goOn(t: Transfer, vendor: VendorLoad, now: Date): Promise<Transfer> {
    // A payment once known to have come back stays so: a run that stopped after storing it is finished here, whatever this read says.
    const back = await getMarker(this.d.db, RETURNED_MARKER, t.id);
    if (back !== undefined || vendor.status === 'failed') return this.fail(t, back ?? vendor.failureCode ?? 'VENDOR_FAILED', now);
    if (vendor.amount.minor !== t.amount.minor || vendor.amount.currency !== t.amount.currency) throw new DomainError('VALIDATION_FAILED', 'The vendor load differs from the transfer');
    const paid = vendor.status === 'succeeded';
    if (t.state === 'pending_hold' && !paid) return t;
    const load = t.state === 'pending_hold' ? await this.move(t, 'release_hold', 'pending_hold', now, { reason: 'hold days passed' }) : t;
    if (load.state !== 'pending') return load;

    const net = paid ? arrived(vendor) : undefined;
    try {
      // With no amount to send, an attempt that has begun is still finished, and none starts.
      const out = net ? await topUpPerDiem(this.d, { load, net }, now) : await finishTopUp(this.d, load, now);
      if (out?.status === 'settled') return await this.finished(load, now);
      if (!out && paid && now.getTime() - Date.parse(load.updatedAt) >= FEE_CASE_AFTER_MS) await this.feeCase(load, now);
    } catch (e) {
      // The send turn refuses a load another run has ended meanwhile.
      const row = await this.current(load);
      if (e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT' && row.state !== 'pending') return row;
      throw e;
    }
    return this.current(load);
  }

  /** The payer's money is at the provider: held until `until`. A load that ended unpaid before its payment came keeps its state and opens its case. */
  private async collect(t: Transfer, until: Date, says: Pick<VendorLoad, 'status'> | VendorLoad, now: Date): Promise<Transfer> {
    const after = await this.move(t, 'hold', 'submitted', now, { holdReleasesAt: until, reason: 'bank hold' });
    if (after.state === 'failed' && ENDED_UNPAID.has(after.failureCode)) await openLateCase(this.d.db, after, await this.host.vendorLoadOf(t.id), says.status, 'loadId' in says ? livePaymentIds(says) : [], now);
    return after;
  }

  private finished(t: Transfer, now: Date): Promise<Transfer> {
    return this.move(t, 'settle', 'pending', now, { reason: 'topped up' });
  }

  /** One event from one state, or the row as another run left it. */
  private async move(t: Transfer, event: TransferEvent, from: TransferState, now: Date, extra: { holdReleasesAt?: Date; reason: string }): Promise<Transfer> {
    try {
      return await this.d.transfers.apply(t.id, event, now, { ...extra, guard: async (_tx, row) => { if (row.state !== from) throw new Moved(row); } });
    } catch (e) {
      if (e instanceof Moved) return e.transfer;
      throw e;
    }
  }

  private async returned(t: Transfer, code: string, stage: 'after_release' | 'after_topup', now: Date): Promise<void> {
    await openReturnedCase(this.d.db, t, (await this.host.vendorLoadOf(t.id)) ?? '', code, stage, now);
  }

  private async feeCase(t: Transfer, now: Date): Promise<void> {
    const attempt = (await attemptsOf(this.d.db, t.id)).length + 1;
    await this.d.db.transaction((tx) => openTopUpCase(tx, { loadId: t.id, attempt, amount: t.amount, why: 'fee_not_reported' }, now));
  }

  private async current(t: Transfer): Promise<Transfer> {
    return (await this.d.transfers.get(t.id)) ?? t;
  }
}

