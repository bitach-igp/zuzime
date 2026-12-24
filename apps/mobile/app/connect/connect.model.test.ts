// T-1017 "Connect an assistant" (TST-AGT-010, screen rows): the scopes read as words grouped by tier; the
// propose tier starts unticked; unticking keeps the rest; Connect sends only what was kept and opens the redirect
// the API answers; a stale step-up says so and the retry goes through; Not now opens access_denied; an expired
// request shows as gone.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { AgentApi, AgentConsent } from '../../src/api.ts';
import { createConsentGate } from '../../src/consent.ts';
import { t } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createRefusals } from '../../src/refusals.ts';
import { createConnectModel, groups, SCOPE_WORDS } from './connect.model.ts';
import { ConnectView } from './[id].tsx';

const REQ: AgentConsent = {
  id: 'req-1',
  client: { id: 'https://assistant.example/client.json', name: 'Trip Planner', uri: 'https://assistant.example', host: 'assistant.example' },
  scopes: [
    { scope: 'balances:read', tier: 'T0' },
    { scope: 'transactions:read', tier: 'T0' },
    { scope: 'card:freeze', tier: 'T1' },
    { scope: 'p2p:propose', tier: 'T2' },
  ],
  expiresAt: '2026-11-10T09:10:00Z',
};
const problem = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as never);

function fake(over: Partial<{ consent: unknown; approve: unknown[] }> = {}) {
  const calls: { approve: string[][]; deny: number } = { approve: [], deny: 0 };
  const approveAnswers = [...(over.approve ?? [])];
  const agent: AgentApi = {
    async consent() {
      if (over.consent) throw over.consent;
      return REQ;
    },
    async approveConsent(_id, scopes) {
      calls.approve.push([...scopes]);
      const next = approveAnswers.shift();
      if (next) throw next;
      return { redirect: 'https://assistant.example/cb?code=abc&state=s&iss=https%3A%2F%2Fapi.zuz.example' };
    },
    async denyConsent() {
      calls.deny += 1;
      return { redirect: 'https://assistant.example/cb?error=access_denied&state=s' };
    },
  };
  const opened: string[] = [];
  return { agent, calls, opened, open: (u: string) => void opened.push(u) };
}

describe('Connect an assistant (T-1017)', () => {
  it('reads every scope as words, grouped read, act, propose', () => {
    expect(groups(REQ).map((g) => [g.tier, g.scopes])).toEqual([['T0', ['balances:read', 'transactions:read']], ['T1', ['card:freeze']], ['T2', ['p2p:propose']]]);
    for (const s of REQ.scopes) expect(t(SCOPE_WORDS[s.scope]!, 'en')).not.toContain(':');
    expect(t(SCOPE_WORDS['p2p:propose']!, 'he')).toBe('להציע תשלומים לאנשים');
  });

  it('starts with the propose tier unticked; unticking keeps the rest; Connect sends only what was kept and opens the redirect', async () => {
    const f = fake();
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open });
    await m.load();
    expect(m.store.get().kept).toEqual(['balances:read', 'transactions:read', 'card:freeze']);
    m.toggle('card:freeze');
    m.toggle('nonsense:scope');
    await m.connect();
    expect(f.calls.approve).toEqual([['balances:read', 'transactions:read']]);
    expect(f.opened).toEqual(['https://assistant.example/cb?code=abc&state=s&iss=https%3A%2F%2Fapi.zuz.example']);
  });

  it('keeps one at least; a stale step-up says so and the retry goes through', async () => {
    const f = fake({ approve: [problem(401, 'STEP_UP_REQUIRED')] });
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open });
    await m.load();
    for (const s of ['balances:read', 'transactions:read', 'card:freeze']) m.toggle(s);
    await m.connect();
    expect([m.store.get().error, f.calls.approve]).toEqual(['connect.keepOne', []]);
    m.toggle('balances:read');
    await m.connect();
    expect(m.store.get().needsStepUp).toBe(true);
    await m.connect();
    expect(f.calls.approve).toEqual([['balances:read'], ['balances:read']]);
    expect(f.opened).toHaveLength(1);
  });

  it('Not now opens access_denied; an expired or decided request shows as gone', async () => {
    const f = fake();
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open });
    await m.load();
    await m.decline();
    expect(f.opened[0]).toContain('error=access_denied');
    const gone = createConnectModel({ agent: fake({ consent: problem(409, 'IDEMPOTENCY_CONFLICT') }).agent, id: 'req-1', open: () => undefined });
    await gone.load();
    expect(gone.store.get().mode).toBe('gone');
  });
});

