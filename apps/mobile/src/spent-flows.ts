// The passes through the pay flow whose send or request has left the phone (T-1957, REQ-PAY-005). An address carries its pass's id; a
// pay screen opened from an address whose id is not good starts without its amount, so going back, going forward, a reload or an old
// link never offers the same payment again.
//
// An id is good only for the member it was issued to, in the run that issued it: the run keeps that in memory, so another member of this
// device finds nothing filled, and after a reload nothing is offered. A store that cannot be read does not stop an id of this run.
//
// One record for each member on this device: ids, the time each was kept and whether it was answered. No amount, name, person or note.
// At most 20 ids, each for 24 hours. Sign-out does not touch it: the same member signing in again must still find it. Nothing here sends.
import { isUuidShape, uuidv7Time } from '@zuz/domain';
import type { InstallIdStore } from './session.ts';

/**
 * `stale`: the id cannot be trusted (missing, malformed, too old, behind the line, or not issued to this member in this run).
 * `unreadable`: the record cannot be read, so what became of an id from an earlier run is not known.
 */
export type FlowCheck = 'free' | 'unanswered' | 'answered' | 'stale' | 'unreadable';

export interface SpentFlows {
  /** A new pass of `partyId` in this run. */
  issue(partyId: string, id: string): void;
  check(partyId: string, id: string | undefined): FlowCheck;
  /** Call just before the first byte of a send or a request. */
  mark(partyId: string, id: string): void;
  answered(partyId: string, id: string): void;
  /** Only for a definite refusal: nothing was sent. */
  release(partyId: string, id: string): void;
}

const MAX_IDS = 20;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** The secure store allows only these in a name. */
const PARTY = /^[A-Za-z0-9._-]+$/;

type Item = [id: string, at: number, answered: 0 | 1];
/** `line`: the time kept from the last id dropped for room. An id made at or before it counts as spent. */
interface Kept {
  line: number;
  items: Item[];
}

const isItem = (v: unknown): v is Item => Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'number' && (v[2] === 0 || v[2] === 1);
function parse(text: string): Kept | undefined {
  try {
    const v = JSON.parse(text) as Partial<Kept> | null;
    return v && typeof v.line === 'number' && Array.isArray(v.items) && v.items.every(isItem) ? { line: v.line, items: v.items } : undefined;
  } catch {
    return undefined;
  }
}

/** `store`: the secure store on a phone, the browser's storage on web; with none, only an id of this run is good. */
export function createSpentFlows(store: InstallIdStore | undefined, now: () => Date = () => new Date()): SpentFlows {
  /** The ids of this run: whose each is, and what this run did with it. */
  const run = new Map<string, { party: string; state?: 'unanswered' | 'answered' | undefined }>();
  /** Records the store would not take, for this run. */
  const unsaved = new Map<string, Kept>();
  const nameOf = (partyId: string): string | undefined => (PARTY.test(partyId) ? `zuz.spentFlows.${partyId}` : undefined);

  const put = (name: string, kept: Kept): void => {
    const text = JSON.stringify(kept);
    try {
      store?.setItem(name, text);
      if (store?.getItem(name) === text) return void unsaved.delete(name);
    } catch {
      // kept below
    }
    unsaved.set(name, kept);
  };

  /** Undefined: the record cannot be read. A damaged one is replaced by a line at this moment, so the next pass works. */
  const read = (name: string): Kept | undefined => {
    let text: string | null | undefined;
    try {
      if (!store) return undefined;
      text = store.getItem(name);
    } catch {
      return undefined;
    }
    const held = unsaved.get(name);
    if (held) return held;
    if (text === null || text === undefined || text === '') return { line: 0, items: [] };
    const kept = parse(text);
    if (!kept) put(name, { line: now().getTime(), items: [] });
    return kept;
  };

  const change = (partyId: string, edit: (items: Item[]) => Item[]): void => {
    const name = nameOf(partyId);
    if (!name) return;
    const at = now().getTime();
    // The second read is the line a damaged record was just replaced by. With no record to read, what was spent before is not known:
    // the line is this moment.
    const kept = read(name) ?? read(name) ?? { line: at, items: unsaved.get(name)?.items ?? [] };
    const items = edit(kept.items.filter((i) => at - i[1] <= MAX_AGE_MS));
    const dropped = items.splice(0, Math.max(0, items.length - MAX_IDS));
    put(name, { line: Math.max(kept.line, ...dropped.map((i) => i[1])), items });
  };

  return {
    issue: (partyId, id) => void run.set(id, { party: partyId }),
    check(partyId, id) {
      const name = nameOf(partyId);
      if (!name || id === undefined || !isUuidShape(id) || id[14] !== '7') return 'stale';
      const made = uuidv7Time(id);
      if (now().getTime() - made > MAX_AGE_MS) return 'stale';
      const here = run.get(id);
      if (here && here.party !== partyId) return 'stale';
      const kept = read(name);
      // With no record to read, what this run knows of its own ids decides.
      if (!kept) return here ? (here.state ?? 'free') : 'unreadable';
      const item = kept.items.find((i) => i[0] === id);
      if (item) return item[2] === 1 ? 'answered' : 'unanswered';
      return here && made > kept.line ? (here.state ?? 'free') : 'stale';
    },
    mark(partyId, id) {
      run.set(id, { party: partyId, state: 'unanswered' });
      change(partyId, (items) => [...items.filter((i) => i[0] !== id), [id, now().getTime(), 0]]);
    },
    answered(partyId, id) {
      run.set(id, { party: partyId, state: 'answered' });
      change(partyId, (items) => items.map((i): Item => (i[0] === id ? [i[0], i[1], 1] : i)));
    },
    release(partyId, id) {
      run.set(id, { party: partyId });
      change(partyId, (items) => items.filter((i) => i[0] !== id));
    },
  };
}

let bound = createSpentFlows(undefined);
/** The app's one record. The root layout binds it to this platform's store, as it binds `pendingLoad`; unbound, only an id of this run is good. */
export const spentFlows: SpentFlows & { bind(store: InstallIdStore | undefined, now?: () => Date): void } = {
  bind: (store, now) => void (bound = createSpentFlows(store, now)),
  issue: (p, id) => bound.issue(p, id),
  check: (p, id) => bound.check(p, id),
  mark: (p, id) => bound.mark(p, id),
  answered: (p, id) => bound.answered(p, id),
  release: (p, id) => bound.release(p, id),
};
