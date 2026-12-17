// T-1664: what the console home reads. Alerts and complaints are read only when the roles may see them (the same
// AREAS entries the navigation uses); the API stays the gate, so a FORBIDDEN answer is "restricted" too.
import { AdminDataError } from '../data/types.ts';
import type { AdminData, Alert, Complaint } from '../data/types.ts';
import { visibleAreas } from './nav.ts';

export type Restricted = 'restricted';

export interface HomeReads {
  alerts: Alert[] | Restricted;
  complaints: Complaint[] | Restricted;
  bindings: Awaited<ReturnType<AdminData['listBindings']>>;
  flags: Awaited<ReturnType<AdminData['listFlags']>>;
}

async function gated<T>(allowed: boolean, read: () => Promise<T>): Promise<T | Restricted> {
  if (!allowed) return 'restricted';
  try {
    return await read();
  } catch (e) {
    if (e instanceof AdminDataError && e.code === 'FORBIDDEN') return 'restricted';
    throw e;
  }
}

export async function readHome(data: Pick<AdminData, 'listAlerts' | 'listComplaints' | 'listBindings' | 'listFlags'>, roles: readonly string[]): Promise<HomeReads> {
  const codes = new Set(visibleAreas(roles).map((a) => a.code));
  const [alerts, complaints, bindings, flags] = await Promise.all([
    gated(codes.has('A02'), () => data.listAlerts()),
    gated(codes.has('A03'), () => data.listComplaints()),
    data.listBindings(),
    data.listFlags(),
  ]);
  return { alerts, complaints, bindings, flags };
}
