// @vitest-environment jsdom
// TST-AUTH-009 (c, T-1491): cancelling the passkey prompt during enrolment is not a code problem and does not say so.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENROL_CANCELLED_COPY, ENROL_INVALID_COPY } from './guard.ts';

vi.mock('../../app/auth/enrol/actions.ts', () => ({ startEnrol: async () => ({ ok: true, options: {} }), finishEnrol: async () => ({ ok: true }) }));
vi.mock('./passkey.ts', () => ({ webAuthnCreate: async () => Promise.reject(new Error('cancelled')) }));

afterEach(cleanup);

describe('Enrol', () => {
  it('shows the neutral "did not finish" line, not "code not valid", when the passkey prompt is cancelled', async () => {
    const { Enrol } = await import('../../app/auth/enrol/Enrol.tsx');
    render(<Enrol />);
    fireEvent.change(screen.getByLabelText('Invite code'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByTestId('enrol-submit'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ENROL_CANCELLED_COPY));
    expect(ENROL_CANCELLED_COPY).not.toBe(ENROL_INVALID_COPY);
  });
});
