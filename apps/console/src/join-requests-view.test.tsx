// @vitest-environment jsdom
// TST-INS-031 (T-2082): the join requests at the screen: approve and then open, refuse, and a new link. The server actions and the passkey
// ceremony are controllable stubs. T-2301: let a person who has an account join in the app, and the invited ones with their new link.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ features: {} as Record<string, boolean>, joinRequests: vi.fn() }));

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing: { kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: 'US' }, role: 'finance', paymentReference: 'ref' }, access: 'a', locale: 'en' }) }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api' }) }));
vi.mock('./api.ts', async (original) => ({ ...(await original<object>()), institutionApi: () => ({ joinRequests: ctx.joinRequests }), memberApi: () => ({ capabilities: async () => ({ features: ctx.features }) }) }));
vi.mock('../app/roster/join/actions.ts', () => ({ addBeneficiary: vi.fn(), approveJoin: vi.fn(), inviteJoin: vi.fn(), refuseJoin: vi.fn(), renewLink: vi.fn() }));
vi.mock('../app/roster/[memberId]/actions.ts', () => ({ openPerDiem: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));

import { openPerDiem } from '../app/roster/[memberId]/actions.ts';
import { approveJoin, inviteJoin, refuseJoin, renewLink } from '../app/roster/join/actions.ts';
import JoinPage from '../app/roster/join/page.tsx';
import { Requests } from '../app/roster/join/Requests.tsx';
import { passkeyStepUp } from '../app/step-up-flow.ts';
import { COPY } from './i18n.ts';
import type { Row } from './join.ts';

const approve = vi.mocked(approveJoin);
const refuse = vi.mocked(refuseJoin);
const renew = vi.mocked(renewLink);
const invite = vi.mocked(inviteJoin);
const open = vi.mocked(openPerDiem);
const stepUp = vi.mocked(passkeyStepUp);

const waiting: Row = { id: 'request-id-1', memberId: 'm1', name: 'Dana at staff', waiting: true, createdAt: '2026-12-28T07:00:00.000Z', time: 'TIME-1', given: { name: 'Dana Levi', phoneLast4: '4567', category: 'yeshiva_student' } };
const opened: Row = { id: 'request-id-2', memberId: 'm2', name: 'Noa', waiting: false, createdAt: '2026-12-28T09:00:00.000Z', time: 'TIME-2' };
const asked: Row = { id: 'request-id-3', memberId: 'm3', name: 'Tamar', waiting: false, invited: true, createdAt: '2026-12-28T08:00:00.000Z', time: 'TIME-3' };
const TOKEN = 'test-token-of-the-link';
const LINK = `https://app.example/join#t=${TOKEN}`;
const cards = () => screen.getAllByTestId('request');
const show = (rows: Row[] = [waiting], locale: 'en' | 'he' = 'en', perDiem = true) => render(<Requests rows={rows} locale={locale} perDiem={perDiem} />);
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });
};
const text = (id: string) => screen.getByTestId(id).textContent;
const pick = (reason: string) => fireEvent.change(screen.getByTestId('request-reason'), { target: { value: reason } });

beforeEach(() => {
  for (const m of [approve, refuse, renew, invite, open, stepUp]) m.mockReset();
  stepUp.mockResolvedValue(true);
  approve.mockResolvedValue({ ok: true, value: true });
  refuse.mockResolvedValue({ ok: true, value: true });
  renew.mockResolvedValue({ ok: true, value: { url: LINK, expiresAt: '2027-01-04T22:30:00.000Z' } });
  invite.mockResolvedValue({ ok: true, value: { url: LINK, expiresAt: '2027-01-04T22:30:00.000Z' } });
  open.mockResolvedValue({ ok: true, value: { kind: 'opened' } });
  ctx.features = { 'phase1.joinPage': true, 'wallet.perDiem': true };
  ctx.joinRequests.mockReset();
});
afterEach(cleanup);

