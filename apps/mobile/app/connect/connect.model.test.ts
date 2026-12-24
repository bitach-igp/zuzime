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

// T-1276 (REQ-AGT-006, REQ-AGT-010): every state of the consent screen says what it is and offers only what it can do.
describe('consent screen, no dead ends (T-1276)', () => {
  const view = (m: ReturnType<typeof createConnectModel>) => renderToStaticMarkup(createElement(ConnectView, { model: m }));
  const written = (key: Parameters<typeof t>[0]) => renderToStaticMarkup(createElement('i', null, t(key, 'en'))).slice(3, -4);
  const connectAnswers = (e: unknown): AgentApi => ({ ...fake().agent, approveConsent: async () => Promise.reject(e) });
  async function loaded(deps: Partial<Parameters<typeof createConnectModel>[0]> = {}) {
    const f = fake();
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open, ...deps });
    await m.load();
    return { m, f };
  }

  it('with assistants off, a request link ends on a not-available line with nothing to press', async () => {
    const { m } = await loaded({ agent: fake({ consent: problem(404, 'FEATURE_OFF') }).agent });
    expect([m.store.get().mode, m.store.get().error]).toEqual(['off', undefined]);
    const html = view(m);
    expect(html).toContain(written('connect.off'));
    for (const id of ['connect-approve', 'connect-decline', 'connect-error', 'skeleton']) expect(html).not.toContain(`data-testid="${id}"`);
    expect(t('connect.off', 'he')).not.toBe(t('connect.off', 'en'));
  });

  it.each(['connect', 'decline'] as const)('assistants turned off while the request is up: %s ends on the same line', async (act) => {
    const off = async () => Promise.reject(problem(404, 'FEATURE_OFF'));
    const { m } = await loaded({ agent: { ...fake().agent, approveConsent: off, denyConsent: off } });
    await m[act]();
    expect(m.store.get()).toMatchObject({ mode: 'off', busy: false });
    expect(m.store.get().error).toBeUndefined();
  });

  it('a request that could not be read offers Try again, which reads it', async () => {
    let reads = 0;
    const { m } = await loaded({ agent: { ...fake().agent, consent: async () => ((reads += 1) === 1 ? Promise.reject(new Error('boom')) : REQ) } });
    expect(view(m)).toContain(t('common.retry', 'en'));
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'ready', request: REQ });
    expect(view(m)).not.toContain(t('common.retry', 'en'));
  });

  it('a Connect refused for the assistant itself leaves only Not now', async () => {
    const { m } = await loaded({ agent: connectAnswers(problem(403, 'AGENT_NOT_ALLOWED')) });
    await m.connect();
    expect(m.store.get()).toMatchObject({ mode: 'unshowable', busy: false });
    const html = view(m);
    expect(html).toContain('connect-decline');
    expect(html).not.toContain('connect-approve');
  });

  it('an assistant that cannot be connected is said to be just that, with no reason guessed', () => {
    expect(t('connect.unshowable', 'en')).toBe('This assistant cannot be connected. Choose "Not now" to turn down its request.');
    expect(t('connect.unshowable', 'he')).toBe('אי אפשר לחבר את העוזר הזה. לדחיית הבקשה בוחרים "לא עכשיו".');
  });

  it.each([
    ['assistants are off', 404, 'FEATURE_OFF', 'off'],
    ['the request is gone', 409, 'IDEMPOTENCY_CONFLICT', 'gone'],
  ])('Not now after a passkey was asked for drops that line: %s', async (_name, status, code, mode) => {
    const { m } = await loaded({ agent: { ...connectAnswers(problem(401, 'STEP_UP_REQUIRED')), denyConsent: async () => Promise.reject(problem(status, code)) } });
    await m.connect();
    expect(view(m)).toContain('data-testid="connect-stepup"');
    await m.decline();
    expect(m.store.get()).toMatchObject({ mode, needsStepUp: false, busy: false });
    expect(view(m)).not.toContain('data-testid="connect-stepup"');
  });

  it.each([
    ['connect', 'connected', 'connect.connected'],
    ['decline', 'declined', 'connect.declined'],
  ] as const)('after %s is answered the screen says so and offers neither button again', async (act, mode, key) => {
    const { m, f } = await loaded();
    await m[act]();
    expect(m.store.get().mode).toBe(mode);
    expect(f.opened).toHaveLength(1);
    const html = view(m);
    expect(html).toContain(written(key));
    expect(html).not.toContain('data-testid="connect-approve"');
    expect(html).not.toContain('data-testid="connect-decline"');
    await m[act]();
    await m.decline();
    expect(f.opened).toHaveLength(1);
    expect(t(key, 'he')).not.toBe(t(key, 'en'));
  });

  it.each(['connect', 'decline'] as const)('the answer to %s that arrives after the screen was left opens nothing', async (act) => {
    const f = fake();
    let leave = () => {};
    const agent: AgentApi = { ...f.agent, approveConsent: (id, scopes) => (leave(), f.agent.approveConsent(id, scopes)), denyConsent: (id) => (leave(), f.agent.denyConsent(id)) };
    const m = createConnectModel({ agent, id: 'req-1', open: f.open });
    await m.load();
    leave = m.attach();
    await m[act]();
    expect(f.opened).toEqual([]);
    expect(m.store.get().busy).toBe(false);
  });

  const MORE: AgentConsent = { ...REQ, scopes: [...REQ.scopes, { scope: 'mystery:scope', tier: 'T0' }] };
  it('a scope with no words is never named, never offered and never sent', async () => {
    const f = fake();
    const { m } = await loaded({ agent: { ...f.agent, consent: async () => MORE } });
    expect(m.store.get().kept).not.toContain('mystery:scope');
    m.toggle('mystery:scope');
    expect(m.store.get().kept).not.toContain('mystery:scope');
    const html = view(m);
    expect(html).not.toContain('mystery');
    expect(html).toContain(written('connect.notOffered'));
    expect(html).toContain('connect-approve');
    await m.connect();
    expect(f.calls.approve).toEqual([['balances:read', 'transactions:read', 'card:freeze']]);
  });

  it('a request with nothing that can be offered has no Connect', async () => {
    const f = fake();
    const agent: AgentApi = { ...f.agent, consent: async () => ({ ...REQ, scopes: [{ scope: 'mystery:scope', tier: 'T0' }] }) };
    const { m } = await loaded({ agent });
    const html = view(m);
    expect(html).not.toContain('connect-approve');
    expect(html).not.toContain('connect-tier-');
    expect(html).toContain('connect-decline');
    expect(html).not.toContain(written('connect.revokeLater'));
    await m.connect();
    expect(f.calls.approve).toEqual([]);
  });

  const flags = (write: boolean, money: boolean) => async () => ({ features: { 'mcp.enabled': true, 'mcp.write.enabled': write, 'mcp.money.propose': money } });
  it.each([
    ['both on', flags(true, true), ['balances:read', 'transactions:read', 'card:freeze', 'p2p:propose'], false],
    ['acting off', flags(false, true), ['balances:read', 'transactions:read', 'p2p:propose'], true],
    ['proposing off', flags(true, false), ['balances:read', 'transactions:read', 'card:freeze'], true],
    ['both off', flags(false, false), ['balances:read', 'transactions:read'], true],
    ['flags that could not be read', async () => Promise.reject(new Error('boom')), ['balances:read', 'transactions:read'], true],
  ])('offers a tier only while its flag is on: %s', async (_name, capabilities, offered, says) => {
    const f = fake();
    const m = createConnectModel({ agent: f.agent, id: 'req-1', open: f.open, capabilities });
    await m.load();
    const html = view(m);
    for (const { scope } of REQ.scopes) expect(html.includes(`connect-scope-${scope}"`), scope).toBe(offered.includes(scope));
    expect(html.includes('connect-not-offered')).toBe(says);
    for (const { scope } of REQ.scopes) if (!m.store.get().kept.includes(scope)) m.toggle(scope);
    await m.connect();
    expect([...f.calls.approve[0]!].sort()).toEqual([...offered].sort());
  });
});
