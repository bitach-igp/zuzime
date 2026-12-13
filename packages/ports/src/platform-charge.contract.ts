// PlatformChargePort contract (T-1526). Vendor-neutral: run against the simulator here and, later, the Crowded adapter on its sandbox.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import type { Money } from '@zuz/domain';
import { PlatformChargeError, platformChargeKey, type PlatformChargeInput, type PlatformChargePort } from './platform-charge.ts';

export type PlatformChargeAccountStatus = 'open' | 'frozen' | 'closed';

export interface PlatformChargeContractOptions {
  /** The retention window of the implementation's key ledger, in ms (48 h at Crowded). */
  keyRetentionMs: number;
  /** A ref that always answers PROVIDER_UNAVAILABLE. */
  outageRef: string;
  /** A ref that no account has. */
  unknownRef: string;
  controls: {
    /** Makes an account (a fresh ref per call) with a balance and a status; returns its ref. */
    seed: (port: PlatformChargePort, balance: Money, status?: PlatformChargeAccountStatus) => string | Promise<string>;
    /** Puts money on an existing account. */
    fund: (port: PlatformChargePort, ref: string, amount: Money) => void | Promise<void>;
    balance: (port: PlatformChargePort, ref: string) => Money | Promise<Money>;
    /** Moves the implementation's clock forward. Leave out where it cannot be advanced (a sandbox): P13 is then skipped. */
    advance?: (port: PlatformChargePort, ms: number) => void | Promise<void>;
  };
}

const usd = (minor: bigint): Money => money(minor, 'USD');
const attempt = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
let n = 0;
// A per-run nonce: a sandbox keeps keys for about 48 h, so a second run must not reuse a key with new account refs (IDEMPOTENCY_CONFLICT).
/** A fresh strict v4 key per call. */
const RUN = randomUUID();
const freshKey = (): string => platformChargeKey(`contract:${RUN}:${++n}`);

