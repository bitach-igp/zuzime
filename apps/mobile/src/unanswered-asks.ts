// One key for one ask until its answer is known (T-1959, REQ-PAY-004, REQ-PAY-005). The server answers a repeat of an Idempotency-Key with
// what the first call made, so an ask whose answer was lost goes out again under the same key. Nothing here knows what is asked for: a
// screen names the `kind` and lists what makes two presses the same ask (the `intent`), in one order and one spelling.
//
// The keys live in memory for the run, outside any screen: at most 20, for one member. Sign-out empties them (the root layout). Nothing is
// written to the device or to a log.
import { definiteRefusal, errorIs } from './api.ts';
import { createStore, type Store } from './model.ts';

export interface Ask {
  member: string;
  kind: string;
  intent: readonly string[];
}

interface OpenAsk {
  member: string;
  kind: string;
  intent: string;
  key: string;
}

/** A throw that says what became of the key: the server's own refusal. A 408, a 429 and a 409 other than the key's own leave it open. */
export function keyEnds(e: unknown): boolean {
  const refusal = definiteRefusal(e);
  if (!refusal || errorIs(e, { status: 429 })) return false;
  return !errorIs(e, { status: 409 }) || refusal.code === 'IDEMPOTENCY_CONFLICT';
}

const MAX_OPEN = 20;

export interface UnansweredAsks {
  /** Changes when a key opens or goes, for a screen to follow. */
  store: Store<{ items: readonly OpenAsk[] }>;
  /** Whether this member has any ask of this kind without an answer. */
  open(member: string, kind: string): boolean;
  /** The key this very ask is open under. */
  keyOf(ask: Ask): string | undefined;
  /**
   * Runs `call` under the ask's open key, or under a new one kept before the call starts. The key goes when `readable` accepts what came back,
   * or on a throw that `keyEnds`. Anything else, an answer that is not `readable` included, throws and keeps it.
   */
  send<T>(ask: Ask, newKey: () => string, call: (key: string) => Promise<T>, readable: (answer: T) => boolean): Promise<T>;
  clear(): void;
}

export function createUnansweredAsks(): UnansweredAsks {
  const store = createStore<{ items: readonly OpenAsk[] }>({ items: [] });
  const keyOf = ({ member, kind, intent }: Ask) => {
    const text = JSON.stringify(intent);
    return store.get().items.find((x) => x.member === member && x.kind === kind && x.intent === text)?.key;
  };
  const hold = (ask: Ask, newKey: () => string): string => {
    const held = keyOf(ask);
    if (held !== undefined) return held;
    const key = newKey();
    const mine = store.get().items.filter((x) => x.member === ask.member);
    store.set({ items: [...mine, { member: ask.member, kind: ask.kind, intent: JSON.stringify(ask.intent), key }].slice(-MAX_OPEN) });
    return key;
  };
  /** By key, never by intent: a late answer must not end the key of a later ask. */
  const end = (key: string) => {
    const { items } = store.get();
    if (items.some((x) => x.key === key)) store.set({ items: items.filter((x) => x.key !== key) });
  };
  return {
    store,
    keyOf,
    open: (member, kind) => store.get().items.some((x) => x.member === member && x.kind === kind),
    async send(ask, newKey, call, readable) {
      const key = hold(ask, newKey);
      try {
        const answer = await call(key);
        if (!readable(answer)) throw new Error('The answer could not be read');
        end(key);
        return answer;
      } catch (e) {
        if (keyEnds(e)) end(key);
        throw e;
      }
    },
    clear: () => store.set({ items: [] }),
  };
}

/**
 * One screen's presses. While an ask of the same kind has no answer, a press for another intent is held back once, so the member reads
 * what the screen says before a second ask goes out: `false` means make no call now, and the same press again answers `true`.
 */
export function createAskGate(asks: UnansweredAsks): (ask: Ask) => boolean {
  let warned: string | undefined;
  return (ask) => {
    if (asks.keyOf(ask) !== undefined || !asks.open(ask.member, ask.kind)) {
      warned = undefined;
      return true;
    }
    const text = JSON.stringify(ask);
    if (warned === text) return true;
    warned = text;
    return false;
  };
}

/** The app's one set of open keys. */
export const unansweredAsks = createUnansweredAsks();
