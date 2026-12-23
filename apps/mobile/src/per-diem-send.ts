// A send from the member's per-diem, with no screen (T-1937, REQ-PAY-001, REQ-PAY-005): one Idempotency-Key for one intent, kept
// until the server says what happened under it, and a lock on the member's other money from this device while it has not.
//
// A key is open from the moment it is written until THIS run has an answer for it. Memory and the device's record are both read:
// a key this run saw stays open here when the record loses it, and another tab's key is held beside it, never over it.
//
// What a press led to is kept here until a screen acknowledges it, since that screen may be gone when the answer comes: no new send
// starts meanwhile. A "sent" or "look" key also stays on the record until then, so a new run is locked and asks the server again.
import { createContext, useContext } from 'react';
import { uuidv7 } from '@zuz/domain';
import type { ApiProblem, Schemas } from '@zuz/sdk';
import { definiteRefusal, SEND_CALL_TIMEOUT_MS, SendNotStarted, subjectOf, type PerDiemApi, type PerDiemSend, type PerDiemSendApi } from './api.ts';
import { createStore, type Store } from './model.ts';
import type { OpenSend, OpenSends } from './open-send.ts';
import type { Session } from './session.ts';

/** What the member typed: the source and the whole request body. The source, recipient, amount and note make the intent. */
export interface SendIntent {
  enrolmentId: string;
  body: Schemas['TransferRequest'];
}

/** What a screen shows before anything is pressed. `kept`: the oldest outcome no screen has acknowledged yet; show it. */
export type SendLock = { state: 'signed_out' } | (Standing & { kept?: Kept });
type Standing =
  | { state: 'free' }
  | { state: 'busy' }
  /** A send got no answer: no other money from this device. `retry`: "Try again" is offered beside "Check and stop". */
  | { state: 'locked'; retry: boolean }
  /** No per-diem send; the club purse is free. */
  | { state: 'unreadable'; clearable: boolean }
  /** The server answered, and the record still holds the key: no per-diem send until it can be written; the club purse is free. */
  | { state: 'unwritable' };

/** The outcomes that settle a key, or say nothing was sent: kept until acknowledged. */
export type FinalOutcome = Extract<SendOutcome, { kind: 'sent' | 'nothing_sent' | 'one_settled' | 'look' }>;
export interface Kept {
  id: number;
  outcome: FinalOutcome;
}

/** What one press led to. */
export type SendOutcome =
  | { kind: 'sent'; send: PerDiemSend; lookFirst?: true }
  /**
   * Said only when no key is open. `lookFirst`: another payment may have been made, so look at the activity list first. On web it is
   * on every answer with no money sent, this one and a `sent` whose send ended unpaid; on a phone, where the record had moved on or
   * the key was found on it.
   */
  | { kind: 'nothing_sent'; problem?: ApiProblem; lookFirst?: true }
  /** One key is settled with nothing sent under it, and another is still unanswered. */
  | { kind: 'one_settled' }
  /** The key names another operation: look at the activity list before sending again. */
  | { kind: 'look' }
  | { kind: 'no_answer' }
  /** A 4xx that settles nothing: its own words, and the key is kept. */
  | { kind: 'refused'; problem: ApiProblem }
  /** 429 to "Check and stop": try again in a minute. */
  | { kind: 'wait' }
  /** Refused, or not tried, because a key is open. */
  | { kind: 'locked' }
  /** No new send before the member has seen this. */
  | { kind: 'unseen'; kept: Kept }
  /** Sends under way that the member has not confirmed: show them, then call again with their ids. */
  | { kind: 'confirm'; sends: readonly PerDiemSend[] }
  | { kind: 'check_failed' }
  | { kind: 'unreadable'; clearable: boolean }
  | { kind: 'unwritable' }
  | { kind: 'cleared' }
  | { kind: 'nothing_to_do' }
  | { kind: 'busy' }
  | { kind: 'no_locks' }
  | { kind: 'signed_out' };

/** `pass` rejects with this, and makes no call. */
export class SendBlocked extends Error {
  readonly why: 'locked' | 'unseen' | 'busy' | 'signed_out';
  constructor(why: 'locked' | 'unseen' | 'busy' | 'signed_out') {
    super('No money can be sent from this device now');
    this.name = 'SendBlocked';
    this.why = why;
  }
}

