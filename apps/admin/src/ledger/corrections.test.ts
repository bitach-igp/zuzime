// T-1810 (REQ-LED-001, REQ-ADM-002): a ledger correction in the console. Finance proposes the reversal of one journal, two other finance
// people approve it, and the page follows it to its reversing journal. A write with no clear answer is never told as done or as failed.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import type * as Types from '../data/types.ts';
import type { AdminActor, AdminData, LedgerCorrectionRow, LedgerJournal } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { approvalsWords, canApprove, canPost, canPropose, canReject, correctionDoneWords, correctionErrorWords, neededWords, parseProposal, parseReason, problemWords, stateWords } from './corrections.ts';

const NOW = new Date('2026-12-23T09:00:00Z');
const ID = '01932e5a-0000-7000-8000-0000000f0001';
const JOURNAL = '01932e5a-0000-7000-8000-0000000e0001';
const REVERSAL = '01932e5a-0000-7000-8000-0000000e0009';
const FAY: AdminActor = { subject: '01932e5a-0000-7000-8000-00000000fa01', roles: ['finance'] };
const FRED: AdminActor = { subject: '01932e5a-0000-7000-8000-00000000fa02', roles: ['finance'] };
const ADA: AdminActor = { subject: 'adm-1', roles: ['admin'] };

const open: LedgerCorrectionRow = { id: ID, journalId: JOURNAL, reason: 'Loaded twice <b>', status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: FAY.subject, expiresAt: '2026-12-30T09:00:00.000Z' };
const unposted: LedgerCorrectionRow = { ...open, status: 'approved', approvals: 2 };
const posted: LedgerCorrectionRow = { ...unposted, reversal: { journalId: REVERSAL, effectiveAt: '2026-12-23T08:00:00.000Z' } };
const past = new Date(open.expiresAt);

describe('ledger correction rules on the screen (T-1810)', () => {
  it('takes a reason of 1 to 500 characters and one whole journal id', () => {
    const form = { journalId: JOURNAL, reason: ' Loaded twice ', key: 'form-key-1' };
    expect(parseProposal(form)).toEqual({ ok: true, input: { journalId: JOURNAL, reason: 'Loaded twice', key: 'form-key-1' } });
    expect(parseProposal({ ...form, reason: 'x'.repeat(500) }).ok).toBe(true);
    expect(parseProposal({ ...form, reason: 'x'.repeat(501) })).toEqual({ ok: false, problems: ['reason_long'] });
    for (const reason of [undefined, '', '  ']) expect(parseProposal({ ...form, reason })).toEqual({ ok: false, problems: ['reason'] });
    expect(parseProposal({ ...form, journalId: 'x', reason: '' })).toEqual({ ok: false, problems: ['journal', 'reason'] });
    expect(parseReason(' No ')).toEqual({ ok: true, reason: 'No' });
    expect(parseReason('x'.repeat(501))).toEqual({ ok: false, problems: ['reason_long'] });
    for (const p of ['journal', 'reason', 'reason_long'] as const) expect(problemWords(p)).toMatch(/\w/);
  });

  it('offers a proposal to finance only, and never on a journal already reversed', () => {
    expect([FAY, ADA].map((a) => canPropose({ reversedById: undefined }, a))).toEqual([true, false]);
    expect(canPropose({ reversedById: REVERSAL }, FAY)).toBe(false);
  });

  it('offers an approval to a finance person who did not propose it, while it waits', () => {
    expect([FAY, FRED, ADA].map((a) => canApprove(open, a, NOW))).toEqual([false, true, false]);
    expect(canApprove(open, { ...FAY, subject: FAY.subject.toUpperCase() }, NOW)).toBe(false);
    expect(canApprove(open, FRED, past)).toBe(false);
    for (const status of ['approved', 'rejected', 'expired'] as const) expect(canApprove({ ...open, status }, FRED, NOW), status).toBe(false);
  });

  it('offers to turn down an open one to any finance person, its proposer included', () => {
    expect([FAY, FRED, ADA].map((a) => canReject(open, a, NOW))).toEqual([true, true, false]);
    expect(canReject(open, FRED, past)).toBe(false);
    expect(canReject(unposted, FRED, NOW)).toBe(false);
  });

  it('offers to post an approved one with no reversal to finance other than its proposer, whatever its expiry', () => {
    expect([FAY, FRED, ADA].map((a) => canPost(unposted, a))).toEqual([false, true, false]);
    expect([open, posted, { ...open, status: 'expired' as const }].map((c) => canPost(c, FRED))).toEqual([false, false, false]);
  });

  it('words each state, the approvals so far, and how many are needed after this one', () => {
    expect(approvalsWords({ ...open, approvals: 1 })).toBe('1 of 2');
    expect(stateWords(open, NOW).words).toBe('waiting');
    expect(stateWords(open, past).words).toBe('expired');
    expect(stateWords(posted, NOW).words).toBe('posted');
    expect(stateWords(unposted, NOW).words).toBe('approved, not posted');
    expect(stateWords({ ...open, status: 'rejected' }, NOW).words).toBe('turned down');
    expect(neededWords(open)).toContain('1 more approval is needed');
    expect(neededWords({ ...open, required: 3 })).toContain('2 more approvals are needed');
    expect(neededWords({ ...open, approvals: 1 })).toContain('posts the reversing journal');
  });

  it('has words for each code, and an unknown code reads as a general one', () => {
    const general = correctionErrorWords('toString');
    for (const code of ['STEP_UP_REQUIRED', 'FORBIDDEN', 'SESSION_ENDED', 'RATE_LIMITED', 'NOT_FOUND', 'OWN', 'SAME_APPROVER', 'DECIDED', 'INVALID', 'PROPOSE_NOT_FOUND', 'PROPOSE_REVERSED', 'PROPOSE_SETTLED', 'PROPOSE_UNKNOWN', 'APPROVE_REVERSED', 'APPROVE_UNKNOWN', 'APPROVE_UNCLEAR', 'REJECT_UNKNOWN', 'REJECT_UNCLEAR']) expect(correctionErrorWords(code), code).not.toBe(general);
    expect(correctionErrorWords(undefined)).toBeUndefined();
    for (const code of ['proposed', 'proposed_before', 'approved', 'posted', 'rejected']) expect(correctionDoneWords(code), code).toMatch(/\w/);
    expect(correctionDoneWords('toString')).toBeUndefined();
    for (const verb of ['PROPOSE', 'APPROVE', 'REJECT']) expect(correctionErrorWords(`${verb}_UNKNOWN`)).toMatch(/do not know.*Look at the list/);
  });
});

