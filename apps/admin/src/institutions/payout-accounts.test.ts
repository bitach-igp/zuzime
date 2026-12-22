// T-1798 (REQ-INS-012): an institution's payout account is recorded by one compliance member and approved by another. The real
// pages and the real route handler run over the memory binding; only the data binding and the signed-in actor are faked.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import InstitutionPage from '../../app/institutions/[id]/page.tsx';
import PayoutAccountsPage from '../../app/institutions/[id]/payout-accounts/page.tsx';
import { POST } from '../../app/institutions/[id]/payout-accounts/actions/route.ts';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, PayoutOutcomeUnknownError, type AdminActor, type AdminData, type PayoutAccountRow } from '../data/types.ts';
import { canApprove, parsePayoutForm, payoutErrorWords } from './payout-accounts.ts';

const session = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'cmp-1', roles: ['compliance'] } as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => session.actor }));

const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const CLEO: AdminActor = { subject: 'cmp-1', roles: ['compliance'] };
const CARL: AdminActor = { subject: 'cmp-2', roles: ['compliance'] };
const FINA: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const NOW = new Date('2026-12-22T09:00:00Z');
const IBAN = 'IL620108000000099999999';
const SPACED = 'il62 0108-0000 0009 9999 999';
const good = { iban: SPACED, holderName: ' Yeshivat  Example ', evidenceRef: ' drive:bank-letter ', key: 'form-key-1' };

const post = async (fields: Record<string, string>) => {
  const res = await POST(new Request('https://admin.example/actions', { method: 'POST', body: new URLSearchParams(fields) }), { params: Promise.resolve({ id: YESHIVA }) });
  return { status: res.status, location: res.headers.get('location') };
};
const back = (query: string) => ({ status: 303, location: `/institutions/${YESHIVA}/payout-accounts?${query}` });
const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(await PayoutAccountsPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve(query) }));

let data: AdminData;
beforeEach(() => {
  data = memoryAdminData();
  session.data = data;
  session.actor = { ...CLEO };
});

describe('the record form (T-1798)', () => {
  it('refuses blank and over-long fields, each with its code, and strips spaces from the IBAN', () => {
    expect(parsePayoutForm({})).toEqual({ ok: false, problems: ['iban', 'holder', 'evidence'] });
    expect(parsePayoutForm({ iban: ' - ', holderName: '  ', evidenceRef: ' ' })).toEqual({ ok: false, problems: ['iban', 'holder', 'evidence'] });
    expect(parsePayoutForm({ iban: 'I'.repeat(41), holderName: 'x'.repeat(71), evidenceRef: 'e'.repeat(501) })).toEqual({ ok: false, problems: ['iban_long', 'holder_long', 'evidence_long'] });
    expect(parsePayoutForm({ ...good, holderName: 'x'.repeat(70), evidenceRef: 'e'.repeat(500) }).ok).toBe(true);
    expect(parsePayoutForm(good)).toEqual({ ok: true, input: { iban: IBAN, holderName: 'Yeshivat Example', evidenceRef: 'drive:bank-letter', key: 'form-key-1' } });
  });

  it('approval is for a compliance member who did not record a pending account', () => {
    const a: PayoutAccountRow = { id: 'a', currency: 'ILS', ibanMasked: 'IL62 •••• 9999', holderName: 'h', evidenceRef: 'e', status: 'pending', recordedBy: 'cmp-1', recordedAt: NOW.toISOString() };
    expect(canApprove(a, CLEO)).toBe(false);
    expect(canApprove(a, CARL)).toBe(true);
    expect(canApprove(a, FINA)).toBe(false);
    expect(canApprove({ ...a, status: 'active' }, CARL)).toBe(false);
    expect(canApprove({ ...a, status: 'superseded' }, CARL)).toBe(false);
  });
});

