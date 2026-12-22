// The member's help cases (T-1859, REQ-MKT-001, T-1858's operations): the list with a new case, and one case with its replies.
// What is typed lives in memory only and goes when the screen closes: nothing of a draft or a message is stored or logged.
// A send with no answer may have arrived, so the same words go again under the same Idempotency-Key. Messages are untrusted text.
import { errorIs, type ClubApi, type HelpApi, type HelpCase, type HelpCaseKind, type HelpCaseThread } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';

export const POLL_MS = 15_000;
export const MAX_MESSAGE = 500;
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

/** Whether Help lists "Write to us": the flag is on, or the member already has a case to read. */
export async function helpCasesListed(deps: { club: ClubApi; help: HelpApi }): Promise<boolean> {
  const on = await deps.club.getCapabilities().then((c) => c.features[FLAG] === true, () => false);
  return on || deps.help.list().then((p) => p.items.length > 0, () => false);
}

/** Writes are offered unless the API says the flag is off; when that cannot be read, the API's own answer decides. */
const writesOn = (club: ClubApi): Promise<boolean> => club.getCapabilities().then((c) => c.features[FLAG] === true, () => true);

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

/** Whose screen this is: `open` marks a new showing, and an answer for an earlier one, or for another sign-in, is dropped. */
function createLife(account: () => string | undefined) {
  let shown = 0;
  let owner: string | undefined;
  return {
    open() {
      shown += 1;
      owner = account();
    },
    close: () => void (shown += 1),
    mark: (): (() => boolean) => {
      const at = shown;
      return () => at === shown && owner !== undefined && account() === owner;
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

  async function load() {
    const current = life.mark();
    try {
      const [page, writable] = await Promise.all([deps.help.list(), writesOn(deps.club)]);
      if (current()) store.patch({ status: 'ready', items: page.items, nextCursor: page.nextCursor, writable, loadError: undefined });
    } catch (e) {
      if (current()) store.patch({ status: store.get().status === 'ready' ? 'ready' : 'error', loadError: loadProblem(e) });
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
      outbox.clear();
      store.set(EMPTY_CASES);
    },
    async more() {
      const { nextCursor, loadingMore } = store.get();
      if (!nextCursor || loadingMore) return;
      const current = life.mark();
      store.patch({ loadingMore: true, loadError: undefined });
      try {
        const page = await deps.help.list(nextCursor);
        if (!current()) return;
        const items = store.get().items;
        store.patch({ loadingMore: false, items: [...items, ...page.items.filter((c) => !items.some((x) => x.id === c.id))], nextCursor: page.nextCursor });
      } catch (e) {
        if (current()) store.patch({ loadingMore: false, loadError: loadProblem(e) });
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
      if (sending || !writable || !sendable(text)) return;
      const current = life.mark();
      const body = JSON.stringify([kind, text]);
      const attempt = outbox.take(body);
      store.patch({ sending: true, error: undefined });
      try {
        const made = await deps.help.open({ kind, message: text }, attempt.key);
        if (!current()) return;
        outbox.done(body);
        store.patch({ sending: false, form: false, text: '', failed: undefined });
        deps.router.push(href('/help/case', { id: made.id }));
      } catch (e) {
        if (!current()) return;
        const error = sendProblem(e, attempt, 'helpCases.error.openLimit');
        store.patch({ sending: false, error, failed: text, ...(error === 'helpCases.error.off' ? { writable: false, form: false } : {}) });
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
  const schedule = () => {
    pause();
    const { status, thread } = store.get();
    if (!open || !front || !id || status === 'notFound' || (thread && finished(thread))) return;
    timer = setTimeout(() => void load(), POLL_MS);
  };

  async function load() {
    const current = life.mark();
    if (reading || !open || !front || !id || !current()) return;
    reading = true;
    pause();
    const before = sent;
    try {
      const [thread, writable] = await Promise.all([deps.help.get(id), writesOn(deps.club)]);
      if (current() && before === sent && thread.id === id) store.patch({ status: 'ready', thread, writable, loadError: undefined });
    } catch (e) {
      if (current()) {
        if (errorIs(e, { code: 'NOT_FOUND' })) store.set({ ...EMPTY_CASE, status: 'notFound' });
        else if (!store.get().thread) store.patch({ status: 'error', loadError: loadProblem(e) });
      }
    }
    // A read for a screen that has since closed leaves the next showing alone.
    if (!current()) return;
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
      if (!id || sending || !canReply() || !sendable(text)) return;
      const current = life.mark();
      const attempt = outbox.take(text);
      store.patch({ sending: true, error: undefined });
      try {
        const message = await deps.help.reply(id, text, attempt.key);
        if (!current()) return;
        sent += 1;
        outbox.done(text);
        const thread = store.get().thread!;
        const shown = thread.messages.some((m) => m.from === message.from && m.at === message.at && m.text === message.text);
        store.patch({ sending: false, text: '', failed: undefined, thread: shown ? thread : { ...thread, messages: [...thread.messages, message] } });
      } catch (e) {
        if (!current()) return;
        const error = sendProblem(e, attempt, 'helpCases.error.replyLimit');
        store.patch({ sending: false, error, failed: text, ...(error === 'helpCases.error.off' ? { writable: false } : {}) });
        if (unknownOutcome(e) || error === 'helpCases.error.conflict') void load();
      }
    },
  };
}