/** The part of the browser's `navigator.locks` used here. */
export interface WebLocks {
  request<T>(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface PerDiemSends {
  /** The signed-in member's state, as last read; `refresh` reads it again (a screen calls it when it opens). */
  store: Store<SendLock>;
  refresh(): SendLock;
  /** `seen`: the ids of the sends the member confirmed this is another payment to. The same intent as an open one is a retry. */
  send(intent: SendIntent, seen?: readonly string[]): Promise<SendOutcome>;
  /** "Try again": the body first sent, under its key. */
  retry(): Promise<SendOutcome>;
  /** "Check and stop", for ONE open key each press. It needs a signed-in member and a connection, and no write. */
  checkAndStop(): Promise<SendOutcome>;
  clearUnreadable(seen?: readonly string[]): Promise<SendOutcome>;
  /** The screen showed `kept` and the member dismissed it. False when it could not be done now, or nothing has that id. */
  acknowledge(id: number): Promise<boolean>;
  /**
   * Nothing here can tell that no other payment was made in this outcome's place: on web, or its key was found on the record. A screen
   * that shows its send in a later state with no money sent asks the member to look first, whatever the outcome said when it came.
   */
  doubts(outcome: FinalOutcome): boolean;
  /**
   * A purse send or paying a request: made only with no key of this member open, no outcome unseen and, on web, no press under way in
   * another tab, else it rejects with `SendBlocked`. It holds the send's browser lock while the call is out.
   */
  pass<T>(call: () => Promise<T>): Promise<T>;
  /** On sign-out: the typed intents go, the keys stay. */
  dropIntents(): void;
}

export interface PerDiemSendsOptions {
  api: Pick<PerDiemApi & PerDiemSendApi, 'list' | 'sends' | 'send' | 'closeSendKey'>;
  openSends: OpenSends;
  session: Session;
  /** A phone has one screen stack and needs no lock; on web the browser's locks, and with none no per-diem send starts. */
  locks: 'one_screen' | WebLocks | undefined;
  newKey?: () => string;
}

interface Held {
  key: string;
  intent?: SendIntent | undefined;
  /** A call under this key may have reached the server and has no answer. A key found on the device counts as one. */
  unanswered: boolean;
  /** A retry found the record no longer holding this key and wrote it back. */
  moved?: true;
  /** Read off the record, not made by this run: it may have been answered for, and paid around, without being written off. */
  found?: true;
}
interface Member {
  open: Map<string, Held>;
  /** Keys the server has answered for in this run, whether or not the record could be written. */
  done: Set<string>;
  busy: boolean;
  /** Not acknowledged, oldest first. `key`: still on the record until then. */
  kept: (Kept & { key?: string })[];
  /** A key was settled and the record had moved on, or on web may have; said with the answer that leaves no key open. */
  moved: boolean;
}

/** A send in one of these states is over. Any other, an unknown one included, is under way. */
const ENDED: ReadonlySet<string> = new Set(['settled', 'returned', 'failed', 'cancelled']);
/** A send in one of these states took no money. */
const UNPAID: ReadonlySet<string> = new Set(['returned', 'failed', 'cancelled']);

const sameIntent = (a: SendIntent, b: SendIntent): boolean =>
  a.enrolmentId.toLowerCase() === b.enrolmentId.toLowerCase() &&
  a.body.toPartyId.toLowerCase() === b.body.toPartyId.toLowerCase() &&
  String(a.body.amount.minor) === String(b.body.amount.minor) &&
  a.body.amount.currency === b.body.amount.currency &&
  (a.body.note ?? '') === (b.body.note ?? '');

const otherOperation = (p: ApiProblem): boolean => p.status === 409 && p['reason'] === 'other_operation';

/** A read that never answers must not leave the service busy. */
async function inTime<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The read took too long')), SEND_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export function createPerDiemSends({ api, openSends, session, locks, newKey = () => uuidv7() }: PerDiemSendsOptions): PerDiemSends {
  const members = new Map<string, Member>();
  const store = createStore<SendLock>({ state: 'signed_out' });
  let outcomes = 0;
  /** The outcomes of keys found on the record. */
  const found = new WeakSet<SendOutcome>();
  /** Counts `dropIntents`: a press made before a sign-out starts nothing after it. */
  let signOuts = 0;
  const who = (): string | undefined => subjectOf(session.accessToken());
  const member = (partyId: string): Member => {
    let m = members.get(partyId);
    if (!m) members.set(partyId, (m = { open: new Map(), done: new Set(), busy: false, kept: [], moved: false }));
    return m;
  };

  /**
   * Reads the record and holds here any open key on it. `locked`: under the browser lock, where a key already answered for is
   * written off again; anywhere else nothing is written, since another tab may be writing.
   */
  const sync = (partyId: string, locked = false): OpenSend => {
    const m = member(partyId);
    let record = openSends.open(partyId);
    if (record.state !== 'open') return record;
    const { key } = record;
    if (!m.done.has(key)) {
      if (!m.open.has(key)) m.open.set(key, { key, unanswered: true, found: true });
    } else if (locked && !m.kept.some((k) => k.key === key)) {
      openSends.settle(partyId, key);
      record = openSends.open(partyId);
    }
    return record;
  };

  /** `remember` writes nothing over another key, so a retry is offered only while the record does not hold one. */
  const retryable = (m: Member, record: OpenSend): boolean => [...m.open.values()].some((h) => h.intent && !(record.state === 'open' && record.key !== h.key));

  const standing = (partyId: string): Standing => {
    const m = member(partyId);
    if (m.busy) return { state: 'busy' };
    const record = sync(partyId);
    if (m.open.size > 0) return { state: 'locked', retry: retryable(m, record) };
    if (record.state === 'unreadable') return { state: 'unreadable', clearable: record.clearable };
    // A key on the record that waits for its acknowledgement is as it should be.
    return record.state === 'open' && !m.kept.some((k) => k.key === record.key) ? { state: 'unwritable' } : { state: 'free' };
  };
  const view = (): SendLock => {
    const partyId = who();
    if (!partyId) return { state: 'signed_out' };
    const now = standing(partyId);
    const first = member(partyId).kept[0];
    return first ? { ...now, kept: { id: first.id, outcome: first.outcome } } : now;
  };
  const refresh = (): SendLock => {
    const next = view();
    const now = store.get();
    if (JSON.stringify(next) !== JSON.stringify(now)) store.set(next);
    return store.get();
  };

  /** One press at a time for a member: a second one, here or in another tab, is told "busy" and never queued. */
  async function press(withoutLocks: 'refuse' | 'run', work: (partyId: string) => Promise<SendOutcome>): Promise<SendOutcome> {
    const partyId = who();
    if (!partyId) return { kind: 'signed_out' };
    const m = member(partyId);
    if (m.busy) return { kind: 'busy' };
    m.busy = true;
    refresh();
    try {
      return await underLock(partyId, withoutLocks, () => work(partyId));
    } finally {
      m.busy = false;
      refresh();
    }
  }

  async function underLock(partyId: string, withoutLocks: 'refuse' | 'run', work: () => Promise<SendOutcome>): Promise<SendOutcome> {
    if (locks === 'one_screen') return work();
    let granted = false;
    if (locks) {
      try {
        return await locks.request(`zuz.perDiemSend.${partyId}`, { ifAvailable: true }, (lock) => {
          granted = true;
          return lock ? work() : Promise.resolve<SendOutcome>({ kind: 'busy' });
        });
      } catch (e) {
        if (granted) throw e;
      }
    }
    return withoutLocks === 'run' ? work() : { kind: 'no_locks' };
  }

  /**
   * The server has answered for this key. It is written off the record now, or with `hold` when its outcome is acknowledged.
   * True when the record no longer held it: another tab moved on, or it was lost.
   */
  const settle = (partyId: string, key: string, hold?: 'hold'): boolean => {
    const m = member(partyId);
    const record = openSends.open(partyId);
    const moved = m.open.get(key)?.moved === true || !(record.state === 'open' && record.key === key);
    m.open.delete(key);
    m.done.add(key);
    if (!hold) openSends.settle(partyId, key);
    if (moved) m.moved = true;
    return moved;
  };

  /** Keeps what a press led to until a screen acknowledges it. */
  const final = (partyId: string, outcome: FinalOutcome, key?: string): FinalOutcome => {
    const m = member(partyId);
    let said = outcome;
    // Tabs share only the record, and a purse request with no answer can land at any time: on web no tab can tell that nothing was
    // paid in this send's place.
    if (locks !== 'one_screen' && (said.kind === 'nothing_sent' || (said.kind === 'sent' && UNPAID.has(said.send.state)))) said = { ...said, lookFirst: true };
    if (m.open.size === 0) {
      if (m.moved && (said.kind === 'sent' || said.kind === 'nothing_sent')) said = { ...said, lookFirst: true };
      m.moved = false;
    }
    m.kept.push({ id: ++outcomes, outcome: said, ...(key ? { key } : {}) });
    return said;
  };

  /** Nothing was sent under `key`. That is all there is to say only when no other key is open. */
  const nothing = (partyId: string, key: string, problem?: ApiProblem): SendOutcome => {
    settle(partyId, key);
    sync(partyId, true);
    if (member(partyId).open.size > 0) return final(partyId, { kind: 'one_settled' });
    return final(partyId, { kind: 'nothing_sent', ...(problem ? { problem } : {}) });
  };

  /** A send, or another operation, holds the key: it stays on the record until the member has seen that. */
  const answered = (partyId: string, key: string, outcome: FinalOutcome): SendOutcome => {
    settle(partyId, key, 'hold');
    // Not `locked`: the outcome is not yet among the kept ones, which is what holds the key on the record.
    sync(partyId);
    return final(partyId, outcome, key);
  };

  async function call(partyId: string, held: Held & { intent: SendIntent }): Promise<SendOutcome> {
    const m = member(partyId);
    const before = openSends.open(partyId);
    if (held.unanswered && !(before.state === 'open' && before.key === held.key)) held.moved = true;
    // On the device before the call, or there is no call.
    if (!openSends.remember(partyId, held.key)) {
      // Never sent: written off should part of it have landed.
      if (!held.unanswered) {
        m.done.add(held.key);
        openSends.settle(partyId, held.key);
      }
      sync(partyId, true);
      return held.unanswered || m.open.size > 0 ? { kind: 'locked' } : final(partyId, { kind: 'nothing_sent' });
    }
    m.open.set(held.key, held);
    try {
      const send = await api.send(held.intent.enrolmentId, held.intent.body, held.key, partyId);
      return answered(partyId, held.key, { kind: 'sent', send });
    } catch (e) {
      if (e instanceof SendNotStarted) return held.unanswered ? { kind: 'locked' } : nothing(partyId, held.key);
      const problem = definiteRefusal(e);
      if (problem && otherOperation(problem)) return answered(partyId, held.key, { kind: 'look' });
      if (problem && !held.unanswered) return nothing(partyId, held.key, problem);
      held.unanswered = true;
      return problem ? { kind: 'refused', problem } : { kind: 'no_answer' };
    }
  }

  /** The sends of every per-diem the member holds, before a send or a clear that the record cannot vouch for. */
  async function underWay(seen: readonly string[]): Promise<SendOutcome | undefined> {
    try {
      const { items } = await inTime(api.list());
      const lists = await Promise.all(items.map((i) => inTime(api.sends(i.enrolmentId))));
      const sends = lists.flatMap((l) => l.items).filter((s) => !ENDED.has(s.state));
      return sends.some((s) => !seen.includes(s.id)) ? { kind: 'confirm', sends } : undefined;
    } catch {
      return { kind: 'check_failed' };
    }
  }

  return {
    store,
    refresh,

    send(intent, seen = []) {
      // Copied now: what is retried later is what was pressed.
      const pressed: SendIntent = { enrolmentId: intent.enrolmentId, body: JSON.parse(JSON.stringify(intent.body)) as SendIntent['body'] };
      const before = signOuts;
      return press('refuse', async (partyId) => {
        const record = sync(partyId, true);
        const open = [...member(partyId).open.values()];
        if (open.length > 0) {
          const same = open.find((h) => h.intent && sameIntent(h.intent, pressed));
          return same ? call(partyId, same as Held & { intent: SendIntent }) : { kind: 'locked' };
        }
        const unseen = member(partyId).kept[0];
        if (unseen) return { kind: 'unseen', kept: { id: unseen.id, outcome: unseen.outcome } };
        if (record.state === 'unreadable') return { kind: 'unreadable', clearable: record.clearable };
        if (record.state === 'open') return { kind: 'unwritable' };
        if (record.state === 'absent') {
          const stop = await underWay(seen);
          if (stop) return stop;
        }
        if (signOuts !== before || who() !== partyId) return { kind: 'signed_out' };
        return call(partyId, { key: newKey(), intent: pressed, unanswered: false });
      });
    },

    retry() {
      return press('refuse', async (partyId) => {
        sync(partyId, true);
        const open = [...member(partyId).open.values()];
        const held = open.find((h) => h.intent);
        if (held) return call(partyId, held as Held & { intent: SendIntent });
        return { kind: open.length > 0 ? 'locked' : 'nothing_to_do' };
      });
    },

    checkAndStop() {
      return press('run', async (partyId) => {
        const m = member(partyId);
        sync(partyId, true);
        const held = m.open.values().next().value;
        if (!held) return { kind: 'nothing_to_do' };
        try {
          const answer = await api.closeSendKey(held.key, partyId);
          if (answer.closed) {
            // A run before this one may have stopped it and failed to write it off.
            if (held.found) m.moved = true;
            return nothing(partyId, held.key);
          }
          const doubt = held.found === true && UNPAID.has(answer.send.state);
          const said = answered(partyId, held.key, { kind: 'sent', send: answer.send, ...(doubt ? { lookFirst: true as const } : {}) });
          if (held.found) found.add(said);
          return said;
        } catch (e) {
          const problem = definiteRefusal(e);
          if (problem && otherOperation(problem)) return answered(partyId, held.key, { kind: 'look' });
          // Kept, and behind any other key, which the next press asks about.
          m.open.delete(held.key);
          m.open.set(held.key, held);
          if (!problem) return { kind: 'no_answer' };
          return problem.status === 429 ? { kind: 'wait' } : { kind: 'refused', problem };
        }
      });
    },

    clearUnreadable(seen = []) {
      const before = signOuts;
      return press('refuse', async (partyId) => {
        const record = sync(partyId, true);
        if (member(partyId).open.size > 0) return { kind: 'locked' };
        if (record.state !== 'unreadable' || !record.clearable) return { kind: 'nothing_to_do' };
        const stop = await underWay(seen);
        if (stop) return stop;
        if (signOuts !== before || who() !== partyId) return { kind: 'signed_out' };
        openSends.clearUnreadable(partyId);
        const after = sync(partyId, true);
        return after.state === 'unreadable' ? { kind: 'unreadable', clearable: after.clearable } : { kind: 'cleared' };
      });
    },

    async acknowledge(id) {
      let taken = false;
      // It writes the record, so it takes the lock; with no locks no send can be writing it.
      await press('run', async (partyId) => {
        const m = member(partyId);
        const at = m.kept.findIndex((k) => k.id === id);
        if (at >= 0) {
          m.kept.splice(at, 1);
          sync(partyId, true);
          taken = true;
        }
        return { kind: 'nothing_to_do' };
      });
      return taken;
    },

    doubts: (outcome) => locks !== 'one_screen' || found.has(outcome),

    async pass(run) {
      const partyId = who();
      if (!partyId) throw new SendBlocked('signed_out');
      const m = member(partyId);
      const before = signOuts;
      const open = () => {
        // As in `send`: a press made before a sign-out, or for another member, starts nothing.
        if (signOuts !== before || who() !== partyId) throw new SendBlocked('signed_out');
        sync(partyId);
        refresh();
        if (m.open.size > 0) throw new SendBlocked('locked');
        if (m.kept.length > 0) throw new SendBlocked('unseen');
      };
      if (m.busy) throw new SendBlocked('busy');
      open();
      if (locks === 'one_screen' || !locks) return run();
      // A send's own lock, whatever the record says or whether it can be read: no purse payment runs while another tab has a send
      // out, and none starts there while this one is. It is held only as long as a press, so a broken store keeps nobody out.
      let granted = false;
      try {
        return await locks.request(`zuz.perDiemSend.${partyId}`, { ifAvailable: true }, async (lock) => {
          granted = true;
          if (!lock) throw new SendBlocked('busy');
          open();
          return run();
        });
      } catch (e) {
        if (granted) throw e;
      }
      // No lock to be had, so no tab can send from a per-diem either.
      open();
      return run();
    },

    dropIntents() {
      signOuts += 1;
      for (const m of members.values()) for (const h of m.open.values()) h.intent = undefined;
      refresh();
    },
  };
}

const PerDiemSendsContext = createContext<PerDiemSends | undefined>(undefined);
export const PerDiemSendsProvider = PerDiemSendsContext.Provider;
export function usePerDiemSends(): PerDiemSends {
  const s = useContext(PerDiemSendsContext);
  if (!s) throw new Error('PerDiemSendsProvider is missing');
  return s;
}