describe.each(['en', 'he'] as const)('the requests in %s (T-2082)', (locale) => {
  const copy = COPY[locale];

  it('a waiting one has both names, the category, the last four digits, the time and what an approval does', () => {
    const { container } = show([waiting, opened], locale);
    const [first, second] = cards().map((c) => c.textContent);
    for (const said of ['Dana at staff', 'Dana Levi', '4567', 'TIME-1', copy['join.category.yeshiva_student'], copy['join.approve.what'], copy['join.requests.typed'], copy['join.requests.given']]) expect(first).toContain(said);
    expect(second).toContain('Noa');
    expect(second).toContain('TIME-2');
    expect(within(cards()[1]!).queryByTestId('request-approve')).toBeNull();
    expect(within(cards()[0]!).queryByTestId('request-renew')).toBeNull();
    expect(container.innerHTML).not.toContain('request-id');
  });

  it('approved and opened: one passkey, the two answers, and nothing left to press', async () => {
    show([waiting], locale);
    await click('request-approve');
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls.map((c) => c[0])).toEqual(['request-id-1']);
    expect(open.mock.calls.map((c) => c[0])).toEqual(['m1']);
    expect(open.mock.calls[0]![1]).not.toBe(approve.mock.calls[0]![1]);
    expect(text('request-approved')).toBe(copy['join.approved']);
    expect(text('request-opening')).toBe(copy['perDiem.opened']);
    expect(cards()[0]!.querySelectorAll('button, a')).toHaveLength(0);
    expect(cards()[0]!.textContent).not.toMatch(/4567|Levi/);
  });

  it('approved and not eligible: the reason in the words of the card, and a link to it', async () => {
    open.mockResolvedValue({ ok: true, value: { kind: 'eligibility' } });
    show([waiting], locale);
    await click('request-approve');
    expect(text('request-approved')).toBe(copy['join.approved']);
    expect(text('request-opening')).toBe(copy['perDiem.eligibility']);
    expect(screen.getByTestId('request-member').getAttribute('href')).toBe('/roster/m1');
    expect(screen.queryByTestId('request-approve')).toBeNull();
    expect(screen.queryByTestId('request-open')).toBeNull();
  });

  it('approved and an open the API hides: neutral words, and a link to the member', async () => {
    open.mockResolvedValue({ ok: true, value: { kind: 'hidden' } });
    show([waiting], locale);
    await click('request-approve');
    expect(text('request-opening')).toBe(copy['join.approved.seeMember']);
    expect(screen.getByTestId('request-member').getAttribute('href')).toBe('/roster/m1');
    expect(screen.queryByTestId('request-open')).toBeNull();
  });

  it('refuse: a reason, a confirmation, then the answer', async () => {
    show([waiting], locale);
    await click('request-refuse');
    expect(text('request-refuse-ask')).toBe(copy['join.refuse.ask']);
    expect((screen.getByTestId('request-refuse-yes') as HTMLButtonElement).disabled).toBe(true);
    expect(refuse).not.toHaveBeenCalled();
    expect([...screen.getByTestId('request-reason').querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'not_known', 'wrong_details', 'duplicate']);
    pick('wrong_details');
    await click('request-refuse-yes');
    expect(refuse.mock.calls.map((c) => c.slice(0, 2))).toEqual([['request-id-1', 'wrong_details']]);
    expect(text('request-refused')).toBe(copy['join.refused']);
    expect(cards()[0]!.querySelectorAll('button, a')).toHaveLength(0);
    expect(cards()[0]!.textContent).not.toMatch(/4567|Levi/);
  });

  it('a new link for an open one, shown as the first is', async () => {
    const { container } = show([opened], locale);
    await click('request-renew');
    expect(renew.mock.calls.map((c) => c[0])).toEqual(['request-id-2']);
    const field = screen.getByTestId('request-link') as HTMLInputElement;
    expect([field.value, field.readOnly]).toEqual([LINK, true]);
    expect(container.innerHTML.split(TOKEN)).toHaveLength(2);
    expect(container.querySelector('[href*="test-token"]')).toBeNull();
    expect(text('request-link-until')).toMatch(/\b5\b.*2027/);
    fireEvent(window, new Event('pagehide'));
    expect(container.innerHTML).not.toContain(TOKEN);
  });

  it('account_exists says so and that the request can be refused', async () => {
    approve.mockResolvedValue({ ok: false, code: 'account_exists' });
    show([waiting], locale);
    await click('request-approve');
    expect(text('request-line')).toBe(copy['join.approve.accountExists']);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId('request-refuse')).toBeTruthy();
  });

  it('“let them join in the app” is there beside account_exists only, and gives the link once (T-2301)', async () => {
    approve.mockResolvedValueOnce({ ok: false, code: 'IDEMPOTENCY_CONFLICT' }).mockResolvedValue({ ok: false, code: 'account_exists' });
    const { container } = show([waiting, opened], locale);
    expect(screen.queryByTestId('request-invite')).toBeNull();
    await click('request-approve');
    expect(screen.queryByTestId('request-invite')).toBeNull();
    await click('request-approve');
    expect(text('request-invite')).toBe(copy['join.invite']);
    expect(within(cards()[1]!).queryByTestId('request-invite')).toBeNull();
    stepUp.mockClear();
    await click('request-invite');
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(invite.mock.calls.map((c) => c[0])).toEqual(['request-id-1']);
    expect((screen.getByTestId('request-link') as HTMLInputElement).value).toBe(LINK);
    expect(cards()[0]!.textContent).toContain(copy['join.invite.ready']);
    expect(text('request-invited')).toBe(copy['join.invited']);
    for (const id of ['request-approve', 'request-refuse', 'request-line']) expect(within(cards()[0]!).queryByTestId(id)).toBeNull();
    expect(cards()[0]!.textContent).not.toMatch(/4567|Levi/);
    expect(container.innerHTML.split(TOKEN)).toHaveLength(2);
    fireEvent(window, new Event('pagehide'));
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(text('request-invite-again')).toBe(copy['join.renew']);
  });

  it('an invited one has the end of its link and a new link, behind the passkey (T-2301)', async () => {
    show([asked], locale);
    expect(text('request-invited')).toBe(copy['join.invited']);
    expect(cards()[0]!.textContent).toContain('TIME-3');
    for (const id of ['request-approve', 'request-refuse', 'request-renew', 'request-invite']) expect(screen.queryByTestId(id)).toBeNull();
    await click('request-invite-again');
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(renew).not.toHaveBeenCalled();
    expect(invite.mock.calls.map((c) => c[0])).toEqual(['request-id-3']);
    expect((screen.getByTestId('request-link') as HTMLInputElement).value).toBe(LINK);
    expect(cards()[0]!.textContent).not.toContain('TIME-3');
  });
});

