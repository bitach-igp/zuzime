import { describe, expect, it } from 'vitest';
import { esimContract } from './esim.contract.ts';
import { EsimSimulator } from './esim.simulator.ts';
import { EsimError, type EsimPort } from './esim.ts';

esimContract('simulator', () => new EsimSimulator(), {
  failingSku: 'IL-FAIL',
  refusedSku: 'IL-FAIL',
  purchases: (port: EsimPort) => (port as EsimSimulator).purchases(),
});

describe('EsimSimulator purchase outcomes (REQ-ESIM-001)', () => {
  it('IL-FAIL is refused and records no purchase', async () => {
    const sim = new EsimSimulator();
    await expect(sim.order('IL-FAIL', 'key-fail')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'refused' });
    expect(sim.purchases()).toBe(0);
  });

  it('an unknown SKU is refused and records no purchase', async () => {
    const sim = new EsimSimulator();
    await expect(sim.order('NOPE', 'key-nope')).rejects.toMatchObject({ code: 'UNKNOWN_SKU', outcome: 'refused' });
    expect(sim.purchases()).toBe(0);
  });

  it('loseNextAnswer records one purchase and answers unknown', async () => {
    const sim = new EsimSimulator();
    sim.loseNextAnswer();
    await expect(sim.order('IL-5GB-30D', 'key-lost')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' });
    expect(sim.purchases()).toBe(1);
    await sim.order('IL-5GB-30D', 'key-next');
    expect(sim.purchases()).toBe(2);
  });

  it('loseNextAnswer waits for the next order that records a purchase', async () => {
    const sim = new EsimSimulator();
    await sim.order('IL-5GB-30D', 'key-first');
    sim.loseNextAnswer();
    await sim.order('IL-5GB-30D', 'key-first');
    await expect(sim.order('IL-FAIL', 'key-fail')).rejects.toMatchObject({ outcome: 'refused' });
    await expect(sim.order('IL-5GB-30D', 'key-second')).rejects.toMatchObject({ outcome: 'unknown' });
  });

  it('the same key after a lost answer returns the recorded eSIM and records nothing more', async () => {
    const sim = new EsimSimulator();
    sim.loseNextAnswer();
    await expect(sim.order('IL-5GB-30D', 'key-lost')).rejects.toBeInstanceOf(EsimError);
    const order = await sim.order('IL-5GB-30D', 'key-lost');
    expect((await sim.getUsage(order.iccid)).totalMb).toBe(5 * 1024);
    expect(sim.purchases()).toBe(1);
  });

  it('an EsimError without an outcome reads unknown', () => {
    expect(new EsimError('PROVIDER_UNAVAILABLE', 'x').outcome).toBe('unknown');
  });
});
