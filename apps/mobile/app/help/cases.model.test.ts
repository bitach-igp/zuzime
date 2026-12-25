// T-1859 (REQ-MKT-001): the help-case models. The API is a fake; timers are fake, so the 15-second read is driven by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { ClubApi, HelpApi, HelpCase, HelpCaseThread, HelpMessage } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createCaseModel, createCasesModel, helpCasesListed, messageLength, plainText, POLL_MS, REQUEST_TIMEOUT_MS, SESSION_WAIT_MS } from './cases.model.ts';

const ID = '0190b1c2-0000-7000-8000-000000000001';
const OTHER = '0190b1c2-0000-7000-8000-000000000002';
const AT = '2026-12-22T10:00:00.000Z';
const kase = (over: Partial<HelpCase> = {}): HelpCase => ({ id: ID, kind: 'help', state: 'open', openedAt: AT, updatedAt: AT, ...over });
const thread = (messages: HelpMessage[] = [], over: Partial<HelpCase> = {}): HelpCaseThread => ({ ...kase(over), messages });
const problem = (status: number, code: string): ApiError => new ApiError(status, { type: 'about:blank', title: code, status, code } as ConstructorParameters<typeof ApiError>[1]);
const noAnswer = () => new TypeError('network');

const club = (on: boolean | 'fails') => ({ getCapabilities: vi.fn(async () => (on === 'fails' ? Promise.reject(noAnswer()) : { features: { 'concierge.partner': on }, entitlements: {} })) }) as unknown as ClubApi;

function fakeHelp(over: Partial<HelpApi> = {}) {
  return {
    list: vi.fn(async (_cursor?: string) => ({ items: [kase()] })),
    open: vi.fn(async () => kase()),
    get: vi.fn(async () => thread()),
    reply: vi.fn(async (_id: string, message: string) => ({ from: 'member', text: message, at: AT }) as HelpMessage),
    ...over,
  } as unknown as { [K in keyof HelpApi]: ReturnType<typeof vi.fn> } & HelpApi;
}

let account: string | undefined;
let keys: number;
const deps = (help: HelpApi, on: boolean | 'fails' = true) => ({ help, club: club(on), router: memoryRouter('/help/cases'), account: () => account, newKey: () => `key-${String(++keys).padStart(4, '0')}` });
const flush = () => vi.advanceTimersByTimeAsync(0);
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers();
  account = 'member-1';
  keys = 0;
});
afterEach(() => vi.useRealTimers());

async function started(help = fakeHelp(), on: boolean | 'fails' = true) {
  const d = deps(help, on);
  const model = createCasesModel(d);
  model.start();
  await flush();
  return { help, model, router: d.router };
}
async function opened(help = fakeHelp(), on: boolean | 'fails' = true, id: string | undefined = ID) {
  const model = createCaseModel({ ...deps(help, on), id });
  model.start();
  await flush();
  return { help, model };
}

