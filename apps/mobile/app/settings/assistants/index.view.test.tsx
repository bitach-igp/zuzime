// @vitest-environment jsdom
// T-1878 TST-AGT-009 (REQ-AGT-008, REQ-AGT-009): each grant shows, on request, what its assistant did: the act, the outcome
// when it was not done, and when, in the member's words.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AgentActivity, AgentGrant, GrantsApi } from '../../../src/api.ts';
import { NowProvider } from '../../../src/clock.ts';
import { LocaleProvider, t, type Locale } from '../../../src/i18n.ts';
import { createGrantsModel } from './grants.model.ts';
import { AssistantsView } from './index.tsx';

afterEach(cleanup);

const NOW = new Date('2026-11-01T09:00:00Z');
const grant: AgentGrant = { id: 'g1', clientId: 'https://assistant.example/c', clientName: 'Trip Planner', scopes: ['balances:read'], createdAt: '2026-10-01T09:00:00Z' };
const calls: AgentActivity[] = [
  { tool: 'get_balances', outcome: 'done', at: '2026-11-01T08:30:00Z' },
  { tool: 'propose_p2p', outcome: 'refused', at: '2026-11-01T07:00:00Z' },
  { tool: 'freeze_card', outcome: 'limited', at: '2026-10-30T09:00:00Z' },
  { tool: 'unfreeze_card', outcome: 'failed', at: '2026-10-29T09:00:00Z' },
  { tool: 'unknown', outcome: 'refused', at: '2026-10-28T09:00:00Z' },
  // A name a newer server may send.
  { tool: 'close_account' as AgentActivity['tool'], outcome: 'done', at: '2026-10-27T09:00:00Z' },
];

async function mount(activity: GrantsApi['activity'], locale: Locale = 'en') {
  const model = createGrantsModel({ grants: { listAgentGrants: async () => ({ items: [grant] }), revokeAgentGrant: async () => undefined, activity } });
  render(
    <LocaleProvider value={locale}>
      <NowProvider value={() => NOW}>
        <AssistantsView model={model} />
      </NowProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return model;
}
const press = (testId: string) => act(async () => void fireEvent.click(screen.getByTestId(testId)));
const text = (testId: string) => screen.queryByTestId(testId)?.textContent;
const rows = () => screen.queryAllByTestId(/^grant-g1-call-/).map((r) => Array.from(r.children, (c) => c.textContent));

describe('assistants screen activity (T-1878)', () => {
  it('shows nothing of it until asked, then one row per call with its outcome and time', async () => {
    await mount(async () => ({ items: calls }));
    expect(screen.queryByTestId('grant-g1-activity')).toBeNull();
    expect(text('activity-g1')).toBe('Recent activity');
    await press('activity-g1');
    expect(rows()).toEqual([
      ['Looked at your balances', '30 min ago'],
      ['Tried to propose a payment', 'Refused · 2 h ago'],
      ['Tried to freeze your card', 'Stopped: too many requests · 2 days ago'],
      ['Tried to unfreeze your card', 'Did not go through · 3 days ago'],
      ['Tried something it cannot do here', 'Refused · 4 days ago'],
      ['Tried something it cannot do here', '5 days ago'],
    ]);
    expect(screen.queryByTestId('activity-more-g1')).toBeNull();
    expect(screen.queryByTestId('grant-g1-activity-empty')).toBeNull();
    await press('activity-g1');
    expect(screen.queryByTestId('grant-g1-activity')).toBeNull();
  });

  it.each(['en', 'he'] as const)('%s: the raw tool name and status appear nowhere', async (locale) => {
    await mount(async () => ({ items: calls }), locale);
    await press(`activity-g1`);
    expect(rows()).toHaveLength(calls.length);
    for (const c of calls.filter((x) => x.tool !== 'unknown')) expect(document.body.innerHTML).not.toContain(c.tool);
    expect(document.body.textContent).not.toMatch(/\b(unknown|done|refused|limited|failed)\b/);
    expect(rows()[1]![0]).toBe(t('grants.activity.tried.propose_p2p', locale));
    expect(rows()[1]![1]).toContain(t('grants.activity.outcome.refused', locale));
    expect(rows()[1]![1]).toContain(t('time.hoursAgo', locale, { n: 2 }));
  });

  it.each(['en', 'he'] as const)('%s: a row that was not done never states the deed as done', async (locale) => {
    const deeds = ['get_balances', 'list_transactions', 'spending_summary', 'get_card_status', 'get_esim_usage', 'freeze_card', 'unfreeze_card', 'propose_limit_change', 'propose_p2p', 'propose_load'] as const;
    const notDone = ['refused', 'limited', 'failed', 'pending' as AgentActivity['outcome']] as const;
    const items = deeds.flatMap((tool) => notDone.map((outcome): AgentActivity => ({ tool, outcome, at: '2026-11-01T08:30:00Z' })));
    await mount(async () => ({ items }), locale);
    await press('activity-g1');
    expect(rows().map((r) => r[0])).toEqual(items.map((c) => t(`grants.activity.tried.${c.tool as (typeof deeds)[number]}`, locale)));
    const done = new Set<string>(deeds.map((tool) => t(`grants.activity.tool.${tool}`, locale)));
    expect(rows().filter((r) => done.has(r[0]!))).toEqual([]);
  });

  it('"Show more" is there while there is a next page and gone after it', async () => {
    await mount(async (_id, cursor) => (cursor ? { items: calls.slice(1, 2) } : { items: calls.slice(0, 1), nextCursor: 'c1' }));
    await press('activity-g1');
    expect(text('activity-more-g1')).toBe('Show more');
    await press('activity-more-g1');
    expect(rows()).toHaveLength(2);
    expect(screen.queryByTestId('activity-more-g1')).toBeNull();
  });

  it('a failed next page keeps the rows and offers the retry alone', async () => {
    await mount(async (_id, cursor) => {
      if (cursor) throw new Error('boom');
      return { items: calls.slice(0, 1), nextCursor: 'c1' };
    });
    await press('activity-g1');
    await press('activity-more-g1');
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId('grant-g1-activity-error')).toBeTruthy();
    expect(screen.queryByTestId('activity-more-g1')).toBeNull();
  });

  it('says so when there was nothing', async () => {
    await mount(async () => ({ items: [] }));
    await press('activity-g1');
    expect(text('grant-g1-activity-empty')).toBe('Nothing in the last 90 days.');
  });

  it('shows a failed read inside that card with a retry, and Revoke still works', async () => {
    let fail = true;
    const model = await mount(async () => {
      if (fail) throw new Error('boom');
      return { items: calls.slice(0, 1) };
    });
    expect(text('revoke-g1')).toBe('Revoke access');
    await press('activity-g1');
    const error = screen.getByTestId('grant-g1-activity-error');
    expect(screen.getByTestId('grant-g1').contains(error)).toBe(true);
    expect(error.textContent).toContain(t('common.error.generic', 'en'));
    expect(screen.queryByTestId('grant-g1-activity-empty')).toBeNull();
    expect(screen.queryByTestId('grants-error')).toBeNull();
    expect(text('revoke-g1')).toBe('Revoke access');
    fail = false;
    await act(async () => void fireEvent.click(screen.getByText(t('common.retry', 'en'))));
    expect(screen.queryByTestId('grant-g1-activity-error')).toBeNull();
    expect(rows()).toHaveLength(1);
    await press('revoke-g1');
    expect(screen.queryByTestId('grant-g1')).toBeNull();
    expect(model.store.get().activity).toEqual({});
  });
});
