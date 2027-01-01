// T-1422 (TST-WAL-012, TST-WAL-005, TST-CRD-003, TST-BIL-002): `freshSimulatorIds`, the per-run id prefix the `*.pg.test.ts` probes give their simulators. No Postgres.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { MemberAccountSimulator, Sequence } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { freshSimulatorIds } from './test-sim-ids.ts';

const usd = (n: bigint) => money(n, 'USD');
const owner = { firstName: 'Dovid', lastName: 'Levi', email: 'dovid@example.test', mobile: '+14155550123' };
const controls = { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' as const };

/** The first id of each kind a probe stores, from one host. */
async function firstIds(host: SimulatorHost): Promise<Record<string, string>> {
  const s = host.simulators;
  const load = await s.funding.createLoad({ customerId: 'c', method: 'card', amount: usd(500n), paymentMethodId: 'pm_ok' }, 'u-load-0001');
  const refund = await s.funding.refund({ loadId: load.loadId, amount: usd(100n) }, 'u-refund-0001');
  const customer = await s.billing.createCustomer({ partyId: 'p-1', email: 'a@example.test' }, 'u-cus-0001');
  const sub = await s.billing.createSubscription({ customerId: customer.customerId, planCode: 'club', price: usd(4_900n), termMonths: 10, startedAt: '2026-11-01T09:00:00.000Z' }, 'u-sub-0001');
  const kyc = await s.kyc.start({ partyId: 'p-1', tier: 'T2', market: 'IL' }, 'u-kyc-0001');
  const holder = await s['card-issuing'].createCardholder({ partyId: 'p-1', kycSessionId: kyc.sessionId }, 'u-holder-0001');
  const card = await s['card-issuing'].issueCard({ cardholderId: holder.cardholderId, type: 'virtual', controls }, 'u-card-0001');
  return { load: load.loadId, refund: refund.refundId, customer: customer.customerId, sub: sub.subscriptionId, kyc: kyc.sessionId, card: card.cardId };
}

/** Every Sequence prefix of one simulator: own fields and the fields of a plain-object field. */
function prefixes(sim: object): string[] {
  const out: string[] = [];
  for (const v of Object.values(sim as Record<string, unknown>)) {
    if (v instanceof Sequence) out.push((v as unknown as { prefix: string }).prefix);
    else if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      for (const w of Object.values(v as Record<string, unknown>)) if (w instanceof Sequence) out.push((w as unknown as { prefix: string }).prefix);
    }
  }
  return out;
}

