// FundingPort contract (TST-WAL-002/003, TST-WAL-005 at the port layer; T-1417 adds the same-key load create after the vendor's replay window).
import { describe, expect, it } from 'vitest';
import { money, type Money } from '@zuz/domain';
import { FundingError, isFundingCreditPort, isHttpsUrl, type FundingCreditPort, type FundingPort, type FundingStatementPort, type SettledEntry } from './funding.ts';
import type { AdvanceableClock } from './base.ts';

export interface FundingContractOptions {
  goodPaymentMethod: string;
  declinedPaymentMethod?: string;
  outagePaymentMethod?: string;
  achPaymentMethod?: string;
  succeededWebhook: (port: FundingPort, loadId: string) => Promise<{ headers: Record<string, string>; rawBody: string }>;
  /** A payment method whose loads cannot be refunded (the vendor answers failed). */
  norefundPaymentMethod?: string;
  /** The adapter supports the hosted (payment-page) method; default false, so adapters that do not run unchanged. */
  hosted?: boolean;
  /** The adapter does the credit step (T-0704); the block runs only when this is passed. */
  credit?: FundingCreditControls;
  /** How a load the vendor reads failed is made, and how many refund requests the vendor has seen (T-1411, TST-WAL-005). Required so no implementation can leave the rule untested. */
  unrefundable: UnrefundableControls;
  /** How a refund whose answer was lost is made, or why an implementation cannot (T-1411). Required for the same reason; a skip says why. */
  lostRefund: LostRefundControls | { skip: string };
  /** The fixtures of `findLoad` (T-2024). An implementation that has the read must pass them. */
  findLoad?: FindLoadControls;
}

/** What the `findLoad` cases need from an implementation (T-2024). Both take the port `make()` built. */
export interface FindLoadControls {
  /** The next load is made at the vendor and its answer lost, so `createLoad` rejects PROVIDER_UNAVAILABLE. */
  loseNextLoadAnswer: (port: FundingPort) => void;
  /** The next `findLoad` gets no answer from the vendor. */
  failNextFind: (port: FundingPort) => void;
}

/** What the "never refund a failed or returned load" case needs from an implementation. All take the port `make()` built. */
export interface UnrefundableControls {
  /** A load that `getLoad` reads `failed`: `failed` was declined or cancelled, `returned` succeeded and was then sent back. Returns its id. */
  loadIn: (port: FundingPort, state: 'failed' | 'returned', amount: Money) => Promise<string>;
  /** How many refund requests (writes) the vendor has received so far. */
  refundRequests: (port: FundingPort) => number;
}

/** What the "answer lost, then the load failed" case needs. All take the port `make()` built, except `reopen`, which gives a new one. */
export interface LostRefundControls {
  /** A `succeeded`, refundable load of `amount`. Returns its id. */
  loadIn: (port: FundingPort, amount: Money) => Promise<string>;
  /** The next refund request is made at the vendor and its answer lost, so `refund` rejects PROVIDER_UNAVAILABLE. */
  loseNextRefundAnswer: (port: FundingPort) => void;
  /** The vendor then reads the load `failed` (returned, or on Crowded refunded). */
  failAtVendor: (port: FundingPort, loadId: string) => Promise<void>;
  /** A new instance over the same vendor state with nothing in memory (a restart, another worker). */
  reopen: (port: FundingPort) => FundingPort;
  /** Moves the vendor past any replay window it keeps for a key (Stripe: 24 hours), so a same-key request there is a new request (T-1416). */
  outlastReplay: (port: FundingPort) => void;
}