describe('starting a case', () => {
  it('starting a case opens it', async () => {
    const { help, model, router } = await started();
    model.openForm();
    model.setKind('travel');
    model.setText('Where do I land?');
    await model.send();
    expect(help.open.mock.calls).toEqual([[{ kind: 'travel', message: 'Where do I land?' }, 'key-0001', expect.any(AbortSignal)]]);
    expect(router.current()).toBe(`/help/case?id=${ID}`);
    expect(model.store.get().text).toBe('');
  });

  it('two presses send once', async () => {
    const wait = deferred<HelpCase>();
    const help = fakeHelp({ open: vi.fn(() => wait.promise) });
    const { model } = await started(help);
    model.setText('hello');
    const a = model.send();
    const b = model.send();
    model.setText('changed while sending');
    wait.resolve(kase());
    await Promise.all([a, b]);
    expect(help.open).toHaveBeenCalledTimes(1);
  });

  it('a retry after a failure uses the same key', async () => {
    const help = fakeHelp();
    help.open.mockRejectedValueOnce(noAnswer()).mockRejectedValueOnce(problem(503, 'PROVIDER_UNAVAILABLE'));
    const { model } = await started(help);
    model.setText('hello');
    await model.send();
    expect(model.store.get().text).toBe('hello');
    expect(model.store.get().failed).toBe('hello');
    await model.send();
    await model.send();
    expect(help.open.mock.calls.map((c) => [c[0], c[1]])).toEqual(Array(3).fill([{ kind: 'help', message: 'hello' }, 'key-0001']));
  });

  it('an edited text or kind is a new key, and going back to the first one reuses its key', async () => {
    const help = fakeHelp({ open: vi.fn(async () => Promise.reject(noAnswer())) });
    const { model } = await started(help);
    model.setText('one');
    await model.send();
    model.setText('two');
    await model.send();
    model.setKind('travel');
    await model.send();
    model.setKind('help');
    model.setText('one');
    await model.send();
    expect(help.open.mock.calls.map((c) => c[1])).toEqual(['key-0001', 'key-0002', 'key-0003', 'key-0001']);
  });

  it('after a case is opened the same words are a new key', async () => {
    const { help, model } = await started();
    model.setText('hello');
    await model.send();
    model.setText('hello');
    await model.send();
    expect(help.open.mock.calls.map((c) => c[1])).toEqual(['key-0001', 'key-0002']);
  });

  it('counts 1 to 500 characters as the server counts them', async () => {
    expect(messageLength('  a\u200f\u202e b \n\n c  ')).toBe(7);
    expect(messageLength('\ufb03')).toBe(3);
    expect(messageLength('\u{1F600}'.repeat(500))).toBe(500);
    const { help, model } = await started();
    for (const text of ['', ' \u200f ', 'a'.repeat(501)]) {
      model.setText(text);
      await model.send();
    }
    expect(help.open).not.toHaveBeenCalled();
    model.setText(`${'\u{1F600}'.repeat(500)}  `);
    await model.send();
    expect(help.open).toHaveBeenCalledTimes(1);
  });

  it('a case list pages as the API pages', async () => {
    const wait = deferred<{ items: HelpCase[] }>();
    const help = fakeHelp();
    help.list.mockResolvedValueOnce({ items: [kase()], nextCursor: ID }).mockImplementationOnce(() => wait.promise);
    const { model } = await started(help);
    const a = model.more();
    const b = model.more();
    wait.resolve({ items: [kase(), kase({ id: OTHER })] });
    await Promise.all([a, b]);
    expect(help.list.mock.calls).toEqual([[undefined, expect.any(AbortSignal)], [ID, expect.any(AbortSignal)]]);
    expect(model.store.get().items.map((c) => c.id)).toEqual([ID, OTHER]);
    expect(model.store.get().nextCursor).toBeUndefined();
  });

  it('a send answered after the screen closed opens nothing, and the draft is gone', async () => {
    const wait = deferred<HelpCase>();
    const help = fakeHelp({ open: vi.fn(() => wait.promise) });
    const { model, router } = await started(help);
    model.setText('hello');
    const sending = model.send();
    model.stop();
    wait.resolve(kase());
    await sending;
    expect(router.current()).toBe('/help/cases');
    expect(model.store.get().text).toBe('');
  });
});

