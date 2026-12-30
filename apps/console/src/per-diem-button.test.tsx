// @vitest-environment jsdom
// TST-INS-029 (T-1806): the per-diem card at the screen. The action and the passkey ceremony are controllable stubs.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app/roster/[memberId]/actions.ts', () => ({ openPerDiem: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
  redirect: () => {
    throw new Error('redirected');
  },
}));
const ctx = vi.hoisted(() => ({ role: 'finance', student: vi.fn() }));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing: { kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: 'US' }, role: ctx.role, paymentReference: 'ref' }, access: 'a', locale: 'en' }) }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api' }) }));
vi.mock('./api.ts', async (original) => ({ ...(await original<object>()), institutionApi: () => ({ student: ctx.student }), memberApi: () => ({ capabilities: async () => ({ features: { 'wallet.perDiem': true } }) }) }));
vi.mock('../app/roster/actions.ts', () => ({ placeInCohort: vi.fn() }));

import { openPerDiem } from '../app/roster/[memberId]/actions.ts';
import StudentPage from '../app/roster/[memberId]/page.tsx';
import { PerDiem } from '../app/roster/[memberId]/PerDiem.tsx';
import { RosterTable } from '../app/roster/Roster.tsx';
import { passkeyStepUp } from '../app/step-up-flow.ts';
import { COPY } from './i18n.ts';
import type { PerDiemAnswer, PerDiemState } from './per-diem.ts';
import type { RosterMember } from './roster.ts';

