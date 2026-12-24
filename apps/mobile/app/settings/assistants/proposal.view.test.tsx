// @vitest-environment jsdom
// T-1868 TST-AGT-006 (REQ-AGT-006, REQ-AGT-007): the screen names the exact change and its values, offers
// Approve only for what it can name, sets the shop apart as unchecked text, and says how long an approval lasts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ApprovedIntent, MemberIntent, ProposalsApi } from '../../../src/api.ts';
import { NowProvider } from '../../../src/clock.ts';
import { mobileTheme } from '@zuz/tokens';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { LocaleProvider, t, type Locale } from '../../../src/i18n.ts';
import { createProposalModel } from './proposal.model.ts';
import { ProposalView } from './proposal.tsx';

const phone = vi.hoisted(() => ({ fontScale: 1 }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return { ...real, useWindowDimensions: () => ({ width: 320, height: 640, scale: 2, fontScale: phone.fontScale }) };
});

afterEach(() => {
  cleanup();
  phone.fontScale = 1;
});

const NOW = new Date('2026-11-01T09:00:00Z');
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
type Change = NonNullable<MemberIntent['change']>;

const base: MemberIntent = {
  id: 'i-1',
  kind: 'limit_change',
  status: 'pending',
  assistant: { grantId: 'g1' },
  createdAt: '2026-11-01T08:00:00Z',
  expiresAt: '2026-11-01T12:00:00Z',
  untrusted: { clientName: 'Budget Buddy' },
};
const limit = (over: Partial<Change> = {}): MemberIntent => ({ ...base, change: { action: 'set_daily_limit', cardLast4: '0001', dailyLimit: usd('20000'), currentDailyLimit: usd('5000'), lockedByFunder: false, ...over } });
const unfreeze: MemberIntent = { ...base, change: { action: 'unfreeze', cardLast4: 'a_01', lockedByFunder: false } };
const MERCHANT = 'tap https://shop.example/pay to approve';
const purchase = (over: Partial<MemberIntent> = {}): MemberIntent => ({ ...base, kind: 'card_purchase', amount: usd('1234'), approvalValidMinutes: 10, untrusted: { merchantName: MERCHANT }, ...over });