describe('the corrections page, the journal page and their actions (T-1810)', () => {
  let types: typeof Types;
  let actor: AdminActor;
  let items: LedgerCorrectionRow[];
  let nextCursor: string | undefined;
  let journal: LedgerJournal;
  let data: Partial<Record<keyof AdminData, ReturnType<typeof vi.fn>>>;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    types = await import('../data/types.ts'); // after the reset, so the handlers and the test share one error class
    actor = FRED;
    items = [open];
    nextCursor = undefined;
    const leg = (minor: bigint) => ({ accountId: JOURNAL, accountType: 'wallet', amount: money(minor, 'USD') });
    journal = { id: JOURNAL, kind: 'load', effectiveAt: '2026-12-01T09:00:00Z', createdAt: '2026-12-01T09:00:00Z', postings: [leg(5n), leg(-5n)] };
    data = {
      getLedgerJournal: vi.fn(async () => journal),
      listLedgerCorrections: vi.fn(async () => ({ items, ...(nextCursor ? { nextCursor } : {}) })),
      proposeLedgerCorrection: vi.fn(async (input: { reason: string }) => ({ ...open, reason: input.reason })),
      approveLedgerCorrection: vi.fn(async () => posted),
      rejectLedgerCorrection: vi.fn(async () => ({ ...open, status: 'rejected' })),
    };
    vi.doMock('../data/index.ts', () => ({ getAdminData: async () => data }));
    vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../data/index.ts');
    vi.doUnmock('../ui/actor.ts');
  });

  const back = '/ledger/corrections';
  const page = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await (await import('../../app/ledger/corrections/page.tsx')).default({ searchParams: Promise.resolve(sp) }));
  const journalPage = async () => renderToStaticMarkup(await (await import('../../app/ledger/[journalId]/page.tsx')).default({ params: Promise.resolve({ journalId: JOURNAL }) }));
  const send = async (fields: Record<string, string>, prompted = false) => {
    const { POST } = await import('../../app/ledger/corrections/actions/route.ts');
    return POST(new Request(`https://admin.zuz.example${back}/actions`, { method: 'POST', body: new URLSearchParams(fields), headers: prompted ? { [STEP_UP_PROMPT_HEADER]: '1' } : {} }), {});
  };
  const propose = { action: 'propose', journalId: JOURNAL, reason: 'Typed & "kept"', key: 'form-key-1' };
  const approve = { action: 'approve', id: ID };
  const reject = { action: 'reject', id: ID, reason: 'Typed & "kept"' };
  const to = (res: Response) => res.headers.get('location');
  const words = async (res: Response) => ((await res.json()) as { detail: string }).detail;
  const conflict = (message: string, field?: string) => new types.AdminDataError('CONFLICT', message, field);

  it('T-1970: after a conversion\'s settlement is reversed with its reserve still out, says to correct the reserve next, with its journal', async () => {
    const reserve = '01932e5a-0000-7000-8000-0000000e3123';
    items = [{ ...open, approvals: 2, status: 'approved', reversal: { journalId: '01932e5a-0000-7000-8000-0000000e0002', effectiveAt: '2026-12-23T09:00:00Z' }, reserveToCorrect: reserve }];
    const html = await page();
    expect(html).toContain('Correct the reserve next');
    expect(html).toContain(`href="/ledger/${reserve}"`);
    items = [{ ...items[0]!, reserveToCorrect: undefined }];
    expect(await page()).not.toContain('Correct the reserve next');
  });

  it('is linked from the explorer, and lists each correction with its journal, reason as text, proposer, approvals and expiry', async () => {
    const explorer = renderToStaticMarkup(await (await import('../../app/ledger/page.tsx')).default({ searchParams: Promise.resolve({}) }));
    expect(explorer).toContain(`href="${back}"`);
    items = [{ ...open, approvals: 1 }];
    const html = await page();
    for (const text of [`href="/ledger/${JOURNAL}"`, 'Loaded twice &lt;b&gt;', FAY.subject, '1 of 2', '2026-12-30 09:00:00 UTC', 'waiting', neededWords(items[0]!)]) expect(html).toContain(text);
    expect(html).not.toContain('<b>');
    expect(html).toContain('one new reversing journal');
  });

  it('shows Approve to another finance person only, and its proposer how it is approved and a way to withdraw it', async () => {
    let html = await page();
    expect(html).toContain('>Approve</button>');
    expect(html).toContain('>Turn down</button>');
    actor = FAY;
    html = await page();
    expect(html).not.toContain('>Approve</button>');
    expect(html).toContain('other finance people approve it');
    expect(html).toContain('>Withdraw</button>');
    actor = ADA;
    html = await page();
    expect(html).not.toContain('<button');
  });

  it('shows an approved correction with no reversal as not posted, with a button to try again for finance other than its proposer', async () => {
    items = [unposted];
    let html = await page();
    expect(html).toContain('approved, not posted');
    expect(html).toContain('>Try again to post it</button>');
    expect(html).toContain('No reversing journal has been posted');
    expect(html).not.toContain('>Turn down</button>');
    actor = FAY;
    html = await page();
    expect(html).toContain('approved, not posted');
    expect(html).not.toContain('<button');
  });

  it('links the reversing journal of a posted one, and offers nothing more on a finished one', async () => {
    items = [posted, { ...open, status: 'rejected' }, { ...open, status: 'expired' }];
    const html = await page();
    expect(html).toContain(`href="/ledger/${REVERSAL}"`);
    expect(html).toContain('2026-12-23 08:00:00 UTC');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('No reversing journal has been posted');
  });

  it('filters by state and pages with the cursor and the same filter; an unknown state lists all', async () => {
    nextCursor = 'c/1';
    const html = await page({ status: 'approved', cursor: 'c/0' });
    expect(data.listLedgerCorrections).toHaveBeenLastCalledWith({ status: 'approved', cursor: 'c/0' }, FRED);
    expect(html).toContain(`href="${back}?status=approved&amp;cursor=c%2F1"`);
    expect(html).toContain(`href="${back}?status=awaiting_second_approval"`);
    await page({ status: 'toString' });
    expect(data.listLedgerCorrections).toHaveBeenLastCalledWith({}, FRED);
  });

  it('says that the list was not read, beside the answer to the action before it, and never that there are none', async () => {
    for (const code of ['FORBIDDEN', 'INVALID', 'UNAVAILABLE'] as const) {
      data.listLedgerCorrections!.mockRejectedValueOnce(new types.AdminDataError(code, 'detail of the API'));
      const html = await page({ error: 'APPROVE_UNKNOWN' });
      expect(html.match(/role="alert"/g), code).toHaveLength(2);
      expect(html).toContain(correctionErrorWords('APPROVE_UNKNOWN'));
      expect(html).not.toContain('No corrections');
      expect(html).not.toContain('detail of the API');
    }
    items = [];
    expect(await page()).toContain('No corrections');
  });

  it('offers the proposal on the journal page with an attempt key, unless the journal is already reversed', async () => {
    let html = await journalPage();
    expect(html).toContain('aria-label="Propose a reversal"');
    expect(html).toContain(`name="journalId" value="${JOURNAL}"`);
    expect(html).toMatch(/name="key" value="[0-9a-f-]{36}"/);
    expect(html).toContain('maxLength="500"');
    expect(html).toContain(`action="${back}/actions"`);
    journal = { ...journal, reversedById: REVERSAL };
    html = await journalPage();
    expect(html).not.toContain('Propose a reversal');
  });

  it('never says undo', async () => {
    items = [open, unposted, posted];
    const all = [await page(), await journalPage(), ...['proposed', 'proposed_before', 'approved', 'posted', 'rejected'].map((c) => correctionDoneWords(c))].join(' ');
    expect(all).not.toMatch(/undo/i);
  });

  it('proposes with the form key, and tells an answer that is an earlier proposal of the same form as that', async () => {
    expect(to(await send(propose))).toBe(`${back}?done=proposed`);
    expect(data.proposeLedgerCorrection).toHaveBeenCalledWith({ journalId: JOURNAL, reason: 'Typed & "kept"', key: 'form-key-1' }, FRED, NOW);
    data.proposeLedgerCorrection!.mockResolvedValueOnce(open);
    expect(to(await send(propose))).toBe(`${back}?done=proposed_before`);
    for (const answered of [{ ...open, status: 'expired' }, posted, { ...open, expiresAt: NOW.toISOString() }]) {
      data.proposeLedgerCorrection!.mockResolvedValueOnce(answered);
      expect(to(await send(propose))).toBe(`${back}?error=PROPOSE_SETTLED&journal=${JOURNAL}`);
    }
  });

  it('links the journal’s page, where a new form is, when what a form proposed is already settled; only a whole id is linked', async () => {
    items = [];
    const link = `<a href="/ledger/${JOURNAL}">Open the journal</a>`;
    const html = await page({ error: 'PROPOSE_SETTLED', journal: JOURNAL });
    expect(html).toContain(correctionErrorWords('PROPOSE_SETTLED'));
    expect(html).toContain(link);
    expect(correctionErrorWords('PROPOSE_SETTLED')).not.toMatch(/reload/i);
    expect(await page({ error: 'PROPOSE_SETTLED', journal: '../customers' })).not.toContain('Open the journal');
    expect(await page({ error: 'DECIDED', journal: JOURNAL })).not.toContain(link);
  });

  it('keeps what was typed and the attempt key when a proposal does not go through, never in an address', async () => {
    const line = 'The transfer of this journal is processing and has not ended: wait for its end, then correct the <journal>';
    for (const [error, status, said] of [
      [() => new types.LedgerCorrectionOutcomeUnknownError('no answer'), 503, correctionErrorWords('PROPOSE_UNKNOWN')!],
      [() => conflict(line), 409, line],
      [() => conflict('Journal already reversed', 'reversed'), 409, correctionErrorWords('PROPOSE_REVERSED')!],
      [() => conflict('slow', 'rate'), 429, correctionErrorWords('RATE_LIMITED')!],
      [() => new types.AdminDataError('NOT_FOUND', 'x'), 404, correctionErrorWords('PROPOSE_NOT_FOUND')!],
      [() => new types.AdminDataError('INVALID', 'x'), 422, correctionErrorWords('INVALID')!],
      [() => new types.AdminDataError('FORBIDDEN', 'x', 'session'), 403, correctionErrorWords('SESSION_ENDED')!],
    ] as [() => Error, number, string][]) {
      data.proposeLedgerCorrection!.mockRejectedValueOnce(error());
      const prompted = await send(propose, true);
      expect(prompted.status, said).toBe(status);
      expect(await words(prompted)).toContain(said);
      data.proposeLedgerCorrection!.mockRejectedValueOnce(error());
      const plain = await send(propose);
      expect([plain.status, to(plain), plain.headers.get('cache-control')]).toEqual([status, null, 'no-store']);
      const html = await plain.text();
      for (const kept of ['value="Typed &amp; &quot;kept&quot;"', 'value="form-key-1"', `value="${JOURNAL}"`]) expect(html).toContain(kept);
      expect(html).not.toContain('<journal>');
    }
    const calls = data.proposeLedgerCorrection!.mock.calls.length;
    expect((await send({ ...propose, reason: ' ' }, true)).status).toBe(422);
    expect((await send({ ...propose, journalId: '../x' }, true)).status).toBe(422);
    expect(data.proposeLedgerCorrection!.mock.calls.length).toBe(calls);
  });

  it('tells a first approval, the one that posted, and an answer that names no reversal apart', async () => {
    expect(to(await send(approve))).toBe(`${back}?done=posted`);
    expect(data.approveLedgerCorrection).toHaveBeenCalledWith(ID, FRED, NOW);
    data.approveLedgerCorrection!.mockResolvedValueOnce({ ...open, approvals: 1 });
    expect(to(await send(approve))).toBe(`${back}?done=approved`);
    data.approveLedgerCorrection!.mockResolvedValueOnce(unposted);
    expect(to(await send(approve))).toBe(`${back}?error=APPROVE_UNCLEAR`);
  });

  it('shows the API’s own line when an approval posts nothing, and leaves to the list whether the correction is approved', async () => {
    for (const text of ['The transfer of this journal is processing and has not ended: wait for its end, then correct the journal', 'A text this console does not know']) {
      data.approveLedgerCorrection!.mockRejectedValueOnce(conflict(text));
      const answer = await words(await send(approve, true));
      expect(answer).toContain(text);
      expect(answer).toContain('No reversing journal was posted by this answer');
      expect(answer).toContain('Look at the list of corrections');
      expect(answer).not.toMatch(/the correction is approved|approval (is|was) counted/i);
    }
    const line = 'The settle of this transfer is in force: correct that journal first, then the <hold>';
    data.approveLedgerCorrection!.mockRejectedValue(conflict(line));
    const prompted = await send(approve, true);
    expect(prompted.status).toBe(409);
    const said = await words(prompted);
    expect(said).toContain(line);
    expect(said).toContain('try again');
    const plain = await send(approve);
    expect([plain.status, to(plain)]).toEqual([409, null]);
    const html = await plain.text();
    expect(html).toContain('then the &lt;hold&gt;');
    expect(html).toContain(`href="${back}"`);
    expect(html).not.toContain('<form');
  });

  it('answers every other approval refusal on the list, with a code of its own', async () => {
    for (const [error, code] of [
      [new types.LedgerCorrectionOutcomeUnknownError('x'), 'APPROVE_UNKNOWN'],
      [new types.AdminDataError('SAME_APPROVER', 'x'), 'SAME_APPROVER'],
      [new types.AdminDataError('FORBIDDEN', 'x', 'own'), 'OWN'],
      [new types.AdminDataError('FORBIDDEN', 'x', 'session'), 'SESSION_ENDED'],
      [new types.AdminDataError('FORBIDDEN', 'x'), 'FORBIDDEN'],
      [new types.AdminDataError('NOT_FOUND', 'x'), 'NOT_FOUND'],
      [conflict('x', 'decided'), 'DECIDED'],
      [conflict('x', 'reversed'), 'APPROVE_REVERSED'],
      [conflict('x', 'rate'), 'RATE_LIMITED'],
    ] as const) {
      data.approveLedgerCorrection!.mockRejectedValueOnce(error);
      expect(to(await send(approve)), code).toBe(`${back}?error=${code}`);
    }
    const calls = data.approveLedgerCorrection!.mock.calls.length;
    expect(to(await send({ action: 'approve', id: '../x' }))).toBe(`${back}?error=NOT_FOUND`);
    expect(to(await send({ action: 'other', id: ID }))).toBe(`${back}?error=NOT_FOUND`);
    expect(data.approveLedgerCorrection!.mock.calls.length).toBe(calls);
  });

  it('turns one down with a reason, keeps the reason while it can be sent again, and claims neither way with no answer', async () => {
    expect(to(await send(reject))).toBe(`${back}?done=rejected`);
    expect(data.rejectLedgerCorrection).toHaveBeenCalledWith(ID, 'Typed & "kept"', FRED, NOW);
    expect((await send({ ...reject, reason: ' ' }, true)).status).toBe(422);
    data.rejectLedgerCorrection!.mockRejectedValueOnce(conflict('slow', 'rate'));
    const html = await (await send(reject)).text();
    expect(html).toContain('value="Typed &amp; &quot;kept&quot;"');
    expect(html).toContain(`value="${ID}"`);
    data.rejectLedgerCorrection!.mockRejectedValueOnce(new types.LedgerCorrectionOutcomeUnknownError('x'));
    expect(to(await send(reject))).toBe(`${back}?error=REJECT_UNKNOWN`);
    data.rejectLedgerCorrection!.mockRejectedValueOnce(conflict('x', 'decided'));
    expect(to(await send(reject))).toBe(`${back}?error=DECIDED`);
    data.rejectLedgerCorrection!.mockResolvedValueOnce(open);
    expect(to(await send(reject))).toBe(`${back}?error=REJECT_UNCLEAR`);
  });
});
