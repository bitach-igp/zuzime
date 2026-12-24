// @vitest-environment jsdom
// T-1495: the shared step-up prompt (app/StepUpPrompt.tsx). A form post that the API refuses with STEP_UP_REQUIRED runs the passkey ceremony
// once and sends the SAME form (same idempotency key) once more; a cancelled ceremony or a second refusal says so and sends nothing else.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ONE_SHOT_EVENT, ONE_SHOT_HEADER, ONE_SHOT_LOST_COPY } from './one-shot.ts';
import { STEP_UP_CANCELLED_COPY, STEP_UP_CONFIRMED_COPY, STEP_UP_ERROR, STEP_UP_FAILED_COPY, STEP_UP_NEEDED_COPY, STEP_UP_PROMPT_HEADER } from './step-up-copy.ts';

const passkeyStepUp = vi.fn<() => Promise<boolean>>();
vi.mock('../auth/passkey.ts', () => ({ passkeyStepUp: () => passkeyStepUp() }));

const stepUpRefusal = () => Response.json({ type: 'about:blank', title: 'x', status: 401, code: STEP_UP_ERROR, detail: 'Confirm with your passkey to continue' }, { status: 401 });
const redirected = (): Response => Object.defineProperties(new Response('', { status: 200 }), { redirected: { value: true }, url: { value: 'http://localhost:3000/institutions/i1?done=recorded' } });
const assign = vi.fn();
const reload = vi.fn();
const setLocation = (search = '') => Object.defineProperty(window, 'location', { configurable: true, value: { href: `http://localhost:3000/institutions/i1${search}`, origin: 'http://localhost:3000', pathname: '/institutions/i1', search, assign, reload } });
let fetchMock: ReturnType<typeof vi.fn>;

async function mount() {
  const { StepUpPrompt } = await import('../../app/StepUpPrompt.tsx');
  return render(
    <>
      <StepUpPrompt />
      <form method="post" action="/institutions/i1/deposits" data-testid="deposit">
        <input name="key" defaultValue="form-key-1" />
        <input name="amount" defaultValue="100.00" />
        <button type="submit" name="intent" value="record">
          Record
        </button>
      </form>
      <form method="post" action="/auth/sign-out" data-testid="sign-out">
        <button type="submit">Sign out</button>
      </form>
    </>,
  );
}
const sent = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), headers: init.headers as Record<string, string>, entries: [...(init.body as FormData).entries()] }));

beforeEach(() => {
  setLocation();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  passkeyStepUp.mockReset();
  assign.mockReset();
  reload.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('StepUpPrompt', () => {
  it('runs the ceremony once and resubmits the same form once, with the same idempotency key, then follows the redirect', async () => {
    fetchMock.mockResolvedValueOnce(stepUpRefusal()).mockResolvedValueOnce(redirected());
    passkeyStepUp.mockResolvedValue(true);
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Record' })); // a real submit, so the pressed button travels with the form
    await waitFor(() => expect(assign).toHaveBeenCalledWith('http://localhost:3000/institutions/i1?done=recorded'));
    expect(passkeyStepUp).toHaveBeenCalledTimes(1);
    const calls = sent();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('http://localhost:3000/institutions/i1/deposits');
    expect(calls[0]!.headers[STEP_UP_PROMPT_HEADER]).toBe('1');
    expect(calls[1]!.entries).toEqual(calls[0]!.entries);
    expect(calls[0]!.entries).toEqual(expect.arrayContaining([['key', 'form-key-1'], ['intent', 'record']]));
  });

  it('a cancelled ceremony shows the neutral line and sends nothing again', async () => {
    fetchMock.mockResolvedValueOnce(stepUpRefusal());
    passkeyStepUp.mockResolvedValue(false);
    await mount();
    fireEvent.submit(screen.getByTestId('deposit'));
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toBe(STEP_UP_CANCELLED_COPY));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it('a second refusal after a good ceremony is not looped: one ceremony, two posts, then the failure line', async () => {
    fetchMock.mockResolvedValue(stepUpRefusal());
    passkeyStepUp.mockResolvedValue(true);
    await mount();
    fireEvent.submit(screen.getByTestId('deposit'));
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toBe(STEP_UP_FAILED_COPY));
    expect(passkeyStepUp).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('any other refusal is shown as it is and no ceremony runs', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'FORBIDDEN', detail: 'Needs finance' }, { status: 403 }));
    await mount();
    fireEvent.submit(screen.getByTestId('deposit'));
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toBe('Needs finance'));
    expect(passkeyStepUp).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a one-shot answer (the invite code, T-1496) goes to the page as an event after the ceremony: no reload, no redirect, nothing kept', async () => {
    const code = { kind: 'invite-code', code: 'K7M2Q-9XDAB-TT4HN-W9RBC-Z3FGHJ', hours: 72, change: 'invite' };
    fetchMock.mockResolvedValueOnce(stepUpRefusal()).mockResolvedValueOnce(Response.json(code, { headers: { [ONE_SHOT_HEADER]: '1' } }));
    passkeyStepUp.mockResolvedValue(true);
    const heard: unknown[] = [];
    const on = (e: Event) => void heard.push((e as CustomEvent).detail);
    window.addEventListener(ONE_SHOT_EVENT, on);
    try {
      await mount();
      fireEvent.submit(screen.getByTestId('deposit'));
      await waitFor(() => expect(heard).toEqual([code]));
    } finally {
      window.removeEventListener(ONE_SHOT_EVENT, on);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByTestId('step-up-message')).toBeNull();
  });

  it('a one-shot answer that cannot be read says the code was not shown and points to a re-enrolment', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200, headers: { [ONE_SHOT_HEADER]: '1' } }));
    await mount();
    fireEvent.submit(screen.getByTestId('deposit'));
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toBe(ONE_SHOT_LOST_COPY));
    expect(reload).not.toHaveBeenCalled();
  });

  it('the sign-out form (under /auth/) is left to the browser', async () => {
    await mount();
    const notPrevented = fireEvent.submit(screen.getByTestId('sign-out'));
    expect(notPrevented).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a page loaded with error=STEP_UP_REQUIRED says so and offers the ceremony, once per press', async () => {
    setLocation(`?error=${STEP_UP_ERROR}`);
    passkeyStepUp.mockResolvedValue(true);
    await mount();
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toContain(STEP_UP_NEEDED_COPY));
    fireEvent.click(screen.getByTestId('step-up-confirm'));
    await waitFor(() => expect(screen.getByTestId('step-up-message').textContent).toBe(STEP_UP_CONFIRMED_COPY));
    expect(passkeyStepUp).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('step-up-confirm')).toBeNull();
  });
});

