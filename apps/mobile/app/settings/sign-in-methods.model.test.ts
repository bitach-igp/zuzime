// T-1920 TST-AUTH-013: what the Sign-in methods screen asks, in which order, and what it says after each end. The model runs over the app's
// own API binding and SDK client; the server, the passkey sheet and the browser are the test's.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@zuz/sdk';
import { sdkApi, type SignInMethods, type SocialProvider } from '../../src/api.ts';
import { createBrowserSignIn, type BrowserAnswer, type BrowserModule, type BrowserSignIn, type CryptoModule } from '../../src/browser-sign-in.ts';
import { SOCIAL_RETURN_ADDRESS } from '../../src/deep-links.ts';
import { COPY } from '../../src/i18n.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { memorySession } from '../../src/session.ts';
import { createSignInMethodsModel, offersAdd, shownMethods } from './sign-in-methods.model.ts';

const NOW = new Date('2026-12-23T10:00:00Z');
const HOLD = '2026-12-24T09:30:00.000Z';
const LIST = 'GET /me/sign-in-methods';
const START = 'POST /me/social-links';
const COMPLETE = 'POST /me/social-links/complete';
const REMOVE = (p: SocialProvider) => `DELETE /me/social-links/${p}`;
const code: BrowserAnswer = { status: 'code', code: 'CODE', verifier: 'VERIFIER' };
/** A gateway's own page: no problem body, so not an answer of the API. */
const html = (status: number) => () => new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });
afterEach(() => vi.useRealTimers());
const flush = () => new Promise((r) => setTimeout(r, 0));

const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, name: string, extra: object = {}) => () => json(status, { type: 'about:blank', title: name, status, code: name, ...extra });
const offline = () => {
  throw new TypeError('Failed to fetch');
};

type Reply = () => Response | Promise<Response>;
interface Options {
  linked?: SocialProvider[];
  canLink?: boolean;
  /** The next answers of an operation; after them the server answers as it stands. */
  replies?: Partial<Record<string, Reply[]>>;
  back?: BrowserAnswer | 'waits';
  stepUp?: () => Promise<string>;
  restrictedUntil?: string;
  now?: () => Date;
  noBrowser?: boolean;
  browser?: BrowserSignIn;
}

function setup(o: Options = {}) {
  const linked = new Set<SocialProvider>(o.linked ?? []);
  const server = { canLink: o.canLink ?? true, linked };
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const waiting: ((a: BrowserAnswer) => void)[] = [];
  let taps = 0;
  let started: SocialProvider = 'apple';
  const list = (): Response => {
    if (!server.canLink && linked.size === 0) return problem(404, 'FEATURE_OFF')();
    return json(200, { canLink: server.canLink, methods: (['apple', 'google'] as const).map((provider) => ({ provider, linked: linked.has(provider) })) } satisfies SignInMethods);
  };
  const standing: Record<string, Reply> = {
    [LIST]: list,
    [START]: () => json(200, { url: 'https://provider.example/a', expiresAt: '2026-12-23T10:10:00Z' }),
    [COMPLETE]: () => (linked.add(started), list()),
    [REMOVE('apple')]: () => (linked.delete('apple'), json(204, undefined)),
    [REMOVE('google')]: () => (linked.delete('google'), json(204, undefined)),
  };
  /** The next answer of an operation, set after the screen has loaded. */
  const nextAnswer = (op: string, reply: Reply) => void once.set(op, reply);
  const once = new Map<string, Reply>();
  const fetch = (async (url: URL, init?: RequestInit) => {
    const op = `${init?.method} ${new URL(url).pathname.replace('/v1', '')}`;
    const stepUp = new Headers(init?.headers).get('x-step-up');
    calls.push(stepUp ? `${op} [${stepUp}]` : op);
    if (init?.body) bodies[op] = JSON.parse(String(init.body));
    if (op === START) started = (bodies[op] as { provider: SocialProvider }).provider;
    const reply = once.get(op) ?? o.replies?.[op]?.shift() ?? standing[op]!;
    once.delete(op);
    return reply();
  }) as typeof globalThis.fetch;
  const getStepUpToken = async () => {
    calls.push('passkey');
    return o.stepUp ? o.stepUp() : `tap-${(taps += 1)}`;
  };
  const session = memorySession('install-1');
  session.signIn({ accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z', ...(o.restrictedUntil ? { restrictedUntil: o.restrictedUntil } : {}) });
  const client = createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => session.accessToken(), getStepUpToken });
  const api = sdkApi(client, session, {} as unknown as Parameters<typeof sdkApi>[2]);
  const ended = vi.fn();
  const browser: BrowserSignIn = {
    async run(begin) {
      const url = await begin('CHALLENGE');
      calls.push(`browser ${url}`);
      return o.back === 'waits' ? new Promise((r) => void waiting.push(r)) : (o.back ?? code);
    },
    end: ended,
  };
  const model = createSignInMethodsModel({ signInMethods: api.signInMethods, session, now: o.now ?? (() => NOW), ...(o.noBrowser ? {} : { browser: o.browser ?? browser }) });
  const state = () => model.store.get();
  return { model, calls, bodies, nextAnswer, waiting, ended, server, state, linkedNow: () => state().methods.filter((m) => m.linked).map((m) => m.provider) };
}
const ready = async (o?: Options) => {
  const s = setup(o);
  await s.model.load();
  s.calls.length = 0;
  return s;
};
const removeNow = async (s: Awaited<ReturnType<typeof ready>>, provider: SocialProvider) => {
  s.model.askRemove(provider);
  await s.model.confirmRemove();
};

