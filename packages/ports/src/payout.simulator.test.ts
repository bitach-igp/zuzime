import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import type { AdvanceableClock } from './base.ts';
import { ibanChecksumOk } from './payout.ts';
import { payoutContract } from './payout.contract.ts';
import { PayoutSimulator } from './payout.simulator.ts';

// IL62 0108 0000 0009 9999 999 is the IBAN registry's Israeli example.
const IL_IBAN = 'IL620108000000099999999';

payoutContract('simulator', () => new PayoutSimulator(), {
  goodPayee: { iban: IL_IBAN, name: 'Yeshivat Example' },
  failingPayee: { iban: IL_IBAN, name: 'FAIL' },
  outagePayee: { iban: IL_IBAN, name: 'OUTAGE' },
  nextWebhook: async (port, id) => (port as PayoutSimulator).nextWebhook(id),
  later: (port, ms) => ((port as PayoutSimulator).clock as AdvanceableClock).advance(ms),
});

describe('PayoutSimulator', () => {
  it('its status webhooks carry the creation key', async () => {
    const sim = new PayoutSimulator();
    const made = await sim.createPayout({ payee: { iban: IL_IBAN, name: 'Yeshivat Example' }, amount: money(100n, 'ILS'), reference: 'r' }, 'po-key-2');
    const h = sim.nextWebhook(made.payoutId);
    expect((await sim.parseWebhook(h.headers, h.rawBody)).idempotencyKey).toBe('po-key-2');
  });
});

describe('IBAN checksum', () => {
  it('accepts registry examples and rejects a single-digit change', () => {
    expect(ibanChecksumOk(IL_IBAN)).toBe(true);
    expect(ibanChecksumOk('GB82 WEST 1234 5698 7654 32')).toBe(true);
    expect(ibanChecksumOk('IL620108000000099999998')).toBe(false);
    expect(ibanChecksumOk('')).toBe(false);
  });
});
