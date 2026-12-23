// TST-MKT-001 (T-1830): one map from a catalogue item to its flag, and an item is on sale only while that flag is on.
import { describe, expect, it } from 'vitest';
import { loadRegistry } from '../billing/capabilities.ts';
import { addonFlagOf, addonOnSale } from './provider-flag.ts';

const MAP = [
  ['esim', 'airalo', 'esim.airalo'],
  ['esim', 'simulator', 'esim.airalo'],
  ['esim', 'holafly', 'esim.holafly'],
  ['insurance', 'cover-genius', 'insurance.coverGenius'],
  ['insurance', 'simulator', 'insurance.coverGenius'],
  ['concierge', 'partner', 'concierge.partner'],
] as const;

describe('the flag of a catalogue item', () => {
  it.each(MAP)('each kind and provider names its flag: %s of %s', (kind, provider, flag) => {
    expect(addonFlagOf(kind, provider)).toBe(flag);
  });

  it('an unknown kind has no flag', async () => {
    for (const kind of ['lounge', '', 'ESIM', 'constructor', '__proto__']) {
      expect(addonFlagOf(kind, 'airalo')).toBeUndefined();
      expect(await addonOnSale({ isOn: () => true }, { kind, provider: 'airalo' })).toBe(false);
    }
  });

  it('every flag it names is in config/flags.json', () => {
    const keys = loadRegistry().map((r) => r.key);
    for (const [kind, provider] of MAP) expect(keys).toContain(addonFlagOf(kind, provider));
  });

  it('an item is on sale while its own flag is on, and a flag that cannot be read is not an answer', async () => {
    const holafly = { kind: 'esim', provider: 'holafly' };
    expect(await addonOnSale({ isOn: async (key) => key === 'esim.holafly' }, holafly)).toBe(true);
    expect(await addonOnSale({ isOn: async (key) => key !== 'esim.holafly' }, holafly)).toBe(false);
    await expect(addonOnSale({ isOn: async () => Promise.reject(new Error('unavailable')) }, holafly)).rejects.toThrow('unavailable');
  });
});
