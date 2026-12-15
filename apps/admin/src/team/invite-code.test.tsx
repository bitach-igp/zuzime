// @vitest-environment jsdom
// T-1496: the one-shot display of the invite code (app/team/InviteCode.tsx). It lives in component state only: nothing in a URL, storage or cookie,
// a re-mount (a reload) shows none, and Done drops it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InviteCode } from '../../app/team/InviteCode.tsx';
import { inviteCodeShown } from './view.ts';
import { ONE_SHOT_EVENT } from '../ui/one-shot.ts';

const CODE = 'K7M2Q-9XDAB-TT4HN-W9RBC-Z3FGHJ';
const emit = (detail: unknown) => act(() => void window.dispatchEvent(new CustomEvent(ONE_SHOT_EVENT, { detail })));
const reload = vi.fn();
const writeText = vi.fn<(s: string) => Promise<void>>();

beforeEach(() => {
  reload.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(window, 'location', { configurable: true, value: { href: 'http://localhost:3000/team', search: '', pathname: '/team', reload } });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(cleanup);

describe('InviteCode', () => {
  it('shows nothing until the approve answers; then the code once with the in-person words and the hours', () => {
    render(<InviteCode />);
    expect(screen.queryByTestId('invite-code')).toBeNull();
    emit(inviteCodeShown('invite', CODE));
    expect(screen.getByTestId('invite-code').textContent).toBe(CODE);
    expect(screen.getByRole('status').textContent).toContain('Give this code to the person in person. It works once, for 72 hours.');
    cleanup();
    render(<InviteCode />);
    emit(inviteCodeShown('reenrol', CODE));
    expect(screen.getByRole('status').textContent).toContain('for 24 hours');
  });

  it('keeps the code in memory only: not in the URL, storage or cookies; a re-mount (a reload) shows none', () => {
    const view = render(<InviteCode />);
    emit(inviteCodeShown('invite', CODE));
    expect(window.location.href + window.location.search).not.toContain(CODE);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(CODE);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(CODE);
    expect(document.cookie).not.toContain(CODE);
    view.unmount();
    render(<InviteCode />);
    expect(screen.queryByTestId('invite-code')).toBeNull();
    expect(document.body.textContent).not.toContain(CODE);
  });

  it('copy writes the code to the clipboard; a clipboard that refuses leaves it on screen; Done reloads the page', async () => {
    render(<InviteCode />);
    emit(inviteCodeShown('invite', CODE));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Copy code' })));
    expect(writeText).toHaveBeenCalledWith(CODE);
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Copied' })));
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
    expect(screen.getByTestId('invite-code').textContent).toBe(CODE);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('ignores an event that is not an invite code', () => {
    render(<InviteCode />);
    emit({ kind: 'something-else', code: CODE });
    emit('x');
    emit({ kind: 'invite-code', code: '', hours: 72, change: 'invite' });
    expect(screen.queryByTestId('invite-code')).toBeNull();
  });
});
