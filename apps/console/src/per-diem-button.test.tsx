// @vitest-environment jsdom
// TST-INS-029 (T-1806): the per-diem card at the screen. The action and the passkey ceremony are controllable stubs.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app/roster/[memberId]/actions.ts', () => ({ openPerDiem: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));

import { openPerDiem } from '../app/roster/[memberId]/actions.ts';
import { PerDiem } from '../app/roster/[memberId]/PerDiem.tsx';
import { passkeyStepUp } from '../app/step-up-flow.ts';
import { COPY } from './i18n.ts';
import type { PerDiemAnswer } from './per-diem.ts';

const open = vi.mocked(openPerDiem);
const stepUp = vi.mocked(passkeyStepUp);
const ok = (kind: PerDiemAnswer['kind']): { ok: true; value: PerDiemAnswer } => ({ ok: true, value: { kind } });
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
    render(<PerDiem locale="en" memberId="m1" />);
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
    expect(button().disabled).toBe(false);
    expect(line().textContent).toBe(COPY.en['perDiem.opened']);
    expect(line().getAttribute('role')).toBe('status');
  });

  it('a cancelled or failed passkey prompt calls nothing', async () => {
    stepUp.mockResolvedValueOnce(false);
    render(<PerDiem locale="en" memberId="m1" />);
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
    render(<PerDiem locale="en" memberId="m1" />);
    await press();
    expect(line().textContent).toBe(COPY.en['perDiem.unknown']);
    expect(line().getAttribute('role')).toBe('alert');
    expect(button().disabled).toBe(false);
    open.mockResolvedValueOnce(ok('unknown'));
    await press();
    open.mockResolvedValueOnce(ok('already'));
    await press();
    open.mockResolvedValueOnce(ok('opened'));
    await press();
    expect(keys()).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it('an unknown outcome stays on the screen until the API answers it', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" />);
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
  });

  it('after an unknown outcome a refusal by the action alone keeps the warning and the key', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    render(<PerDiem locale="en" memberId="m1" />);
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
    render(<PerDiem locale="he" memberId="m1" />);
    await press();
    expect(line().textContent).toBe(COPY.he['perDiem.gone']);
  });

  it('a hidden answer removes the card', async () => {
    open.mockResolvedValueOnce(ok('hidden'));
    render(<PerDiem locale="en" memberId="m1" />);
    await press();
    expect(screen.queryByTestId('student-per-diem')).toBeNull();
  });
});
