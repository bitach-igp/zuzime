// TST-AGT-008 (REQ-AGT-008): every grant shows client name, scopes and last use; one-tap revoke.
// TST-AGT-009 (REQ-AGT-009): a 429 from the gateway is explained as the 60/min per-grant limit.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentActivity, AgentGrant, GrantsApi } from '../../../src/api.ts';
import { COPY, t } from '../../../src/i18n.ts';
import { createGrantsModel, outcomeCopy, relativeTime, scopeCopy, toolCopy } from './grants.model.ts';

const grants: AgentGrant[] = [
  { id: 'g1', clientId: 'https://assistant.example/client.json', clientName: 'Trip Planner', scopes: ['balances:read', 'esim:read', 'mystery:scope'], createdAt: '2026-10-01T09:00:00Z', lastUsedAt: '2026-11-01T08:30:00Z' },
  { id: 'g2', clientId: 'https://other.example/c', clientName: 'Budget Bot', scopes: ['p2p:propose'], createdAt: '2026-10-20T09:00:00Z' },
];

function fakeGrants(opts: { revokeFails?: 'rate' | 'other' } = {}) {
  const revoked: string[] = [];
  const api: GrantsApi = {
    listAgentGrants: async () => ({ items: grants.filter((g) => !revoked.includes(g.id)) }),
    async revokeAgentGrant(id) {
      if (opts.revokeFails === 'rate') throw Object.assign(new Error('429'), { code: 'RATE_LIMITED', status: 429 });
      if (opts.revokeFails === 'other') throw new Error('boom');
      revoked.push(id);
    },
    activity: async () => ({ items: [] }),
  };
  return { api, revoked };
}

const now = new Date('2026-11-01T09:00:00Z');

