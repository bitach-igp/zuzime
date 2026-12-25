// The member's help cases (T-1859, REQ-MKT-001, T-1858's operations): the list with a new case, and one case with its replies.
// What is typed lives in memory only and goes when the screen closes: nothing of a draft or a message is stored or logged.
// A send with no answer may have arrived, so the same words go again under the same Idempotency-Key. Messages are untrusted text.
// Every request goes through `request`, which ends it after REQUEST_TIMEOUT_MS, and nothing is sent or shown for anyone but the
// person the screen was opened for.
import { errorIs, type ClubApi, type HelpApi, type HelpCase, type HelpCaseKind, type HelpCaseThread } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';

export const POLL_MS = 15_000;
export const MAX_MESSAGE = 500;
/** A request that has not answered by now counts as unanswered, as for the token refresh. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** How often a screen shown before the session is restored looks for it. */
export const SESSION_WAIT_MS = 250;
export const KINDS: readonly HelpCaseKind[] = ['help', 'lost_card', 'travel'];
const FLAG = 'concierge.partner';

/** The length the server counts (apps/api/src/help): normalised, format characters out, runs of control characters one space, trimmed. */
export const messageLength = (text: string): number => [...text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()].length;
const sendable = (text: string): boolean => messageLength(text) >= 1 && messageLength(text) <= MAX_MESSAGE;

/** A message as it is shown: lines kept (at most one blank between), no control or direction characters, no tall stacks of marks. */
export const plainText = (text: string): string =>
  text
    .replace(/\r\n|[\r\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .replace(/(\p{M}{4})\p{M}+/gu, '$1')
    .replace(/\n{3,}/g, '\n\n');

/** A request is aborted at the limit and fails then; an answer that comes later is ignored. */
const request = <T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const abort = new AbortController();
    const end = (settle: () => void) => {
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      abort.abort();
      end(() => reject(new Error('No answer in time')));
    }, REQUEST_TIMEOUT_MS);
    void new Promise<T>((answer) => answer(call(abort.signal))).then(
      (value) => end(() => resolve(value)),
      (error: unknown) => end(() => reject(error)),
    );
  });

/** Whether Help lists "Write to us": the flag is on, or the member already has a case to read. */
export async function helpCasesListed(deps: { club: ClubApi; help: HelpApi }): Promise<boolean> {
  const on = await request((signal) => deps.club.getCapabilities(signal)).then((c) => c.features[FLAG] === true, () => false);
  return on || request((signal) => deps.help.list(undefined, signal)).then((p) => p.items.length > 0, () => false);
}

/** Writes are offered unless the API says the flag is off; when that cannot be read, the API's own answer decides. */
const writesOn = (club: ClubApi): Promise<boolean> => request((signal) => club.getCapabilities(signal)).then((c) => c.features[FLAG] === true, () => true);

interface Deps {
  help: HelpApi;
  club: ClubApi;
  /** Who is signed in; undefined when signed out. */
  account: () => string | undefined;
  newKey: () => string;
}

/** One key per body until that body is accepted, and whether an earlier send of it may have arrived. */
function createOutbox(newKey: () => string) {
  const held = new Map<string, { key: string; unsure: boolean }>();
  return {
    take(body: string) {
      const attempt = held.get(body) ?? { key: newKey(), unsure: false };
      held.set(body, attempt);
      return attempt;
    },
    done: (body: string) => void held.delete(body),
    clear: () => held.clear(),
  };
}

/** True when nothing says whether the send arrived: no answer, a timeout or a server error. */
const unknownOutcome = (e: unknown): boolean => {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status >= 500 || status === 408;
};

function sendProblem(e: unknown, attempt: { unsure: boolean }, limit: CopyKey): CopyKey {
  if (unknownOutcome(e)) {
    attempt.unsure = true;
    return 'helpCases.error.unknown';
  }
  if (errorIs(e, { code: 'LIMIT_EXCEEDED' })) return limit;
  if (errorIs(e, { code: 'VALIDATION_FAILED' })) return 'helpCases.error.invalid';
  if (errorIs(e, { code: 'FEATURE_OFF' })) return 'helpCases.error.off';
  if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) || errorIs(e, { code: 'NOT_FOUND' })) return 'helpCases.error.conflict';
  return attempt.unsure ? 'helpCases.error.unknown' : 'helpCases.error.notSent';
}

