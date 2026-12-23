// T-1746 (REQ-AUTH-006, REQ-AUTH-007): what "Passkeys and devices" asks, in which order, and what it says after each end. The model runs
// over the app's own API binding and SDK client; the server and the passkey sheet are the test's.
import { describe, expect, it } from 'vitest';
import { createClient } from '@zuz/sdk';
import { sdkApi, type MemberDevice, type MemberPasskey } from '../../src/api.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { memorySession } from '../../src/session.ts';
import { canRemovePasskey, createPasskeysModel, passkeyKey } from './passkeys.model.ts';

const PASSKEYS = 'GET /me/passkeys';
const DEVICES = 'GET /me/devices';
const REMOVE = (hint: string) => `DELETE /me/passkeys/${hint}`;
const SIGN_OUT = (id: string) => `DELETE /me/devices/${id}`;

const phone: MemberPasskey = { credentialIdHint: 'aaa111', deviceName: 'My phone', createdAt: '2026-12-01T12:00:00Z', lastUsedAt: '2026-12-20T12:00:00Z', currentDevice: true };
const laptop: MemberPasskey = { credentialIdHint: 'bbb222', deviceName: 'Laptop', createdAt: '2026-11-01T12:00:00Z', currentDevice: false };
const here: MemberDevice = { deviceId: 'd-here', name: 'My phone', firstSeenAt: '2026-12-01T12:00:00Z', lastSeenAt: '2026-12-20T12:00:00Z', current: true };
const there: MemberDevice = { deviceId: 'd-there', name: 'Laptop', firstSeenAt: '2026-11-01T12:00:00Z', lastSeenAt: '2026-12-02T12:00:00Z', current: false };

type Reply = () => Response | Promise<Response>;
const json = (status: number, body?: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string, extra: object = {}): Reply => () => json(status, { type: 'about:blank', title: code, status, code, ...extra });
const html = (status: number): Reply => () => new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });
const offline: Reply = () => {
  throw new TypeError('Failed to fetch');
};

function setup(o: { passkeys?: MemberPasskey[]; devices?: MemberDevice[]; stepUp?: () => Promise<string> } = {}) {
  const server = { passkeys: o.passkeys ?? [phone, laptop], devices: o.devices ?? [here, there] };
  const calls: string[] = [];
  const once = new Map<string, Reply>();
  const fetch = (async (url: URL, init?: RequestInit) => {
    const op = `${init?.method} ${new URL(url).pathname.replace('/v1', '')}`;
    const stepUp = new Headers(init?.headers).get('x-step-up');
    calls.push(stepUp ? `${op} [${stepUp}]` : op);
    const reply = once.get(op);
    once.delete(op);
    if (reply) return reply();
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
  session.signIn({ accessToken: 'a', refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
  const api = sdkApi(createClient({ baseUrl: 'http://localhost:3000/v1', fetch, getAccessToken: () => session.accessToken(), getStepUpToken }), session, {} as unknown as Parameters<typeof sdkApi>[2]);
  const model = createPasskeysModel(api.passkeysAndDevices);
  const state = () => model.store.get();
  return {
    model, calls, server, state,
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
