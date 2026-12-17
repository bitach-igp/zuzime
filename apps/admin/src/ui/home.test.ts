// T-1664: the console home reads only what the signed-in roles may see.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AdminDataError } from '../data/types.ts';
import type { Alert, Complaint } from '../data/types.ts';
import { readHome } from './home.ts';

const ALERTS = [{ id: 'a1' }] as unknown as Alert[];
const COMPLAINTS = [{ id: 'c1' }] as unknown as Complaint[];

function stub(over: { listAlerts?: () => Promise<Alert[]> } = {}) {
  const listAlerts = vi.fn(over.listAlerts ?? (async () => ALERTS));
  const listComplaints = vi.fn(async () => COMPLAINTS);
  const listBindings = vi.fn(async () => []);
  const listFlags = vi.fn(async () => []);
  return { data: { listAlerts, listComplaints, listBindings, listFlags }, listAlerts, listComplaints, listBindings, listFlags };
}

describe('readHome (T-1664)', () => {
  it('support: alerts are restricted and never asked; the rest is read', async () => {
    const s = stub();
    const h = await readHome(s.data, ['support']);
    expect(s.listAlerts).not.toHaveBeenCalled();
    expect(h.alerts).toBe('restricted');
    expect(h.complaints).toEqual(COMPLAINTS);
    expect(s.listBindings).toHaveBeenCalledTimes(1);
    expect(s.listFlags).toHaveBeenCalledTimes(1);
  });

  it.each([['compliance'], ['finance'], ['admin']])('%s: alerts are read once and come back', async (role) => {
    const s = stub();
    const h = await readHome(s.data, [role]);
    expect(s.listAlerts).toHaveBeenCalledTimes(1);
    expect(h.alerts).toEqual(ALERTS);
  });

  it('a FORBIDDEN answer to an allowed read is restricted, not thrown', async () => {
    const s = stub({ listAlerts: async () => { throw new AdminDataError('FORBIDDEN', 'Needs one of: finance'); } });
    expect((await readHome(s.data, ['finance'])).alerts).toBe('restricted');
  });

  it('any other error is thrown', async () => {
    await expect(readHome(stub({ listAlerts: async () => { throw new AdminDataError('UNAVAILABLE', 'down'); } }).data, ['finance'])).rejects.toThrow('down');
    await expect(readHome(stub({ listAlerts: async () => { throw new Error('boom'); } }).data, ['finance'])).rejects.toThrow('boom');
  });

  it('no roles: neither alerts nor complaints are read', async () => {
    const s = stub();
    const h = await readHome(s.data, []);
    expect(s.listAlerts).not.toHaveBeenCalled();
    expect(s.listComplaints).not.toHaveBeenCalled();
    expect(h.alerts).toBe('restricted');
    expect(h.complaints).toBe('restricted');
  });
});

describe('the home page (T-1664)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const page = fs.readFileSync(path.resolve(here, '../../app/page.tsx'), 'utf8');
  it('reads through readHome with the actor, never the lists directly', () => {
    expect(page).toContain('currentActor()');
    expect(page).toContain('readHome(');
    for (const call of ['listAlerts', 'listComplaints', 'listBindings', 'listFlags']) expect(page).not.toContain(call);
  });
});