const loadProblem = (e: unknown): CopyKey => (errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic');

/**
 * Whose screen this is: the person signed in when it was shown, or the first one after that while the launch restore is still going.
 * `open` marks a new showing, and an answer for an earlier one, or for another sign-in, is dropped.
 */
function createLife(account: () => string | undefined) {
  let shown = 0;
  let owner: string | undefined;
  const owned = () => (owner ??= account()) !== undefined;
  return {
    owned,
    open() {
      shown += 1;
      owner = account();
    },
    close: () => void (shown += 1),
    /** The owner is no longer the one signed in. */
    lost: () => owner !== undefined && account() !== owner,
    mark: (): (() => boolean) => {
      const at = shown;
      return () => at === shown && owned() && account() === owner;
    },
  };
}

export interface CasesState {
  status: 'loading' | 'ready' | 'error';
  items: readonly HelpCase[];
  nextCursor?: string | undefined;
  loadingMore: boolean;
  writable: boolean;
  form: boolean;
  kind: HelpCaseKind;
  text: string;
  sending: boolean;
  /** The text of the send that failed, while it can be tried again. */
  failed?: string | undefined;
  error?: CopyKey | undefined;
  loadError?: CopyKey | undefined;
}

const EMPTY_CASES: CasesState = { status: 'loading', items: [], loadingMore: false, writable: false, form: false, kind: 'help', text: '', sending: false };

export interface CasesModel {
  store: Store<CasesState>;
  start(): void;
  stop(): void;
  /** The app came to the front or left it: nothing is read while it is away. */
  setForeground(front: boolean): void;
  load(): Promise<void>;
  more(): Promise<void>;
  openForm(): void;
  setKind(kind: HelpCaseKind): void;
  setText(text: string): void;
  send(): Promise<void>;
}

export function createCasesModel(deps: Deps & { router: Router }): CasesModel {
  const store = createStore<CasesState>(EMPTY_CASES);
  const outbox = createOutbox(deps.newKey);
  const life = createLife(deps.account);
  let wait: ReturnType<typeof setTimeout> | undefined;
  let front = true;
  // A read the screen still wants and has not made: the session is not there yet, or the app is away.
  let due = false;
  /** After another sign-in nothing of the owner's stays. */
  const drop = () => {
    if (!life.lost()) return;
    outbox.clear();
    store.set(EMPTY_CASES);
  };

  async function load() {
    clearTimeout(wait);
    due = !front || !life.owned();
    if (due) {
      if (front) wait = setTimeout(() => void load(), SESSION_WAIT_MS);
      return;
    }
    const current = life.mark();
    if (!current()) return drop();
    try {
      const [page, writable] = await Promise.all([request((signal) => deps.help.list(undefined, signal)), writesOn(deps.club)]);
      if (!current()) return drop();
      store.patch({ status: 'ready', items: page.items, nextCursor: page.nextCursor, writable, loadError: undefined });
    } catch (e) {
      if (!current()) return drop();
      store.patch({ status: store.get().status === 'ready' ? 'ready' : 'error', loadError: loadProblem(e) });
    }
  }

  return {
    store,
    load,
    start() {
      life.open();
      void load();
    },
    stop() {
      life.close();
      clearTimeout(wait);
      due = false;
      outbox.clear();
      store.set(EMPTY_CASES);
    },
    setForeground(next) {
      if (next === front) return;
      front = next;
      if (!front) clearTimeout(wait);
      else if (due) void load();
    },
    async more() {
      const { nextCursor, loadingMore } = store.get();
      if (!nextCursor || loadingMore) return;
      const current = life.mark();
      if (!current()) return drop();
      store.patch({ loadingMore: true, loadError: undefined });
      try {
        const page = await request((signal) => deps.help.list(nextCursor, signal));
        if (!current()) return drop();
        const items = store.get().items;
        store.patch({ loadingMore: false, items: [...items, ...page.items.filter((c) => !items.some((x) => x.id === c.id))], nextCursor: page.nextCursor });
      } catch (e) {
        if (!current()) return drop();
        store.patch({ loadingMore: false, loadError: loadProblem(e) });
      }
    },
    openForm() {
      if (store.get().writable) store.patch({ form: true });
    },
    setKind(kind) {
      if (!store.get().sending) store.patch({ kind, error: undefined, failed: undefined });
    },
    setText(text) {
      if (!store.get().sending) store.patch({ text, error: undefined });
    },
    async send() {
      const { kind, text, sending, writable } = store.get();
      const message = text.trim();
      if (sending || !writable || !sendable(message)) return;
      const current = life.mark();
      if (!current()) return drop();
      const body = JSON.stringify([kind, message]);
      const attempt = outbox.take(body);
      store.patch({ sending: true, error: undefined });
      try {
        const made = await request((signal) => deps.help.open({ kind, message }, attempt.key, signal));
        if (!current()) return drop();
        outbox.done(body);
        store.patch({ sending: false, form: false, text: '', failed: undefined });
        deps.router.push(href('/help/case', { id: made.id }));
      } catch (e) {
        if (!current()) return drop();
        const error = sendProblem(e, attempt, 'helpCases.error.openLimit');
        store.patch({ sending: false, error, failed: message, ...(error === 'helpCases.error.off' ? { writable: false, form: false } : {}) });
        // A case the partner did not answer for stays listed as opening.
        if (unknownOutcome(e)) void load();
      }
    },
  };
}

export interface CaseState {
  status: 'loading' | 'ready' | 'notFound' | 'error';
  thread?: HelpCaseThread | undefined;
  writable: boolean;
  text: string;
  sending: boolean;
  failed?: string | undefined;
  error?: CopyKey | undefined;
  loadError?: CopyKey | undefined;
}

const EMPTY_CASE: CaseState = { status: 'loading', writable: false, text: '', sending: false };
const takesReplies = (t: HelpCaseThread): boolean => t.state === 'open' || t.state === 'in_progress';
const finished = (t: HelpCaseThread): boolean => t.state === 'resolved' || t.state === 'closed';

export interface CaseModel {
  store: Store<CaseState>;
  start(): void;
  stop(): void;
  /** The app came to the front or left it: nothing is read while it is away. */
  setForeground(front: boolean): void;
  load(): Promise<void>;
  canReply(): boolean;
  setText(text: string): void;
  send(): Promise<void>;
}

export function createCaseModel(deps: Deps & { id: string | undefined }): CaseModel {
  const { id } = deps;
  const store = createStore<CaseState>(EMPTY_CASE);
  const outbox = createOutbox(deps.newKey);
  const life = createLife(deps.account);
  let open = false;
  let front = true;
  let reading = false;
  // Counts accepted replies: a read begun before one is out of date.
  let sent = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pause = () => clearTimeout(timer);
  /** After another sign-in nothing of the owner's stays. */
  const drop = () => {
    if (!life.lost()) return;
    outbox.clear();
    store.set(EMPTY_CASE);
  };
  const schedule = () => {
    pause();
    const { status, thread } = store.get();
    if (!open || !front || !id || status === 'notFound' || (thread && finished(thread))) return;
    timer = setTimeout(() => void load(), POLL_MS);
  };

  async function load() {
    if (reading || !open || !front || !id) return;
    pause();
    if (!life.owned()) {
      timer = setTimeout(() => void load(), SESSION_WAIT_MS);
      return;
    }
    const current = life.mark();
    if (!current()) return drop();
    reading = true;
    const before = sent;
    try {
      const [thread, writable] = await Promise.all([request((signal) => deps.help.get(id, signal)), writesOn(deps.club)]);
      if (current() && before === sent && thread.id === id) store.patch({ status: 'ready', thread, writable, loadError: undefined });
    } catch (e) {
      if (current()) {
        if (errorIs(e, { code: 'NOT_FOUND' })) store.set({ ...EMPTY_CASE, status: 'notFound' });
        else if (!store.get().thread) store.patch({ status: 'error', loadError: loadProblem(e) });
      }
    }
    // A read for a screen that has since closed leaves the next showing alone.
    if (!current()) return drop();
    reading = false;
    schedule();
  }

  const canReply = (): boolean => {
    const { thread, writable } = store.get();
    return writable && thread !== undefined && takesReplies(thread);
  };

  return {
    store,
    load,
    canReply,
    start() {
      life.open();
      open = true;
      reading = false;
      if (!id) store.set({ ...EMPTY_CASE, status: 'notFound' });
      void load();
    },
    stop() {
      open = false;
      life.close();
      pause();
      outbox.clear();
      store.set(EMPTY_CASE);
    },
    setForeground(next) {
      if (next === front) return;
      front = next;
      if (front) void load();
      else pause();
    },
    setText(text) {
      if (!store.get().sending) store.patch({ text, error: undefined });
    },
    async send() {
      const { text, sending } = store.get();
      const body = text.trim();
      if (!id || sending || !canReply() || !sendable(body)) return;
      const current = life.mark();
      if (!current()) return drop();
      const attempt = outbox.take(body);
      store.patch({ sending: true, error: undefined });
      try {
        const message = await request((signal) => deps.help.reply(id, body, attempt.key, signal));
        if (!current()) return drop();
        sent += 1;
        outbox.done(body);
        const thread = store.get().thread!;
        const shown = thread.messages.some((m) => m.from === message.from && m.at === message.at && m.text === message.text);
        store.patch({ sending: false, text: '', failed: undefined, thread: shown ? thread : { ...thread, messages: [...thread.messages, message] } });
      } catch (e) {
        if (!current()) return drop();
        const error = sendProblem(e, attempt, 'helpCases.error.replyLimit');
        store.patch({ sending: false, error, failed: body, ...(error === 'helpCases.error.off' ? { writable: false } : {}) });
        if (unknownOutcome(e) || error === 'helpCases.error.conflict') void load();
      }
    },
  };
}