describe('sign-in methods (T-1920, TST-AUTH-013)', () => {
  it('shows nothing until the list answers, then what it says', async () => {
    const s = setup({ linked: ['google'] });
    const loading = s.model.load();
    expect(s.state()).toMatchObject({ mode: 'loading', methods: [] });
    await loading;
    expect(s.calls).toEqual([LIST]);
    expect(s.state()).toMatchObject({ mode: 'ready', canLink: true, busy: false, methods: [{ provider: 'apple', linked: false }, { provider: 'google', linked: true }] });
    expect(shownMethods(s.state()).map((m) => [m.provider, offersAdd(s.state(), m)])).toEqual([['apple', true], ['google', false]]);
  });

  it.each(['apple', 'google'] as const)('adds %s: passkey, start, browser, completion, list, each once, with the step-up token on the start only', async (provider) => {
    const s = await ready();
    await s.model.add(provider);
    expect(s.calls).toEqual(['passkey', `${START} [tap-1]`, 'browser https://provider.example/a', COMPLETE, LIST]);
    expect(s.bodies).toEqual({ [START]: { provider, challenge: 'CHALLENGE' }, [COMPLETE]: { code: 'CODE', verifier: 'VERIFIER' } });
    expect(s.linkedNow()).toEqual([provider]);
    expect(s.state()).toMatchObject({ busy: false, adding: undefined, error: undefined, notice: { key: 'signInMethods.done.added', provider } });
  });

  it('removes only after the confirmation, with a step-up of its own, and reads the list again', async () => {
    const s = await ready({ linked: ['apple', 'google'] });
    await s.model.confirmRemove();
    s.model.askRemove('apple');
    expect(s.state().confirming).toBe('apple');
    s.model.cancelRemove();
    expect(s.state().confirming).toBeUndefined();
    await s.model.confirmRemove();
    expect(s.calls).toEqual([]);
    await removeNow(s, 'apple');
    expect(s.calls).toEqual(['passkey', `${REMOVE('apple')} [tap-1]`, LIST]);
    expect(s.linkedNow()).toEqual(['google']);
    expect(s.state()).toMatchObject({ confirming: undefined, busy: false, error: undefined, notice: { key: 'signInMethods.done.removed', provider: 'apple' } });
  });

  it('a provider that is not added cannot be removed, and one that is added cannot be added', async () => {
    const s = await ready({ linked: ['google'] });
    s.model.askRemove('apple');
    expect(s.state().confirming).toBeUndefined();
    await s.model.add('google');
    expect(s.calls).toEqual([]);
  });

  it('a cancelled browser changes nothing and shows nothing; the list is read again', async () => {
    const s = await ready({ back: { status: 'cancelled' } });
    const before = s.state();
    await s.model.add('apple');
    expect(s.calls).toEqual(['passkey', `${START} [tap-1]`, 'browser https://provider.example/a', LIST]);
    expect(s.state()).toEqual(before);
  });

  const nothingSent = ['passkey', LIST];
  it.each([
    ['the passkey sheet is dismissed', { stepUp: () => Promise.reject(new PasskeyCancelled()) }, 'signInMethods.error.cancelled', nothingSent],
    ['the phone has no passkey', { stepUp: () => Promise.reject(new NoPasskey()) }, 'signin.error.noPasskey', nothingSent],
    ['the browser comes back refused', { back: { status: 'refused' } }, 'signInMethods.error.refused', undefined],
    ['the browser comes back unavailable', { back: { status: 'unavailable' } }, 'common.error.unavailable', undefined],
    ['no connection at the start', { replies: { [START]: [offline] } }, 'signInMethods.error.offline', undefined],
    ['no connection at the completion', { replies: { [COMPLETE]: [offline] } }, 'signInMethods.error.offline', undefined],
    ['too many starts', { replies: { [START]: [problem(429, 'RATE_LIMITED')] } }, 'signin.error.rateLimited', undefined],
    ['the provider is down', { replies: { [START]: [problem(503, 'PROVIDER_UNAVAILABLE')] } }, 'common.error.unavailable', undefined],
    ['the code is spent or of another session', { replies: { [COMPLETE]: [problem(401, 'UNAUTHENTICATED')] } }, 'signInMethods.error.refused', undefined],
    ['a malformed code', { replies: { [COMPLETE]: [problem(422, 'VALIDATION_FAILED')] } }, 'signInMethods.error.refused', undefined],
    ['the account belongs to another member', { replies: { [COMPLETE]: [problem(409, 'IDEMPOTENCY_CONFLICT')] } }, 'signInMethods.error.cannotAdd', undefined],
    ['any other failure', { replies: { [START]: [problem(500, 'INTERNAL')] } }, 'common.error.generic', undefined],
  ] satisfies [string, Options, string, string[] | undefined][])('adding says so when %s, and the list is read again', async (_, o, key, calls) => {
    const s = await ready(o);
    await s.model.add('apple');
    if (calls) expect(s.calls).toEqual(calls);
    expect(s.calls.filter((c) => c === LIST)).toHaveLength(1);
    expect(s.calls.at(-1)).toBe(LIST);
    expect(s.state()).toMatchObject({ mode: 'ready', busy: false, adding: undefined, notice: undefined, error: { key, provider: 'apple' } });
    expect(s.linkedNow()).toEqual([]);
  });

  it('a provider added meanwhile on another phone is said to be added already', async () => {
    for (const op of [START, COMPLETE]) {
      const s = await ready({ replies: { [op]: [problem(409, 'IDEMPOTENCY_CONFLICT')] } });
      s.server.linked.add('google');
      await s.model.add('google');
      expect(s.state(), op).toMatchObject({ error: { key: 'signInMethods.error.alreadyAdded', provider: 'google' }, notice: undefined });
      expect(s.linkedNow(), op).toEqual(['google']);
    }
  });

  it('an account of another member gets one plain line, in both languages', () => {
    expect(COPY.en['signInMethods.error.cannotAdd']).toBe('This {provider} account cannot be added.');
    expect(COPY.he['signInMethods.error.cannotAdd']).toBe('אי אפשר להוסיף את חשבון {provider} הזה.');
  });

  it('an answer that was lost is settled by the list: added and removed count when the server has done them', async () => {
    const add = await ready({ replies: { [COMPLETE]: [() => (add.server.linked.add('apple'), offline())] } });
    await add.model.add('apple');
    expect(add.state()).toMatchObject({ error: undefined, notice: { key: 'signInMethods.done.added', provider: 'apple' } });
    const gone = await ready({ linked: ['google'], replies: { [REMOVE('google')]: [() => (gone.server.linked.delete('google'), problem(502, 'INTERNAL')())] } });
    await removeNow(gone, 'google');
    expect(gone.state()).toMatchObject({ error: undefined, notice: { key: 'signInMethods.done.removed', provider: 'google' } });
  });

  it.each([
    ['the passkey sheet is dismissed', { stepUp: () => Promise.reject(new PasskeyCancelled()) }, 'signInMethods.error.cancelled'],
    ['no connection', { replies: { [REMOVE('apple')]: [offline] } }, 'signInMethods.error.offline'],
    ['too many removals', { replies: { [REMOVE('apple')]: [problem(429, 'RATE_LIMITED')] } }, 'signin.error.rateLimited'],
    ['a change beside it', { replies: { [REMOVE('apple')]: [problem(409, 'IDEMPOTENCY_CONFLICT')] } }, 'common.error.generic'],
  ] satisfies [string, Options, string][])('removing says so when %s; the provider stays as the list has it', async (_, o, key) => {
    const s = await ready({ linked: ['apple'], ...o });
    await removeNow(s, 'apple');
    expect(s.calls.at(-1)).toBe(LIST);
    expect(s.state()).toMatchObject({ mode: 'ready', busy: false, confirming: undefined, notice: undefined, error: { key, provider: 'apple' } });
    expect(s.linkedNow()).toEqual(['apple']);
  });

  it('a step-up that ran out is asked again: a fresh token for the next press, never the old one', async () => {
    const add = await ready({ replies: { [START]: [problem(401, 'STEP_UP_REQUIRED')] } });
    await add.model.add('apple');
    expect(add.state().error).toEqual({ key: 'signInMethods.stepUp', provider: 'apple' });
    await add.model.add('apple');
    expect(add.calls).toEqual(['passkey', `${START} [tap-1]`, LIST, 'passkey', `${START} [tap-2]`, 'browser https://provider.example/a', COMPLETE, LIST]);
    // After the browser: the completion is not sent a second time; the next press asks for the passkey from the start.
    const late = await ready({ replies: { [COMPLETE]: [problem(401, 'STEP_UP_REQUIRED')] } });
    await late.model.add('google');
    expect(late.calls.filter((c) => c === COMPLETE)).toHaveLength(1);
    expect(late.state()).toMatchObject({ busy: false, error: { key: 'signInMethods.stepUp' } });
    // The removal keeps its confirmation open.
    const remove = await ready({ linked: ['apple'], replies: { [REMOVE('apple')]: [problem(401, 'STEP_UP_REQUIRED')] } });
    await removeNow(remove, 'apple');
    expect(remove.state()).toMatchObject({ confirming: 'apple', error: { key: 'signInMethods.stepUp' } });
    await remove.model.confirmRemove();
    expect(remove.calls).toEqual(['passkey', `${REMOVE('apple')} [tap-1]`, LIST, 'passkey', `${REMOVE('apple')} [tap-2]`, LIST]);
  });

  it('a gateway page is no answer: with the list unread too, neither "not added" nor "cannot be added" is said', async () => {
    for (const status of [401, 409, 422, 502, 504]) {
      for (const change of ['add', 'remove'] as const) {
        const s = await ready({ linked: change === 'add' ? [] : ['apple'], replies: { [COMPLETE]: [html(status)], [REMOVE('apple')]: [html(status)] } });
        s.nextAnswer(LIST, html(502));
        await (change === 'add' ? s.model.add('apple') : removeNow(s, 'apple'));
        expect(s.state(), `${change} ${status}`).toMatchObject({ mode: 'error', methods: [], notice: undefined, error: { key: 'common.error.generic' } });
      }
    }
    // With the list read, it decides.
    const s = await ready({ replies: { [COMPLETE]: [() => (s.server.linked.add('apple'), html(502)())] } });
    await s.model.add('apple');
    expect(s.state()).toMatchObject({ error: undefined, notice: { key: 'signInMethods.done.added', provider: 'apple' } });
  });

  it('a hold ends by itself at its time, whether the session knew of it or a refusal told', async () => {
    const at = '2026-12-23T10:30:00.000Z';
    for (const from of ['session', 'refusal']) {
      vi.useFakeTimers({ now: NOW });
      const s = setup({ now: () => new Date(), ...(from === 'session' ? { restrictedUntil: at } : { replies: { [START]: [problem(403, 'RECOVERY_HOLD', { restrictedUntil: at })] } }) });
      await s.model.load();
      if (from === 'refusal') await s.model.add('apple');
      s.calls.length = 0;
      await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
      expect(s.state().holdUntil, from).toBe(at);
      await s.model.add('apple');
      expect(s.calls, from).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.state().holdUntil, from).toBeUndefined();
      expect(vi.getTimerCount(), from).toBe(0);
      await s.model.add('apple');
      expect(s.linkedNow(), from).toEqual(['apple']);
    }
  });

  it('leaving the screen stops the wait for the end of a hold, and one refresh of the list keeps a single wait', async () => {
    vi.useFakeTimers({ now: NOW });
    const s = setup({ now: () => new Date(), linked: ['google'], restrictedUntil: HOLD });
    await s.model.load();
    await removeNow(s, 'google');
    expect(vi.getTimerCount()).toBe(1);
    s.model.leave();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a hold that is over by the phone\'s clock is a plain refusal', async () => {
    const s = await ready({ replies: { [START]: [problem(403, 'RECOVERY_HOLD', { restrictedUntil: '2026-12-23T09:59:00.000Z' })] } });
    await s.model.add('apple');
    expect(s.state()).toMatchObject({ holdUntil: undefined, error: { key: 'signInMethods.error.refused', provider: 'apple' } });
  });

  it('the recovery hold turns "Add" off until its end, and removing stays', async () => {
    const s = await ready({ linked: ['google'], restrictedUntil: HOLD });
    expect(s.state().holdUntil).toBe(HOLD);
    await s.model.add('apple');
    expect(s.calls).toEqual([]);
    await removeNow(s, 'google');
    expect(s.calls).toEqual(['passkey', `${REMOVE('google')} [tap-1]`, LIST]);
    expect(s.state()).toMatchObject({ holdUntil: HOLD, notice: { key: 'signInMethods.done.removed' } });
    expect((await ready({ restrictedUntil: '2026-12-23T09:59:59.000Z' })).state().holdUntil).toBeUndefined();
  });

  it('a hold the phone did not know of is learned from the refusal, at the start and at the completion', async () => {
    for (const op of [START, COMPLETE]) {
      const s = await ready({ replies: { [op]: [problem(403, 'RECOVERY_HOLD', { restrictedUntil: HOLD })] } });
      await s.model.add('apple');
      expect(s.state(), op).toMatchObject({ holdUntil: HOLD, error: undefined, notice: undefined });
      s.calls.length = 0;
      await s.model.add('apple');
      expect(s.calls, op).toEqual([]);
      await s.model.load();
      expect(s.state().holdUntil, op).toBeUndefined();
    }
  });

  it('two quick presses start one flow and one removal', async () => {
    const s = await ready({ linked: ['google'], back: 'waits' });
    void s.model.add('apple');
    void s.model.add('apple');
    await flush();
    expect(s.state()).toMatchObject({ adding: 'apple', busy: false });
    expect(s.calls).toEqual(['passkey', `${START} [tap-1]`, 'browser https://provider.example/a']);
    const r = await ready({ linked: ['google'] });
    r.model.askRemove('google');
    await Promise.all([r.model.confirmRemove(), r.model.confirmRemove()]);
    expect(r.calls).toEqual(['passkey', `${REMOVE('google')} [tap-1]`, LIST]);
  });

  it('while a change is out no other one starts', async () => {
    let answer!: (r: Response) => void;
    const s = await ready({ linked: ['google'], replies: { [COMPLETE]: [() => new Promise<Response>((r) => (answer = r))] } });
    const adding = s.model.add('apple');
    await flush();
    expect(s.state().busy).toBe(true);
    s.model.askRemove('google');
    await s.model.confirmRemove();
    await s.model.add('apple');
    expect(s.state().confirming).toBeUndefined();
    expect(s.calls.filter((c) => c === 'passkey')).toHaveLength(1);
    s.server.linked.add('apple');
    answer(json(200, {}));
    await adding;
    expect(s.linkedNow()).toEqual(['apple', 'google']);
    const r = await ready({ linked: ['google'], replies: { [REMOVE('google')]: [() => new Promise<Response>((done) => (answer = done))] } });
    r.model.askRemove('google');
    const removing = r.model.confirmRemove();
    await flush();
    await r.model.add('apple');
    expect(r.calls).toEqual(['passkey', `${REMOVE('google')} [tap-1]`]);
    answer(json(204, undefined));
    await removing;
  });

  it('what a change brings after the screen was left and opened again does not replace the newer list', async () => {
    let answer!: (r: Response) => void;
    const s = await ready({ linked: ['google'] });
    s.model.askRemove('google');
    s.nextAnswer(LIST, () => new Promise<Response>((r) => (answer = r)));
    const removing = s.model.confirmRemove();
    await flush();
    s.model.leave();
    await s.model.load();
    const opened = s.state();
    answer(json(200, { canLink: true, methods: [{ provider: 'google', linked: true }] }));
    await removing;
    expect(s.state()).toEqual(opened);
  });

  it('the other button, a removal or leaving the screen ends an open browser, and what it still brings links nothing', async () => {
    for (const leave of ['add', 'askRemove', 'leave'] as const) {
      const s = await ready({ linked: leave === 'askRemove' ? ['google'] : [], back: 'waits' });
      const first = s.model.add('apple');
      await flush();
      if (leave === 'leave') s.model.leave();
      else void s.model[leave]('google');
      await flush();
      expect(s.ended, leave).toHaveBeenCalled();
      s.waiting[0]!(code);
      await first;
      expect(s.calls, leave).not.toContain(COMPLETE);
      expect(s.state(), leave).toMatchObject({ adding: leave === 'add' ? 'google' : undefined, busy: false, error: undefined, notice: undefined });
    }
  });

  it('over the app\'s own browser flow: adds with the code of its return, and leaving while the passkey is asked opens no browser', async () => {
    const opened = vi.fn(async () => ({ type: 'success', url: `${SOCIAL_RETURN_ADDRESS}?code=${'k'.repeat(43)}` }));
    const own = () => createBrowserSignIn({ openAuthSessionAsync: opened, dismissAuthSession: vi.fn() } as unknown as BrowserModule, { getRandomBytesAsync: async (n: number) => new Uint8Array(n), digestStringAsync: async () => 'DIGEST', CryptoDigestAlgorithm: {}, CryptoEncoding: {} } as unknown as CryptoModule);
    const s = await ready({ browser: own() });
    await s.model.add('google');
    expect(s.calls).toEqual(['passkey', `${START} [tap-1]`, COMPLETE, LIST]);
    expect(s.bodies[COMPLETE]).toEqual({ code: 'k'.repeat(43), verifier: 'A'.repeat(43) });
    expect(s.linkedNow()).toEqual(['google']);

    opened.mockClear();
    let confirm!: (token: string) => void;
    const left = await ready({ browser: own(), stepUp: () => new Promise((r) => (confirm = r)) });
    const flow = left.model.add('google');
    await flush();
    left.model.leave();
    confirm('tap');
    await flow;
    await flush();
    expect(opened).not.toHaveBeenCalled();
    expect(left.calls).not.toContain(COMPLETE);
    expect(left.state()).toMatchObject({ adding: undefined, error: undefined, notice: undefined });
  });

  it('a passkey that is dismissed after the screen was left leaves no line', async () => {
    let fail!: (e: Error) => void;
    const s = await ready({ stepUp: () => new Promise((_, r) => (fail = r)) });
    const flow = s.model.add('google');
    await flush();
    s.model.leave();
    fail(new PasskeyCancelled());
    await flow;
    expect(s.calls).toEqual(['passkey']);
    expect(s.state()).toMatchObject({ adding: undefined, error: undefined });
  });

  it('with canLink false only the linked provider shows, with no "Add"', async () => {
    const s = await ready({ linked: ['google'], canLink: false });
    expect(shownMethods(s.state())).toEqual([{ provider: 'google', linked: true }]);
    for (const m of s.state().methods) expect(offersAdd(s.state(), m)).toBe(false);
    await s.model.add('apple');
    expect(s.calls).toEqual([]);
  });

  it('with canLink false removing the last one ends in the closing line, not in an error', async () => {
    const s = await ready({ linked: ['apple', 'google'], canLink: false });
    await removeNow(s, 'apple');
    expect(s.state()).toMatchObject({ mode: 'ready', notice: { key: 'signInMethods.done.removed', provider: 'apple' } });
    expect(shownMethods(s.state()).map((m) => m.provider)).toEqual(['google']);
    await removeNow(s, 'google');
    expect(s.state()).toMatchObject({ mode: 'off', methods: [], confirming: undefined, busy: false, error: undefined, notice: { key: 'signInMethods.done.removed', provider: 'google' } });
  });

  it('a feature that is switched off while the member adds ends in the plain off state', async () => {
    const s = await ready({ replies: { [START]: [() => ((s.server.canLink = false), problem(404, 'FEATURE_OFF')())] } });
    await s.model.add('apple');
    expect(s.state()).toMatchObject({ mode: 'off', methods: [], error: undefined, notice: undefined });
    const off = await ready({ canLink: false });
    expect(off.state()).toMatchObject({ mode: 'off', error: undefined });
  });

  it('a build with no browser offers no "Add"; removing works', async () => {
    const s = await ready({ linked: ['google'], noBrowser: true });
    expect(s.state().methods.map((m) => offersAdd(s.state(), m))).toEqual([false, false]);
    await s.model.add('apple');
    expect(s.calls).toEqual([]);
    await removeNow(s, 'google');
    expect(s.linkedNow()).toEqual([]);
  });

  it('a list that cannot be read shows no provider state, says why and can be asked again', async () => {
    const failures: [Reply, string][] = [[offline, 'signInMethods.error.offline'], [problem(503, 'PROVIDER_UNAVAILABLE'), 'common.error.unavailable'], [problem(500, 'INTERNAL'), 'common.error.generic'], [() => json(200, {}), 'common.error.generic']];
    for (const [reply, key] of failures) {
      const s = setup({ linked: ['apple'], replies: { [LIST]: [reply] } });
      await s.model.load();
      expect(s.state(), key).toMatchObject({ mode: 'error', methods: [], error: { key } });
      await s.model.load();
      expect(s.state(), key).toMatchObject({ mode: 'ready', error: undefined });
      expect(s.linkedNow(), key).toEqual(['apple']);
    }
  });

  it('when the list cannot be read after a change, the old one is not shown; what the server answered is', async () => {
    const s = setup({ replies: { [LIST]: [() => json(200, { canLink: true, methods: [{ provider: 'apple', linked: false }, { provider: 'google', linked: false }] }), offline] } });
    await s.model.load();
    await s.model.add('apple');
    expect(s.state()).toMatchObject({ mode: 'error', methods: [], busy: false, notice: { key: 'signInMethods.done.added', provider: 'apple' }, error: { key: 'signInMethods.error.offline' } });
    // Neither the completion nor the list answered: whether it was added is not known, and not said.
    const lost = setup({ replies: { [LIST]: [() => json(200, { canLink: true, methods: [{ provider: 'apple', linked: false }] }), offline], [COMPLETE]: [offline] } });
    await lost.model.load();
    await lost.model.add('apple');
    expect(lost.state()).toMatchObject({ mode: 'error', methods: [], notice: undefined, error: { key: 'signInMethods.error.offline' } });
  });
});