describe('the payout accounts page and its actions (T-1798)', () => {
  const record = (over: Record<string, string> = {}) => post({ action: 'record', ...good, ...over });
  const first = async () => (await data.listPayoutAccounts(YESHIVA, CLEO))[0]!;

  it('is linked from the institution page', async () => {
    const html = renderToStaticMarkup(await InstitutionPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(`href="/institutions/${YESHIVA}/payout-accounts"`);
  });

  it('records, shows the masked number only, and tells the recorder who has to approve', async () => {
    expect(await record()).toEqual(back('done=recorded'));
    const html = await render({ done: 'recorded' });
    expect(html).toContain('IL62 •••• 9999');
    expect(html).toContain('Yeshivat Example');
    expect(html).toContain('drive:bank-letter');
    expect(html).not.toContain(IBAN);
    expect(html).toContain('a different compliance member has to approve it');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('payouts stop until it is approved');
    expect(JSON.stringify(await data.auditLog())).not.toMatch(/0108|99999/);
  });

  it('gives another compliance member an Approve tied to that record, and no forms to finance', async () => {
    await record();
    session.actor = { ...CARL };
    const html = await render();
    const account = await first();
    expect(html).toContain(`name="accountId" value="${account.id}"`);
    expect(html).toMatch(/aria-label="Approve this account"[\s\S]*IL62 •••• 9999/);
    session.actor = { ...FINA };
    const finance = await render();
    expect(finance).toContain('IL62 •••• 9999');
    expect(finance).not.toContain('<form');
    session.actor = { ...CARL };
    expect(await post({ action: 'approve', accountId: account.id })).toEqual(back('done=approved'));
    expect((await first()).status).toBe('active');
  });

  it('answers the recorder’s own approval in words', async () => {
    await record();
    expect(await post({ action: 'approve', accountId: (await first()).id })).toEqual(back('error=SAME_APPROVER'));
    expect(payoutErrorWords('SAME_APPROVER')).toContain('different compliance member');
    expect((await first()).status).toBe('pending');
  });

  it('approves nothing when the account was replaced after the page was read', async () => {
    await record();
    const read = await first();
    await record({ iban: 'IL170108000000012345678', key: 'form-key-2' });
    session.actor = { ...CARL };
    expect(await post({ action: 'approve', accountId: read.id })).toEqual(back('error=REPLACED'));
    // Someone else may have approved it before it was replaced, so the words speak of this request only.
    expect(payoutErrorWords('REPLACED')).toContain('your approval was not sent');
    expect((await data.listPayoutAccounts(YESHIVA, CARL)).map((a) => a.status)).toEqual(['pending', 'superseded']);
    expect(await post({ action: 'approve', accountId: 'no-such-account' })).toEqual(back('error=NOT_FOUND'));
  });

  it('says so when the account was replaced while the approval was being sent', async () => {
    await record();
    const read = await first();
    session.actor = { ...CARL };
    session.data = { ...data, approvePayoutAccount: async () => ({ ...read, status: 'superseded' as const }) };
    expect(await post({ action: 'approve', accountId: read.id })).toEqual(back('error=REPLACED_SINCE'));
    expect(payoutErrorWords('REPLACED_SINCE')).toContain('not where payouts go');
  });

  it('answers a failed form with codes and no part of the typed IBAN in the location', async () => {
    const answers: { location: string | null }[] = [await record({ evidenceRef: '' }), await record({ holderName: 'Somebody Else' }), await record({ iban: 'IL62999' })];
    expect(answers).toEqual([back('problem=evidence'), back('error=HOLDER_REFUSED'), back('error=IBAN_REFUSED')]);
    for (const [error, code] of [
      [new AdminDataError('INVALID', IBAN, 'registeredName'), 'NO_REGISTERED_NAME'],
      [new AdminDataError('INVALID', IBAN), 'INVALID'],
      [new AdminDataError('CONFLICT', IBAN), 'RECORD_CONFLICT'],
      [new AdminDataError('FORBIDDEN', IBAN), 'FORBIDDEN'],
      [new PayoutOutcomeUnknownError(IBAN), 'RECORD_UNKNOWN'],
    ] as const) {
      session.data = { ...data, recordPayoutAccount: async () => Promise.reject(error) };
      expect(await record()).toEqual(back(`error=${code}`));
    }
    for (const a of answers) expect(a.location).not.toMatch(/IL62|il62|0108|9999/);
    expect(await render({ problem: 'iban,holder' })).toContain('role="alert"');
  });

  it('lets a step-up request through to the wrapper', async () => {
    session.data = { ...data, recordPayoutAccount: async () => Promise.reject(new StepUpRequiredError('confirm')) };
    expect(await record()).toEqual(back('error=STEP_UP_REQUIRED'));
  });

  it('claims neither way when no answer came, and nothing approved when the read before it failed', async () => {
    await record();
    const read = await first();
    session.actor = { ...CARL };
    session.data = { ...data, approvePayoutAccount: async () => Promise.reject(new PayoutOutcomeUnknownError('no answer')) };
    expect(await post({ action: 'approve', accountId: read.id })).toEqual(back('error=APPROVE_UNKNOWN'));
    session.data = { ...data, listPayoutAccounts: async () => Promise.reject(new TypeError('fetch failed')) };
    expect(await post({ action: 'approve', accountId: read.id })).toEqual(back('error=APPROVE_NOT_SENT'));
    for (const code of ['RECORD_UNKNOWN', 'APPROVE_UNKNOWN']) {
      expect(payoutErrorWords(code)).toContain('we do not know whether');
      expect(payoutErrorWords(code)).toContain('before trying again');
      expect(payoutErrorWords(code)).not.toMatch(/nothing was/i);
    }
    expect(payoutErrorWords('anything else')).not.toMatch(/nothing was/i);
  });
});