describe('consent and recovery hold (T-1755, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const gatedBy = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => new ApiError(ERROR_CODES[code], { type: 'about:blank', title: code, status: ERROR_CODES[code], code, ...(code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {}) } as ApiProblem);
  const until = new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  function helper() {
    const gate = createConsentGate();
    const router = memoryRouter('/here');
    return { gate, router, refusals: createRefusals({ gate, router, locale: 'en' }) };
  }

  it('in a recovery hold the request stays with the sentence and "Not now", which still answers', async () => {
    const h = helper();
    const f = fake({ approve: [gatedBy('RECOVERY_HOLD')] });
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open, refusals: h.refusals });
    await m.load();
    m.toggle('card:freeze');
    await m.connect();
    expect(m.store.get()).toMatchObject({ mode: 'ready', request: REQ, kept: ['balances:read', 'transactions:read'], busy: false, needsStepUp: false, error: 'common.recoveryHold', errorVars: { until } });
    expect([f.calls.approve.length, f.opened, h.gate.get().pending, h.router.history]).toEqual([1, [], false, ['/here']]);
    const html = renderToStaticMarkup(createElement(ConnectView, { model: m }));
    expect(html).toContain(t('common.recoveryHold', 'en', { until }));
    expect(html).toContain('connect-decline');
    await m.decline();
    expect([f.calls.deny, f.opened]).toEqual([1, ['https://assistant.example/cb?error=access_denied&state=s']]);
  });

  it('a consent owed goes to the consent screen with this request as the way back', async () => {
    const h = helper();
    const f = fake({ approve: [gatedBy('CONSENT_REQUIRED')] });
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open, refusals: h.refusals });
    await m.load();
    await m.connect();
    expect([m.store.get().error, m.store.get().busy, m.store.get().mode, f.calls.approve.length]).toEqual([undefined, false, 'ready', 1]);
    expect(h.router.history).toEqual([consentAt('/connect/req-1')]);
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('%s that arrives after the screen was left moves nobody and reads as refused; back on the screen, a press has its next step', async (code) => {
    const h = helper();
    const f = fake({ approve: [gatedBy(code), gatedBy(code)] });
    let leave = () => {};
    const agent: AgentApi = { ...f.agent, approveConsent: (id, scopes) => (leave(), f.agent.approveConsent(id, scopes)) };
    const m = createConnectModel({ agent, id: 'req-1', open: f.open, refusals: h.refusals });
    await m.load();
    leave = m.attach();
    await m.connect();
    expect([h.gate.get(), h.router.history]).toEqual([{ pending: false }, ['/here']]);
    const x = m.store.get();
    expect([x.error, x.redirect, x.busy, x.mode, f.opened]).toEqual(['common.error.generic', undefined, false, 'ready', []]);
    leave = () => {};
    m.attach();
    await m.connect();
    expect(code === 'CONSENT_REQUIRED' ? h.router.history : m.store.get().error).toEqual(code === 'CONSENT_REQUIRED' ? [consentAt('/connect/req-1')] : 'common.recoveryHold');
  });

  it('without the helper a hold is answered in the screen\'s own words', async () => {
    const f = fake({ approve: [gatedBy('RECOVERY_HOLD')] });
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open });
    await m.load();
    await m.connect();
    expect(m.store.get()).toMatchObject({ mode: 'ready', busy: false, error: 'common.error.generic' });
  });
});
