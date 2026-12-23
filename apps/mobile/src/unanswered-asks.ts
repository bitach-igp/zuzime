// One key for one ask until its answer is known (T-1959, T-1962, REQ-PAY-004, REQ-PAY-005, REQ-FX-001, REQ-ESIM-001). The server answers a repeat of an Idempotency-Key with
// what the first call made, so an ask whose answer was lost goes out again under the same key. Nothing here knows what is asked for: a
// screen names the `kind` and lists what makes two presses the same ask (the `intent`), in one order and one spelling.
//
// A key ends on an answer. A try that says it made nothing (a refusal, a passkey not given) speaks for itself only, so it ends the key only
// when no other try under it is unknown: out, or never answered. A refusal can come before the server looks for what the key already made.
//
// The keys live in memory for the run, outside any screen: for one member, at most 20 of a kind, and no open one is ever dropped for room.
// Sign-out empties them (the root layout). Nothing is written to the device or to a log.
import { definiteRefusal, errorIs } from './api.ts';
import { createStore, type Store } from './model.ts';
import { NoPasskey, PasskeyCancelled } from './passkeys.ts';

export interface Ask {
  member: string;
  kind: string;
  intent: readonly string[];
}

interface Words {
  member: string;
  kind: string;
  intent: string;
}

interface OpenAsk extends Words {
  key: string;
  /** Tries under this key that may have made something: out now, or never answered. */
  tries: number;
}

/** An ask answered where no screen could say so. */
interface Landed extends Words {
  key: string;
  /** What the sender left to be said of it, when it names one. */
  word?: string | undefined;
}

export interface Untold {
  key: string;
  intent: readonly string[];
  word: string;
}

/** How a key ended: on an answer, or on a throw. */
export type Ending<T> = { answer: T } | { error: unknown };

interface Kept {
  items: readonly OpenAsk[];
  /** Asks answered after their screen was left, until a screen has shown it. */
  landed: readonly Landed[];
}

/**
 * A throw that says this try made nothing: the server's own refusal, or a passkey cancelled or missing, which stops a call before it leaves.
 * A 408, a 429 and a 409 other than the key's own say nothing.
 */
export function madeNothing(e: unknown): boolean {
  if (e instanceof PasskeyCancelled || e instanceof NoPasskey) return true;
  const refusal = definiteRefusal(e);
  if (!refusal) return false;
  if (errorIs(e, { status: 429 })) return false;
  return !errorIs(e, { status: 409 }) || refusal.code === 'IDEMPOTENCY_CONFLICT';
}

/** A word that says nothing was made of the ask: it holds no press. */
export const NOTHING_MADE = 'unmade';
const MAX_OPEN = 20;
/** How long what a screen has just said stays unpassable: a fast second tap is not a read one. */
export const READ_MS = 1000;

export interface SendOptions<T = unknown> {
  /** A throw that settles the ask: the key goes, whatever other tries are out. */
  final?: (e: unknown) => boolean;
  /** A throw that says this try made nothing, beyond those `madeNothing` knows (an expired quote answers 409). */
  refused?: (e: unknown) => boolean;
  /** On `IDEMPOTENCY_CONFLICT`: keep the key, with the try not counted out. The default drops it. */
  keepOnConflict?: boolean;
  /** Whether the screen that sends has been left by the time the answer comes. */
  gone?: () => boolean;
  /** What to say later of how the key ended, when the screen was left. */
  word?: (ending: Ending<T>) => string;
}

export interface UnansweredAsks {
  /** Changes when a key opens or goes, or word of one is left or seen, for a screen to follow. */
  store: Store<Kept>;
  /** Whether this member has any ask of this kind without an answer. */
  open(member: string, kind: string): boolean;
  /** The key this very ask is open under. */
  keyOf(ask: Ask): string | undefined;
  /** No room: this ask has no key yet and 20 of its kind are open. `send` would throw without calling. */
  full(ask: Ask): boolean;
  /**
   * Runs `call` under the ask's open key, or under a new one kept before the call starts. The key goes when `readable` accepts what came back,
   * on a throw the caller calls final, on `IDEMPOTENCY_CONFLICT` unless the caller keeps it, or on a throw that made nothing when no
   * other try is unknown. Anything else throws and keeps it.
   */
  send<T>(ask: Ask, newKey: () => string, call: (key: string) => Promise<T>, readable: (answer: T) => boolean, options?: SendOptions<T>): Promise<T>;
  /** The answer to this key was learned another way. `unseen` leaves word for the next screen, if the key was still open. */
  settle(key: string, unseen?: boolean, word?: string): void;
  /** The words still owed to this member of asks of this kind. */
  words(member: string, kind: string): readonly Untold[];
  /** The word of this key was said. */
  told(key: string): void;
  /** Word was left that an ask of this kind was answered and nobody has seen it. */
  landed(member: string, kind: string): boolean;
  /** The same, for these very words, unless what was left says that nothing was made. */
  landedSame(ask: Ask): boolean;
  /** A screen showed the word for this kind. */
  seen(member: string, kind: string): void;
  clear(): void;
}