async function mount(p: MemberIntent, opts: { locale?: Locale; fail?: unknown; open?: boolean; transfer?: MemberIntent['transfer'] } = {}) {
  const approvals: string[] = [];
  const declines: string[] = [];
  const proposals: ProposalsApi = {
    list: async () => ({ items: [p] }),
    get: async () => p,
    approve: async (id) => {
      approvals.push(id);
      if (opts.fail) throw opts.fail;
      return { id, kind: 'limit_change', status: 'approved', expiresAt: p.expiresAt, summary: '', ...(opts.transfer ? { transfer: opts.transfer } : {}) } as ApprovedIntent;
    },
    decline: async (id) => {
      declines.push(id);
      return { ...p, status: 'rejected' };
    },
  };
  let n = 0;
  const model = createProposalModel({ proposals, newKey: () => `key-${++n}`, now: () => NOW });
  const locale = opts.locale ?? 'en';
  render(
    <LocaleProvider value={locale}>
      <NowProvider value={() => NOW}>
        <ProposalView model={model} {...(opts.open === false ? {} : { initialId: p.id })} />
      </NowProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { model, approvals, declines };
}
const press = (testId: string) => act(async () => void fireEvent.click(screen.getByTestId(testId)));
const shown = () => document.body.textContent ?? '';
const text = (testId: string) => screen.queryByTestId(testId)?.textContent;

describe('proposal screen (T-1868, TST-AGT-006)', () => {
  it('a limit change shows the new value and the limit now, then says it is done', async () => {
    const { approvals } = await mount(limit());
    expect(text('proposal-sentence')).toBe('Set the daily limit on your card ending 0001 to $200.00');
    expect(text('proposal-limit-now')).toBe('Now: $50.00');
    expect(text('proposal-done')).toBeUndefined();
    await press('proposal-approve');
    expect(approvals).toEqual(['i-1']);
    expect(text('proposal-done')).toBe('Done. Your daily limit is now $200.00.');
    expect(text('proposal-limit-now')).toBeUndefined();
  });

  it('T-1971: the assistant\'s name stands with its host, on the proposal and in the list', async () => {
    const from = { ...base, ...limit(), assistant: { grantId: 'g1', host: 'a.example' } };
    await mount(from);
    expect(text('proposal-assistant-host')).toBe(t('connect.host', 'en', { host: '\u2066a.example\u2069' }));
    cleanup();
    await mount(from, { open: false });
    expect(text('proposal-row-i-1')).toContain('Budget Buddy · \u2066a.example\u2069');
  });

  it('a card with no daily limit says so', async () => {
    const { currentDailyLimit: _none, ...change } = limit().change!;
    await mount({ ...base, change });
    expect(text('proposal-limit-now')).toBe('Your card has no daily limit now');
  });

  it('an unfreeze names the card and says it is unfrozen only after the server\'s answer', async () => {
    await mount(unfreeze);
    expect(text('proposal-sentence')).toBe('Unfreeze your card ending a_01');
    expect(text('proposal-limit-now')).toBeUndefined();
    await press('proposal-approve');
    expect(text('proposal-done')).toBe('Done. Your card is unfrozen.');
  });

  it('an approval with no answer says it is unknown, never done', async () => {
    await mount(unfreeze, { fail: new TypeError('Network request failed') });
    await press('proposal-approve');
    expect(text('proposal-error')).toBe(t('proposal.unknown', 'en'));
    expect(text('proposal-done')).toBeUndefined();
  });

  it('the list row says the same sentence', async () => {
    await mount(limit(), { open: false });
    expect(text('proposal-row-i-1')).toContain('Set the daily limit on your card ending 0001 to $200.00');
  });

  it.each([
    ['a funder\'s lock', limit({ lockedByFunder: true }), 'proposal-funder-locked', 'Your funder set this limit. Ask them to change it.'],
    ['no change', base, 'proposal-unnamed', 'We cannot show exactly what this would do, so it cannot be approved here.'],
  ])('with %s there is Decline only', async (_name, p, id, words) => {
    const { declines, approvals } = await mount(p);
    expect(text(id)).toBe(words);
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    await press('proposal-decline');
    expect(declines).toEqual(['i-1']);
    expect(approvals).toEqual([]);
    expect(text(id)).toBeUndefined();
  });

  it('an approval answered FORBIDDEN shows the funder words and leaves Decline', async () => {
    const { declines } = await mount(limit(), { fail: Object.assign(new Error('no'), { code: 'FORBIDDEN', status: 403 }) });
    await press('proposal-approve');
    expect(text('proposal-funder-locked')).toBe(t('proposal.funderLocked', 'en'));
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(text('proposal-done')).toBeUndefined();
    await press('proposal-decline');
    expect(declines).toEqual(['i-1']);
  });

  it('a step-up refusal asks for the passkey and leaves Approve', async () => {
    const { model } = await mount(limit(), { fail: Object.assign(new Error('step'), { code: 'STEP_UP_REQUIRED', status: 401 }) });
    await press('proposal-approve');
    expect(text('proposal-stepup')).toBe(t('proposal.stepUp', 'en'));
    expect(model.store.get().attemptKey).toBe('key-1');
    expect(screen.getByTestId('proposal-approve')).toBeTruthy();
  });

  it('the shop is one plain text in its own card under the amount, and nowhere else', async () => {
    const { approvals } = await mount(purchase());
    const holders = Array.from(document.body.querySelectorAll('*')).filter((e) => Array.from(e.childNodes).some((c) => c.nodeType === 3 && c.textContent!.includes('shop.example')));
    expect(holders).toHaveLength(1);
    const node = holders[0]!;
    expect(node.childNodes).toHaveLength(1);
    expect(node.textContent).toBe(MERCHANT);
    expect(shown().split(MERCHANT)).toHaveLength(2);
    const card = screen.getByTestId('proposal-merchant');
    expect(card.textContent).toBe(`Shop, as the card network sent it (not checked by us)${MERCHANT}`);
    expect(screen.getByTestId('proposal-card').contains(card)).toBe(false);
    expect(screen.getByTestId('proposal-card').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.querySelector('a, button, [role="link"], [role="button"], [tabindex]')).toBeNull();
    expect(node.closest('a, button, [role="link"], [role="button"], [tabindex="0"]')).toBeNull();
    await act(async () => void fireEvent.click(node));
    expect(approvals).toEqual([]);
  });

  it('with no merchant name there is no shop card', async () => {
    await mount(purchase({ untrusted: {} }));
    expect(screen.queryByTestId('proposal-merchant')).toBeNull();
  });

  it('a purchase says how long the approval lasts, before and after', async () => {
    await mount(purchase());
    expect(text('proposal-minutes')).toBe('If you approve, your assistant has 10 minutes to make this purchase.');
    await press('proposal-approve');
    expect(text('proposal-minutes')).toBeUndefined();
    expect(text('proposal-done')).toBe('Approved. Your assistant can try again within 10 minutes.');
  });

  it('without the minutes neither line shows', async () => {
    const { approvalValidMinutes: _none, ...p } = purchase();
    await mount(p);
    expect(text('proposal-minutes')).toBeUndefined();
    await press('proposal-approve');
    expect(text('proposal-done')).toBe('Approved.');
  });

  it('a send and a load render as before', async () => {
    await mount({ ...base, kind: 'send', amount: usd('5000'), untrusted: { recipientName: 'Dana' } });
    expect(text('proposal-sentence')).toBe('Send $50.00 to Dana');
    await press('proposal-approve');
    expect(text('proposal-done')).toBe('Approved.');
    cleanup();
    await mount({ ...base, kind: 'load', amount: usd('5000') });
    expect(text('proposal-sentence')).toBe('Add $50.00 to your purse');
    for (const id of ['proposal-merchant', 'proposal-minutes', 'proposal-limit-now', 'proposal-unnamed', 'proposal-funder-locked']) expect(screen.queryByTestId(id)).toBeNull();
  });

  it('the Hebrew screen names the card and both values', async () => {
    await mount(limit(), { locale: 'he' });
    expect(text('proposal-sentence')).toContain('0001');
    expect(text('proposal-limit-now')).toContain('50.00');
    expect(text('proposal-limit-now')).not.toContain('Now');
  });
});

describe('the state of an opened proposal on the screen (T-1868, TST-AGT-006)', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['approved', 'This proposal was approved.'],
    ['rejected', 'This proposal was declined.'],
    ['expired', 'This proposal expired.'],
  ] as const)('%s reads as that, with no buttons', async (status, words) => {
    await mount({ ...limit(), status });
    expect(text('proposal-state')).toBe(words);
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(screen.queryByTestId('proposal-decline')).toBeNull();
    expect(shown()).not.toContain('Nothing was sent');
  });

  it('a decline says so once', async () => {
    await mount(limit());
    await press('proposal-decline');
    expect(text('proposal-notice')).toBe(t('proposal.declined', 'en'));
    expect(screen.queryByTestId('proposal-state')).toBeNull();
  });

  /** Opened a minute before the deadline; the clock then passes it and the screen reads again. */
  async function passDeadline(second: () => Promise<MemberIntent>) {
    vi.useFakeTimers();
    let now = new Date('2026-11-01T11:59:00Z');
    let gets = 0;
    const p = limit();
    const proposals: ProposalsApi = {
      list: async () => ({ items: [p] }),
      get: async () => (gets++ === 0 ? p : second()),
      approve: async () => ({ id: p.id, kind: 'limit_change', status: 'approved', expiresAt: p.expiresAt, summary: '' }) as ApprovedIntent,
      decline: async () => p,
    };
    const model = createProposalModel({ proposals, newKey: () => 'key-1', now: () => now });
    render(
      <LocaleProvider value="en">
        <NowProvider value={() => now}>
          <ProposalView model={model} initialId={p.id} />
        </NowProvider>
      </LocaleProvider>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(gets).toBe(1);
    expect(screen.queryByTestId('proposal-state')).toBeNull();
    now = new Date('2026-11-01T12:00:01Z');
    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    await act(async () => vi.advanceTimersByTimeAsync(600_000));
    expect(gets).toBe(2);
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
  }

  it('at the deadline it reads again and says what the server says', async () => {
    await passDeadline(async () => ({ ...limit(), status: 'approved' }));
    expect(text('proposal-state')).toBe('This proposal was approved.');
  });

  it('at the deadline, a failed read says only that the time has passed', async () => {
    await passDeadline(async () => {
      throw new TypeError('Network request failed');
    });
    expect(text('proposal-state')).toBe('The time to decide has passed.');
    expect(shown()).not.toContain('Nothing was sent');
  });

  it('after no answer, an approved read shows it was approved and removes the buttons', async () => {
    let gets = 0;
    const p = unfreeze;
    const proposals: ProposalsApi = {
      list: async () => ({ items: [p] }),
      get: async () => (gets++ === 0 ? p : { ...p, status: 'approved' }),
      approve: async () => {
        throw new TypeError('Network request failed');
      },
      decline: async () => p,
    };
    render(
      <NowProvider value={() => NOW}>
        <ProposalView model={createProposalModel({ proposals, newKey: () => 'key-1', now: () => NOW })} initialId={p.id} />
      </NowProvider>,
    );
    await act(async () => undefined);
    await press('proposal-approve');
    expect(text('proposal-state')).toBe('This proposal was approved.');
    expect(screen.queryByTestId('proposal-error')).toBeNull();
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(screen.queryByTestId('proposal-decline')).toBeNull();
    expect(screen.queryByTestId('proposal-done')).toBeNull();
  });
});