// T-1628 (f): the submitter's own name and value travel once, whichever kind of submit control pressed it.
describe('StepUpPrompt submitter (TST-AUTH-006 f, T-1628)', () => {
  const decisions = () => sent().flatMap((c) => c.entries.filter(([k]) => k === 'decision').map(([, v]) => v));
  it.each([
    ['an <input type="submit">', 'approve', <input key="a" type="submit" name="decision" value="approve" />],
    ['a <button>', 'reject', <button key="r" type="submit" name="decision" value="reject">Reject</button>],
  ])('%s sends its own decision once', async (_kind, value, control) => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 200 }));
    const { StepUpPrompt } = await import('../../app/StepUpPrompt.tsx');
    render(
      <>
        <StepUpPrompt />
        <form method="post" action="/approvals/a1/decide" data-testid="decide">
          <input name="key" defaultValue="form-key-2" />
          {control}
        </form>
      </>,
    );
    const button = document.querySelector<HTMLElement>(`[name="decision"][value="${value}"]`)!;
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(decisions()).toEqual([value]);
    expect(sent()[0]!.entries).toEqual(expect.arrayContaining([['key', 'form-key-2']]));
  });
});

// T-2029: a form's method and address are its attributes. In a browser a control takes the place of the form property that shares its name;
// jsdom leaves the property alone, so the test gives the form that property itself.
describe('StepUpPrompt form address (TST-AUTH-006, T-2029)', () => {
  const mountForm = async (form: React.ReactNode) => {
    const { StepUpPrompt } = await import('../../app/StepUpPrompt.tsx');
    render(
      <>
        <StepUpPrompt />
        {form}
      </>,
    );
    return screen.getByTestId('target');
  };
  const asInABrowser = (form: HTMLElement, name: string) => Object.defineProperty(form, name, { configurable: true, value: form.querySelector(`[name="${name}"]`) });

  it.each(['action', 'method', 'getAttribute'])('a form with a field named %s is sent by POST to the address in its action attribute', async (name) => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 200 }));
    const form = await mountForm(
      <form method="post" action="/ledger/corrections/actions" data-testid="target">
        <input type="hidden" name={name} value="approve" />
      </form>,
    );
    asInABrowser(form, name);
    expect(fireEvent.submit(form)).toBe(false);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'POST' });
    expect(sent()[0]!.url).toBe('http://localhost:3000/ledger/corrections/actions');
    expect(sent()[0]!.entries).toEqual([[name, 'approve']]);
  });

  it('a form with no action attribute is sent to the current page, query included', async () => {
    setLocation('?tab=open');
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 200 }));
    const form = await mountForm(
      <form method="POST" data-testid="target">
        <input name="key" defaultValue="form-key-3" />
      </form>,
    );
    fireEvent.submit(form);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent()[0]!.url).toBe('http://localhost:3000/institutions/i1?tab=open');
  });

  it.each([
    ['method="get"', <form key="g" method="get" action="/ledger" data-testid="target" />],
    ['no method attribute', <form key="n" action="/ledger" data-testid="target" />],
    [
      'method="get" and a field named method',
      <form key="f" method="get" action="/ledger" data-testid="target">
        <input type="hidden" name="method" value="post" />
      </form>,
    ],
  ])('a form with %s is left to the browser', async (kind, markup) => {
    const form = await mountForm(markup);
    if (kind.endsWith('named method')) asInABrowser(form, 'method');
    expect(fireEvent.submit(form)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