export function createUnansweredAsks(): UnansweredAsks {
  const store = createStore<Kept>({ items: [], landed: [] });
  const wordsOf = ({ member, kind, intent }: Ask): Words => ({ member, kind, intent: JSON.stringify(intent) });
  const same = (a: Words, b: Words) => a.member === b.member && a.kind === b.kind && a.intent === b.intent;
  const find = (ask: Ask) => {
    const words = wordsOf(ask);
    return store.get().items.find((x) => same(x, words));
  };
  const full = (ask: Ask) => !find(ask) && store.get().items.filter((x) => x.member === ask.member && x.kind === ask.kind).length >= MAX_OPEN;
  /** One more try under the ask's key, which is made now if there is none. */
  const hold = (ask: Ask, newKey: () => string): string => {
    if (full(ask)) throw new Error('Too many asks without an answer');
    const words = wordsOf(ask);
    const held = find(ask);
    const key = held?.key ?? newKey();
    const { items, landed } = store.get();
    const mine = items.filter((x) => x.member === ask.member);
    store.set({
      items: held ? mine.map((x) => (x.key === key ? { ...x, tries: x.tries + 1 } : x)) : [...mine, { ...words, key, tries: 1 }],
      // Sent again, so it is no longer unseen.
      landed: landed.filter((x) => x.member === ask.member && !same(x, words)),
    });
    return key;
  };
  /** By key, never by intent: a late answer must not end the key of a later ask. */
  const end = (key: string): OpenAsk | undefined => {
    const { items, landed } = store.get();
    const gone = items.find((x) => x.key === key);
    if (gone) store.set({ items: items.filter((x) => x.key !== key), landed });
    return gone;
  };
  /** This try made nothing: the key goes only if no other one may have made something. */
  const endTry = (key: string): OpenAsk | undefined => {
    const { items, landed } = store.get();
    const held = items.find((x) => x.key === key);
    if (!held) return undefined;
    if (held.tries <= 1) return end(key);
    store.set({ items: items.map((x) => (x === held ? { ...x, tries: x.tries - 1 } : x)), landed });
    return undefined;
  };
  const leave = ({ member, kind, intent, key }: OpenAsk, word?: string) => {
    const { items, landed } = store.get();
    // The limit is each kind's own, so that a word of one kind is never pushed out by another's.
    const ofKind = landed.filter((x) => x.kind === kind);
    const oldest = ofKind.length >= MAX_OPEN ? ofKind[0] : undefined;
    store.set({ items, landed: [...landed.filter((x) => x !== oldest), { member, kind, intent, key, word }] });
  };
  const told = (key: string) => {
    const { items, landed } = store.get();
    const left = landed.filter((x) => x.key !== key);
    if (left.length !== landed.length) store.set({ items, landed: left });
  };
  const settle = (key: string, unseen = false, word?: string) => {
    const ended = end(key);
    if (ended && unseen) leave(ended, word);
  };
  const landedFor = (member: string, kind: string) => (x: Words) => x.member === member && x.kind === kind;
  return {
    store,
    full,
    settle,
    told,
    words: (member, kind) => store.get().landed.flatMap((x) => (landedFor(member, kind)(x) && x.word !== undefined ? [{ key: x.key, intent: JSON.parse(x.intent) as string[], word: x.word }] : [])),
    keyOf: (ask) => find(ask)?.key,
    open: (member, kind) => store.get().items.some((x) => x.member === member && x.kind === kind),
    async send(ask, newKey, call, readable, options = {}) {
      const key = hold(ask, newKey);
      /** The key ended: a screen that was left is owed the word of it. */
      const over = (ended: OpenAsk | undefined, ending: Ending<Awaited<ReturnType<typeof call>>>) => {
        // Without words of its own a caller is told only of answers: a key ended by a refusal made nothing to check.
        if (ended && options.gone?.() && (options.word || 'answer' in ending)) leave(ended, options.word?.(ending));
      };
      try {
        const answer = await call(key);
        if (!readable(answer)) throw new Error('The answer could not be read');
        over(end(key), { answer });
        // This screen has the answer now, also one that another try under the key had left word of.
        if (!options.gone?.()) told(key);
        return answer;
      } catch (e) {
        if (options.final?.(e)) over(end(key), { error: e });
        else if (errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' }) && definiteRefusal(e)) {
          // By default the key names something else, so nothing of this ask is under it, whatever the other tries did.
          if (!options.keepOnConflict) over(end(key), { error: e });
        } else if (madeNothing(e) || options.refused?.(e)) over(endTry(key), { error: e });
        throw e;
      }
    },
    landed: (member, kind) => store.get().landed.some(landedFor(member, kind)),
    landedSame: (ask) => {
      const words = wordsOf(ask);
      return store.get().landed.some((x) => same(x, words) && x.word !== NOTHING_MADE);
    },
    seen(member, kind) {
      const { items, landed } = store.get();
      const left = landed.filter((x) => !landedFor(member, kind)(x));
      if (left.length !== landed.length) store.set({ items, landed: left });
    },
    clear: () => store.set({ items: [], landed: [] }),
  };
}

export interface AskGate {
  /** `false`: make no call now; the screen has something the member has to read first. */
  press(ask: Ask): boolean;
  /** The screen has just said something new: no press passes until it could be read. */
  pause(): void;
}

/**
 * One screen's presses. A press is held back once when it is for another intent while an ask of the same kind has no answer, or for words
 * that were answered without the member seeing it. The same press passes after `READ_MS`; a faster one does not.
 */
export function createAskGate(asks: UnansweredAsks, now: () => number = Date.now): AskGate {
  let warned: string | undefined;
  let saidAt = Number.NEGATIVE_INFINITY;
  return {
    press(ask) {
      const at = now();
      // A clock moved back counts as time passed: it must not hold presses until it catches up.
      if (at >= saidAt && at - saidAt < READ_MS) return false;
      const another = asks.keyOf(ask) === undefined && asks.open(ask.member, ask.kind);
      if (!another && !asks.landedSame(ask)) {
        warned = undefined;
        return true;
      }
      const text = JSON.stringify(ask);
      if (warned === text) return true;
      warned = text;
      saidAt = at;
      return false;
    },
    pause() {
      saidAt = now();
    },
  };
}

/** The app's one set of open keys. */
export const unansweredAsks = createUnansweredAsks();