describe('T-1006 grants screen (TST-AGT-008)', () => {
  it('lists client name, scopes (with copy per scope) and last used, never used for untouched grants', async () => {
    const m = createGrantsModel({ grants: fakeGrants().api });
    await m.load();
    const [g1, g2] = m.store.get().grants;
    expect(g1).toMatchObject({ clientName: 'Trip Planner', scopes: ['balances:read', 'esim:read', 'mystery:scope'] });
    expect(relativeTime(g1?.lastUsedAt, now)).toEqual({ key: 'time.minutesAgo', vars: { n: 30 } });
    expect(relativeTime(g2?.lastUsedAt, now)).toEqual({ key: 'grants.neverUsed', vars: {} });
    expect(relativeTime('2026-10-30T09:00:00Z', now)).toEqual({ key: 'time.daysAgo', vars: { n: 2 } });
    expect(scopeCopy('balances:read')).toEqual({ key: 'grants.scope.balances:read', vars: {} });
    // Unknown scope text is data: it goes into a placeholder, never into a copy key.
    expect(scopeCopy('mystery:scope')).toEqual({ key: 'grants.scope.unknown', vars: { scope: 'mystery:scope' } });
  });

  it('revokes in one tap and removes the row, with the 60 s notice', async () => {
    const { api, revoked } = fakeGrants();
    const m = createGrantsModel({ grants: api });
    await m.load();
    await m.revoke('g1');
    expect(revoked).toEqual(['g1']);
    expect(m.store.get().grants.map((g) => g.id)).toEqual(['g2']);
    expect(m.store.get().notice).toBe('grants.revoked');
    await m.load();
    expect(m.store.get().grants.map((g) => g.id)).toEqual(['g2']);
  });

  it('a failed revoke keeps the grant and says so', async () => {
    const m = createGrantsModel({ grants: fakeGrants({ revokeFails: 'other' }).api });
    await m.load();
    await m.revoke('g2');
    expect(m.store.get().grants.map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(m.store.get()).toMatchObject({ error: 'grants.revokeFailed', grants: [expect.anything(), expect.objectContaining({ revoking: false })] });
  });
});

describe('T-1006 rate limits (TST-AGT-009)', () => {
  it('a 429 is explained as the per-grant 60/min limit', async () => {
    const m = createGrantsModel({ grants: fakeGrants({ revokeFails: 'rate' }).api });
    await m.load();
    await m.revoke('g1');
    expect(m.store.get().error).toBe('grants.rateLimited');
    expect(m.store.get().grants).toHaveLength(2);
  });
});

describe('T-1954: a reload while a revoke has no answer', () => {
  it('keeps that grant marked as being revoked, so the screen still waits for it', async () => {
    let answer: (() => void) | undefined;
    const fake = fakeGrants();
    const m = createGrantsModel({ grants: { ...fake.api, revokeAgentGrant: () => new Promise<void>((r) => void (answer = r)) } });
    await m.load();
    const done = m.revoke('g1');
    await m.load();
    expect(m.store.get().grants.map((g) => [g.id, g.revoking])).toEqual([['g1', true], ['g2', false]]);
    answer!();
    await done;
    expect(m.store.get().grants.map((g) => g.id)).toEqual(['g2']);
    await m.load();
    expect(m.store.get().grants.every((g) => !g.revoking)).toBe(true);
  });

  it('a revoke that failed is not marked after the next reload', async () => {
    const m = createGrantsModel({ grants: fakeGrants({ revokeFails: 'other' }).api });
    await m.load();
    await m.revoke('g1');
    await m.load();
    expect(m.store.get().grants.map((g) => g.revoking)).toEqual([false, false]);
  });
});

describe('T-1954: a list asked before a revoke succeeded and answered after it', () => {
  it('does not bring the revoked grant back', async () => {
    let answer: (() => void) | undefined;
    let reads = 0;
    const fake = fakeGrants();
    const m = createGrantsModel({
      grants: {
        ...fake.api,
        listAgentGrants: async () => {
          const then = await fake.api.listAgentGrants();
          if ((reads += 1) === 2) await new Promise<void>((r) => void (answer = r));
          return then;
        },
      },
    });
    await m.load();
    const late = m.load();
    await m.revoke('g1');
    answer!();
    await late;
    expect(m.store.get().grants.map((g) => g.id)).toEqual(['g2']);
  });
});

const call = (tool: AgentActivity['tool'], at = '2026-11-01T08:00:00Z', outcome: AgentActivity['outcome'] = 'done'): AgentActivity => ({ tool, outcome, at });
type Page = { items: AgentActivity[]; nextCursor?: string };

/** A grants API whose activity reads wait until the test answers or fails each one. */
function held() {
  const reads: { id: string; cursor: string | undefined; answer: (page: Page) => void; fail: (e: unknown) => void }[] = [];
  const fake = fakeGrants();
  const api: GrantsApi = { ...fake.api, activity: (id, cursor) => new Promise<Page>((answer, fail) => void reads.push({ id, cursor, answer, fail })) };
  return { api, reads };
}

async function opened(api: GrantsApi) {
  const m = createGrantsModel({ grants: api });
  await m.load();
  return m;
}

describe('T-1878 what an assistant did (TST-AGT-009)', () => {
  it('reads nothing on load; the first press reads one page and the second closes the list without reading', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    expect(reads).toEqual([]);
    expect(m.store.get().activity).toEqual({});
    const first = m.toggleActivity('g1');
    expect(reads.map((r) => [r.id, r.cursor])).toEqual([['g1', undefined]]);
    expect(m.store.get().activity['g1']).toMatchObject({ loading: true, items: [] });
    reads[0]!.answer({ items: [call('get_balances')] });
    await first;
    expect(m.store.get().activity['g1']).toMatchObject({ loading: false, items: [call('get_balances')] });
    await m.toggleActivity('g1');
    expect(m.store.get().activity).toEqual({});
    expect(reads).toHaveLength(1);
  });

  it('two quick presses make one call', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    void m.toggleActivity('g1');
    void m.toggleActivity('g1');
    expect(reads).toHaveLength(1);
  });

  it('"Show more" appends the next page once, and reads nothing after the last one', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    const first = m.toggleActivity('g1');
    void m.moreActivity('g1');
    expect(reads).toHaveLength(1);
    reads[0]!.answer({ items: [call('get_balances')], nextCursor: 'c1' });
    await first;
    const more = m.moreActivity('g1');
    void m.moreActivity('g1');
    expect(reads.map((r) => r.cursor)).toEqual([undefined, 'c1']);
    reads[1]!.answer({ items: [call('propose_p2p')] });
    await more;
    expect(m.store.get().activity['g1']!.items.map((c) => c.tool)).toEqual(['get_balances', 'propose_p2p']);
    expect(m.store.get().activity['g1']!.cursor).toBeUndefined();
    await m.moreActivity('g1');
    expect(reads).toHaveLength(2);
  });

  it('a failed read is that grant\'s own, and a retry clears it', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    const one = m.toggleActivity('g1');
    const two = m.toggleActivity('g2');
    reads[0]!.fail(new Error('boom'));
    reads[1]!.answer({ items: [call('propose_p2p')] });
    await Promise.all([one, two]);
    expect(m.store.get().activity['g1']).toMatchObject({ error: 'common.error.generic', loading: false });
    expect(m.store.get().activity['g2']!.error).toBeUndefined();
    expect(m.store.get().error).toBeUndefined();
    const retry = m.moreActivity('g1');
    expect(m.store.get().activity['g1']!.error).toBeUndefined();
    reads[2]!.answer({ items: [call('get_balances')] });
    await retry;
    expect([reads[2]!.id, reads[2]!.cursor]).toEqual(['g1', undefined]);
    expect(m.store.get().activity['g1']).toMatchObject({ items: [call('get_balances')], loading: false });
    expect(m.store.get().activity['g1']!.error).toBeUndefined();
  });

  it('a failed next page keeps the rows, and its retry asks for the same page', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    const first = m.toggleActivity('g1');
    reads[0]!.answer({ items: [call('get_balances')], nextCursor: 'c1' });
    await first;
    const more = m.moreActivity('g1');
    reads[1]!.fail(Object.assign(new Error('429'), { code: 'RATE_LIMITED', status: 429 }));
    await more;
    expect(m.store.get().activity['g1']).toMatchObject({ items: [call('get_balances')], error: 'grants.rateLimited' });
    const retry = m.moreActivity('g1');
    reads[2]!.answer({ items: [call('propose_load')] });
    await retry;
    expect(reads[2]!.cursor).toBe('c1');
    expect(m.store.get().activity['g1']!.items.map((c) => c.tool)).toEqual(['get_balances', 'propose_load']);
  });

  it('revoking a grant drops its open list; a revoke that failed keeps it', async () => {
    const { api } = held();
    const reading: GrantsApi = { ...api, activity: async () => ({ items: [call('get_balances')] }) };
    const m = await opened(reading);
    await m.toggleActivity('g1');
    await m.toggleActivity('g2');
    await m.revoke('g1');
    expect(Object.keys(m.store.get().activity)).toEqual(['g2']);
    const failing = await opened({ ...reading, revokeAgentGrant: async () => Promise.reject(new Error('boom')) });
    await failing.toggleActivity('g1');
    await failing.revoke('g1');
    expect(failing.store.get().activity['g1']!.items).toHaveLength(1);
  });

  it('ignores a late answer and a late failure for a closed or revoked list', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    const closed = m.toggleActivity('g1');
    await m.toggleActivity('g1');
    reads[0]!.answer({ items: [call('get_balances')] });
    await closed;
    expect(m.store.get().activity).toEqual({});
    const failed = m.toggleActivity('g1');
    await m.toggleActivity('g1');
    reads[1]!.fail(new Error('boom'));
    await failed;
    expect(m.store.get().activity).toEqual({});
    const revoked = m.toggleActivity('g2');
    await m.revoke('g2');
    reads[2]!.answer({ items: [call('propose_p2p')] });
    await revoked;
    expect(m.store.get().activity).toEqual({});
  });

  it('a list opened again shows only the answer it asked for', async () => {
    const { api, reads } = held();
    const m = await opened(api);
    const older = m.toggleActivity('g1');
    await m.toggleActivity('g1');
    const newer = m.toggleActivity('g1');
    reads[0]!.answer({ items: [call('get_balances')] });
    await older;
    expect(m.store.get().activity['g1']).toMatchObject({ loading: true, items: [] });
    reads[1]!.answer({ items: [call('propose_p2p')] });
    await newer;
    expect(m.store.get().activity['g1']!.items).toEqual([call('propose_p2p')]);
  });
});

