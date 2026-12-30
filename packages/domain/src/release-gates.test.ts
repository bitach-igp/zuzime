// TST-ADM-002 (T-2294): the switch-on checklist, read by the API and the console from one place.
import { describe, expect, it } from 'vitest';
import { GATE_OUTCOMES, gatesFor, gateSigned, isMoneyFlag } from './release-gates.ts';

const COMMON = ['tests', 'contract7', 'security', 'disclosures', 'runbook', 'analytics', 'staff7', 'pilot14'];
const ids = (key: string) => gatesFor(key).map((g) => g.id);

describe('the switch-on checklist (T-2294)', () => {
  it('has eight gates for each flag, and two more for a flag that moves money', () => {
    expect(ids('esim.airalo')).toEqual(COMMON);
    for (const key of ['wallet.enabled', 'p2p.enabled', 'institutions.money', 'institutions.perDiemFunding', 'billing.monthlyFee']) {
      expect(isMoneyFlag(key)).toBe(true);
      expect(ids(key)).toEqual([...COMMON, 'pentest', 'bankDisclosures']);
    }
    for (const g of gatesFor('wallet.enabled')) expect(g.label && g.evidence).toBeTruthy();
  });

  it('a met gate is signed, a withdrawn one is not, and not_applicable signs staff7, pilot14 and analytics alone', () => {
    expect(GATE_OUTCOMES).toEqual(['met', 'not_applicable', 'withdrawn']);
    const signed = (outcome: (typeof GATE_OUTCOMES)[number]) => ids('wallet.enabled').filter((g) => gateSigned(g, outcome));
    expect(signed('met')).toEqual(ids('wallet.enabled'));
    expect(signed('withdrawn')).toEqual([]);
    expect(signed('not_applicable')).toEqual(['analytics', 'staff7', 'pilot14']);
  });
});