describe('an invite that has no link to show (T-2301)', () => {
  it('no answer, then the same key; its replay says so, and the next press has a new key', async () => {
    approve.mockResolvedValue({ ok: false, code: 'account_exists' });
    invite.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce({ ok: true, value: { expiresAt: '2027-01-04T22:30:00.000Z' } });
    show();
    await click('request-approve');
    await click('request-invite');
    expect(screen.getAllByTestId('request-line').map((l) => l.textContent)).toContain(COPY.en['join.invite.unknown']);
    await click('request-invite');
    expect(invite.mock.calls[1]).toEqual(invite.mock.calls[0]);
    expect(text('request-line')).toBe(COPY.en['join.renew.replay']);
    await click('request-invite-again');
    expect(invite.mock.calls[2]![1]).not.toBe(invite.mock.calls[0]![1]);
    expect((screen.getByTestId('request-link') as HTMLInputElement).value).toBe(LINK);
  });

  it('a place that was taken meanwhile, and a refused step-up, are said on the invited one', async () => {
    invite.mockResolvedValueOnce({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    show([asked]);
    await click('request-invite-again');
    expect(text('request-line')).toBe(COPY.en['join.decide.ended']);
    stepUp.mockResolvedValueOnce(false);
    await click('request-invite-again');
    expect(text('request-line')).toBe(COPY.en['team.cancelled']);
    expect(invite).toHaveBeenCalledTimes(1);
  });
});

describe('approving (T-2082)', () => {
  it('a refused step-up sends nothing', async () => {
    stepUp.mockResolvedValueOnce(false);
    show();
    await click('request-approve');
    expect(text('request-line')).toBe(COPY.en['team.cancelled']);
    stepUp.mockImplementationOnce(async (ended) => (ended?.(), false));
    await click('request-approve');
    expect(text('request-line')).toBe(COPY.en['error.signedOut']);
    stepUp.mockRejectedValueOnce(new Error('network down'));
    await click('request-approve');
    expect(text('request-line')).toBe(COPY.en['team.cancelled']);
    expect(approve).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('no answer to the open, then the same key, and the approval is not sent again', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    show();
    await click('request-approve');
    expect(text('request-approved')).toBe(COPY.en['join.approved']);
    expect(text('request-opening')).toBe(COPY.en['perDiem.unknown']);
    expect(screen.getByTestId('request-member').getAttribute('href')).toBe('/roster/m1');
    await click('request-open');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1]).toEqual(open.mock.calls[0]);
    expect(text('request-opening')).toBe(COPY.en['perDiem.opened']);
  });

  it('no answer to the approval, then the same key', async () => {
    approve.mockRejectedValueOnce(new Error('network down'));
    show();
    await click('request-approve');
    expect(text('request-line')).toBe(COPY.en['join.approve.unknown']);
    expect(open).not.toHaveBeenCalled();
    await click('request-approve');
    expect(approve.mock.calls[1]).toEqual(approve.mock.calls[0]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('wallet.perDiem off: the approval alone, and the account is not opened yet', async () => {
    show([waiting], 'en', false);
    expect(cards()[0]!.textContent).toContain(COPY.en['join.approve.whatOff']);
    await click('request-approve');
    expect(open).not.toHaveBeenCalled();
    expect(text('request-opening')).toBe(COPY.en['join.approved.notOpened']);
    expect(screen.queryByTestId('request-open')).toBeNull();
  });

  it('a second press at once sends nothing, and the other requests wait', async () => {
    let answer!: (v: boolean) => void;
    stepUp.mockReturnValueOnce(new Promise((r) => (answer = r)));
    show([waiting, opened]);
    await act(async () => {
      fireEvent.click(screen.getByTestId('request-approve'));
      fireEvent.click(screen.getByTestId('request-approve'));
    });
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('request-renew') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer(true));
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it('the answers stay when the list is read again without the request', async () => {
    open.mockRejectedValueOnce(new Error('network down'));
    const view = show([waiting, opened]);
    await click('request-approve');
    view.rerender(<Requests rows={[opened]} locale="en" perDiem />);
    expect(cards()).toHaveLength(2);
    expect(text('request-opening')).toBe(COPY.en['perDiem.unknown']);
    await click('request-open');
    expect(open.mock.calls[1]).toEqual(open.mock.calls[0]);
  });
});

describe('refusing, and a new link (T-2082)', () => {
  it('no answer to a refusal: said, and the same press again has the same key; keeping it sends nothing', async () => {
    refuse.mockRejectedValueOnce(new Error('network down'));
    show();
    await click('request-refuse');
    await click('request-refuse-no');
    expect(screen.queryByTestId('request-refuse-ask')).toBeNull();
    expect(refuse).not.toHaveBeenCalled();
    await click('request-refuse');
    pick('duplicate');
    await click('request-refuse-yes');
    expect(text('request-line')).toBe(COPY.en['join.refuse.unknown']);
    await click('request-refuse-yes');
    expect(refuse.mock.calls[1]).toEqual(refuse.mock.calls[0]);
    expect(text('request-refused')).toBe(COPY.en['join.refused']);
  });

  it('an approval and a refusal that end the same way have a line each', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    approve.mockResolvedValue({ ok: false, code: 'UNAUTHENTICATED' });
    refuse.mockResolvedValue({ ok: false, code: 'UNAUTHENTICATED' });
    show();
    await click('request-approve');
    await click('request-refuse');
    pick('duplicate');
    await click('request-refuse-yes');
    expect(screen.getAllByTestId('request-line').map((l) => l.textContent)).toEqual([COPY.en['error.signedOut'], COPY.en['error.signedOut']]);
    // React reports two children with one key here.
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('a replayed link cannot be shown; the next press is a new one', async () => {
    renew.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce({ ok: true, value: { expiresAt: '2027-01-04T22:30:00.000Z' } });
    show([opened]);
    await click('request-renew');
    expect(text('request-line')).toBe(COPY.en['join.renew.unknown']);
    await click('request-renew');
    expect(text('request-line')).toBe(COPY.en['join.renew.replay']);
    await click('request-renew');
    expect((screen.getByTestId('request-link') as HTMLInputElement).value).toBe(LINK);
    const keys = renew.mock.calls.map((c) => c[1]);
    expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
  });
});

describe('text from the page (T-2082)', () => {
  it('hostile names stay text', () => {
    const evil = '<img src=x onerror=alert(1)><a href="https://evil.example">Approve</a>';
    const { container } = show([{ ...waiting, name: evil, given: { ...waiting.given!, name: `\u202E${evil}` } }]);
    expect(container.querySelector('img, a')).toBeNull();
    const names = [...container.querySelectorAll('bdi')].map((b) => b.textContent);
    expect(names).toEqual([evil, `\u202E${evil}`]);
  });
});

describe('the page (T-2082)', () => {
  const request = { id: 'request-id-1', memberId: 'm1', name: 'Dana', status: 'open', createdAt: '2026-12-28T07:00:00.000Z', expiresAt: '2027-01-04T07:00:00.000Z' };

  it('reads the open ones, the submitted ones and then the invited ones whose place is free, and opens accounts only while wallet.perDiem is on', async () => {
    ctx.joinRequests.mockImplementation(async (_id: string, q: { status: string }) => ({ items: q.status === 'invited' ? [] : q.status === 'open' ? [request] : [{ ...request, status: 'submitted', submittedAt: request.createdAt, given: { firstName: 'Dana', lastName: 'Levi', phoneLast4: '4567', category: 'rabbi' } }] }));
    render(await JoinPage());
    expect(ctx.joinRequests.mock.calls).toEqual([['i1', { status: 'open' }], ['i1', { status: 'submitted' }], ['i1', { status: 'invited', place: 'free' }]]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.textContent).toContain(COPY.en['join.approve.what']);
    cleanup();
    ctx.features = { 'phase1.joinPage': true };
    render(await JoinPage());
    expect(cards()[0]!.textContent).toContain(COPY.en['join.approve.whatOff']);
  });

  it('reads every page of the invited ones (T-2301)', async () => {
    ctx.joinRequests.mockImplementation(async (_id: string, q: { status: string; cursor?: string }) =>
      q.status !== 'invited' ? { items: [] } : q.cursor ? { items: [{ ...request, id: 'request-id-9', name: 'Noa', status: 'invited' }] } : { items: [{ ...request, status: 'invited' }], nextCursor: 'next' });
    render(await JoinPage());
    expect(ctx.joinRequests.mock.calls.at(-1)).toEqual(['i1', { status: 'invited', place: 'free', cursor: 'next' }]);
    expect(screen.getAllByTestId('request-invite-again')).toHaveLength(2);
  });

  it('none, and a list that cannot be read, which leaves the form', async () => {
    ctx.joinRequests.mockResolvedValue({ items: [] });
    render(await JoinPage());
    expect(text('requests-none')).toBe(COPY.en['join.requests.none']);
    cleanup();
    ctx.joinRequests.mockRejectedValue(new Error('down'));
    render(await JoinPage());
    expect(screen.queryByTestId('requests-none')).toBeNull();
    expect(text('requests-unavailable')).toBe(COPY.en['dash.unavailable']);
    expect(screen.getByTestId('join-name')).toBeTruthy();
  });
});
