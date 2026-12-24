// T-1970 (REQ-FX-001, REQ-ADM-002): finance ends a conversion from its `reserve_returned` case. One asks with what the vendor's statement
// shows, two others approve, and the page says how it ended. Over the console's memory data, through the page and its route.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminDataError, type AdminActor, type AdminData } from '../data/types.ts';
import { memoryAdminData } from '../data/memory.ts';
import { errorWords, reasonWords } from './view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown as AdminData, actor: undefined as unknown as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => held.actor }));

const FRED = { subject: 'fin-1', roles: ['admin', 'finance'] };
const FAY = { subject: 'fin-2', roles: ['admin', 'finance'] };
const FINN = { subject: 'fin-3', roles: ['admin', 'finance'] };
const OPS = { subject: 'ops-1', roles: ['admin', 'ops'] };

describe('T-1970 ending a conversion from its case', () => {
  let id: string;
  let transferId: string;
  beforeEach(async () => {
    held.data = memoryAdminData();
    held.actor = FRED;
    const c = (await held.data.listOpsCases({ kind: 'fx_conversion_unclear' }, FRED))[0]!;
    id = c.id;
    transferId = String(c.payload['transferId']);
  });
  const page = async (searchParams: Record<string, string> = {}) => {
    const { default: Page } = await import('../../app/ops/[caseId]/page.tsx');
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ caseId: id }), searchParams: Promise.resolve(searchParams) }));
  };
  const post = async (actor: AdminActor, fields: Record<string, string>) => {
    held.actor = actor;
    const { POST } = await import('../../app/ops/[caseId]/actions/route.ts');
    const r = await POST(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ caseId: id }) });
    return new URL(r.headers.get('location')!, 'https://admin.example').searchParams;
  };
  const ask = { action: 'fx_end_propose', key: 'form-key-1', vendorFilled: 'no', statementReference: 'ST-9', reason: 'The statement shows no fill' };
  const only = async () => (await held.data.listFxConversionEnds(transferId, FRED))[0]!;

  it('offers finance the request form, and nobody else', async () => {
    const html = await page();
    for (const part of ['value="fx_end_propose"', 'name="vendorFilled"', 'name="statementReference"', 'name="reason"']) expect(html).toContain(part);
    expect(html).not.toMatch(/name="vendorFilled"[^>]*checked/);
    held.actor = OPS;
    expect(await page()).not.toContain('fx_end_');
  });

  it('one asks, two others approve, and the conversion and the case end', async () => {
    expect((await post(FRED, ask)).get('done')).toBe('fx_asked');
    const made = await only();
    expect(made).toMatchObject({ transferId, vendorFilled: false, statementReference: 'ST-9', approvals: 0, required: 2, requestedBy: 'fin-1' });
    let html = await page();
    expect(html).toContain('0 of 2');
    expect(html).toContain('ST-9');
    expect(html).not.toContain('value="fx_end_approve"');
    expect(html).toContain('value="fx_end_reject"');
    expect((await post(FAY, { action: 'fx_end_approve', id: made.id })).get('done')).toBe('fx_approved');
    held.actor = FINN;
    expect(await page()).toContain('value="fx_end_approve"');
    expect((await post(FINN, { action: 'fx_end_approve', id: made.id })).get('done')).toBe('fx_ended');
    expect((await only()).ended?.state).toBe('failed');
    expect((await held.data.getOpsCase(id))!.status).toBe('resolved');
    html = await page();
    expect(html).toContain('ended as not converted');
    expect(html).not.toContain('value="fx_end_propose"');
    expect(html).not.toContain('value="fx_end_approve"');
  });

  it('turns a request down with a reason', async () => {
    await post(FRED, ask);
    const made = await only();
    expect((await post(FAY, { action: 'fx_end_reject', id: made.id, reason: 'Wrong statement' })).get('done')).toBe('fx_rejected');
    expect((await only()).status).toBe('rejected');
    expect((await held.data.getOpsCase(id))!.status).toBe('open');
  });

  it('words a refusal in the request\'s own terms, and sends nothing it cannot read', async () => {
    await post(FRED, ask);
    const made = await only();
    const own = (await post(FRED, { action: 'fx_end_approve', id: made.id })).get('error')!;
    expect(own).toBe('fx_FORBIDDEN');
    expect(await page({ error: own })).toContain(errorWords(own));
    expect(errorWords(own)).toContain('someone other than');
    await post(FAY, { action: 'fx_end_approve', id: made.id });
    expect((await post(FAY, { action: 'fx_end_approve', id: made.id })).get('error')).toBe('fx_SAME_APPROVER');
    const sent = vi.spyOn(held.data, 'proposeFxConversionEnd');
    for (const missing of ['key', 'vendorFilled', 'statementReference', 'reason']) expect((await post(FRED, { ...ask, [missing]: '' })).get('error'), missing).toBe('fx_missing');
    expect(sent).not.toHaveBeenCalled();
    vi.spyOn(held.data, 'approveFxConversionEnd').mockRejectedValue(new AdminDataError('UNAVAILABLE', 'No answer'));
    expect((await post(FINN, { action: 'fx_end_approve', id: made.id })).get('error')).toBe('fx_UNAVAILABLE');
    expect(errorWords('fx_UNAVAILABLE')).toContain('may or may not');
    for (const code of ['fx_CONFLICT', 'fx_INVALID', 'fx_NOT_FOUND', 'fx_missing']) expect(errorWords(code), code).toBeTruthy();
  });

  it('shows the fill the vendor gave, offers no "no fill" against it and words the refusal', async () => {
    const get = held.data.getOpsCase.bind(held.data);
    const c = (await get(id))!;
    vi.spyOn(held.data, 'getOpsCase').mockResolvedValue({ ...c, payload: { ...c.payload, vendorFill: { total: { minor: '3710', currency: 'ILS' }, rate: '3.710000' } } });
    const html = await page();
    expect(html).toContain('on record: a fill of');
    expect(html).toContain('37.10');
    expect(html).toContain('3.710000');
    expect(html).toMatch(/<input type="radio"[^>]*disabled=""[^>]*value="no"/);
    expect(html).not.toMatch(/<input type="radio"[^>]*disabled=""[^>]*value="yes"/);
    for (const reason of ['fill_known', 'settlement_in_force']) {
      vi.spyOn(held.data, 'proposeFxConversionEnd').mockRejectedValueOnce(new AdminDataError('CONFLICT', 'refused', reason));
      expect((await post(FRED, ask)).get('error'), reason).toBe(`fx_${reason}`);
    }
    expect(errorWords('fx_fill_known')).toContain('on record is a fill');
    expect(errorWords('fx_settlement_in_force')).toContain('settlement journal first');
  });

  it('keeps the form on a case closed by hand, until the conversion has ended', async () => {
    await held.data.decideOpsCase(id, 'dismissed', 'closed by hand', (await held.data.getOpsCase(id))!.version, FAY, new Date());
    expect(await page()).toContain('value="fx_end_propose"');
    expect((await post(FRED, ask)).get('done')).toBe('fx_asked');
    expect((await held.data.getOpsCase(id))!.status).toBe('open');
  });

  it('says plainly that an approved request that did not end cannot be withdrawn', async () => {
    await post(FRED, ask);
    const made = await only();
    vi.spyOn(held.data, 'listFxConversionEnds').mockResolvedValue([{ ...made, status: 'approved', approvals: 2 }]);
    expect(await page()).toContain('cannot be withdrawn');
    expect(await page()).toContain('value="fx_end_propose"');
  });

  it('says in words why each of these cases is open', () => {
    expect(reasonWords('reserve_returned')).toContain('returned by a ledger correction');
    expect(reasonWords('filled_after_end')).toContain('Nothing is booked');
    expect(reasonWords('settlement_reversed')).toContain('correct the reserve journal');
  });
});
