// T-1746 (REQ-AUTH-006, REQ-AUTH-007): what "Passkeys and devices" asks, in which order, and what it says after each end. The model runs
// over the app's own API binding and SDK client; the server and the passkey sheet are the test's.
// T-1747 (REQ-AUTH-006, REQ-AUTH-002): adding a passkey, one confirmation for both requests, and nothing for a member who is not the one who asked.
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '@zuz/sdk';
import { sdkApi, SEND_CALL_TIMEOUT_MS, type MemberDevice, type MemberPasskey } from '../../src/api.ts';
import { NoPasskey, PasskeyCancelled, PasskeyExists, type Authenticator } from '../../src/passkeys.ts';
import { memorySession } from '../../src/session.ts';
import { canRemovePasskey, createPasskeysModel, passkeyKey } from './passkeys.model.ts';

const PASSKEYS = 'GET /me/passkeys';
const DEVICES = 'GET /me/devices';
const REMOVE = (hint: string) => `DELETE /me/passkeys/${hint}`;
const SIGN_OUT = (id: string) => `DELETE /me/devices/${id}`;
const REGISTER = 'POST /auth/passkeys/register';
const token = (member: number, n = 1) => `h.${btoa(JSON.stringify({ sub: `member-${member}`, n }))}.s`;
const pair = (accessToken: string) => ({ accessToken, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });

const phone: MemberPasskey = { credentialIdHint: 'aaa111', deviceName: 'My phone', createdAt: '2026-12-01T12:00:00Z', lastUsedAt: '2026-12-20T12:00:00Z', currentDevice: true };
const laptop: MemberPasskey = { credentialIdHint: 'bbb222', deviceName: 'Laptop', createdAt: '2026-11-01T12:00:00Z', currentDevice: false };
const here: MemberDevice = { deviceId: 'd-here', name: 'My phone', firstSeenAt: '2026-12-01T12:00:00Z', lastSeenAt: '2026-12-20T12:00:00Z', current: true };
const added: MemberPasskey = { credentialIdHint: 'ccc333', deviceName: 'Pixel 8', createdAt: '2026-12-22T12:00:00Z', currentDevice: true };
const there: MemberDevice = { deviceId: 'd-there', name: 'Laptop', firstSeenAt: '2026-11-01T12:00:00Z', lastSeenAt: '2026-12-02T12:00:00Z', current: false };

type Reply = () => Response | Promise<Response>;
const json = (status: number, body?: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string, extra: object = {}): Reply => () => json(status, { type: 'about:blank', title: code, status, code, ...extra });
const html = (status: number): Reply => () => new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });
const offline: Reply = () => {
  throw new TypeError('Failed to fetch');
};