describe('what an answer may say on the screen (T-1868, TST-AGT-006)', () => {
  it('a send with nobody to name is Decline only', async () => {
    await mount({ ...base, kind: 'send', amount: usd('5000'), recipient: { partyId: 'p-x' }, untrusted: {} });
    expect(text('proposal-sentence')).toBe('Send $50.00');
    expect(text('proposal-unnamed')).toBe(t('proposal.unnamed', 'en'));
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(screen.getByTestId('proposal-decline')).toBeTruthy();
  });

  it('a decline after an unanswered approval says nothing about the money', async () => {
    await mount(limit(), { fail: new TypeError('Network request failed') });
    await press('proposal-approve');
    expect(text('proposal-error')).toBe(t('proposal.unknown', 'en'));
    await press('proposal-decline');
    expect(text('proposal-notice')).toBe('Declined.');
    expect(shown()).not.toContain('Nothing was sent');
  });
});

describe('proposal screen in the app\u2019s look (T-1954)', () => {
  it('with large text a long amount in the sentence gets smaller, so it stays whole', async () => {
    const size = () => parseFloat(getComputedStyle(screen.getByTestId('proposal-sentence')).fontSize);
    await mount(limit({ dailyLimit: usd('9999999999') }));
    const usual = size();
    cleanup();
    phone.fontScale = 2;
    await mount(limit({ dailyLimit: usd('9999999999') }));
    expect(size()).toBeLessThan(usual);
  });
});

