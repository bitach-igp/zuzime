import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { MemberAccountSimulator } from './member-account.simulator.ts';
import { PlatformChargeError, isPlatformChargePort, isUuidV4, platformChargeKey } from './platform-charge.ts';
import { platformChargeContract } from './platform-charge.contract.ts';
import { PlatformChargeSimulator } from './platform-charge.simulator.ts';

const sim = (p: unknown) => p as PlatformChargeSimulator;
const usd = (n: bigint) => money(n, 'USD');
const HOURS_48 = 48 * 60 * 60 * 1000;
let seq = 0;

platformChargeContract('simulator', () => new PlatformChargeSimulator(), {
  keyRetentionMs: HOURS_48,
  outageRef: 'd:sim:outage',
  unknownRef: 'd:sim:nobody',
  controls: {
    seed: (p, balance, status = 'open') => {
      const ref = `d:sim:acct-${++seq}`;
      sim(p).seedAccount(ref, balance, status);
      return ref;
    },
    fund: (p, ref, amount) => sim(p).fund(ref, amount),
    balance: (p, ref) => sim(p).balanceOf(ref),
    advance: (p, ms) => sim(p).advance(ms),
  },
});

describe('PlatformChargeSimulator controls, fixtures and key helper (T-1526)', () => {
  const key = () => platformChargeKey(`sim:${++seq}`);
  const charge = (ref: string, idempotencyKey = key(), minor = 2500n) => ({ sourceAccountRef: ref, amount: usd(minor), description: 'Platform fee', idempotencyKey });

  it('P10: settle sent shows sent on replay; settle rejected returns the money and replays rejected OTHER', async () => {
    const s = new PlatformChargeSimulator();
    s.seedAccount('d:sim:a', usd(10_000n), 'open');
    const k1 = key();
    const a = await s.collectPlatformCharge(charge('d:sim:a', k1));
    expect(a.status).toBe('pending');
    expect(s.balanceOf('d:sim:a')).toEqual(usd(7_500n));
    s.settle(a.chargeRef, 'sent');
    expect(await s.collectPlatformCharge(charge('d:sim:a', k1))).toMatchObject({ chargeRef: a.chargeRef, status: 'sent' });
    expect(s.balanceOf('d:sim:a')).toEqual(usd(7_500n));

    const k2 = key();
    const b = await s.collectPlatformCharge(charge('d:sim:a', k2));
    s.settle(b.chargeRef, 'rejected');
    expect(s.balanceOf('d:sim:a')).toEqual(usd(7_500n));
    expect(await s.collectPlatformCharge(charge('d:sim:a', k2))).toMatchObject({ chargeRef: b.chargeRef, status: 'rejected', reason: 'OTHER' });
    expect(s.balanceOf('d:sim:a')).toEqual(usd(7_500n));
    expect(() => s.settle('c:nope', 'sent')).toThrow(PlatformChargeError);
  });

  it('P11: writes counts accepted debit attempts only; d:sim:noauth returns rejected NOT_AUTHORIZED', async () => {
    const s = new PlatformChargeSimulator();
    s.seedAccount('d:sim:a', usd(5_000n), 'open');
    s.seedAccount('d:sim:poor', usd(1n), 'open');
    const k = key();
    await s.collectPlatformCharge(charge('d:sim:a', k)); // accepted
    expect(s.writes).toBe(1);
    await s.collectPlatformCharge(charge('d:sim:a', k)); // replay
    await s.collectPlatformCharge(charge('d:sim:poor')); // rejected by balance: still an accepted attempt
    expect(s.writes).toBe(2);
    await s.collectPlatformCharge(charge('d:sim:a', key(), 0n)).catch(() => undefined);
    await s.collectPlatformCharge(charge('d:sim:a', 'free-text-key')).catch(() => undefined);
    await s.collectPlatformCharge(charge('d:sim:outage')).catch(() => undefined);
    await s.collectPlatformCharge(charge('d:sim:nobody')).catch(() => undefined);
    expect(s.writes).toBe(2);
    expect(await s.collectPlatformCharge(charge('d:sim:noauth'))).toMatchObject({ status: 'rejected', reason: 'NOT_AUTHORIZED' });
    expect(s.calls.length).toBeGreaterThan(0);
    expect(s.calls[0]).toEqual({ sourceAccountRef: 'd:sim:a', amount: usd(2500n), idempotencyKey: k });
    expect(Object.keys(s.calls[0]!).sort()).toEqual(['amount', 'idempotencyKey', 'sourceAccountRef']);
  });

  it('P12: isPlatformChargePort is true for the simulator and false for a member-account simulator, {} and null', () => {
    expect(isPlatformChargePort(new PlatformChargeSimulator())).toBe(true);
    expect(isPlatformChargePort(new MemberAccountSimulator())).toBe(false);
    expect(isPlatformChargePort({})).toBe(false);
    expect(isPlatformChargePort(null)).toBe(false);
    expect(isPlatformChargePort(undefined)).toBe(false);
  });

  it('P14: platformChargeKey is deterministic, distinct, always a strict v4, and matches the pinned uuidFromKey vector', () => {
    expect(platformChargeKey('monthly-fee:enr-1:2026-12')).toBe(platformChargeKey('monthly-fee:enr-1:2026-12'));
    expect(platformChargeKey('a')).not.toBe(platformChargeKey('b'));
    for (let i = 0; i < 200; i++) expect(isUuidV4(platformChargeKey(`k:${i}`))).toBe(true);
    // Computed at build time with uuidFromKey('platform-charge:monthly-fee:enr-1:2026-12') from packages/adapters/src/crowded/map.ts.
    expect(platformChargeKey('monthly-fee:enr-1:2026-12')).toBe('634ecf22-642d-48f8-ab8f-db075691f19e');
    expect(isUuidV4('634ecf22-642d-48f8-ab8f-db075691f19e')).toBe(true);
    expect(isUuidV4('634ecf22-642d-58f8-ab8f-db075691f19e')).toBe(false);
    expect(isUuidV4('634ecf22-642d-48f8-cb8f-db075691f19e')).toBe(false);
  });

  it('P14: the default keyRetentionMs is 48 h', async () => {
    const s = new PlatformChargeSimulator();
    expect(s.keyRetentionMs).toBe(HOURS_48);
    s.seedAccount('d:sim:a', usd(10_000n), 'open');
    const k = key();
    const first = await s.collectPlatformCharge(charge('d:sim:a', k));
    s.advance(HOURS_48 + 1);
    expect((await s.collectPlatformCharge(charge('d:sim:a', k))).chargeRef).not.toBe(first.chargeRef);
    const short = new PlatformChargeSimulator({ keyRetentionMs: 1000 });
    expect(short.keyRetentionMs).toBe(1000);
  });
});