export function platformChargeContract(name: string, make: () => PlatformChargePort, opts: PlatformChargeContractOptions): void {
  describe(`PlatformChargePort contract: ${name}`, () => {
    const c = opts.controls;
    const input = (ref: string, over: Partial<PlatformChargeInput> = {}): PlatformChargeInput => ({
      sourceAccountRef: ref,
      amount: usd(2500n),
      description: 'Monthly platform fee',
      idempotencyKey: freshKey(),
      ...over,
    });
    const code = async (p: Promise<unknown>) => {
      const e = await attempt(p);
      expect(e).toBeInstanceOf(PlatformChargeError);
      return (e as PlatformChargeError).code;
    };

    it('P1: a charge on a funded open account is pending or sent, echoes the amount and has a chargeRef', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      const r = await p.collectPlatformCharge(input(ref));
      expect(['pending', 'sent']).toContain(r.status);
      expect(r.amount).toEqual(usd(2500n));
      expect(r.chargeRef.length).toBeGreaterThan(0);
    });

    it('P2: the same key and input inside the window is the same charge and one debit', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      const i = input(ref);
      const a = await p.collectPlatformCharge(i);
      const after = await c.balance(p, ref);
      const b = await p.collectPlatformCharge({ ...i });
      expect(b.chargeRef).toBe(a.chargeRef);
      expect(await c.balance(p, ref)).toEqual(after);
    });

    it('P3: the same key with another amount, account or description is IDEMPOTENCY_CONFLICT', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      const other = await c.seed(p, usd(10_000n));
      const i = input(ref);
      await p.collectPlatformCharge(i);
      expect(await code(p.collectPlatformCharge({ ...i, amount: usd(2501n) }))).toBe('IDEMPOTENCY_CONFLICT');
      expect(await code(p.collectPlatformCharge({ ...i, sourceAccountRef: other }))).toBe('IDEMPOTENCY_CONFLICT');
      expect(await code(p.collectPlatformCharge({ ...i, description: 'Another text' }))).toBe('IDEMPOTENCY_CONFLICT');
      expect(await c.balance(p, other)).toEqual(usd(10_000n));
    });

    it('P4: a zero or negative amount is VALIDATION_FAILED and debits nothing', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      expect(await code(p.collectPlatformCharge(input(ref, { amount: usd(0n) })))).toBe('VALIDATION_FAILED');
      expect(await code(p.collectPlatformCharge(input(ref, { amount: usd(-1n) })))).toBe('VALIDATION_FAILED');
      expect(await c.balance(p, ref)).toEqual(usd(10_000n));
    });

    it('P5: a non-USD amount is VALIDATION_FAILED', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      expect(await code(p.collectPlatformCharge(input(ref, { amount: money(2500n, 'ILS') })))).toBe('VALIDATION_FAILED');
      expect(await c.balance(p, ref)).toEqual(usd(10_000n));
    });

    it('P6: a key that is not a strict UUID v4, and a bad description, are VALIDATION_FAILED and debit nothing', async () => {
      const p = make();
      const ref = await c.seed(p, usd(10_000n));
      const v4 = freshKey();
      const bad = [
        'monthly-fee:enr-1:2026-12',
        '',
        v4.replace(/^(.{14})4/, '$15'), // a v5 shape
        v4.replace(/^(.{14})4/, '$11'), // a v1 shape
        v4.replace(/^(.{19})[89ab]/, '$10'), // a v4 with a non-RFC variant
        v4.toUpperCase().replace('-', ''), // no dashes
      ];
      for (const idempotencyKey of bad) expect(await code(p.collectPlatformCharge(input(ref, { idempotencyKey })))).toBe('VALIDATION_FAILED');
      expect(await code(p.collectPlatformCharge(input(ref, { description: '' })))).toBe('VALIDATION_FAILED');
      expect(await code(p.collectPlatformCharge(input(ref, { description: 'x'.repeat(101) })))).toBe('VALIDATION_FAILED');
      expect(await code(p.collectPlatformCharge(input(ref, { description: 'fee\u202Etxt' })))).toBe('VALIDATION_FAILED');
      expect(await c.balance(p, ref)).toEqual(usd(10_000n));
      // 100 characters is the longest accepted.
      expect(['pending', 'sent']).toContain((await p.collectPlatformCharge(input(ref, { description: 'x'.repeat(100) }))).status);
    });

    it('P7: insufficient balance is a returned rejection, replays the same, and a new key after funding is a new charge', async () => {
      const p = make();
      const ref = await c.seed(p, usd(100n));
      const i = input(ref);
      const a = await p.collectPlatformCharge(i);
      expect(a).toMatchObject({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS', amount: usd(2500n) });
      expect(await c.balance(p, ref)).toEqual(usd(100n));
      await c.fund(p, ref, usd(10_000n));
      const again = await p.collectPlatformCharge({ ...i });
      expect(again).toMatchObject({ chargeRef: a.chargeRef, status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
      const fresh = await p.collectPlatformCharge(input(ref));
      expect(['pending', 'sent']).toContain(fresh.status);
      expect(fresh.chargeRef).not.toBe(a.chargeRef);
    });

    it('P8: a frozen and a closed account are returned rejections', async () => {
      const p = make();
      const frozen = await c.seed(p, usd(10_000n), 'frozen');
      const closed = await c.seed(p, usd(10_000n), 'closed');
      expect(await p.collectPlatformCharge(input(frozen))).toMatchObject({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
      expect(await p.collectPlatformCharge(input(closed))).toMatchObject({ status: 'rejected', reason: 'ACCOUNT_CLOSED' });
      expect(await c.balance(p, frozen)).toEqual(usd(10_000n));
      expect(await c.balance(p, closed)).toEqual(usd(10_000n));
    });

    it('P9: an unknown ref is UNKNOWN_ACCOUNT and the outage fixture is PROVIDER_UNAVAILABLE', async () => {
      const p = make();
      expect(await code(p.collectPlatformCharge(input(opts.unknownRef)))).toBe('UNKNOWN_ACCOUNT');
      expect(await code(p.collectPlatformCharge(input(opts.outageRef)))).toBe('PROVIDER_UNAVAILABLE');
    });

    const advance = c.advance;
    (advance ? describe : describe.skip)('P13: key retention', () => {
      it('a key just under the window still replays: the same chargeRef and one debit', async () => {
        const p = make();
        const ref = await c.seed(p, usd(10_000n));
        const i = input(ref);
        const first = await p.collectPlatformCharge(i);
        expect(await c.balance(p, ref)).toEqual(usd(7_500n));
        await advance?.(p, opts.keyRetentionMs - 1000);
        expect((await p.collectPlatformCharge({ ...i })).chargeRef).toBe(first.chargeRef);
        expect(await c.balance(p, ref)).toEqual(usd(7_500n));
      });

      it('past the window the same key and input is a new chargeRef', async () => {
        const p = make();
        const ref = await c.seed(p, usd(10_000n));
        const i = input(ref);
        const first = await p.collectPlatformCharge(i);
        await advance?.(p, opts.keyRetentionMs + 1000);
        const second = await p.collectPlatformCharge({ ...i });
        expect(second.chargeRef).not.toBe(first.chargeRef);
        expect(await c.balance(p, ref)).toEqual(usd(5_000n));
      });
    });
  });
}
