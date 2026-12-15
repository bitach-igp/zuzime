// @vitest-environment jsdom
// T-1501: the add flow in the browser. The create ceremony is the browser's and runs here; the step-up the API asks for runs ONCE and the same call
// is sent again, with the SAME authenticator response (it is not created twice); a cancelled step-up or create sends nothing further.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADD_CANCELLED_COPY, ADD_EXISTS_COPY, ADD_STEP_UP_CANCELLED_COPY } from './passkeys-view.ts';

const actions = { beginAddPasskey: vi.fn(), finishAddPasskey: vi.fn() };
const browser = { webAuthnCreate: vi.fn(), passkeyStepUp: vi.fn() };
vi.mock('../../app/account/passkeys/actions.ts', () => actions);
vi.mock('../auth/passkey.ts', () => browser);

const stepUp = { ok: false, reason: 'step_up', message: 'Confirm with your passkey to continue' };
const assign = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(window, 'location', { value: { assign }, writable: true });
  assign.mockReset();
});
afterEach(cleanup);

const click = async () => {
  const { AddPasskey } = await import('../../app/account/passkeys/AddPasskey.tsx');
  render(<AddPasskey />);
  fireEvent.change(screen.getByLabelText('Name for it (optional)'), { target: { value: ' Spare key ' } });
  fireEvent.click(screen.getByTestId('add-passkey'));
};

describe('AddPasskey', () => {
  it('step-up on both halves: one ceremony each time, the create runs once, and the same response is finished with the trimmed nickname', async () => {
    actions.beginAddPasskey.mockResolvedValueOnce(stepUp).mockResolvedValueOnce({ ok: true, options: { challenge: 'c' } });
    actions.finishAddPasskey.mockResolvedValueOnce(stepUp).mockResolvedValueOnce({ ok: true });
    browser.passkeyStepUp.mockResolvedValue(true);
    browser.webAuthnCreate.mockResolvedValue({ id: 'new' });
    await click();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/account/passkeys?done=added'));
    expect(browser.passkeyStepUp).toHaveBeenCalledTimes(2);
    expect(browser.webAuthnCreate).toHaveBeenCalledTimes(1);
    expect(browser.webAuthnCreate).toHaveBeenCalledWith({ challenge: 'c' });
    expect(actions.finishAddPasskey.mock.calls).toEqual([['Spare key', { id: 'new' }], ['Spare key', { id: 'new' }]]);
  });

  it('a step-up that is asked for twice is not run a third time: the failure is shown and nothing is added', async () => {
    actions.beginAddPasskey.mockResolvedValue(stepUp);
    browser.passkeyStepUp.mockResolvedValue(true);
    await click();
    await waitFor(() => expect(screen.getByTestId('add-passkey-error').textContent).toBe('Confirm with your passkey to continue'));
    expect(browser.passkeyStepUp).toHaveBeenCalledTimes(1);
    expect(actions.beginAddPasskey).toHaveBeenCalledTimes(2);
    expect(browser.webAuthnCreate).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('a cancelled step-up says so and calls nothing further; a cancelled create says so and finishes nothing', async () => {
    actions.beginAddPasskey.mockResolvedValueOnce(stepUp);
    browser.passkeyStepUp.mockResolvedValueOnce(false);
    await click();
    await waitFor(() => expect(screen.getByTestId('add-passkey-error').textContent).toBe(ADD_STEP_UP_CANCELLED_COPY));
    expect(actions.beginAddPasskey).toHaveBeenCalledTimes(1);
    cleanup();
    actions.beginAddPasskey.mockResolvedValueOnce({ ok: true, options: {} });
    browser.webAuthnCreate.mockRejectedValueOnce(new Error('cancelled'));
    await click();
    await waitFor(() => expect(screen.getByTestId('add-passkey-error').textContent).toBe(ADD_CANCELLED_COPY));
    expect(actions.finishAddPasskey).not.toHaveBeenCalled();
  });

  it('a credential already on the account shows the API\'s refusal in words', async () => {
    actions.beginAddPasskey.mockResolvedValueOnce({ ok: true, options: {} });
    browser.webAuthnCreate.mockResolvedValueOnce({ id: 'same' });
    actions.finishAddPasskey.mockResolvedValueOnce({ ok: false, reason: 'failed', message: ADD_EXISTS_COPY });
    await click();
    await waitFor(() => expect(screen.getByTestId('add-passkey-error').textContent).toBe(ADD_EXISTS_COPY));
    expect(assign).not.toHaveBeenCalled();
  });
});