describe('T-1422 freshSimulatorIds', () => {
  it('U1 two hosts with their own default tags mint different ids; a member-account simulator too', async () => {
    const a = new SimulatorHost();
    const b = new SimulatorHost();
    freshSimulatorIds([a]);
    freshSimulatorIds([b]);
    const [x, y] = [await firstIds(a), await firstIds(b)];
    for (const k of Object.keys(x)) expect(x[k], k).not.toBe(y[k]);
    const m1 = new MemberAccountSimulator();
    const m2 = new MemberAccountSimulator();
    freshSimulatorIds([m1], '00000001');
    freshSimulatorIds([m2], '00000002');
    const r1 = await m1.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'u-open-0001');
    const r2 = await m2.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'u-open-0001');
    if (!('accountRef' in r1) || !('accountRef' in r2)) throw new Error('expected accounts');
    expect(r1.accountRef).not.toBe(r2.accountRef);
    expect(r1.accountRef).toMatch(/^d:ch-1:/);
  });

  it('U2 the shape: <old prefix>_<tag>_<n>, the tag returned; a default tag is 8 hex and differs per call', async () => {
    const host = new SimulatorHost();
    expect(freshSimulatorIds([host], '0a1b2c3d')).toBe('0a1b2c3d');
    const ids = await firstIds(host);
    expect(ids['load']).toBe('load_0a1b2c3d_000001');
    expect(ids['refund']).toBe('re_0a1b2c3d_000001');
    expect(ids['sub']).toBe('sub_0a1b2c3d_000001');
    expect(ids['kyc']).toBe('kyc_0a1b2c3d_000001');
    const t1 = freshSimulatorIds([new SimulatorHost()]);
    const t2 = freshSimulatorIds([new SimulatorHost()]);
    expect(t1).toMatch(/^[0-9a-f]{8}$/);
    expect(t1).not.toBe(t2);
  });

  it('U3 complete: no Sequence of any simulator keeps an old prefix, and non-Sequence fields are untouched', () => {
    const host = new SimulatorHost();
    const loads = (host.simulators.funding as unknown as { loads: unknown }).loads;
    freshSimulatorIds([host], 'deadbeef');
    for (const [name, sim] of Object.entries(host.simulators)) for (const p of prefixes(sim)) expect(p, name).toMatch(/_deadbeef$/);
    for (const name of ['funding', 'billing', 'kyc', 'card-issuing', 'institution-banking'] as const) expect(prefixes(host.simulators[name]).length, name).toBeGreaterThan(0);
    expect(prefixes(host.simulators['institution-banking']).length).toBeGreaterThan(1);
    expect((host.simulators.funding as unknown as { loads: unknown }).loads).toBe(loads);
  });

  it('U4 a tag that is not 8 lowercase hex characters is refused', () => {
    expect(() => freshSimulatorIds([new SimulatorHost()], 'abc')).toThrow();
    expect(() => freshSimulatorIds([new SimulatorHost()], '0A1B2C3D')).toThrow();
  });

  it('U5 source pin: every *.pg.test.ts with a simulator takes the helper, none builds a Sequence', () => {
    const root = new URL('.', import.meta.url);
    const files = (readdirSync(root, { recursive: true }) as string[]).map((f) => f.split('\\').join('/')).filter((f) => f.endsWith('.pg.test.ts')).sort();
    expect(files.length).toBeGreaterThan(0);
    const withSim: string[] = [];
    for (const f of files) {
      const src = readFileSync(new URL(f, root), 'utf8');
      expect(src, `${f} builds no Sequence`).not.toContain('new Sequence(');
      if (src.includes('new SimulatorHost(') || /extends \w+Simulator/.test(src)) {
        withSim.push(f);
        expect(src, `${f} calls freshSimulatorIds`).toContain('freshSimulatorIds(');
      }
    }
    expect(withSim).toEqual(['admin/mobile-release.pg.test.ts', 'approvals/correction-refund.pg.test.ts', 'approvals/correction-turns.pg.test.ts', 'auth/member-passkeys.pg.test.ts', 'auth/recovery.pg.test.ts', 'auth/repository.pg.test.ts', 'auth/social-flow.pg.test.ts', 'auth/social-link-handlers.pg.test.ts', 'billing/memberships.pg.test.ts', 'cards/jit.pg.test.ts', 'cards/physical-order.pg.test.ts', 'cards/replace-virtual.pg.test.ts', 'fx/close.pg.test.ts', 'fx/finance-end.pg.test.ts', 'help/cases.pg.test.ts', 'institutions/join/approve.pg.test.ts', 'institutions/join/invite.pg.test.ts', 'institutions/join/store.pg.test.ts', 'institutions/staff-sso-lock.pg.test.ts', 'institutions/us-banking.pg.test.ts', 'institutions/us-collections-claims.pg.test.ts', 'ledger/purse-debits.pg.test.ts', 'p2p/hold-races.pg.test.ts', 'p2p/plan-usage.pg.test.ts', 'p2p/requests.pg.test.ts', 'p2p/risk-tier-change.pg.test.ts', 'p2p/send-races.pg.test.ts', 'p2p/send-rail.pg.test.ts', 'payouts/attempt-race.pg.test.ts', 'payouts/follow.pg.test.ts', 'payouts/funds.pg.test.ts', 'payouts/one-end.pg.test.ts', 'payouts/stopped.pg.test.ts', 'transfers/replay-owner.pg.test.ts', 'wallet/closure-lock.pg.test.ts', 'wallet/closure-refund.pg.test.ts', 'wallet/leg-claim.pg.test.ts', 'wallet/load-closed-refund.pg.test.ts', 'wallet/load-closed-return.pg.test.ts', 'wallet/load-lost-answer.pg.test.ts', 'wallet/load-quote.pg.test.ts', 'wallet/load-races.pg.test.ts', 'wallet/per-diem-card-link.pg.test.ts', 'wallet/per-diem-load.pg.test.ts', 'wallet/per-diem-send-outcome.pg.test.ts', 'wallet/per-diem-send-sweep.pg.test.ts', 'wallet/per-diem-send.pg.test.ts', 'wallet/per-diem-topup-end.pg.test.ts', 'wallet/per-diem-topup.pg.test.ts', 'wallet/refund-follow.pg.test.ts']);
  });
});
