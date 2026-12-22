// CardIssuingPort contract (TST-CRD-001/002/004/009 at the port layer; the adapter for ADR-006's
// processor must pass it against the sandbox before card.virtual turns on).
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { CardIssuingError, type CardControls, type CardIssuingPort, type CardShipTo } from './card-issuing.ts';

export interface CardIssuingContractOptions {
  kycSessionId: string;
  outageKycSessionId?: string;
  /** Builds a signed JIT authorisation for a card with the given amount (minor USD). */
  jitRequest: (port: CardIssuingPort, cardId: string, amountMinor: bigint, extra?: { tokenId?: string; agentic?: boolean }) => Promise<{ headers: Record<string, string>; rawBody: string }>;
}

const controls: CardControls = { blockedMccs: ['7995'], atm: false, online: true, agentPurchases: 'off' };
const US: CardShipTo = { name: 'Dana Example', line1: '1 Main St', line2: 'Apt 4', city: 'Brooklyn', region: 'NY', postalCode: '11201', country: 'US' };
const IL: CardShipTo = { name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' };
const LUHN = /\b(?:\d[ -]?){13,19}\b/;

export function cardIssuingContract(name: string, make: () => CardIssuingPort, opts: CardIssuingContractOptions): void {
  describe(`CardIssuingPort contract: ${name}`, () => {
    it('issues an active virtual card idempotently', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p1', kycSessionId: opts.kycSessionId }, 'ch-1');
      const a = await port.issueCard({ cardholderId, type: 'virtual', controls }, 'card-1');
      const b = await port.issueCard({ cardholderId, type: 'virtual', controls }, 'card-1');
      expect(b.cardId).toBe(a.cardId);
      expect(a.status).toBe('active');
      expect(a.last4).toMatch(/^.{4}$/);
    });

    it('never exposes a PAN: card objects and detail tokens contain no 13–19 digit sequence (REQ-CRD-002)', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p2', kycSessionId: opts.kycSessionId }, 'ch-2');
      const card = await port.issueCard({ cardholderId, type: 'virtual', controls }, 'card-2');
      const token = await port.showDetailsToken(card.cardId);
      expect(JSON.stringify(card)).not.toMatch(LUHN);
      expect(JSON.stringify(token)).not.toMatch(LUHN);
      expect(token.token).toBeTruthy();
    });

    it('freeze and unfreeze change status; a closed card cannot be reopened', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p3', kycSessionId: opts.kycSessionId }, 'ch-3');
      const card = await port.issueCard({ cardholderId, type: 'virtual', controls }, 'card-3');
      expect((await port.setStatus(card.cardId, 'frozen', 'f-1')).status).toBe('frozen');
      expect((await port.setStatus(card.cardId, 'active', 'f-2')).status).toBe('active');
      await port.setStatus(card.cardId, 'closed', 'f-3');
      await expect(port.setStatus(card.cardId, 'active', 'f-4')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });

    it('physical cards ship inactive with tracking and activate with last4 (REQ-CRD-009)', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p4', kycSessionId: opts.kycSessionId }, 'ch-4');
      const card = await port.issueCard({ cardholderId, type: 'physical', controls, shipTo: IL }, 'card-4');
      expect(card.status).toBe('inactive');
      expect(card.shipping?.trackingUrl).toMatch(/^https:\/\//);
      await expect(port.activate(card.cardId, { last4: '0000' }, 'a-0')).rejects.toBeInstanceOf(CardIssuingError);
      const active = await port.activate(card.cardId, { last4: card.last4 }, 'a-1');
      expect(active.status).toBe('active');
      expect(active.shipping?.activatedAt).toBeTruthy();
    });

    it('issues a physical card to a full US or IL address, and a repeat of the key gives the same card', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p7', kycSessionId: opts.kycSessionId }, 'ch-7');
      for (const shipTo of [US, IL].filter((a) => (port.shipToCountries ?? ['US', 'IL']).includes(a.country))) {
        const a = await port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, `card-7-${shipTo.country}`);
        const b = await port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, `card-7-${shipTo.country}`);
        expect(a.type).toBe('physical');
        expect(b.cardId).toBe(a.cardId);
      }
    });

    it('makes one cardholder and one card for calls with one key running at once', async () => {
      const port = make();
      const holders = await Promise.all([1, 2].map(() => port.createCardholder({ partyId: 'p9', kycSessionId: opts.kycSessionId }, 'ch-9')));
      expect(holders[1]!.cardholderId).toBe(holders[0]!.cardholderId);
      const cardholderId = holders[0]!.cardholderId;
      const shipTo = (port.shipToCountries ?? ['US']).includes('US') ? US : IL;
      const cards = await Promise.all([1, 2].map(() => port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, 'card-9')));
      expect(cards[1]!.cardId).toBe(cards[0]!.cardId);
    });

    it('answers a repeated key with other input by the first card or IDEMPOTENCY_CONFLICT, never by another card', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p10', kycSessionId: opts.kycSessionId }, 'ch-10');
      const shipTo = (port.shipToCountries ?? ['US']).includes('US') ? US : IL;
      const first = await port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, 'card-10');
      const again = await port.issueCard({ cardholderId, type: 'physical', controls, shipTo: { ...shipTo, line1: '2 Other St' } }, 'card-10').then(
        (c) => c.cardId,
        (e: unknown) => (e as CardIssuingError).code,
      );
      expect([first.cardId, 'IDEMPOTENCY_CONFLICT']).toContain(again);
    });

    it('holds nothing under the key of a refused call: the same key with corrected details makes the card', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p11', kycSessionId: opts.kycSessionId }, 'ch-11');
      const shipTo = (port.shipToCountries ?? ['US']).includes('US') ? US : IL;
      await expect(port.issueCard({ cardholderId, type: 'physical', controls }, 'card-11')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(port.issueCard({ cardholderId, type: 'physical', controls, shipTo }, 'card-11')).resolves.toMatchObject({ type: 'physical', cardholderId });
    });

    it('answers a repeated cardholder key with the first cardholder, also with other input', async () => {
      const port = make();
      const first = await port.createCardholder({ partyId: 'p12', kycSessionId: opts.kycSessionId }, 'ch-12');
      const again = await port.createCardholder({ partyId: 'p12', kycSessionId: `${opts.kycSessionId}-later` }, 'ch-12');
      expect(again.cardholderId).toBe(first.cardholderId);
    });

    it('refuses a physical card without an address and a virtual card with one', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p8', kycSessionId: opts.kycSessionId }, 'ch-8');
      await expect(port.issueCard({ cardholderId, type: 'physical', controls }, 'card-8a')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      await expect(port.issueCard({ cardholderId, type: 'virtual', controls, shipTo: US }, 'card-8b')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });

    it('declares ship-to countries as a non-empty subset of US and IL, or nothing (REQ-CRD-010)', () => {
      const declared = make().shipToCountries;
      if (declared === undefined) return; // the default: US and IL
      expect(declared.length).toBeGreaterThan(0);
      for (const c of declared) expect(['US', 'IL']).toContain(c);
      expect(new Set(declared).size).toBe(declared.length);
    });

    it('parses a signed JIT request with Money amounts and rejects a bad signature', async () => {
      const port = make();
      const { cardholderId } = await port.createCardholder({ partyId: 'p5', kycSessionId: opts.kycSessionId }, 'ch-5');
      const card = await port.issueCard({ cardholderId, type: 'virtual', controls }, 'card-5');
      const req = await opts.jitRequest(port, card.cardId, 1250n, { tokenId: 'tok_1' });
      const parsed = await port.parseAuthorization(req.headers, req.rawBody);
      expect(parsed.cardId).toBe(card.cardId);
      expect(parsed.amount).toEqual(money(1250n, 'USD'));
      expect(parsed.tokenId).toBe('tok_1');
      await expect(port.parseAuthorization({ 'x-sim-signature': 'forged', 'x-signature': 'forged' }, req.rawBody)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    });

    it('encodes approve and decline decisions', () => {
      const port = make();
      expect(port.encodeDecision({ approve: true, holdAmount: money(1n, 'USD') }).status).toBe(200);
      expect(JSON.stringify(port.encodeDecision({ approve: false, reason: 'CARD_FROZEN' }).body)).toContain('CARD_FROZEN');
    });

    if (opts.outageKycSessionId) {
      it('surfaces outages as PROVIDER_UNAVAILABLE', async () => {
        await expect(make().createCardholder({ partyId: 'p6', kycSessionId: opts.outageKycSessionId! }, 'ch-6')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      });
    }
  });
}