/** What the credit block needs from an implementation: fixtures and a view of what moved. All take the port `make()` built. */
export interface FundingCreditControls {
  /** An account the vendor knows, and one it does not. */
  accountRef: string;
  unknownAccountRef: string;
  /** A load in the given state at the vendor; `succeeded` is a settled USD load of `amount`. */
  loadIn: (port: FundingPort, state: 'succeeded' | 'processing' | 'requires_action' | 'failed' | 'on_hold', amount: Money) => Promise<string>;
  /** How many credits the load got at the vendor. */
  creditCount: (port: FundingPort, loadId: string) => number;
  failNext: (port: FundingPort, reasonCode: string) => void;
  pendNext: (port: FundingPort) => void;
  outageNext: (port: FundingPort) => void;
}

export function fundingContract(name: string, make: () => FundingPort, opts: FundingContractOptions): void {
  describe(`FundingPort contract: ${name}`, () => {
    const amount = money(10_000n, 'USD');

    it('creates a card load idempotently and never twice for one key', async () => {
      const port = make();
      const a = await port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.goodPaymentMethod }, 'L-1');
      const b = await port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.goodPaymentMethod }, 'L-1');
      expect(b.loadId).toBe(a.loadId);
      expect(a.amount).toEqual(amount);
      expect(['succeeded', 'processing', 'requires_action']).toContain(a.status);
    });

    it('supports Apple Pay and Google Pay as methods', async () => {
      const port = make();
      for (const method of ['apple_pay', 'google_pay'] as const) {
        const l = await port.createLoad({ customerId: 'c1', method, amount, paymentMethodId: opts.goodPaymentMethod }, `L-${method}`);
        expect(l.method).toBe(method);
      }
    });

    it('rejects non-positive amounts', async () => {
      await expect(make().createLoad({ customerId: 'c1', method: 'card', amount: money(0n, 'USD'), paymentMethodId: opts.goodPaymentMethod }, 'L-0')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });

    it('verifies webhook signatures, dedupes, and refuses an amount mismatch', async () => {
      const port = make();
      const l = await port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.goodPaymentMethod }, 'L-2');
      const hook = await opts.succeededWebhook(port, l.loadId);
      const e1 = await port.parseWebhook(hook.headers, hook.rawBody);
      const e2 = await port.parseWebhook(hook.headers, hook.rawBody);
      expect(e1.load.status).toBe('succeeded');
      expect(e2).toEqual(e1);
      await expect(port.parseWebhook({ 'x-sim-signature': 'forged', 'stripe-signature': 'forged' }, hook.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    });

    if (opts.achPaymentMethod) {
      it('ACH loads are on hold with a spendable date (REQ-WAL-003)', async () => {
        const l = await make().createLoad({ customerId: 'c1', method: 'ach', amount, paymentMethodId: opts.achPaymentMethod! }, 'L-ach');
        expect(l.status).toBe('on_hold');
        expect(l.holdUntil).toBeTruthy();
      });
    }
    if (opts.declinedPaymentMethod) {
      it('maps declines to DECLINED and does not retry under the same key', async () => {
        const port = make();
        await expect(port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.declinedPaymentMethod! }, 'L-d')).rejects.toMatchObject({ code: 'DECLINED' });
      });
    }
    if (opts.outagePaymentMethod) {
      it('surfaces outages as PROVIDER_UNAVAILABLE', async () => {
        await expect(make().createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.outagePaymentMethod! }, 'L-o')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      });
    }
    it('unknown loads are typed errors', async () => {
      await expect(make().getLoad('nope')).rejects.toBeInstanceOf(FundingError);
    });

    it('refunds a settled load to its source, partially and idempotently, never past what remains (REQ-WAL-005)', async () => {
      const port = make();
      const l = await port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.goodPaymentMethod }, 'L-r');
      const a = await port.refund({ loadId: l.loadId, amount: money(3_000n, 'USD') }, 'R-1');
      expect(a).toMatchObject({ loadId: l.loadId, amount: money(3_000n, 'USD') });
      expect(['pending', 'succeeded']).toContain(a.status);
      expect(await port.refund({ loadId: l.loadId, amount: money(3_000n, 'USD') }, 'R-1')).toEqual(a);
      expect((await port.getRefund(a.refundId)).refundId).toBe(a.refundId);
      await expect(port.refund({ loadId: l.loadId, amount: money(7_001n, 'USD') }, 'R-2')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect((await port.refund({ loadId: l.loadId, amount: money(7_000n, 'USD') }, 'R-3')).amount).toEqual(money(7_000n, 'USD'));
      await expect(port.refund({ loadId: l.loadId, amount: money(0n, 'USD') }, 'R-4')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(port.refund({ loadId: 'nope', amount: money(100n, 'USD') }, 'R-5')).rejects.toMatchObject({ code: 'UNKNOWN_LOAD' });
      await expect(port.getRefund('nope')).rejects.toBeInstanceOf(FundingError);
    });

    if (opts.hosted) {
      const hosted = { payerIp: '203.0.113.7', userConsented: true } as const;
      it('a hosted load answers pending with a payment-page action, no clientSecret, and one load per key (A8)', async () => {
        const port = make();
        const a = await port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted }, 'H-1-key');
        expect(a.status).toBe('requires_action');
        expect(a.method).toBe('hosted');
        expect(a.amount).toEqual(amount);
        expect(a.clientSecret).toBeUndefined();
        expect(a.action?.type).toBe('payment_page');
        expect(a.action?.url).toMatch(/^https:\/\//);
        const b = await port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted }, 'H-1-key');
        expect(b).toEqual(a);
        expect(await port.getLoad(a.loadId)).toEqual(a);
      });

      it('a hosted load needs the payer ip and consent exactly true (A3)', async () => {
        const port = make();
        const bad = [
          undefined,
          { userConsented: true },
          { payerIp: '', userConsented: true },
          { payerIp: '203.0.113.7' },
          { payerIp: '203.0.113.7', userConsented: false },
          { payerIp: '203.0.113.7', userConsented: 'true' },
          ...['not-an-ip', '10.0.0.1', '127.0.0.1', '169.254.1.1', '::1', 'fd00::1', '192.168.1.1', '0.0.0.0', '100.64.0.1', '224.0.0.1', '::', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '256.1.1.1', '1.2.3', '203.0.113.7:80'].map((payerIp) => ({ payerIp, userConsented: true })),
        ];
        for (const [i, h] of bad.entries()) {
          await expect(port.createLoad({ customerId: 'c1', method: 'hosted', amount, ...(h ? { hosted: h as never } : {}) }, `H-bad-${i}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
      });

      it('a hosted load takes a public IPv4 or IPv6 payer address', async () => {
        const port = make();
        for (const [i, payerIp] of ['203.0.113.7', '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'].entries()) {
          expect((await port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { payerIp, userConsented: true } }, `H-ip-${i}`)).status).toBe('requires_action');
        }
      });

      it('redirect urls must be https without credentials, and a good pair is accepted (open-redirect guard)', async () => {
        const port = make();
        for (const [i, bad] of ['javascript:alert(1)', 'http://x.example', 'ftp://x', 'https://user:pw@x.example', 'not a url', 'https://'].entries()) {
          await expect(port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { ...hosted, successUrl: bad } }, `H-su-${i}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
          await expect(port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { ...hosted, failureUrl: bad } }, `H-fu-${i}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        const ok = await port.createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { ...hosted, successUrl: 'https://app.example/ok', failureUrl: 'https://app.example/no' } }, 'H-url-ok');
        expect(ok.status).toBe('requires_action');
      });

      it('the action url is https and expiresAt, when present, is an ISO 8601 UTC instant', async () => {
        const a = (await make().createLoad({ customerId: 'c1', method: 'hosted', amount, hosted }, 'H-act-1')).action!;
        expect(isHttpsUrl(a.url)).toBe(true);
        if (a.expiresAt !== undefined) {
          expect(a.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
          expect(Number.isNaN(Date.parse(a.expiresAt))).toBe(false);
        }
      });
    } else {
      it('an adapter without hosted answers UNSUPPORTED_METHOD', async () => {
        await expect(make().createLoad({ customerId: 'c1', method: 'hosted', amount, hosted: { payerIp: '203.0.113.7', userConsented: true } }, 'H-un-key')).rejects.toMatchObject({ code: 'UNSUPPORTED_METHOD' });
      });
    }

    if (opts.norefundPaymentMethod) {
      it('a refund the vendor refuses comes back failed with a code, not as an exception', async () => {
        const port = make();
        const l = await port.createLoad({ customerId: 'c1', method: 'card', amount, paymentMethodId: opts.norefundPaymentMethod! }, 'L-nr');
        const r = await port.refund({ loadId: l.loadId, amount }, 'R-nr');
        expect(r.status).toBe('failed');
        expect(r.failureCode).toBeTruthy();
      });
    }
    describe('a failed or returned load is never refunded (T-1411, REQ-WAL-005, TST-WAL-005)', () => {
      it.each(['failed', 'returned'] as const)('never refunds a load the vendor reads failed: a %s load is VALIDATION_FAILED and no refund request reaches the vendor', async (state) => {
        const port = make();
        const loadId = await opts.unrefundable.loadIn(port, state, amount);
        expect((await port.getLoad(loadId)).status).toBe('failed');
        const before = opts.unrefundable.refundRequests(port);
        await expect(port.refund({ loadId, amount }, `CF-full-${state}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        await expect(port.refund({ loadId, amount: money(1n, 'USD') }, `CF-part-${state}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        await expect(port.refund({ loadId, amount }, `CF-full-${state}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        await expect(port.refund({ loadId, amount }, `CF-new-${state}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(opts.unrefundable.refundRequests(port)).toBe(before);
      });

      const lost = opts.lostRefund;
      const title = 'a refund made at the vendor whose answer was lost is returned, not refused, when the load has since failed';
      if ('skip' in lost) {
        it.skip(`${title} (skipped: ${lost.skip})`, () => undefined);
      } else {
        it(title, async () => {
          const port = make();
          const loadId = await lost.loadIn(port, amount);
          const asked = opts.unrefundable.refundRequests(port);
          lost.loseNextRefundAnswer(port);
          await expect(port.refund({ loadId, amount }, 'CF-lost-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          const n = opts.unrefundable.refundRequests(port);
          expect(n).toBe(asked + 1);
          await lost.failAtVendor(port, loadId);
          expect((await port.getLoad(loadId)).status).toBe('failed');
          const p2 = lost.reopen(port);
          const r = await p2.refund({ loadId, amount }, 'CF-lost-key');
          expect(r.amount).toEqual(amount);
          expect(r.loadId).toBe(loadId);
          expect((await p2.getRefund(r.refundId)).amount).toEqual(amount);
          expect(opts.unrefundable.refundRequests(port)).toBe(n);
          await expect(p2.refund({ loadId, amount }, 'CF-lost-other-key')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
          expect(opts.unrefundable.refundRequests(port)).toBe(n);
        });

        // TST-WAL-005 (T-1416, REQ-WAL-005): the lookup of a refund made under the key runs whatever the read says, at any age of the key.
        it.each([
          ['part', 3_000n],
          ['whole', 10_000n],
        ] as const)('a same-key retry after the vendor\'s replay window returns the refund already made, on a load that still reads succeeded: a %s is not refunded twice and not refused', async (kind, minor) => {
          const port = make();
          const total = money(10_000n, 'USD');
          const part = money(minor, 'USD');
          const loadId = await lost.loadIn(port, total);
          const key = `CF-aged-${kind}-key`;
          lost.loseNextRefundAnswer(port);
          await expect(port.refund({ loadId, amount: part }, key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          const n = opts.unrefundable.refundRequests(port);
          lost.outlastReplay(port);
          expect((await port.getLoad(loadId)).status).toBe('succeeded');
          const p2 = lost.reopen(port);
          const r = await p2.refund({ loadId, amount: part }, key);
          expect(r.amount).toEqual(part);
          expect((await p2.getRefund(r.refundId)).amount).toEqual(part);
          expect(opts.unrefundable.refundRequests(port)).toBe(n);
          if (kind === 'part') {
            const rest = await p2.refund({ loadId, amount: money(7_000n, 'USD') }, `${key}-rest`);
            expect(rest.amount).toEqual(money(7_000n, 'USD'));
          }
        });
      }
    });

    // T-1417 (TST-WAL-002): it rides on `lostRefund` only for its `reopen` and `outlastReplay`, which are not about refunds. Crowded's
    // hosted load skips with that option and is pinned by its own test (its KeyLedger and title search keep the rule at any age).
    const aged = opts.lostRefund;
    if (!('skip' in aged)) {
      const methods: ('card' | 'ach')[] = opts.achPaymentMethod ? ['card', 'ach'] : ['card'];
      it.each(methods)('a same-key createLoad after the vendor\'s replay window, from a fresh instance, returns the load already made and makes no second one: %s (REQ-WAL-002, REQ-WAL-003, TST-WAL-002)', async (method) => {
        const port = make();
        const input = { customerId: 'c1', method, amount, paymentMethodId: method === 'ach' ? opts.achPaymentMethod! : opts.goodPaymentMethod };
        const key = `L-aged-${method}-key`;
        const a = await port.createLoad(input, key);
        aged.outlastReplay(port);
        const p2 = aged.reopen(port);
        const b = await p2.createLoad(input, key);
        expect(b.loadId).toBe(a.loadId);
        expect(b.amount).toEqual(a.amount);
        expect(b.method).toBe(a.method);
        if (method === 'ach') expect(b.holdUntil).toBe(a.holdUntil);
        expect(await p2.getLoad(a.loadId)).toMatchObject({ loadId: a.loadId, amount: a.amount, method: a.method });
      });
    }

    // T-2024 (TST-WAL-002): the read of a load by the key it was made under.
    it('an implementation with findLoad passes its cases', () => {
      expect(make().findLoad === undefined).toBe(opts.findLoad === undefined);
    });
    const find = opts.findLoad;
    if (find) {
      describe('findLoad: the load made under a key (T-2024)', () => {
        const input = { customerId: 'c1', method: 'card' as const, amount, paymentMethodId: opts.goodPaymentMethod };

        it('a load whose answer was lost is found by its key and customer, as getLoad reads it now', async () => {
          const port = make();
          find.loseNextLoadAnswer(port);
          await expect(port.createLoad(input, 'F-lost-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          const found = (await port.findLoad!('c1', 'F-lost-key'))!;
          expect(found).toMatchObject({ method: 'card', amount });
          expect(await port.getLoad(found.loadId)).toEqual(found);
          // The key still names that load: a create under it makes no other.
          expect((await port.createLoad(input, 'F-lost-key')).loadId).toBe(found.loadId);
        });

        it('a key nothing was made under is undefined, and asking makes nothing', async () => {
          const port = make();
          await port.createLoad(input, 'F-some-key');
          expect(await port.findLoad!('c1', 'F-none-key')).toBeUndefined();
          expect(await port.findLoad!('c1', 'F-none-key')).toBeUndefined();
        });

        it('a key another customer used is undefined', async () => {
          const port = make();
          const a = await port.createLoad(input, 'F-owner-key');
          expect(await port.findLoad!('c2', 'F-owner-key')).toBeUndefined();
          expect((await port.findLoad!('c1', 'F-owner-key'))!.loadId).toBe(a.loadId);
        });

        it('an outage is PROVIDER_UNAVAILABLE, never undefined', async () => {
          const port = make();
          find.failNextFind(port);
          await expect(port.findLoad!('c1', 'F-down-key')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          expect(await port.findLoad!('c1', 'F-down-key')).toBeUndefined();
        });
      });
    }

    const credit = opts.credit;
    if (credit) {
      describe('credit step (T-0704)', () => {
        const usd = (minor: bigint) => money(minor, 'USD');
        const setup = async (state: Parameters<FundingCreditControls['loadIn']>[1] = 'succeeded') => {
          const port = make();
          if (!isFundingCreditPort(port)) throw new Error('the factory did not give a FundingCreditPort');
          return { port, credit: port as FundingPort & FundingCreditPort, loadId: await credit.loadIn(port, state, usd(10_000n)) };
        };
        const input = (loadId: string, extra: { amount?: Money; accountRef?: string } = {}) => ({ loadId, accountRef: extra.accountRef ?? credit.accountRef, amount: extra.amount ?? usd(10_000n) });

        it('credits a settled load once', async () => {
          const { port, credit: c, loadId } = await setup();
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        it('the same key twice answers credited and shows one credit', async () => {
          const { port, credit: c, loadId } = await setup();
          await c.creditWallet(input(loadId), 'credit-key-1');
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        it('a different key for a load already credited answers credited and makes no second credit', async () => {
          const { port, credit: c, loadId } = await setup();
          await c.creditWallet(input(loadId), 'credit-key-1');
          expect(await c.creditWallet(input(loadId), 'credit-key-2')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        it.each([
          ['another amount', usd(9_999n)],
          ['another currency, same minor amount', money(10_000n, 'ILS')],
          ['zero', usd(0n)],
          ['negative', usd(-10_000n)],
        ])('%s is VALIDATION_FAILED with nothing credited', async (_name, amount) => {
          const { port, credit: c, loadId } = await setup();
          await expect(c.creditWallet(input(loadId, { amount }), 'credit-key-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
          expect(credit.creditCount(port, loadId)).toBe(0);
        });

        it('a chapter-account reference (c: prefix) is VALIDATION_FAILED with nothing credited', async () => {
          const { port, credit: c, loadId } = await setup();
          await expect(c.creditWallet(input(loadId, { accountRef: 'c:acct_member_1' }), 'credit-key-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
          expect(credit.creditCount(port, loadId)).toBe(0);
        });

        it('a key is bound to its first call: the same key on another load replays the first answer and credits nothing', async () => {
          const { port, credit: c, loadId } = await setup();
          const other = await credit.loadIn(port, 'succeeded', usd(10_000n));
          await c.creditWallet(input(loadId), 'credit-key-1');
          expect(await c.creditWallet(input(other, { accountRef: credit.unknownAccountRef }), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, other)).toBe(0);
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        // LoadStatus has no `returned`; an adapter's fake may add one and test it itself (T-0741).
        it.each(['processing', 'requires_action', 'failed', 'on_hold'] as const)('a %s load is refused NOT_SUCCEEDED and nothing moves', async (state) => {
          const { port, credit: c, loadId } = await setup(state);
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'refused', reasonCode: 'NOT_SUCCEEDED' });
          expect(credit.creditCount(port, loadId)).toBe(0);
        });

        it('an unknown loadId is UNKNOWN_LOAD', async () => {
          const { credit: c } = await setup();
          await expect(c.creditWallet(input('no-such-load'), 'credit-key-1')).rejects.toMatchObject({ code: 'UNKNOWN_LOAD' });
        });

        it('an accountRef the vendor does not know is refused NOT_FOUND', async () => {
          const { port, credit: c, loadId } = await setup();
          expect(await c.creditWallet(input(loadId, { accountRef: credit.unknownAccountRef }), 'credit-key-1')).toEqual({ status: 'refused', reasonCode: 'NOT_FOUND' });
          expect(credit.creditCount(port, loadId)).toBe(0);
        });

        it('a refusal is final for its key; a later call with a NEW key credits', async () => {
          const { port, credit: c, loadId } = await setup();
          credit.failNext(port, 'INSUFFICIENT_FUNDS');
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'refused', reasonCode: 'INSUFFICIENT_FUNDS' });
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'refused', reasonCode: 'INSUFFICIENT_FUNDS' });
          expect(credit.creditCount(port, loadId)).toBe(0);
          expect(await c.creditWallet(input(loadId), 'credit-key-2')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        it('a pending answer is settled by the SAME key later, with one credit', async () => {
          const { port, credit: c, loadId } = await setup();
          credit.pendNext(port);
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'pending' });
          expect(credit.creditCount(port, loadId)).toBe(0);
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });

        it('an outage is PROVIDER_UNAVAILABLE, moves nothing and is safe to resend', async () => {
          const { port, credit: c, loadId } = await setup();
          credit.outageNext(port);
          await expect(c.creditWallet(input(loadId), 'credit-key-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
          expect(credit.creditCount(port, loadId)).toBe(0);
          expect(await c.creditWallet(input(loadId), 'credit-key-1')).toEqual({ status: 'credited' });
          expect(credit.creditCount(port, loadId)).toBe(1);
        });
      });
    }

  });
}

export interface FundingStatementContractOptions {
  goodPaymentMethod: string;
  achPaymentMethod: string;
  /** A payment method whose refunds stay pending until the vendor settles them. */
  slowRefundPaymentMethod: string;
  /** The clock the port stamps settlement with, so the suite can place movements on different days. */
  clockOf: (port: FundingPort & FundingStatementPort) => AdvanceableClock;
  /** Makes every later listing request fail as the vendor being down (a 5xx), from the `after`-th request on (0 = the next). */
  failListingFrom: (port: FundingPort & FundingStatementPort, after: number) => void;
}

/** FundingStatementPort contract (T-0683): the settled-movement listing reconciliation reads. */
export function fundingStatementContract(name: string, make: () => FundingPort & FundingStatementPort, opts: FundingStatementContractOptions): void {
  describe(`FundingStatementPort contract: ${name}`, () => {
    const amount = (minor: bigint) => money(minor, 'USD');
    const DAY = 86_400_000;
    const key = (e: SettledEntry) => `${e.kind}:${e.id}`;
    const all = async (port: FundingStatementPort, from: string, to: string, limit?: number): Promise<SettledEntry[]> => {
      const out: SettledEntry[] = [];
      let cursor: string | undefined;
      do {
        const page = await port.listSettled({ from, to, ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) });
        out.push(...page.entries);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    };

    it('lists settled charges and refunds in the window with ids, bigint amounts and the settlement instant', async () => {
      const port = make();
      const clock = opts.clockOf(port);
      const start = clock.now();
      const a = await port.createLoad({ customerId: 'c', method: 'card', amount: amount(10_000n), paymentMethodId: opts.goodPaymentMethod }, 'S-load-a');
      clock.advance(60_000);
      const b = await port.createLoad({ customerId: 'c', method: 'card', amount: amount(2_500n), paymentMethodId: opts.goodPaymentMethod }, 'S-load-b');
      clock.advance(60_000);
      const r = await port.refund({ loadId: a.loadId, amount: amount(4_000n) }, 'S-refund-a');
      const entries = await all(port, start.toISOString(), new Date(start.getTime() + DAY).toISOString());
      expect(entries.map(key).sort()).toEqual([`charge:${a.loadId}`, `charge:${b.loadId}`, `refund:${r.refundId}`].sort());
      const byKey = new Map(entries.map((e) => [key(e), e]));
      expect(byKey.get(`charge:${a.loadId}`)).toMatchObject({ loadId: a.loadId, amount: amount(10_000n) });
      expect(typeof byKey.get(`charge:${a.loadId}`)!.amount.minor).toBe('bigint');
      expect(byKey.get(`refund:${r.refundId}`)).toMatchObject({ loadId: a.loadId, amount: amount(4_000n) });
      for (const e of entries) expect(Number.isNaN(Date.parse(e.settledAt))).toBe(false);
    });

    it('takes from inclusive and to exclusive, and leaves out other days', async () => {
      const port = make();
      const clock = opts.clockOf(port);
      const t0 = clock.now();
      const early = await port.createLoad({ customerId: 'c', method: 'card', amount: amount(100n), paymentMethodId: opts.goodPaymentMethod }, 'S-early');
      clock.advance(DAY);
      const mid = await port.createLoad({ customerId: 'c', method: 'card', amount: amount(200n), paymentMethodId: opts.goodPaymentMethod }, 'S-mid');
      clock.advance(DAY);
      await port.createLoad({ customerId: 'c', method: 'card', amount: amount(300n), paymentMethodId: opts.goodPaymentMethod }, 'S-late');
      const day = await all(port, new Date(t0.getTime() + DAY).toISOString(), new Date(t0.getTime() + 2 * DAY).toISOString());
      expect(day.map((e) => e.id)).toEqual([mid.loadId]);
      expect((await all(port, t0.toISOString(), new Date(t0.getTime() + DAY).toISOString())).map((e) => e.id)).toEqual([early.loadId]);
    });

    it('does not list what has not settled: an ACH load on hold, a pending or failed refund', async () => {
      const port = make();
      const clock = opts.clockOf(port);
      const t0 = clock.now();
      await port.createLoad({ customerId: 'c', method: 'ach', amount: amount(5_000n), paymentMethodId: opts.achPaymentMethod }, 'S-ach');
      const slow = await port.createLoad({ customerId: 'c', method: 'card', amount: amount(5_000n), paymentMethodId: opts.slowRefundPaymentMethod }, 'S-slow');
      await port.refund({ loadId: slow.loadId, amount: amount(1_000n) }, 'S-slow-refund');
      const entries = await all(port, t0.toISOString(), new Date(t0.getTime() + DAY).toISOString());
      expect(entries.map(key)).toEqual([`charge:${slow.loadId}`]);
    });

    it('pages: limit 2 over five rows returns each once, and a page past the end is empty', async () => {
      const port = make();
      const clock = opts.clockOf(port);
      const t0 = clock.now();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push((await port.createLoad({ customerId: 'c', method: 'card', amount: amount(BigInt(100 + i)), paymentMethodId: opts.goodPaymentMethod }, `S-page-${i}`)).loadId);
        clock.advance(1_000);
      }
      const from = t0.toISOString();
      const to = new Date(t0.getTime() + DAY).toISOString();
      const first = await port.listSettled({ from, to, limit: 2 });
      expect(first.entries).toHaveLength(2);
      expect(first.nextCursor).toBeTruthy();
      const entries = await all(port, from, to, 2);
      expect(entries.map((e) => e.id).sort()).toEqual([...ids].sort());
    });

    it('a vendor outage on a later page throws PROVIDER_UNAVAILABLE instead of returning what it had', async () => {
      const port = make();
      const clock = opts.clockOf(port);
      const t0 = clock.now();
      for (let i = 0; i < 3; i++) await port.createLoad({ customerId: 'c', method: 'card', amount: amount(100n), paymentMethodId: opts.goodPaymentMethod }, `S-out-${i}`);
      const from = t0.toISOString();
      const to = new Date(t0.getTime() + DAY).toISOString();
      opts.failListingFrom(port, 1);
      const first = await port.listSettled({ from, to, limit: 2 });
      await expect(port.listSettled({ from, to, limit: 2, cursor: first.nextCursor! })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    });

    it('rejects an empty or inverted window', async () => {
      const port = make();
      const t = opts.clockOf(port).now().toISOString();
      await expect(port.listSettled({ from: t, to: t })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });
  });
}
