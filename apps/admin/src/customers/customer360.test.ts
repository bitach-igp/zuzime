import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { money } from '@zuz/domain';
import { memoryAdminData } from '../data/memory.ts';
import type { CustomerRecord } from '../data/types.ts';
import { customer360, maskEmail, maskPhone } from './customer360.ts';

const now = new Date('2026-11-01T09:00:00Z');

describe('Customer 360 (T-0901)', () => {
  it('masks contact details and never carries a PAN', async () => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    const c = await data.getCustomer(first!.partyId);
    const v = customer360(c!, now);
    expect(v.phoneMasked).toBe('•••• 4567');
    expect(v.emailMasked).toBe('n••@example.com');
    expect(JSON.stringify(v)).not.toContain('+972501234567');
    expect(maskPhone('+12125550123')).toBe('•••• 0123');
    expect(maskPhone('junk')).toBe('••••');
    expect(maskEmail(undefined)).toBeUndefined();
  });

  it('summarises balances as the member sees them (available) and with holds added (total), lists only open cases and active grants, and raises flags', async () => {
    const data = memoryAdminData();
    const [noa] = await data.searchCustomers('+97250');
    const c = (await data.getCustomer(noa!.partyId))!;
    c.restrictedUntil = '2026-11-02T00:00:00Z';
    c.cards[0]!.status = 'frozen';
    c.grants.push({ id: 'g-old', clientName: 'Old Bot', scopes: ['balances:read'], revokedAt: '2026-10-01T00:00:00Z' });
    const v = customer360(c, now);
    expect(v.balances).toEqual([
      { id: 'acc-usd', currency: 'USD', available: '$125.50', holds: '$0.00', total: '$125.50' },
      { id: 'acc-ils', currency: 'ILS', available: '₪340.00', holds: '₪25.00', total: '₪365.00' },
    ]);
    expect(v.flags).toEqual(['recovery_hold', 'card_frozen', 'open_case']);
    expect(v.openCases.map((k) => k.id)).toEqual(['case-1']);
    expect(v.activeGrants.map((g) => g.id)).toEqual(['grant-1']);
    expect(v.audit[0]?.action).toBe('card.unfrozen');
  });

  it('carries the risk level only when the record has one (T-1913)', async () => {
    const data = memoryAdminData();
    const [noa] = await data.searchCustomers('noa');
    const c = (await data.getCustomer(noa!.partyId))!;
    expect(customer360(c, now)).not.toHaveProperty('riskTier');
    expect(customer360({ ...c, riskTier: 'trusted' }, now).riskTier).toBe('trusted');
  });

  it('search matches name, phone, email or id and returns summaries only', async () => {
    const data = memoryAdminData();
    expect((await data.searchCustomers('dana@example.com')).map((c) => c.displayName)).toEqual(['Dana Example']);
    expect(await data.searchCustomers('nobody')).toEqual([]);
    expect(Object.keys((await data.searchCustomers(''))[0]!)).not.toContain('accounts');
  });
});

// T-1529: fee authorizations are a read-only section; the holder kind and signer role are shown, the IP and device never.
describe('Customer 360 fee authorizations (T-1529)', () => {
  type Row = CustomerRecord['feeAuthorizations'][number];
  const live: Row = { id: 'fa-2', holderKind: 'member_enrolment', institutionName: 'Yeshivat Example', signerRole: 'member', agreementVersion: 2, fee: money(500n, 'USD'), grantedAt: '2026-10-10T09:00:00Z' };
  const gone: Row = { id: 'fa-1', holderKind: 'institution', institutionName: 'Beit Example', signerRole: 'institution_signatory', agreementVersion: 1, fee: money(0n, 'USD'), grantedAt: '2026-10-05T09:00:00Z', revokedAt: '2026-10-10T09:00:00Z', revocationReason: 'superseded' };
  const noa = async () => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    return (await data.getCustomer(first!.partyId))!;
  };

  it('C5: maps the rows with the holder, the signer role, the version and the fee, "Live" for no revocation and the reason label otherwise', async () => {
    const c = await noa();
    c.feeAuthorizations = [live, gone, { ...gone, id: 'fa-0', holderKind: 'member_enrolment', signerRole: 'member', revocationReason: 'account_closed' }];
    const v = customer360(c, now);
    expect(v.feeAuthorizations).toEqual([
      { id: 'fa-2', holder: 'Member at Yeshivat Example', signedAs: 'Member', version: 2, fee: '$5.00', granted: '2026-10-10', status: 'Live' },
      { id: 'fa-1', holder: 'Institution Beit Example', signedAs: 'Institution signatory', version: 1, fee: '$0.00', granted: '2026-10-05', status: 'Revoked 2026-10-10 (superseded)' },
      { id: 'fa-0', holder: 'Member at Beit Example', signedAs: 'Member', version: 1, fee: '$0.00', granted: '2026-10-05', status: 'Revoked 2026-10-10 (account closed)' },
    ]);
    expect(JSON.stringify(v.feeAuthorizations)).not.toMatch(/ip|device/i);
  });

  it('C5: the memory data source returns an empty list', async () => {
    const data = memoryAdminData();
    for (const s of await data.searchCustomers('')) expect((await data.getCustomer(s.partyId))!.feeAuthorizations).toEqual([]);
  });

  const renderPage = async (rows: Row[]) => {
    const data = memoryAdminData();
    const [first] = await data.searchCustomers('noa');
    const c = (await data.getCustomer(first!.partyId))!;
    c.feeAuthorizations = rows;
    vi.resetModules();
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => ({ getCustomer: async () => c }) }));
    const { default: CustomerPage } = await import('../../app/customers/[id]/page.tsx');
    return renderToStaticMarkup(await CustomerPage({ params: Promise.resolve({ id: c.partyId }) }));
  };

  it('C6: the page renders the section with its rows, and the empty state', async () => {
    const html = await renderPage([live, gone]);
    expect(html).toContain('Fee authorizations');
    expect(html).toContain('Member at Yeshivat Example');
    expect(html).toContain('Institution signatory');
    expect(html).toContain('Live');
    expect(html).toContain('Revoked 2026-10-10 (superseded)');
    expect(html).not.toMatch(/IP address|device/i);
    const empty = await renderPage([]);
    expect(empty).toContain('Fee authorizations');
    expect(empty).toMatch(/Fee authorizations<\/h2><p class="muted">None<\/p>/);
  });
});
