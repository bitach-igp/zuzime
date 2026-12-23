// The one map from a catalogue item to its flag (T-1830, REQ-MKT-001). The catalogue and a new order both ask `addonOnSale`. A kind that is not
// here has no flag, which reads as off.
import type { FeatureFlags } from '../billing/capabilities.ts';

export function addonFlagOf(kind: string, provider: string): string | undefined {
  switch (kind) {
    case 'esim':
      return provider === 'holafly' ? 'esim.holafly' : 'esim.airalo';
    case 'insurance':
      return 'insurance.coverGenius';
    case 'concierge':
      return 'concierge.partner';
    default:
      return undefined;
  }
}

/** Whether an item may be sold now. A flag that cannot be read rejects: the caller sells nothing. */
export async function addonOnSale(flags: Pick<FeatureFlags, 'isOn'>, item: { kind: string; provider: string }): Promise<boolean> {
  const flag = addonFlagOf(item.kind, item.provider);
  return flag !== undefined && (await flags.isOn(flag));
}