describe('one case', () => {
  it('a reply appears once', async () => {
    const mine: HelpMessage = { from: 'member', text: 'hi', at: AT };
    const slow = deferred<HelpCaseThread>();
    const help = fakeHelp();
    help.get.mockResolvedValueOnce(thread()).mockImplementationOnce(() => slow.promise).mockResolvedValue(thread([mine]));
    const { model } = await opened(help);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    model.setText('hi');
    await model.send();
    expect(model.store.get().thread?.messages).toEqual([mine]);
    // A read begun before the send answers late: the reply stays.
    slow.resolve(thread());
    await flush();
    expect(model.store.get().thread?.messages).toEqual([mine]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(model.store.get().thread?.messages).toEqual([mine]);
  });

  it('a repeated reply that is already shown is not added again, and two presses send once', async () => {
    const mine: HelpMessage = { from: 'member', text: 'hi', at: AT };
    const help = fakeHelp({ get: vi.fn(async () => thread([mine])) });
    const { model } = await opened(help);
    model.setText('hi');
    await Promise.all([model.send(), model.send()]);
    expect(help.reply).toHaveBeenCalledTimes(1);
    expect(model.store.get().thread?.messages).toEqual([mine]);
  });

  it('a retried reply uses the same key and body, an edited one a new key', async () => {
    const help = fakeHelp({ reply: vi.fn(async () => Promise.reject(noAnswer())) });
    const { model } = await opened(help);
    model.setText('hi');
    await model.send();
    await model.send();
    model.setText('hi!');
    await model.send();
    expect(help.reply.mock.calls.map((c) => c.slice(0, 3))).toEqual([[ID, 'hi', 'key-0001'], [ID, 'hi', 'key-0001'], [ID, 'hi!', 'key-0002']]);
  });

  it('a closed case has no reply box', async () => {
    for (const state of ['resolved', 'closed', 'opening'] as const) {
      const help = fakeHelp({ get: vi.fn(async () => thread([], { state })) });
      const { model } = await opened(help);
      expect(model.canReply(), state).toBe(false);
      model.setText('hi');
      await model.send();
      expect(help.reply, state).not.toHaveBeenCalled();
      model.stop();
    }
    for (const state of ['open', 'in_progress'] as const) {
      const { model } = await opened(fakeHelp({ get: vi.fn(async () => thread([], { state })) }));
      expect(model.canReply(), state).toBe(true);
      model.stop();
    }
  });

  it('reads every 15 seconds, one at a time', async () => {
    expect(POLL_MS).toBe(15_000);
    const slow = deferred<HelpCaseThread>();
    const help = fakeHelp();
    help.get.mockResolvedValueOnce(thread()).mockImplementationOnce(() => slow.promise).mockResolvedValue(thread());
    const { model } = await opened(help);
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(help.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(help.get).toHaveBeenCalledTimes(2);
    model.setForeground(false);
    model.setForeground(true);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(help.get).toHaveBeenCalledTimes(2);
    slow.resolve(thread());
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(help.get).toHaveBeenCalledTimes(3);
  });

  it('the poll stops when the screen closes', async () => {
    const { help, model } = await opened();
    model.stop();
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(help.get).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a read answered after the screen closed changes nothing', async () => {
    const slow = deferred<HelpCaseThread>();
    const help = fakeHelp({ get: vi.fn(() => slow.promise) });
    const { model } = await opened(help);
    model.stop();
    const before = model.store.get();
    slow.resolve(thread());
    await flush();
    expect(model.store.get()).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an answer for another case changes nothing', async () => {
    const { model } = await opened(fakeHelp({ get: vi.fn(async () => thread([], { id: OTHER })) }));
    expect(model.store.get().thread).toBeUndefined();
  });

  it('nothing is read while the app is in the background', async () => {
    const { help, model } = await opened();
    model.setForeground(false);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(help.get).toHaveBeenCalledTimes(1);
    model.setForeground(true);
    await flush();
    expect(help.get).toHaveBeenCalledTimes(2);
    // A screen opened while the app is away reads once it is in front.
    const away = fakeHelp();
    const late = createCaseModel({ ...deps(away), id: ID });
    late.setForeground(false);
    late.start();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(away.get).not.toHaveBeenCalled();
    late.setForeground(true);
    await flush();
    expect(away.get).toHaveBeenCalledTimes(1);
  });

  it('the poll stops on sign-out and on a finished case', async () => {
    const a = await opened();
    account = undefined;
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(a.help.get).toHaveBeenCalledTimes(1);
    account = 'member-1';
    const b = await opened(fakeHelp({ get: vi.fn(async () => thread([], { state: 'closed' })) }));
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(b.help.get).toHaveBeenCalledTimes(1);
  });

  it('a failed read keeps what is shown and the next one is tried', async () => {
    const shown: HelpMessage = { from: 'support', text: 'here', at: AT };
    const help = fakeHelp();
    help.get.mockResolvedValueOnce(thread([shown])).mockRejectedValue(noAnswer());
    const { model } = await opened(help);
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(help.get).toHaveBeenCalledTimes(3);
    expect(model.store.get()).toMatchObject({ status: 'ready', thread: { messages: [shown] } });
  });

  it('an unknown case and a missing id say not found, with no further read', async () => {
    const help = fakeHelp({ get: vi.fn(async () => Promise.reject(problem(404, 'NOT_FOUND'))) });
    const { model } = await opened(help);
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(model.store.get().status).toBe('notFound');
    expect(help.get).toHaveBeenCalledTimes(1);
    const none = await opened(fakeHelp(), true, '');
    expect(none.model.store.get().status).toBe('notFound');
    expect(none.help.get).not.toHaveBeenCalled();
  });
});

describe('the list and the app state (T-2214)', () => {
  it('no timer runs in the background while the session is awaited, and the front reads once', async () => {
    account = undefined;
    const { help, model } = await started();
    model.setForeground(false);
    expect(vi.getTimerCount()).toBe(0);
    model.setForeground(true);
    expect(vi.getTimerCount()).toBe(1);
    model.setForeground(false);
    account = 'member-1';
    await vi.advanceTimersByTimeAsync(3 * SESSION_WAIT_MS);
    expect(help.list).not.toHaveBeenCalled();
    model.setForeground(true);
    await flush();
    expect(help.list).toHaveBeenCalledTimes(1);
    expect(model.store.get()).toMatchObject({ status: 'ready', items: [kase()] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a list opened while the app is away sets no timer and reads once it is in front', async () => {
    account = undefined;
    const help = fakeHelp();
    const model = createCasesModel(deps(help));
    model.setForeground(false);
    model.start();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    account = 'member-1';
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_MS);
    expect(help.list).not.toHaveBeenCalled();
    model.setForeground(true);
    await flush();
    expect(help.list).toHaveBeenCalledTimes(1);
  });

  it('the background during a read keeps its answer, and the front does not read a loaded list again', async () => {
    const slow = deferred<{ items: HelpCase[] }>();
    const help = fakeHelp({ list: vi.fn(() => slow.promise) });
    const { model } = await started(help);
    model.setForeground(false);
    model.setForeground(true);
    model.setForeground(false);
    slow.resolve({ items: [kase()] });
    await flush();
    expect(model.store.get()).toMatchObject({ status: 'ready', items: [kase()] });
    expect(vi.getTimerCount()).toBe(0);
    model.setForeground(true);
    await flush();
    expect(help.list).toHaveBeenCalledTimes(1);
  });

  it('a read asked for while the app is away is made in front', async () => {
    const lateOpen = deferred<HelpCase>();
    const help = fakeHelp({ open: vi.fn(() => lateOpen.promise) });
    const { model } = await started(help);
    model.openForm();
    model.setText('hello');
    const sending = model.send();
    model.setForeground(false);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await sending;
    expect(help.list).toHaveBeenCalledTimes(1);
    model.setForeground(true);
    await flush();
    expect(help.list).toHaveBeenCalledTimes(2);
  });

  it('a list left while the app is away reads nothing in front', async () => {
    account = undefined;
    const waiting = await started();
    waiting.model.setForeground(false);
    waiting.model.stop();
    account = 'member-1';
    const help = fakeHelp();
    const away = createCasesModel(deps(help));
    away.setForeground(false);
    away.start();
    away.stop();
    waiting.model.setForeground(true);
    away.setForeground(true);
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_MS);
    expect(waiting.help.list).not.toHaveBeenCalled();
    expect(help.list).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('more rows are asked for only while the member who opened the list is signed in', async () => {
    for (const next of ['member-2', undefined]) {
      account = 'member-1';
      const help = fakeHelp();
      help.list.mockResolvedValueOnce({ items: [kase()], nextCursor: ID });
      const { model } = await started(help);
      account = next;
      await model.more();
      expect(help.list, String(next)).toHaveBeenCalledTimes(1);
      expect(model.store.get(), String(next)).toMatchObject({ items: [], loadingMore: false });
      expect(model.store.get().nextCursor).toBeUndefined();
    }
  });
});

describe('words', () => {
  it('each API error has its words', async () => {
    const startCases = [
      [noAnswer(), 'helpCases.error.unknown'],
      [problem(503, 'PROVIDER_UNAVAILABLE'), 'helpCases.error.unknown'],
      [problem(500, 'INTERNAL'), 'helpCases.error.unknown'],
      [problem(422, 'LIMIT_EXCEEDED'), 'helpCases.error.openLimit'],
      [problem(422, 'VALIDATION_FAILED'), 'helpCases.error.invalid'],
      [problem(404, 'FEATURE_OFF'), 'helpCases.error.off'],
      [problem(409, 'IDEMPOTENCY_CONFLICT'), 'helpCases.error.conflict'],
      [problem(429, 'RATE_LIMITED'), 'helpCases.error.notSent'],
    ] as const;
    for (const [error, key] of startCases) {
      const { model } = await started(fakeHelp({ open: vi.fn(async () => Promise.reject(error)) }));
      model.setText('hi');
      await model.send();
      expect(model.store.get().error, key).toBe(key);
    }
    const reply = await opened(fakeHelp({ reply: vi.fn(async () => Promise.reject(problem(422, 'LIMIT_EXCEEDED'))) }));
    reply.model.setText('hi');
    await reply.model.send();
    expect(reply.model.store.get().error).toBe('helpCases.error.replyLimit');
  });

  it('after an unknown outcome no later refusal says it was not sent', async () => {
    const help = fakeHelp();
    help.reply.mockRejectedValueOnce(noAnswer()).mockRejectedValueOnce(problem(429, 'RATE_LIMITED'));
    const { model } = await opened(help);
    model.setText('hi');
    await model.send();
    await model.send();
    expect(model.store.get().error).toBe('helpCases.error.unknown');
    for (const locale of ['en', 'he'] as const) {
      for (const k of ['helpCases.error.unknown', 'helpCases.error.conflict'] as const) expect(COPY[locale][k]).not.toMatch(/not sent|was not|לא נשלח/i);
    }
  });

  it('a refused reply reads the case again, and a switched-off flag takes the box away', async () => {
    const help = fakeHelp({ reply: vi.fn(async () => Promise.reject(problem(409, 'IDEMPOTENCY_CONFLICT'))) });
    const { model } = await opened(help);
    model.setText('hi');
    await model.send();
    await flush();
    expect(help.get).toHaveBeenCalledTimes(2);
    const off = await opened(fakeHelp({ reply: vi.fn(async () => Promise.reject(problem(404, 'FEATURE_OFF'))) }));
    off.model.setText('hi');
    await off.model.send();
    expect(off.model.canReply()).toBe(false);
  });

  it('partner text loses control and direction characters and stacked marks, and keeps its lines', () => {
    expect(plainText('a\u202eb\u200f\u0007c\r\nd\u2028e\n\n\n\n\nf\tg')).toBe('abc\nd\ne\n\nf g');
    expect(plainText(`x${'\u0301'.repeat(40)}`)).toBe(`x${'\u0301'.repeat(4)}`);
    expect(plainText('שָׁלוֹם')).toBe('שָׁלוֹם');
  });

  it('the flag off and no case hides the row, the flag off with a case keeps reading', async () => {
    const none = fakeHelp({ list: vi.fn(async () => ({ items: [] })) });
    expect(await helpCasesListed({ help: none, club: club(false) })).toBe(false);
    expect(await helpCasesListed({ help: none, club: club(true) })).toBe(true);
    expect(await helpCasesListed({ help: fakeHelp(), club: club(false) })).toBe(true);
    expect(await helpCasesListed({ help: fakeHelp(), club: club('fails') })).toBe(true);
    expect(await helpCasesListed({ help: fakeHelp({ list: vi.fn(async () => Promise.reject(noAnswer())) }), club: club(false) })).toBe(false);
    const list = await started(fakeHelp(), false);
    expect(list.model.store.get()).toMatchObject({ status: 'ready', writable: false, items: [kase()] });
    list.model.openForm();
    expect(list.model.store.get().form).toBe(false);
    const one = await opened(fakeHelp(), false);
    expect(one.model.store.get().status).toBe('ready');
    expect(one.model.canReply()).toBe(false);
  });
});

const never = () => new Promise<never>(() => undefined);
const signalOf = (mock: ReturnType<typeof vi.fn>, call = 0): AbortSignal => mock.mock.calls[call]!.at(-1) as AbortSignal;

describe('a request with no answer', () => {
  it('a first list read ends at 15 seconds, is aborted and offers the retry; a late answer changes nothing', async () => {
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
    const late = deferred<{ items: HelpCase[] }>();
    const help = fakeHelp({ list: vi.fn(() => late.promise) });
    const { model } = await started(help);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(model.store.get().status).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    expect(model.store.get()).toMatchObject({ status: 'error', loadError: 'common.error.generic' });
    expect(signalOf(help.list).aborted).toBe(true);
    late.resolve({ items: [kase()] });
    await flush();
    expect(model.store.get().items).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an older page that never answers frees the button', async () => {
    const help = fakeHelp();
    help.list.mockResolvedValueOnce({ items: [kase()], nextCursor: ID }).mockImplementationOnce(never);
    const { model } = await started(help);
    void model.more();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(model.store.get()).toMatchObject({ loadingMore: false, nextCursor: ID });
    expect(signalOf(help.list, 1).aborted).toBe(true);
  });

  it('a send ends at 15 seconds as not known, keeps the text and retries with the same key', async () => {
    const lateOpen = deferred<HelpCase>();
    const help = fakeHelp();
    help.open.mockImplementationOnce(() => lateOpen.promise);
    const { model, router } = await started(help);
    model.openForm();
    model.setText('hello');
    void model.send();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(model.store.get()).toMatchObject({ sending: false, text: 'hello', failed: 'hello', error: 'helpCases.error.unknown' });
    expect(signalOf(help.open).aborted).toBe(true);
    lateOpen.resolve(kase());
    await flush();
    expect(router.current()).toBe('/help/cases');
    expect(model.store.get().text).toBe('hello');
    await model.send();
    expect(help.open.mock.calls.map((c) => c[1])).toEqual(['key-0001', 'key-0001']);
  });

  it('a reply ends at 15 seconds as not known; a late answer adds nothing', async () => {
    const late = deferred<HelpMessage>();
    const help = fakeHelp();
    help.reply.mockImplementationOnce(() => late.promise);
    const { model } = await opened(help);
    model.setText('hi');
    void model.send();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(model.store.get()).toMatchObject({ sending: false, text: 'hi', failed: 'hi', error: 'helpCases.error.unknown' });
    expect(signalOf(help.reply).aborted).toBe(true);
    late.resolve({ from: 'member', text: 'hi', at: AT });
    await flush();
    expect(model.store.get().thread?.messages).toEqual([]);
    expect(model.store.get().text).toBe('hi');
  });

  it('a read ends at 15 seconds and the poll goes on', async () => {
    const help = fakeHelp();
    help.get.mockImplementationOnce(never);
    const { model } = await opened(help);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(model.store.get()).toMatchObject({ status: 'error' });
    expect(signalOf(help.get).aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(help.get).toHaveBeenCalledTimes(2);
    expect(model.store.get().status).toBe('ready');
  });

  it('capabilities that never answer hold neither a screen nor the Help row', async () => {
    const silent = { getCapabilities: vi.fn(never) } as unknown as ClubApi & { getCapabilities: ReturnType<typeof vi.fn> };
    const model = createCaseModel({ ...deps(fakeHelp()), club: silent, id: ID });
    model.start();
    const listed = helpCasesListed({ help: fakeHelp(), club: silent });
    const none = helpCasesListed({ help: fakeHelp({ list: vi.fn(never) }), club: club(false) });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(model.store.get().status).toBe('ready');
    expect(await listed).toBe(true);
    expect(await none).toBe(false);
    expect(signalOf(silent.getCapabilities).aborted).toBe(true);
  });
});

describe('another person signs in', () => {
  it('a late read shows nothing', async () => {
    const lateList = deferred<{ items: HelpCase[] }>();
    const lateGet = deferred<HelpCaseThread>();
    const list = await started(fakeHelp({ list: vi.fn(() => lateList.promise) }));
    const one = await opened(fakeHelp({ get: vi.fn(() => lateGet.promise) }));
    account = 'member-2';
    lateList.resolve({ items: [kase()] });
    lateGet.resolve(thread([{ from: 'support', text: 'private', at: AT }]));
    await flush();
    expect(list.model.store.get().items).toEqual([]);
    expect(one.model.store.get().thread).toBeUndefined();
  });

  it('a late send shows nothing, and the draft goes', async () => {
    const lateOpen = deferred<HelpCase>();
    const lateReply = deferred<HelpMessage>();
    const list = await started(fakeHelp({ open: vi.fn(() => lateOpen.promise) }));
    const one = await opened(fakeHelp({ reply: vi.fn(() => lateReply.promise) }));
    list.model.setText('first person');
    one.model.setText('first person');
    const sends = [list.model.send(), one.model.send()];
    account = 'member-2';
    lateOpen.resolve(kase());
    lateReply.resolve({ from: 'member', text: 'first person', at: AT });
    await Promise.all(sends);
    expect(list.router.current()).toBe('/help/cases');
    expect(list.model.store.get()).toMatchObject({ text: '', items: [] });
    expect(one.model.store.get().thread).toBeUndefined();
    expect(one.model.store.get().text).toBe('');
  });

  it('a waiting retry sends nothing and shows nothing of the first person', async () => {
    const list = await started(fakeHelp({ open: vi.fn(async () => Promise.reject(noAnswer())) }));
    const one = await opened(fakeHelp({ reply: vi.fn(async () => Promise.reject(noAnswer())) }));
    list.model.setText('first person');
    one.model.setText('first person');
    await list.model.send();
    await one.model.send();
    account = 'member-2';
    await list.model.send();
    await one.model.send();
    expect(list.help.open).toHaveBeenCalledTimes(1);
    expect(one.help.reply).toHaveBeenCalledTimes(1);
    expect(list.model.store.get()).toMatchObject({ text: '', items: [] });
    expect(one.model.store.get().thread).toBeUndefined();
    expect(one.model.store.get().text).toBe('');
  });

  it('a screen shown before the session is restored gets its owner when the session is there', async () => {
    account = undefined;
    const list = await started();
    const one = await opened();
    expect(list.help.list).not.toHaveBeenCalled();
    expect(one.help.get).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3 * SESSION_WAIT_MS);
    account = 'member-1';
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_MS);
    expect(list.model.store.get()).toMatchObject({ status: 'ready', items: [kase()] });
    expect(one.model.store.get().status).toBe('ready');
    list.model.stop();
    one.model.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a screen closed before the session is there leaves no timer', async () => {
    account = undefined;
    const list = await started();
    const one = await opened();
    list.model.stop();
    one.model.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('what is sent and kept', () => {
  it('the key goes with the text as it is sent: spaces around it make no new message', async () => {
    const list = await started(fakeHelp({ open: vi.fn(async () => Promise.reject(noAnswer())) }));
    const one = await opened(fakeHelp({ reply: vi.fn(async () => Promise.reject(noAnswer())) }));
    for (const text of ['hi', ' hi \n']) {
      list.model.setText(text);
      await list.model.send();
      one.model.setText(text);
      await one.model.send();
    }
    expect(list.help.open.mock.calls.map((c) => [c[0].message, c[1]])).toEqual([['hi', 'key-0001'], ['hi', 'key-0001']]);
    expect(one.help.reply.mock.calls.map((c) => [c[1], c[2]])).toEqual([['hi', 'key-0002'], ['hi', 'key-0002']]);
    expect(list.model.store.get().failed).toBe('hi');
    expect(one.model.store.get().failed).toBe('hi');
  });

  it('closing the screen forgets the keys', async () => {
    const help = fakeHelp({ open: vi.fn(async () => Promise.reject(noAnswer())), reply: vi.fn(async () => Promise.reject(noAnswer())) });
    const list = await started(help);
    const one = await opened(help);
    for (let i = 0; i < 2; i += 1) {
      list.model.setText('hi');
      await list.model.send();
      one.model.setText('hi');
      await one.model.send();
      list.model.stop();
      one.model.stop();
      list.model.start();
      one.model.start();
      await flush();
    }
    expect(help.open.mock.calls.map((c) => c[1])).toEqual(['key-0001', 'key-0003']);
    expect(help.reply.mock.calls.map((c) => c[2])).toEqual(['key-0002', 'key-0004']);
  });

  it('a reply answered after the screen closed changes nothing', async () => {
    const late = deferred<HelpMessage>();
    const { model } = await opened(fakeHelp({ reply: vi.fn(() => late.promise) }));
    model.setText('hi');
    const sending = model.send();
    model.stop();
    const before = model.store.get();
    late.resolve({ from: 'member', text: 'hi', at: AT });
    await sending;
    expect(model.store.get()).toBe(before);
  });

  it('the text cannot change while it is being sent', async () => {
    const list = await started(fakeHelp({ open: vi.fn(never) }));
    const one = await opened(fakeHelp({ reply: vi.fn(never) }));
    for (const model of [list.model, one.model]) {
      model.setText('hi');
      void model.send();
      model.setText('other');
      expect(model.store.get().text).toBe('hi');
    }
  });
});