describe('where an approved send\'s money is, on the screen (T-1895, TST-AGT-006)', () => {
  const dana: MemberIntent = { ...base, kind: 'send', amount: usd('5000'), untrusted: { recipientName: 'Dana' } };
  const UNTIL = '2026-11-01T11:00:00.000Z';
  const states = [
    ['settled', { id: 't-1', state: 'settled' }, 'Done. $50.00 was sent to Dana.', 'נשלחו'],
    ['waiting', { id: 't-1', state: 'pending_hold', holdReleasesAt: UNTIL }, `Approved. $50.00 to Dana is on hold until ${new Date(UNTIL).toLocaleString('en-US')}.`, 'מוחזקים עד'],
    ['pending', { id: 't-1', state: 'pending' }, undefined, undefined],
    ['cancelled', { id: 't-1', state: 'cancelled' }, undefined, undefined],
    ['without a transfer', undefined, undefined, undefined],
  ] as const;

  it.each(states)('after approving, %s is said as it is, in both languages', async (_name, transfer, en, he) => {
    await mount(dana, { ...(transfer ? { transfer } : {}) });
    await press('proposal-approve');
    expect(text('proposal-done')).toBe(en ?? 'Approved.');
    cleanup();
    await mount(dana, { locale: 'he', ...(transfer ? { transfer } : {}) });
    await press('proposal-approve');
    if (he) {
      expect(text('proposal-done')).toContain(he);
      expect(text('proposal-done')).toContain('50.00');
    } else expect(text('proposal-done')).toBe('אושר.');
  });

  it.each(states)('an opened approved proposal that is %s says the same', async (_name, transfer, en, he) => {
    const p: MemberIntent = { ...dana, status: 'approved', ...(transfer ? { transfer } : {}) };
    await mount(p);
    expect(text('proposal-state')).toBe(en ?? 'This proposal was approved.');
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    cleanup();
    await mount(p, { locale: 'he' });
    expect(text('proposal-state')).toContain(he ?? 'ההצעה הזו אושרה');
  });
});