const open = vi.mocked(openPerDiem);
const stepUp = vi.mocked(passkeyStepUp);
const ok = (kind: PerDiemAnswer['kind']): { ok: true; value: PerDiemAnswer } => ({ ok: true, value: { kind } });
const NONE: PerDiemState = { account: 'none', card: 'none' };
const button = () => screen.getByTestId('per-diem-open') as HTMLButtonElement;
const line = () => screen.getByTestId('per-diem-line');
const keys = () => open.mock.calls.map((c) => c[1]);
const press = async () => {
  await act(async () => {
    fireEvent.click(button());
  });
};
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  open.mockReset();
  refresh.mockReset();
  ctx.role = 'finance';
  stepUp.mockReset();
  stepUp.mockResolvedValue(true);
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-${++n}` });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PerDiem (T-1806)', () => {
  it('asks for the step-up before the call, is disabled while busy, then shows the line', async () => {
    const prompt = deferred<boolean>();
    const call = deferred<ReturnType<typeof ok>>();
    stepUp.mockReturnValueOnce(prompt.promise);
    open.mockReturnValueOnce(call.promise);
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    expect(screen.queryByTestId('per-diem-line')).toBeNull();
    await press();
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe(COPY.en['perDiem.opening']);
    await act(async () => {
      prompt.resolve(true);
    });
    expect(open.mock.calls).toEqual([['m1', 'key-1']]);
    expect(button().disabled).toBe(true);
    await act(async () => {
      call.resolve(ok('opened'));
    });
    expect(screen.queryByTestId('per-diem-open')).toBeNull();
    expect(line().textContent).toBe(COPY.en['perDiem.opened']);
    expect(line().getAttribute('role')).toBe('status');
  });

  it('a cancelled or failed passkey prompt calls nothing', async () => {
    stepUp.mockResolvedValueOnce(false);
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.retry']);
    stepUp.mockRejectedValueOnce(new Error('network down'));
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.retry']);
    expect(button().disabled).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('an unanswered call reads as unknown and the retry keeps the key; the next press has a new one', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.unknown']);
    expect(line().getAttribute('role')).toBe('alert');
    expect(button().disabled).toBe(false);
    open.mockResolvedValueOnce(ok('unknown'));
    await press();
    open.mockResolvedValueOnce(ok('details'));
    await press();
    open.mockResolvedValueOnce(ok('opened'));
    await press();
    expect(keys()).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('an unknown outcome stays on the screen until the API answers it', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    stepUp.mockResolvedValueOnce(false);
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.unknown']);
    open.mockResolvedValueOnce({ ok: false, code: 'UNAUTHENTICATED' });
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.unknown']);
    open.mockResolvedValueOnce(ok('details'));
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.details']);
    // T-2306: whether the lost open still has no outcome is in the rows, so the page is read again once, for this answer only.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('after an unknown outcome a refusal by the action alone keeps the warning and the key', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    open.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.unknown']);
    open.mockResolvedValueOnce(ok('already'));
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.already']);
    expect(keys()).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('the action refusing the role reads as no longer available', async () => {
    open.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    render(<PerDiem locale="he" memberId="m1" state={NONE} />);
    await press();
    expect(line().textContent).toBe(COPY.he['perDiem.gone']);
  });

  it('a hidden answer removes the card', async () => {
    open.mockResolvedValueOnce(ok('hidden'));
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    expect(screen.queryByTestId('student-per-diem')).toBeNull();
  });
});

// TST-INS-019 (T-2306): the card and the roster say what Zuz's rows say about the account and its card.
describe('the state on the member page and the roster (T-2306)', () => {
  const state = () => screen.queryByTestId('per-diem-state')?.textContent;
  const cardLine = () => screen.queryByTestId('per-diem-card')?.textContent;

  it.each(['en', 'he'] as const)('none offers the open; opening offers the check; open and refused have words and no button (%s)', (locale) => {
    const show = (s: PerDiemState) => {
      cleanup();
      render(<PerDiem locale={locale} memberId="m1" state={s} />);
      return { button: screen.queryByTestId('per-diem-open')?.textContent, state: state(), card: cardLine() };
    };
    const c = COPY[locale];
    expect(show(NONE)).toEqual({ button: c['perDiem.open'], state: undefined, card: undefined });
    expect(show({ account: 'opening', card: 'none' })).toEqual({ button: c['perDiem.check'], state: c['perDiem.state.opening'], card: undefined });
    expect(show({ account: 'open', card: 'issued' })).toEqual({ button: undefined, state: c['perDiem.opened'], card: c['perDiem.card.issued'] });
    expect(show({ account: 'open', card: 'none' })).toEqual({ button: undefined, state: c['perDiem.opened'], card: c['perDiem.card.none'] });
    expect(show({ account: 'refused', card: 'none' })).toEqual({ button: undefined, state: c['perDiem.rejected'], card: undefined });
  });

  it('an unanswered open turns the button into the check, with the same key; the answer replaces it and reads the page again', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" state={NONE} />);
    await press();
    expect(button().textContent).toBe(COPY.en['perDiem.check']);
    expect(refresh).not.toHaveBeenCalled();
    open.mockResolvedValueOnce(ok('already'));
    await press();
    expect(keys()).toEqual(['key-1', 'key-1']);
    expect(screen.queryByTestId('per-diem-open')).toBeNull();
    expect(line().textContent).toBe(COPY.en['perDiem.already']);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('a check that fails here keeps saying that the account may be open, and keeps its key', async () => {
    stepUp.mockResolvedValueOnce(false);
    render(<PerDiem locale="en" memberId="m1" state={{ account: 'opening', card: 'none' }} />);
    await press();
    expect(state()).toBe(COPY.en['perDiem.state.opening']);
    expect(line().textContent).toBe(COPY.en['perDiem.retry']);
    expect(button().textContent).toBe(COPY.en['perDiem.check']);
    open.mockResolvedValueOnce(ok('rejected'));
    await press();
    expect(keys()).toEqual(['key-1']);
    expect(state()).toBeUndefined();
    expect(line().textContent).toBe(COPY.en['perDiem.rejected']);
    expect(screen.queryByTestId('per-diem-open')).toBeNull();
  });

  const row: RosterMember = { id: 'm1', name: 'Noa', status: 'active', card: 'none', balances: [] };
  const page = async (member: RosterMember) => {
    ctx.student.mockResolvedValueOnce({ member, allowances: [], fees: [] });
    return render(await StudentPage({ params: Promise.resolve({ memberId: 'm1' }) })).container;
  };

  it('the member page shows the state it was given, in the card and in the line under the name', async () => {
    const c = await page({ ...row, perDiem: { account: 'open', card: 'issued' } });
    expect(state()).toBe(COPY.en['perDiem.opened']);
    expect(c.textContent).toContain(`${COPY.en['roster.status.active']} · ${COPY.en['roster.card.issued']}`);
  });

  it('the member page has no per-diem card without the field, or for staff', async () => {
    await page(row);
    expect(screen.queryByTestId('student-per-diem')).toBeNull();
    cleanup();
    ctx.role = 'staff';
    await page({ ...row, perDiem: { account: 'none', card: 'none' } });
    expect(screen.queryByTestId('student-per-diem')).toBeNull();
  });

  it('the card column of the roster follows the field', () => {
    render(<RosterTable locale="en" cohorts={[]} rows={[{ ...row, id: 'a', perDiem: { account: 'open', card: 'issued' } }, { ...row, id: 'b', card: 'active' }]} />);
    expect(screen.getByTestId('roster-row-a').textContent).toContain(COPY.en['roster.card.issued']);
    expect(screen.getByTestId('roster-row-b').textContent).toContain(COPY.en['roster.card.active']);
    expect(screen.getByTestId('roster-row-b').textContent).not.toContain(COPY.en['roster.card.issued']);
  });
});
