// @vitest-environment jsdom
// TST-INS-030 (T-1413): the "Parent's sign-up link" card at the screen. The action is a controllable stub, so neither the real module nor `next/headers` loads here.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app/roster/[memberId]/actions.ts', () => ({ sendFunderLink: vi.fn(), cancelFunderLink: vi.fn() }));

import { cancelFunderLink, sendFunderLink } from '../app/roster/[memberId]/actions.ts';
import { FunderLink } from '../app/roster/[memberId]/FunderLink.tsx';
import { COPY } from './i18n.ts';
import type { FunderLinkAnswer } from './funder-link.ts';

const action = vi.mocked(sendFunderLink);
const cancel = vi.mocked(cancelFunderLink);
const EXPIRES = '2026-12-17T09:00:00.000Z';
const sent: { ok: true; value: FunderLinkAnswer } = { ok: true, value: { kind: 'sent', expiresAt: EXPIRES } };

/** A call that stays pending until the test settles it. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const press = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('funder-link-send'));
  });
};

beforeEach(() => {
  action.mockReset();
  cancel.mockReset();
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-${++n}` });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FunderLink (T-1376, TST-INS-030)', () => {
  it('(1) before a press shows the title and an enabled send button, with no line', () => {
    render(<FunderLink locale="en" memberId="m1" />);
    expect(screen.getByText("Parent's sign-up link")).toBeTruthy();
    const button = screen.getByTestId('funder-link-send') as HTMLButtonElement;
    expect(button.textContent).toBe(COPY.en['funderLink.send']);
    expect(button.disabled).toBe(false);
    expect(screen.queryByTestId('funder-link-line')).toBeNull();
  });

  it('(2) is disabled and reads "sending" while pending, then re-enables with a status line', async () => {
    const d = deferred<typeof sent>();
    action.mockReturnValueOnce(d.promise);
    render(<FunderLink locale="en" memberId="m1" />);
    await press();
    const button = screen.getByTestId('funder-link-send') as HTMLButtonElement;
    expect(button.textContent).toBe(COPY.en['funderLink.sending']);
    expect(button.disabled).toBe(true);
    await act(async () => {
      d.resolve(sent);
    });
    expect(button.textContent).toBe(COPY.en['funderLink.send']);
    expect(button.disabled).toBe(false);
    const line = screen.getByTestId('funder-link-line');
    expect(line.getAttribute('role')).toBe('status');
    expect(line.textContent).toBe('Sent. The link works until 2026-12-17.');
  });

  it('(3) calls the action with the member id and the key, and nothing else', async () => {
    action.mockResolvedValueOnce(sent);
    render(<FunderLink locale="en" memberId="m1" />);
    await press();
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0]).toEqual(['m1', 'key-1']);
  });

  it('(4) an error answer is an alert and the next press reuses the key; a rejected call does the same', async () => {
    action.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    render(<FunderLink locale="en" memberId="m1" />);
    await press();
    expect(screen.getByTestId('funder-link-line').getAttribute('role')).toBe('alert');
    action.mockRejectedValueOnce(new Error('network down'));
    await press();
    expect(screen.getByTestId('funder-link-line').getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('funder-link-line').textContent).toBe(COPY.en['funderLink.error']);
    action.mockResolvedValueOnce(sent);
    await press();
    expect(action.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('(5) after a settled answer the next press uses a new key', async () => {
    action.mockResolvedValueOnce(sent);
    render(<FunderLink locale="en" memberId="m1" />);
    await press();
    action.mockResolvedValueOnce({ ok: true, value: { kind: 'has_funder' } });
    await press();
    action.mockResolvedValueOnce(sent);
    await press();
    expect(action.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-2', 'key-3']);
  });

  it('(6) a hidden answer removes the card', async () => {
    action.mockResolvedValueOnce({ ok: true, value: { kind: 'hidden' } });
    render(<FunderLink locale="en" memberId="m1" />);
    expect(screen.getByTestId('student-funder-link')).toBeTruthy();
    await press();
    expect(screen.queryByTestId('student-funder-link')).toBeNull();
  });

  it('(7) in Hebrew the sent line carries the same date', async () => {
    action.mockResolvedValueOnce(sent);
    render(<FunderLink locale="he" memberId="m1" />);
    await press();
    const text = screen.getByTestId('funder-link-line').textContent;
    expect(text).toBe(COPY.he['funderLink.sent'].replace('{date}', '2026-12-17'));
    expect(text).toContain('2026-12-17');
  });
});

describe('FunderLink cancel (T-1807, TST-INS-030)', () => {
  const cancelled: { ok: true; value: FunderLinkAnswer } = { ok: true, value: { kind: 'cancelled' } };
  const noOpen: { ok: true; value: FunderLinkAnswer } = { ok: true, value: { kind: 'no_open_link' } };
  const sendButton = () => screen.getByTestId('funder-link-send') as HTMLButtonElement;
  const cancelButton = () => screen.queryByTestId('funder-link-cancel') as HTMLButtonElement | null;
  const line = () => screen.getByTestId('funder-link-line').textContent;
  const pressCancel = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('funder-link-cancel'));
    });
  };
  const sentCard = async () => {
    action.mockResolvedValueOnce(sent);
    render(<FunderLink locale="en" memberId="m1" />);
    expect(cancelButton()).toBeNull();
    await press();
  };

  it('both buttons are disabled while the send or the cancel runs', async () => {
    await sentCard();
    expect(cancelButton()?.textContent).toBe(COPY.en['funderLink.cancel']);
    const sending = deferred<typeof sent>();
    action.mockReturnValueOnce(sending.promise);
    await press();
    expect(sendButton().disabled).toBe(true);
    expect(cancelButton()?.disabled).toBe(true);
    await act(async () => {
      sending.resolve(sent);
    });
    const cancelling = deferred<typeof cancelled>();
    cancel.mockReturnValueOnce(cancelling.promise);
    await pressCancel();
    expect(sendButton().disabled).toBe(true);
    expect(cancelButton()?.disabled).toBe(true);
    expect(cancelButton()?.textContent).toBe(COPY.en['funderLink.cancelling']);
    expect(sendButton().textContent).toBe(COPY.en['funderLink.send']);
    await act(async () => {
      cancelling.resolve(cancelled);
    });
    expect(sendButton().disabled).toBe(false);
    expect(cancelButton()).toBeNull();
    expect(line()).toBe(COPY.en['funderLink.cancelled']);
    expect(cancel.mock.calls).toEqual([['m1']]);
  });

  it('a retried cancel that finds nothing open reads as done', async () => {
    await sentCard();
    cancel.mockRejectedValueOnce(new Error('network down'));
    await pressCancel();
    expect(line()).toBe(COPY.en['funderLink.cancelError']);
    expect(screen.getByTestId('funder-link-line').getAttribute('role')).toBe('alert');
    cancel.mockResolvedValueOnce(noOpen);
    await pressCancel();
    expect(line()).toBe(COPY.en['funderLink.cancelled']);
    expect(cancelButton()).toBeNull();
  });

  it('a first cancel that finds nothing open says there is no open link', async () => {
    await sentCard();
    cancel.mockResolvedValueOnce(noOpen);
    await pressCancel();
    expect(line()).toBe(COPY.en['funderLink.noOpenLink']);
    expect(cancelButton()).toBeNull();
  });

  it('after a cancel the send uses a new key, even after an unanswered send', async () => {
    await sentCard();
    action.mockRejectedValueOnce(new Error('network down'));
    await press();
    cancel.mockResolvedValueOnce(cancelled);
    await pressCancel();
    action.mockResolvedValueOnce(sent);
    await press();
    expect(action.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-2', 'key-3']);
    expect(cancelButton()).not.toBeNull();
  });

  it('after an unanswered cancel the send uses a new key too, and an open link still offers the cancel', async () => {
    await sentCard();
    action.mockRejectedValueOnce(new Error('network down'));
    await press();
    cancel.mockRejectedValueOnce(new Error('network down'));
    await pressCancel();
    action.mockResolvedValueOnce({ ok: true, value: { kind: 'link_open', expiresAt: '2026-12-17T00:00:00Z' } } as typeof sent);
    await press();
    expect(action.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-2', 'key-3']);
    expect(cancelButton()).not.toBeNull();
  });

  it('a hidden cancel answer removes the card', async () => {
    await sentCard();
    cancel.mockResolvedValueOnce({ ok: true, value: { kind: 'hidden' } });
    await pressCancel();
    expect(screen.queryByTestId('student-funder-link')).toBeNull();
  });
});