function setup(o: { passkeys?: MemberPasskey[]; devices?: MemberDevice[]; stepUp?: () => Promise<string>; create?: Authenticator['create']; supported?: boolean; deviceName?: string; signedOut?: boolean } = {}) {
  const server = { passkeys: o.passkeys ?? [phone, laptop], devices: o.devices ?? [here, there] };
  const calls: string[] = [];
  const registrations: { auth: string | null; body: Record<string, unknown> }[] = [];
  const once = new Map<string, Reply>();
  const fetch = (async (url: URL, init?: RequestInit) => {
    const op = `${init?.method} ${new URL(url).pathname.replace('/v1', '')}`;
    const stepUp = new Headers(init?.headers).get('x-step-up');
    calls.push(stepUp ? `${op} [${stepUp}]` : op);
    const reply = once.get(op);
    once.delete(op);
    if (op === REGISTER) registrations.push({ auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    if (reply) return reply();
    if (op === REGISTER) {
      if (!registrations.at(-1)!.body['response']) return json(200, { options: { challenge: 'c' } });
      server.passkeys = [added, ...server.passkeys];
      return json(200, { credentialId: 'x', tokens: { ...pair('other'), refreshToken: 'other' } });
    }
    if (op === PASSKEYS) return json(200, { items: server.passkeys });
    if (op === DEVICES) return json(200, { items: server.devices });
    const id = decodeURIComponent(op.split('/').pop()!);
    if (op.startsWith('DELETE /me/passkeys/')) {
      // The sessions of the device it was registered on end with it.
      if (server.passkeys.some((k) => k.credentialIdHint === id && !k.currentDevice)) server.devices = server.devices.filter((d) => d.current);
      server.passkeys = server.passkeys.filter((k) => k.credentialIdHint !== id);
    } else server.devices = server.devices.filter((d) => d.deviceId !== id);
    return json(204);
  }) as typeof globalThis.fetch;
  const getStepUpToken = async () => {
    calls.push('passkey');
    return o.stepUp ? o.stepUp() : 'tap';
  };
  const session = memorySession('install-1');
  if (!o.signedOut) session.signIn(pair(token(1)));
  const baseUrl = 'http://localhost:3000/v1';
  const clientFor = (accessToken: string, stepUpToken?: string) => createClient({ baseUrl, fetch, getAccessToken: () => accessToken, ...(stepUpToken ? { getStepUpToken: () => stepUpToken } : {}) });
  const api = sdkApi(createClient({ baseUrl, fetch, getAccessToken: () => session.accessToken(), getStepUpToken }), session, { clientFor, stepUp: getStepUpToken } as unknown as Parameters<typeof sdkApi>[2]);
  const authenticator: Authenticator = {
    get: () => Promise.reject(new Error('not used')),
    create: async (options) => {
      calls.push('sheet');
      return o.create ? o.create(options) : { made: options };
    },
    ...(o.supported === undefined ? {} : { supported: () => o.supported! }),
  };
  const model = createPasskeysModel(api.passkeysAndDevices, { session, authenticator, ...(o.deviceName ? { deviceName: o.deviceName } : {}) });
  const state = () => model.store.get();
  return {
    model, calls, registrations, session, server, state,
    next: (op: string, reply: Reply) => void once.set(op, reply),
    hints: () => state().passkeys.items.map((k) => k.credentialIdHint),
    ids: () => state().devices.items.map((d) => d.deviceId),
  };
}
async function ready(o?: Parameters<typeof setup>[0]) {
  const s = setup(o);
  await s.model.load();
  s.calls.length = 0;
  return s;
}
type Loaded = Awaited<ReturnType<typeof ready>>;
/** A reply that waits for `answer`. */
function held() {
  let answer!: (r: Response) => void;
  const reply: Reply = () => new Promise<Response>((r) => (answer = r));
  return { reply, answer: (r: Response) => answer(r) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

const passkeyAsk = { kind: 'passkey', key: passkeyKey(laptop) } as const;
const deviceAsk = { kind: 'device', key: 'd-there' } as const;
const CASES = [
  { kind: 'passkey', ask: passkeyAsk, op: REMOVE('bbb222'), done: 'passkeys.done', gone: 'passkeys.error.gone', unknown: 'passkeys.error.unknown', left: (s: Loaded) => s.hints(), row: 'bbb222' },
  { kind: 'device', ask: deviceAsk, op: SIGN_OUT('d-there'), done: 'devices.done', gone: 'devices.error.gone', unknown: 'devices.error.unknown', left: (s: Loaded) => s.ids(), row: 'd-there' },
] as const;

describe('passkeys and devices (T-1746, REQ-AUTH-006)', () => {
  it('reads both lists, side by side, and shows each as it was given', async () => {
    const s = setup();
    const loading = s.model.load();
    expect([s.state().passkeys.mode, s.state().devices.mode]).toEqual(['loading', 'loading']);
    await loading;
    expect(s.calls.sort()).toEqual([DEVICES, PASSKEYS]);
    expect(s.state()).toMatchObject({ passkeys: { mode: 'ready', items: [phone, laptop] }, devices: { mode: 'ready', items: [here, there] }, busy: false, reading: false });
  });

  it.each([
    ['passkeys', 'devices', PASSKEYS],
    ['devices', 'passkeys', DEVICES],
  ] as const)('the %s read that fails shows its error and a retry of its own, and %s stays', async (failing, other, op) => {
    const s = setup();
    s.next(op, offline);
    await s.model.load();
    expect(s.state()[failing]).toEqual({ mode: 'error', items: [], error: 'signInMethods.error.offline' });
    expect(s.state()[other]).toMatchObject({ mode: 'ready' });
    expect(s.state()[other].items).toHaveLength(2);
    s.calls.length = 0;
    await s.model.retry(failing);
    expect(s.calls).toEqual([op]);
    expect(s.state()[failing].mode).toBe('ready');
    expect(s.state()[failing].error).toBeUndefined();
    expect(s.state()[failing].items).toHaveLength(2);
  });

  it('of two readings of a list only the later one shows, whichever answers last', async () => {
    const s = setup();
    const early = held();
    s.next(PASSKEYS, early.reply);
    const first = s.model.load();
    await tick();
    await s.model.load();
    expect(s.hints()).toEqual(['aaa111', 'bbb222']);
    early.answer(json(200, { items: [] }));
    await first;
    expect(s.hints()).toEqual(['aaa111', 'bbb222']);
  });

  it('an answer that is not a list is an error, not an empty list', async () => {
    const s = setup();
    s.next(PASSKEYS, () => json(200, {}));
    await s.model.load();
    expect(s.state().passkeys).toMatchObject({ mode: 'error', error: 'common.error.generic' });
  });

  it.each(CASES)('$kind: nothing is called before the confirmation, and nothing after a cancel', async ({ ask, left, row }) => {
    const s = await ready();
    s.model.ask(ask);
    expect(s.state().confirming).toEqual(ask);
    s.model.cancel();
    expect(s.state().confirming).toBeUndefined();
    await s.model.confirm();
    expect(s.calls).toEqual([]);
    expect(left(s)).toContain(row);
  });

  it.each(CASES)('$kind: the confirmed call takes a step-up; the row goes only after the 204, and both lists are read again', async ({ ask, op, left, row, done }) => {
    const s = await ready();
    const wait = held();
    s.next(op, wait.reply);
    s.model.ask(ask);
    const confirming = s.model.confirm();
    await tick();
    expect(s.calls).toEqual(['passkey', `${op} [tap]`]);
    expect(s.state().busy).toBe(true);
    expect(left(s)).toContain(row);
    const reads = [held(), held()];
    s.next(PASSKEYS, reads[0]!.reply);
    s.next(DEVICES, reads[1]!.reply);
    wait.answer(json(204));
    await tick();
    // The row is gone on the 204, before the lists answer; the write is over, the reads are not.
    expect(left(s)).not.toContain(row);
    expect(s.state()).toMatchObject({ busy: false, reading: true, confirming: undefined, line: { kind: ask.kind, key: done, tone: 'success' } });
    expect(s.calls.slice(2).sort()).toEqual([DEVICES, PASSKEYS]);
    reads[0]!.answer(json(200, { items: ask.kind === 'passkey' ? [phone] : [phone, laptop] }));
    reads[1]!.answer(json(200, { items: [here] }));
    await confirming;
    expect(s.state()).toMatchObject({ reading: false, devices: { items: [here] } });
  });

  it('removing a passkey also takes the device it signed out off the other list', async () => {
    const s = await ready();
    s.model.ask(passkeyAsk);
    await s.model.confirm();
    expect([s.hints(), s.ids()]).toEqual([['aaa111'], ['d-here']]);
  });

  it('with one passkey no removal is offered, and none is sent if asked for', async () => {
    const s = await ready({ passkeys: [phone] });
    expect(canRemovePasskey(s.state())).toBe(false);
    s.model.ask({ kind: 'passkey', key: passkeyKey(phone) });
    expect(s.state().confirming).toBeUndefined();
    s.model.store.patch({ confirming: { kind: 'passkey', key: passkeyKey(phone) } });
    await s.model.confirm();
    expect(s.calls).toEqual([]);
    expect(s.hints()).toEqual(['aaa111']);
  });

  it('the device in use is not signed out here, and an unknown row does nothing', async () => {
    const s = await ready();
    for (const ask of [{ kind: 'device', key: 'd-here' }, { kind: 'device', key: 'nope' }, { kind: 'passkey', key: 'nope' }] as const) {
      s.model.ask(ask);
      expect(s.state().confirming, ask.key).toBeUndefined();
      s.model.store.patch({ confirming: ask });
      await s.model.confirm();
      s.model.store.patch({ confirming: undefined });
    }
    expect(s.calls).toEqual([]);
  });

  const CONFLICTS = [
    { ask: passkeyAsk, op: REMOVE('bbb222'), extra: {}, key: 'passkeys.error.last', left: (s: Loaded) => s.hints(), row: 'bbb222' },
    { ask: passkeyAsk, op: REMOVE('bbb222'), extra: { reason: 'ambiguous_hint' }, key: 'passkeys.error.sharedHint', left: (s: Loaded) => s.hints(), row: 'bbb222' },
    { ask: deviceAsk, op: SIGN_OUT('d-there'), extra: {}, key: 'devices.error.inUse', left: (s: Loaded) => s.ids(), row: 'd-there' },
  ] as const;
  it.each(CONFLICTS)('409 $key: keeps the row, says why and reads the lists again', async ({ ask, op, extra, key, left, row }) => {
    const s = await ready();
    s.next(op, problem(409, 'IDEMPOTENCY_CONFLICT', extra));
    s.model.ask(ask);
    await s.model.confirm();
    expect(left(s)).toContain(row);
    expect(s.state()).toMatchObject({ confirming: undefined, busy: false, reading: false, line: { kind: ask.kind, key, tone: 'danger' } });
    expect(s.calls.slice(2).sort()).toEqual([DEVICES, PASSKEYS]);
  });

  it.each(CASES)('$kind: a 404 reads the lists again and says it is no longer there', async ({ ask, op, gone, left, row }) => {
    const s = await ready();
    s.next(op, () => {
      s.server.passkeys = [phone];
      s.server.devices = [here];
      return problem(404, 'NOT_FOUND')();
    });
    s.model.ask(ask);
    await s.model.confirm();
    expect(s.state().line).toEqual({ kind: ask.kind, key: gone, tone: 'info' });
    expect(left(s)).not.toContain(row);
  });

  it.each(CASES.flatMap((c) => ([['no connection', offline], ['a gateway page', html(502)], ['a server error', problem(500, 'INTERNAL')], ['503', problem(503, 'PROVIDER_UNAVAILABLE')], ['408', html(408)]] as const).map(([name, reply]) => ({ ...c, name, reply }))))(
    '$kind, $name: it is not known whether it was done, and the lists are read again',
    async ({ ask, op, unknown, reply, left, row }) => {
      const s = await ready();
      s.next(op, reply);
      s.model.ask(ask);
      await s.model.confirm();
      expect(s.state().line).toEqual({ kind: ask.kind, key: unknown, tone: 'info' });
      expect(s.calls.slice(2).sort()).toEqual([DEVICES, PASSKEYS]);
      expect(left(s)).toContain(row);
    },
  );

  it('no answer to a removal, and none to the lists either: the sentence stays, and each list has its retry', async () => {
    const s = await ready();
    s.next(REMOVE('bbb222'), offline);
    s.next(PASSKEYS, offline);
    s.next(DEVICES, offline);
    s.model.ask(passkeyAsk);
    await s.model.confirm();
    expect(s.state()).toMatchObject({ line: { key: 'passkeys.error.unknown' }, passkeys: { mode: 'error' }, devices: { mode: 'error' }, reading: false });
  });

  const REFUSED: [name: string, error: () => Promise<string>, key: string][] = [
    ['a cancelled passkey sheet', () => Promise.reject(new PasskeyCancelled()), 'signInMethods.error.cancelled'],
    ['no passkey on this phone', () => Promise.reject(new NoPasskey()), 'signin.error.noPasskey'],
  ];
  it.each(REFUSED.flatMap(([name, stepUp, key]) => CASES.map((c) => ({ ...c, name, stepUp, key }))))('$kind, $name: keeps the row and the question, and sends nothing', async ({ ask, stepUp, key, left, row }) => {
    const s = await ready({ stepUp });
    s.model.ask(ask);
    await s.model.confirm();
    expect(s.calls).toEqual(['passkey']);
    expect(left(s)).toContain(row);
    expect(s.state()).toMatchObject({ confirming: ask, busy: false, line: { kind: ask.kind, key, tone: 'danger' } });
  });

  it.each([
    [401, 'STEP_UP_REQUIRED', 'signInMethods.stepUp'],
    [429, 'RATE_LIMITED', 'signin.error.rateLimited'],
    [422, 'VALIDATION_FAILED', 'common.error.generic'],
  ] as const)('%i %s: a refused call keeps the row and the question', async (status, code, key) => {
    const s = await ready();
    s.next(REMOVE('bbb222'), problem(status, code));
    s.model.ask(passkeyAsk);
    await s.model.confirm();
    expect(s.calls).toEqual(['passkey', `${REMOVE('bbb222')} [tap]`]);
    expect(s.hints()).toContain('bbb222');
    expect(s.state()).toMatchObject({ confirming: passkeyAsk, line: { key, tone: 'danger' } });
  });

  it('while a call is out a second tap, another question, a cancel, a retry and a load do nothing', async () => {
    const s = await ready();
    const wait = held();
    s.next(REMOVE('bbb222'), wait.reply);
    s.model.ask(passkeyAsk);
    const first = s.model.confirm();
    await tick();
    s.calls.length = 0;
    await s.model.confirm();
    s.model.ask(deviceAsk);
    s.model.cancel();
    await s.model.retry('devices');
    await s.model.load();
    expect(s.calls).toEqual([]);
    expect(s.state()).toMatchObject({ confirming: passkeyAsk, busy: true });
    wait.answer(json(204));
    await first;
  });

  it('while the lists are read again no question opens and no call goes', async () => {
    const s = await ready();
    const reads = held();
    s.next(DEVICES, reads.reply);
    s.model.ask(passkeyAsk);
    const first = s.model.confirm();
    await tick();
    await tick();
    expect(s.state()).toMatchObject({ busy: false, reading: true });
    s.calls.length = 0;
    s.model.ask(deviceAsk);
    expect(s.state().confirming).toBeUndefined();
    s.model.store.patch({ confirming: deviceAsk });
    // Its row is still on the screen.
    expect(s.ids()).toContain('d-there');
    await s.model.confirm();
    await s.model.retry('passkeys');
    expect(s.calls).toEqual([]);
    reads.answer(json(200, { items: [here] }));
    await first;
    expect(s.state().reading).toBe(false);
  });

  it('a new question clears the line of the last one', async () => {
    const s = await ready();
    s.model.ask(deviceAsk);
    await s.model.confirm();
    expect(s.state().line).toBeDefined();
    s.model.ask(passkeyAsk);
    expect(s.state().line).toBeUndefined();
  });

  it('two passkeys that share a hint are two rows', () => {
    const twin = { ...laptop, createdAt: '2026-10-01T12:00:00Z' };
    expect(passkeyKey(twin)).not.toBe(passkeyKey(laptop));
  });

  it('a device id goes back exactly as the list gave it, as one path segment', async () => {
    for (const [deviceId, segment] of [['%2E%2E', '%252E%252E'], ['a/b?c#d é', 'a%2Fb%3Fc%23d%20%C3%A9']] as const) {
      const s = await ready({ devices: [here, { ...there, deviceId }] });
      s.model.ask({ kind: 'device', key: deviceId });
      await s.model.confirm();
      expect(s.calls[1]).toBe(`${SIGN_OUT(segment)} [tap]`);
    }
  });
});

describe('add a passkey (T-1747, REQ-AUTH-006)', () => {
  const STEPS = ['passkey', `${REGISTER} [tap]`, 'sheet', `${REGISTER} [tap]`];
  const idle = { busy: false, adding: false, reading: false };

  it('one confirmation, the options, the sheet, the response; then both lists are read again and show the new passkey', async () => {
    const s = await ready({ deviceName: 'Pixel 8' });
    const reads = held();
    s.next(PASSKEYS, reads.reply);
    const adding = s.model.add();
    expect(s.state().adding).toBe(true);
    await vi.waitFor(() => expect(s.state().reading).toBe(true));
    expect(s.state()).toMatchObject({ adding: false, line: { kind: 'passkey', key: 'passkeys.add.done', tone: 'success' } });
    expect(s.calls.slice(0, 4)).toEqual(STEPS);
    expect(s.calls.slice(4).sort()).toEqual([DEVICES, PASSKEYS]);
    reads.answer(json(200, { items: s.server.passkeys }));
    await adding;
    expect(s.hints()).toEqual(['ccc333', 'aaa111', 'bbb222']);
    expect(s.state()).toMatchObject(idle);
    // The server names the passkey from the request that brings the response, so both carry the name.
    const body = { deviceId: 'install-1', purpose: 'register', deviceName: 'Pixel 8' };
    expect(s.registrations).toEqual([
      { auth: `Bearer ${token(1)}`, body },
      { auth: `Bearer ${token(1)}`, body: { ...body, response: { made: { challenge: 'c' } } } },
    ]);
  });

  it('with no model name none is sent', async () => {
    const s = await ready();
    await s.model.add();
    expect(s.registrations.map(({ body }) => 'deviceName' in body)).toEqual([false, false]);
  });

  it('the session is as it was, whatever the answer carries', async () => {
    const s = await ready();
    const before = [s.session.current(), s.session.generation()];
    await s.model.add();
    expect(s.state().line?.key).toBe('passkeys.add.done');
    expect([s.session.current(), s.session.generation()]).toEqual(before);
  });

  it('a screen opened before anyone was signed in adds for the member who is when the button is pressed', async () => {
    const s = setup({ signedOut: true });
    s.session.signIn(pair(token(1)));
    await s.model.add();
    expect(s.calls.slice(0, 4)).toEqual(STEPS);
    expect(s.registrations.map((c) => c.auth)).toEqual([`Bearer ${token(1)}`, `Bearer ${token(1)}`]);
    expect(s.state()).toMatchObject({ ...idle, line: { kind: 'passkey', key: 'passkeys.add.done', tone: 'success' } });
    expect(s.hints()).toContain('ccc333');
  });

  it('with no one signed in it says that the session has ended, and asks for nothing', async () => {
    const s = setup({ signedOut: true });
    await s.model.add();
    expect(s.calls).toEqual([]);
    expect(s.state()).toMatchObject({ ...idle, line: { kind: 'passkey', key: 'consent.error.session', tone: 'danger' } });
  });

  it('a second passkey takes a confirmation of its own', async () => {
    const taps = ['one', 'two'];
    const s = await ready({ stepUp: async () => taps.shift()! });
    await s.model.add();
    await s.model.add();
    expect(s.calls.filter((c) => c === 'passkey' || c.startsWith(REGISTER))).toEqual(['passkey', `${REGISTER} [one]`, `${REGISTER} [one]`, 'passkey', `${REGISTER} [two]`, `${REGISTER} [two]`]);
  });

  it.each([
    ['the confirmation', { stepUp: () => Promise.reject(new PasskeyCancelled()) }, 1],
    ['the sheet', { create: () => Promise.reject(new PasskeyCancelled()) }, 3],
  ])('cancelling %s sends no more, says nothing, and the button is ready again', async (_what, o, steps) => {
    const s = await ready(o);
    await s.model.add();
    expect(s.calls).toEqual(STEPS.slice(0, steps));
    expect(s.state().line).toBeUndefined();
    expect(s.state()).toMatchObject({ ...idle, canAdd: true });
    expect(s.hints()).toEqual(['aaa111', 'bbb222']);
  });

  it.each([
    ['already has a passkey here', new PasskeyExists(), 'passkeys.add.error.exists'],
    ['cannot make one', new NoPasskey(), 'passkeys.add.error.unsupported'],
    ['fails', new Error('Passkey ceremony failed'), 'passkeys.add.error.failed'],
    ['fails with a TypeError', new TypeError('x is not a function'), 'passkeys.add.error.failed'],
  ])('a phone that %s has its own sentence, and no response is sent', async (_what, error, key) => {
    const s = await ready({ create: () => Promise.reject(error) });
    await s.model.add();
    expect(s.calls).toEqual(STEPS.slice(0, 3));
    expect(s.state()).toMatchObject({ ...idle, line: { kind: 'passkey', key, tone: 'danger' } });
  });

  it('no passkey to confirm with: it says so, and nothing is sent', async () => {
    const s = await ready({ stepUp: () => Promise.reject(new NoPasskey()) });
    await s.model.add();
    expect(s.calls).toEqual(['passkey']);
    expect(s.state().line).toEqual({ kind: 'passkey', key: 'signin.error.noPasskey', tone: 'danger' });
  });

  const REFUSALS: [status: number, code: string, key: string][] = [
    [401, 'UNAUTHENTICATED', 'passkeys.add.error.expired'],
    [401, 'STEP_UP_REQUIRED', 'signInMethods.stepUp'],
    [403, 'RECOVERY_HOLD', 'passkeys.add.error.hold'],
    [429, 'RATE_LIMITED', 'signin.error.rateLimited'],
    [422, 'VALIDATION_FAILED', 'passkeys.add.error.failed'],
    [403, 'FORBIDDEN', 'passkeys.add.error.failed'],
  ];
  /** The options are given, then the response gets `reply`. */
  const answerResponse = (s: Loaded, reply: Reply) =>
    s.next(REGISTER, () => {
      s.next(REGISTER, reply);
      return json(200, { options: { challenge: 'c' } });
    });

  it.each(REFUSALS.flatMap(([status, code, key]) => (['options', 'response'] as const).map((step) => ({ status, code, key, step }))))(
    '$status $code to the $step: not added, in a sentence of its own, and the member stays signed in',
    async ({ status, code, key, step }) => {
      const s = await ready();
      if (step === 'options') s.next(REGISTER, problem(status, code));
      else answerResponse(s, problem(status, code));
      await s.model.add();
      expect(s.calls).toEqual(STEPS.slice(0, step === 'options' ? 2 : 4));
      expect(s.state()).toMatchObject({ ...idle, line: { kind: 'passkey', key, tone: 'danger' } });
      expect(s.session.accessToken()).toBe(token(1));
      s.calls.length = 0;
      await s.model.add();
      expect(s.calls.slice(0, 4)).toEqual(STEPS);
      expect(s.state().line?.key).toBe('passkeys.add.done');
    },
  );

  it.each([
    ['no connection', offline, 'signInMethods.error.offline'],
    ['503', problem(503, 'PROVIDER_UNAVAILABLE'), 'common.error.unavailable'],
    ['a server error', problem(500, 'INTERNAL'), 'passkeys.add.error.failed'],
    ['an answer without options', () => json(200, {}), 'passkeys.add.error.failed'],
  ] as const)('%s before the sheet: nothing was added, and it says so', async (_name, reply, key) => {
    const s = await ready();
    s.next(REGISTER, reply);
    await s.model.add();
    expect(s.calls).toEqual(STEPS.slice(0, 2));
    expect(s.state()).toMatchObject({ ...idle, line: { key, tone: 'danger' } });
  });

  it.each([
    ['no connection', offline],
    ['a gateway page', html(502)],
    ['a page in place of the answer', html(200)],
    ['a server error', problem(500, 'INTERNAL')],
    ['503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['an answer that names no passkey', () => json(200, {})],
  ] as const)('%s after the response was sent: it is not known, and both lists are read again', async (_name, reply) => {
    const s = await ready();
    answerResponse(s, () => {
      s.server.passkeys = [added, ...s.server.passkeys];
      return reply();
    });
    await s.model.add();
    expect(s.state()).toMatchObject({ ...idle, line: { kind: 'passkey', key: 'passkeys.add.error.unknown', tone: 'info' } });
    expect(s.calls.slice(4).sort()).toEqual([DEVICES, PASSKEYS]);
    expect(s.hints()).toContain('ccc333');
  });

  it('a response that never gets an answer is not waited for without end', async () => {
    const s = await ready();
    answerResponse(s, () => new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const adding = s.model.add();
      await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
      await adding;
    } finally {
      vi.useRealTimers();
    }
    expect(s.state()).toMatchObject({ ...idle, line: { key: 'passkeys.add.error.unknown' } });
  });

  it('a platform without passkeys offers none, and asks for nothing', async () => {
    const s = await ready({ supported: false });
    expect(s.state().canAdd).toBe(false);
    await s.model.add();
    expect(s.calls).toEqual([]);
    expect((await ready({ supported: true })).state().canAdd).toBe(true);
  });

  it('while one is being added a second tap, a question, a retry and a load do nothing', async () => {
    let made!: (v: unknown) => void;
    const s = await ready({ create: () => new Promise((r) => (made = r)) });
    const first = s.model.add();
    await vi.waitFor(() => expect(s.calls).toEqual(STEPS.slice(0, 3)));
    await s.model.add();
    s.model.ask(passkeyAsk);
    await s.model.retry('devices');
    await s.model.load();
    expect(s.state()).toMatchObject({ adding: true, confirming: undefined });
    expect(s.calls).toEqual(STEPS.slice(0, 3));
    made({});
    await first;
  });

  it('while a removal is out nothing is added, and adding closes an open question and the last line', async () => {
    const s = await ready();
    const wait = held();
    s.next(REMOVE('bbb222'), wait.reply);
    s.model.ask(passkeyAsk);
    const removing = s.model.confirm();
    await tick();
    await s.model.add();
    expect(s.registrations).toEqual([]);
    wait.answer(json(204));
    await removing;
    s.model.ask(deviceAsk);
    s.model.store.patch({ line: { kind: 'device', key: 'devices.done', tone: 'success' } });
    const adding = s.model.add();
    expect(s.state()).toMatchObject({ confirming: undefined, line: undefined });
    await adding;
  });

  const LEAVES: [string, (s: Loaded) => void][] = [
    ['signs out', (s) => s.session.signOut()],
    ['switches to another account', (s) => s.session.signIn(pair(token(2)))],
  ];
  it.each(LEAVES)('a member who %s while the sheet is open: the response is never sent, and no list is read', async (_what, leave) => {
    let made!: (v: unknown) => void;
    const s = await ready({ create: () => new Promise((r) => (made = r)) });
    const adding = s.model.add();
    await vi.waitFor(() => expect(s.calls).toHaveLength(3));
    leave(s);
    made({});
    await adding;
    expect(s.calls).toEqual(STEPS.slice(0, 3));
    expect(s.state().line).toBeUndefined();
    expect(s.server.passkeys).toEqual([phone, laptop]);
  });

  it.each(LEAVES)('a member who %s while confirming: nothing is registered', async (_what, leave) => {
    const s: Loaded = await ready({ stepUp: async () => (leave(s), 'tap') });
    await s.model.add();
    expect(s.calls).toEqual(['passkey']);
    expect(s.state()).toMatchObject({ ...idle, line: undefined });
  });

  it.each(LEAVES)('a member who %s while the response is out: the next member\'s lists are not read for the one before', async (_what, leave) => {
    const s = await ready();
    answerResponse(s, () => (leave(s), json(200, { credentialId: 'x' })));
    await s.model.add();
    expect(s.calls).toEqual(STEPS);
    expect(s.state()).toMatchObject({ ...idle, line: undefined });
  });

  it('a token renewed while the sheet is open is the one the response goes with', async () => {
    const s = await ready({ create: async () => (s.session.signIn(pair(token(1, 2))), {}) });
    await s.model.add();
    expect(s.registrations.map((c) => c.auth)).toEqual([`Bearer ${token(1)}`, `Bearer ${token(1, 2)}`]);
    expect(s.state().line?.key).toBe('passkeys.add.done');
  });
});