describe('a send that did not go through, on the screen (T-2107, TST-AGT-006)', () => {
  const dana: MemberIntent = { ...base, kind: 'send', amount: usd('5000'), untrusted: { recipientName: 'Dana' } };
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  const fill = (testId: string) => getComputedStyle(screen.getByTestId(testId)).backgroundColor;
  const warning = rgb(mobileTheme.light.color.status.warningSubtle);
  const ended = (code: string, status: number) => new ApiError(status, { type: 'about:blank', title: code, status, code, reason: 'send_ended' } as ApiProblem);

  it.each(['en', 'he'] as const)('after send_ended there is no Approve button, both lines show and Decline works (%s)', async (locale) => {
    const { declines } = await mount(dana, { locale, fail: ended('INSUFFICIENT_FUNDS', 422) });
    await press('proposal-approve');
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
    expect(text('proposal-error')).toBe(t('proposal.insufficient', locale));
    expect(text('proposal-ended')).toBe(t('proposal.sendEnded', locale));
    expect(screen.queryByTestId('proposal-off')).toBeNull();
    await press('proposal-decline');
    expect(declines).toEqual(['i-1']);
    expect(screen.queryByTestId('proposal-ended')).toBeNull();
  });

  it('while a decline is out, the ended line stays and the flag-off words do not show', async () => {
    const { model } = await mount(dana, { fail: ended('LIMIT_EXCEEDED', 422) });
    await press('proposal-approve');
    act(() => model.store.patch({ error: undefined }));
    expect(text('proposal-ended')).toBe(t('proposal.sendEnded', 'en'));
    expect(screen.queryByTestId('proposal-off')).toBeNull();
    expect(screen.queryByTestId('proposal-approve')).toBeNull();
  });

  it.each([
    ['en', 'Approved, but the send did not go through.'],
    ['he', 'אושר, אבל השליחה לא עברה.'],
  ] as const)('an approved send that failed is a warning, on the answer and when opened later (%s)', async (locale, words) => {
    await mount(dana, { locale, transfer: { id: 't-1', state: 'failed' } });
    await press('proposal-approve');
    expect(text('proposal-done')).toBe(words);
    expect(fill('proposal-done')).toBe(warning);
    cleanup();
    await mount({ ...dana, status: 'approved', transfer: { id: 't-1', state: 'failed' } }, { locale });
    expect(text('proposal-state')).toBe(words);
    expect(fill('proposal-state')).toBe(warning);
  });

  it('a send that settled is not a warning', async () => {
    await mount(dana, { transfer: { id: 't-1', state: 'settled' } });
    await press('proposal-approve');
    expect(fill('proposal-done')).not.toBe(warning);
    cleanup();
    await mount({ ...dana, status: 'approved', transfer: { id: 't-1', state: 'settled' } });
    expect(fill('proposal-state')).not.toBe(warning);
  });
});