describe('T-1878 the words for a call', () => {
  const yaml = readFileSync(new URL('../../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
  const names = /\n {4}AgentToolName:\n(?: {6}.*\n)*? {6}enum: \[([^\]]+)\]/.exec(yaml)![1]!.split(',').map((n) => n.trim());

  const deeds = names.filter((n) => n !== 'unknown');
  /** Every outcome but done, with one a newer server may send. */
  const notDone = ['refused', 'limited', 'failed', 'pending'];

  it('every tool name of the contract has its own done phrase and tried phrase in both languages', () => {
    expect(names).toContain('get_balances');
    expect(names).toContain('unknown');
    for (const name of deeds) {
      expect(toolCopy(name, 'done'), name).toBe(`grants.activity.tool.${name}`);
      expect(toolCopy(name, 'failed'), name).toBe(`grants.activity.tried.${name}`);
    }
    for (const outcome of ['done', ...notDone]) expect(toolCopy('unknown', outcome), outcome).toBe('grants.activity.tool.unknown');
    for (const locale of ['en', 'he'] as const) {
      const phrases = [...deeds.flatMap((n) => [toolCopy(n, 'done'), toolCopy(n, 'failed')]), toolCopy('unknown', 'done')].map((key) => COPY[locale][key]);
      expect(phrases.every(Boolean), locale).toBe(true);
      expect(new Set(phrases).size, locale).toBe(phrases.length);
    }
  });

  it.each([
    ['reads', { get_balances: 'Tried to look at your balances', list_transactions: 'Tried to look at your transactions', spending_summary: 'Tried to look at a summary of your spending', get_card_status: 'Tried to check whether your card is frozen', get_esim_usage: 'Tried to look at your eSIM usage' }],
    ['card actions', { freeze_card: 'Tried to freeze your card', unfreeze_card: 'Tried to unfreeze your card' }],
    ['proposals', { propose_limit_change: 'Tried to propose a limit change', propose_p2p: 'Tried to propose a payment', propose_load: 'Tried to propose adding money' }],
  ])('%s: a call that was not done reads as tried, never as done', (_family, tried) => {
    for (const [name, words] of Object.entries(tried)) {
      for (const outcome of notDone) {
        expect(COPY.en[toolCopy(name, outcome)], `${name} ${outcome}`).toBe(words);
        for (const locale of ['en', 'he'] as const) expect(COPY[locale][toolCopy(name, outcome)], `${locale} ${name} ${outcome}`).not.toBe(COPY[locale][toolCopy(name, 'done')]);
        expect(COPY.he[toolCopy(name, outcome)], name).toMatch(/^ניסה /);
      }
    }
  });

  it('a name that is not listed reads as the general phrase', () => {
    for (const name of ['send_everything', 'constructor', 'toString', '']) {
      for (const outcome of ['done', 'refused']) expect(toolCopy(name, outcome), name).toBe('grants.activity.tool.unknown');
    }
  });

  it('an outcome is said only when the call was not done, and an unlisted one reads as not gone through', () => {
    expect(outcomeCopy('done')).toBeUndefined();
    expect(outcomeCopy('refused')).toBe('grants.activity.outcome.refused');
    expect(outcomeCopy('limited')).toBe('grants.activity.outcome.limited');
    expect(outcomeCopy('failed')).toBe('grants.activity.outcome.failed');
    for (const o of ['pending', 'constructor']) expect(outcomeCopy(o), o).toBe('grants.activity.outcome.failed');
  });
});

// T-1276 (REQ-AGT-008): the screen prints no scope name and says nothing about a connection to come.
describe('assistants screen, no dead ends (T-1276)', () => {
  it.each(['en', 'he'] as const)('%s: a scope with no words is described without its name', (locale) => {
    const c = scopeCopy('mystery:scope');
    expect(t(c.key, locale, c.vars)).not.toContain('mystery');
    expect(t(c.key, locale, c.vars)).not.toContain('{');
  });

  it('the empty list holds with assistants off: it promises no connection', () => {
    expect(COPY.en['grants.empty.body']).not.toMatch(/when you|will/i);
    expect(COPY.he['grants.empty.body']).not.toContain('כשתחברו');
  });
});
