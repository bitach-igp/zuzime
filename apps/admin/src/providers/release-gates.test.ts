import { describe, expect, it } from 'vitest';
import { gatesFor as domainGatesFor } from '@zuz/domain';
import { PORTS } from '@zuz/ports';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError } from '../data/types.ts';
import { providerRows } from './bindings.ts';
import { evaluateFlip, gatesFor } from './release-gates.ts';

const now = new Date('2026-11-01T09:00:00Z');
const ops1 = { subject: 'admin:ops-1', roles: ['ops'] };
const ops2 = { subject: 'admin:ops-2', roles: ['ops'] };

describe('release gates (T-0902)', () => {
  it('money flags carry the pentest and bank-disclosure gates on top of the eight common ones', () => {
    expect(gatesFor('esim.airalo').map((g) => g.id)).toEqual(['tests', 'contract7', 'security', 'disclosures', 'runbook', 'analytics', 'staff7', 'pilot14']);
    expect(gatesFor('wallet.enabled').map((g) => g.id)).toContain('pentest');
    expect(gatesFor('p2p.enabled').map((g) => g.id)).toContain('bankDisclosures');
    // T-2305: funding beneficiaries' per-diems is a money flag of its own.
    expect(gatesFor('institutions.perDiemFunding').map((g) => g.id)).toEqual(gatesFor('institutions.money').map((g) => g.id));
  });

  it('the checklist is the one of @zuz/domain, which the API reads too (T-2294)', () => {
    expect(gatesFor).toBe(domainGatesFor);
  });

  it('a flip to on is ready only with every gate ticked and two distinct approvers; off never waits on gates', () => {
    const all = gatesFor('esim.airalo').map((g) => g.id);
    expect(evaluateFlip('esim.airalo', all.slice(0, 7), ['a', 'b'])).toMatchObject({ gatesComplete: false, missing: ['pilot14'], ready: false });
    expect(evaluateFlip('esim.airalo', all, ['a', 'a'])).toMatchObject({ gatesComplete: true, approvals: 1, ready: false });
    expect(evaluateFlip('esim.airalo', all, ['a', 'b'])).toMatchObject({ ready: true });
    expect(evaluateFlip('wallet.enabled', [], ['a', 'b'], false)).toMatchObject({ gatesComplete: true, ready: true });
  });

  it('two-person flip: propose, a different admin approves, the flag turns on and the audit log says who', async () => {
    const data = memoryAdminData();
    for (const g of gatesFor('esim.airalo')) await data.tickGate('esim.airalo', g.id, true, ops1, now);
    await data.proposeFlip('esim.airalo', true, ops1, now);
    await expect(data.approveFlip('esim.airalo', ops1, now)).rejects.toBeInstanceOf(AdminDataError);
    const f = await data.approveFlip('esim.airalo', ops2, now);
    expect(f).toMatchObject({ on: true, pendingFlip: undefined, lastChangedBy: 'admin:ops-1+admin:ops-2' });
    const log = await data.auditLog();
    expect(log[0]).toMatchObject({ actor: 'admin:ops-2', action: 'flag.flip.applied', subject: 'esim.airalo' });
  });

  it('a flip to on with unticked gates is refused at proposal; the kill switch is immediate and single-person', async () => {
    const data = memoryAdminData();
    await expect(data.proposeFlip('insurance.coverGenius', true, ops1, now)).rejects.toMatchObject({ code: 'GATES_INCOMPLETE' });
    expect((await data.getFlag('auth.passkey.primary'))?.on).toBe(true);
    const off = await data.killSwitch('auth.passkey.primary', ops1, now);
    expect(off).toMatchObject({ on: false, lastChangedBy: 'admin:ops-1' });
    expect((await data.auditLog())[0]).toMatchObject({ action: 'flag.kill_switch', subject: 'auth.passkey.primary' });
  });

  it('provider rows show the binding, gate progress and a status per port in each market (T-0913)', async () => {
    const data = memoryAdminData();
    const rows = providerRows(await data.listBindings(), await data.listFlags());
    // One row per port in each market; the count follows the catalogue (21 ports since InstitutionBankingPort, T-0647).
    expect(rows).toHaveLength(PORTS.length * 2);
    expect(rows.filter((r) => r.capability === 'kyb').map((r) => r.market).sort()).toEqual(['IL', 'US']);
    const billing = rows.find((r) => r.capability === 'billing' && r.market === 'IL')!;
    // The three billing flags default off (T-0736), so a Stripe-bound IL row is blocked on its gates, not live.
    expect(billing).toMatchObject({ binding: 'stripe', status: 'blocked', contractGreenNights: 9 });
    // Flags are club-wide, so both markets' rows show billing.stripe off; the US still binds the simulator, so
    // its row says so (T-0916).
    const us = rows.find((r) => r.capability === 'billing' && r.market === 'US')!;
    expect(us).toMatchObject({ binding: 'simulator', status: 'simulator', contractGreenNights: 0 });
    expect(us.flags).toContainEqual(expect.objectContaining({ key: 'billing.stripe', on: false }));
    const esim = rows.find((r) => r.capability === 'esim' && r.market === 'IL')!;
    expect(esim).toMatchObject({ binding: 'simulator', status: 'simulator', flags: [expect.objectContaining({ key: 'esim.airalo', on: false, gatesTicked: 0, gatesTotal: 8 }), expect.anything()] });
  });

  it('a market with no bindings (no API configured for it) has no rows, so IL-only shows no US simulator rows (T-1180)', async () => {
    const data = memoryAdminData();
    const ilOnly = (await data.listBindings()).filter((b) => b.market === 'IL');
    const rows = providerRows(ilOnly, await data.listFlags());
    expect(rows).toHaveLength(PORTS.length);
    expect(new Set(rows.map((r) => r.market))).toEqual(new Set(['IL']));
  });
});
