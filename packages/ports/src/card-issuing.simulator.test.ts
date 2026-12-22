import { describe, expect, it } from 'vitest';
import { cardIssuingContract } from './card-issuing.contract.ts';
import { CardIssuingSimulator } from './card-issuing.simulator.ts';

cardIssuingContract('simulator', () => new CardIssuingSimulator(), {
  kycSessionId: 'kyc_000001',
  outageKycSessionId: 'kyc_outage',
  jitRequest: async (port, cardId, amountMinor, extra) =>
    (port as CardIssuingSimulator).authorize(cardId, {
      amount: { minor: amountMinor, currency: 'USD' },
      merchant: { name: 'Cofix', mcc: '5814', country: 'IL' },
      channel: 'pos',
      ...extra,
    }),
});

const ADDRESS = { name: 'Dana Example', line1: '1 Main St', line2: 'Apt 4', city: 'Brooklyn', region: 'NY', postalCode: '11201', country: 'US' as const };

describe('CardIssuingSimulator ship-to address (T-1779)', () => {
  const controls = { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' as const };
  const issuer = async () => {
    const sim = new CardIssuingSimulator();
    const { cardholderId } = await sim.createCardholder({ partyId: 'p', kycSessionId: 'kyc_ok' }, 'ch-a');
    return { sim, cardholderId };
  };

  it.each(['name', 'line1', 'city', 'postalCode', 'region'] as const)('refuses a blank %s by name, without any value of the address in the message', async (field) => {
    const { sim, cardholderId } = await issuer();
    const error = await sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: { ...ADDRESS, [field]: '  ' } }, `c-${field}`).then(() => undefined, (e: Error) => e);
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED', message: `shipTo.${field} is required` });
    for (const value of Object.values(ADDRESS)) expect(error!.message).not.toContain(value);
    expect(sim.lastShipTo()).toBeUndefined();
  });

  it('refuses a US address with no region, issues an IL address without one, and shows the last address', async () => {
    const { sim, cardholderId } = await issuer();
    const { region, ...rest } = ADDRESS;
    await expect(sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: rest }, 'c-us')).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'shipTo.region is required' });
    await sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: { ...rest, country: 'IL' } }, 'c-il');
    expect(sim.lastShipTo()).toStrictEqual({ ...rest, country: 'IL' });
    expect(region).toBe('NY');
  });
});

describe('CardIssuingSimulator dispute() (T-0686)', () => {
  it('signs a dispute event body for opened, won and lost, with an amount on the wire', () => {
    const sim = new CardIssuingSimulator();
    const amount = { minor: 2_500n, currency: 'ILS' as const };
    for (const kind of ['opened', 'won', 'lost'] as const) {
      const s = sim.dispute(kind, { disputeId: 'dp_1', authId: 'auth_1', amount });
      expect(s.headers['x-sim-signature']).toBe('sim');
      expect(JSON.parse(s.rawBody)).toEqual({ eventId: `dsp_dp_1_${kind}`, type: `dispute.${kind}`, disputeId: 'dp_1', authId: 'auth_1', amount: { minor: '2500', currency: 'ILS' } });
    }
    expect(JSON.parse(sim.dispute('opened', { disputeId: 'dp_1', authId: 'auth_1', amount, eventId: 'evt_x' }).rawBody).eventId).toBe('evt_x');
  });
});

describe('CardIssuingSimulator shipToCountries option', () => {
  it('declares nothing by default and a US-only issuer refuses an IL physical card at issue', async () => {
    expect(new CardIssuingSimulator().shipToCountries).toBeUndefined();
    const sim = new CardIssuingSimulator(undefined, { shipToCountries: ['US'] });
    expect(sim.shipToCountries).toEqual(['US']);
    const { cardholderId } = await sim.createCardholder({ partyId: 'p', kycSessionId: 'kyc_ok' }, 'ch-x');
    const controls = { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' as const };
    await expect(sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: { ...ADDRESS, country: 'IL' } }, 'c-il')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: ADDRESS }, 'c-us')).resolves.toMatchObject({ type: 'physical' });
  });
});
