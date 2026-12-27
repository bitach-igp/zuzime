// T-1937 (REQ-PAY-001, REQ-PAY-005): a per-diem send keeps one key through every outcome, and locks the member's money on this
// device until the server says what happened to it.
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, ApiError } from '@zuz/sdk';
import { sdkApi, SEND_CALL_TIMEOUT_MS, SendNotStarted, type ClosedSendKey, type MyPerDiem, type PerDiemSend } from './api.ts';
import { createOpenSends } from './open-send.ts';
import { createPerDiemSends, type PerDiemSends, type SendIntent, type SendOutcome, type WebLocks } from './per-diem-send.ts';
import { memorySession, type InstallIdStore, type Session } from './session.ts';

const MEMBER = '01890000-0000-7000-8000-00000000000a';
const OTHER = '01890000-0000-7000-8000-00000000000b';
const RECORD = `zuz.openSend.${MEMBER}`;

const jwt = (sub: string, n = 1) => `h.${btoa(JSON.stringify({ sub, n }))}.s`;
const tokens = (sub: string, n = 1) => ({ accessToken: jwt(sub, n), refreshToken: 'rt', accessExpiresAt: '2099-01-01T00:00:00Z' });
const intent = (minor = '2500', enrolmentId = 'e1', note?: string): SendIntent => ({
  enrolmentId,
  body: { toPartyId: OTHER, amount: { minor, currency: 'USD' }, ...(note ? { note } : {}) },
});
const A = () => intent('2500');
const B = () => intent('900');
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);
const lost = () => new Error('the connection was lost');
const sendOf = (state: string, id = 's1'): PerDiemSend => ({ id, state: state as PerDiemSend['state'], amount: { minor: '2500', currency: 'USD' }, createdAt: '2026-12-23T00:00:00Z' });

/** The device's store: writes can throw or be dropped, reads can throw. */
function device() {
  const items = new Map<string, string>();
  const fault = { write: false, drop: false, read: false };
  const store: InstallIdStore = {
    getItem: (k) => {
      if (fault.read) throw new Error('store down');
      return items.get(k) ?? null;
    },
    setItem: (k, v) => {
      if (fault.write) throw new Error('store full');
      if (!fault.drop) items.set(k, v);
    },
  };
  return { items, fault, store };
}

/** The browser's locks, `ifAvailable` only: a taken name answers null at once. */
function browserLocks() {
  const held = new Map<string, number>();
  let tabs = 0;
  return {
    held,
    tab(): WebLocks & { close(): void } {
      const id = ++tabs;
      return {
        async request(name, _options, callback) {
          if (held.has(name)) return callback(null);
          held.set(name, id);
          try {
            return await callback({ name });
          } finally {
            if (held.get(name) === id) held.delete(name);
          }
        },
        close: () => {
          for (const [n, holder] of held) if (holder === id) held.delete(n);
        },
      };
    },
  };
}

type SendAnswer = '201' | '4xx' | 'lost' | 'passkey' | 'hang';
type CloseAnswer = 'send' | 'closed' | 'other' | '429' | '404' | 'lost' | 'hang';
function fakeApi() {
  const calls: { op: 'send' | 'close' | 'sends' | 'list'; key?: string; body?: unknown; enrolmentId?: string; partyId?: string }[] = [];
  const answer = {
    send: '201' as SendAnswer,
    close: 'closed' as CloseAnswer,
    perDiems: ['e1'] as string[],
    sends: {} as Record<string, PerDiemSend[]>,
    reads: 'ok' as 'ok' | 'fail' | 'hang',
  };
  const never = <T>() => new Promise<T>(() => undefined);
  const api = {
    list: async (): Promise<{ items: MyPerDiem[] }> => {
      calls.push({ op: 'list' });
      return { items: answer.perDiems.map((enrolmentId) => ({ enrolmentId, institutionId: 'i', institutionName: 'n', hasCard: false })) };
    },
    sends: async (enrolmentId: string) => {
      calls.push({ op: 'sends', enrolmentId });
      if (answer.reads === 'fail') throw lost();
      if (answer.reads === 'hang') return never<{ items: PerDiemSend[] }>();
      return { items: answer.sends[enrolmentId] ?? [] };
    },
    send: async (enrolmentId: string, body: unknown, key: string, partyId: string): Promise<PerDiemSend> => {
      calls.push({ op: 'send', enrolmentId, body, key, partyId });
      switch (answer.send) {
        case '201':
          return sendOf('pending');
        case '4xx':
          throw refusal(422, 'LIMIT_EXCEEDED');
        case 'passkey':
          throw new SendNotStarted(new Error('cancelled'));
        case 'hang':
          return never();
        default:
          throw lost();
      }
    },
    closeSendKey: async (key: string, partyId: string): Promise<ClosedSendKey> => {
      calls.push({ op: 'close', key, partyId });
      switch (answer.close) {
        case 'send':
          return { closed: false, send: sendOf('settled') };
        case 'closed':
          return { closed: true };
        case 'other':
          throw refusal(409, 'IDEMPOTENCY_CONFLICT', { reason: 'other_operation' });
        case '429':
          throw refusal(429, 'RATE_LIMITED');
        case '404':
          throw refusal(404, 'FEATURE_OFF');
        case 'hang':
          return never();
        default:
          throw lost();
      }
    },
  };
  return { api, answer, calls };
}

let keys = 0;
function world() {
  const d = device();
  const locks = browserLocks();
  const server = fakeApi();
  /** A page load over the same device: its own memory, session and lock handle. */
  const tab = (o: { locks?: 'none' | 'phone' } = {}) => {
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const handle = locks.tab();
    const sends = createPerDiemSends({
      api: server.api,
      openSends: createOpenSends(d.store),
      session,
      locks: o.locks === 'none' ? undefined : o.locks === 'phone' ? 'one_screen' : handle,
      newKey: () => `key-${String(++keys).padStart(8, '0')}`,
    });
    return { sends, session, close: handle.close };
  };
  const moneyCalls = () => server.calls.filter((c) => c.op === 'send' || c.op === 'close');
  return { d, locks, ...server, tab, moneyCalls };
}
type World = ReturnType<typeof world>;
type Tab = ReturnType<World['tab']>;

/** A tab with one send of `A` that got no answer. */
async function lostSend(w: World = world(), o: Parameters<World['tab']>[0] = {}) {
  const t = w.tab(o);
  w.answer.send = 'lost';
  expect((await t.sends.send(A())).kind).toBe('no_answer');
  const key = w.moneyCalls().at(-1)!.key!;
  w.answer.send = '201';
  return { w, t, key };
}

/** The state, `+` when the way on is offered, `!` while an outcome waits to be seen. */
const shown = (sends: PerDiemSends): string => {
  const s = sends.refresh();
  const unseen = 'kept' in s && s.kept ? '!' : '';
  if (s.state === 'locked') return (s.retry ? 'locked+' : 'locked') + unseen;
  if (s.state === 'unreadable') return (s.clearable ? 'unreadable+' : 'unreadable') + unseen;
  return s.state + unseen;
};
const kept = (sends: PerDiemSends) => {
  const s = sends.refresh();
  return 'kept' in s ? s.kept : undefined;
};
/** The screen showed every outcome and the member dismissed it. */
async function seen(t: { sends: PerDiemSends }) {
  for (let k = kept(t.sends); k; k = kept(t.sends)) expect(await t.sends.acknowledge(k.id)).toBe(true);
}

afterEach(() => vi.useRealTimers());

// ------------------------------------------------------------------ the state table: every state against every event

const EVENTS = ['send/201', 'send/4xx', 'send/lost', 'send/passkey', 'same/201', 'retry/201', 'retry/4xx', 'retry/lost', 'retry/passkey', 'stop/send', 'stop/closed', 'stop/other', 'stop/429', 'stop/404', 'stop/lost', 'purse', 'clear', 'signOutIn', 'ack'] as const;
type Event = (typeof EVENTS)[number];

const STATES: Record<string, () => Promise<{ w: World; t: Tab }>> = {
  'free': async () => {
    const w = world();
    w.d.items.set(RECORD, 'none');
    return { w, t: w.tab() };
  },
  'no record': async () => {
    const w = world();
    return { w, t: w.tab() };
  },
  'no record, a send under way': async () => {
    const w = world();
    w.answer.sends['e1'] = [sendOf('held')];
    return { w, t: w.tab() };
  },
  'open, the intent kept': async () => lostSend(),
  'open, the intent kept, the record emptied': async () => {
    const s = await lostSend();
    s.w.d.items.set(RECORD, 'none');
    return s;
  },
  'open, found after a restart': async () => {
    const { w } = await lostSend();
    return { w, t: w.tab() };
  },
  'two keys: one kept, another on the record': async () => {
    const s = await lostSend();
    s.w.d.items.set(RECORD, 'key-of-another-tab');
    return s;
  },
  'unreadable, clearable': async () => {
    const w = world();
    w.d.items.set(RECORD, 'x y');
    return { w, t: w.tab() };
  },
  'unreadable, the store down': async () => {
    const w = world();
    w.d.fault.read = true;
    return { w, t: w.tab() };
  },
  'settled, the record not written': async () => {
    const s = await lostSend();
    s.w.answer.close = 'send';
    expect((await s.t.sends.checkAndStop()).kind).toBe('sent');
    s.w.d.fault.write = true;
    await seen(s.t);
    return s;
  },
  'an outcome not yet seen': async () => {
    const s = await lostSend();
    expect((await s.t.sends.retry()).kind).toBe('sent');
    return s;
  },
  'an outcome not yet seen, another key open': async () => {
    const s = await lostSend();
    s.w.d.items.set(RECORD, 'key-of-another-tab');
    s.w.answer.close = 'send';
    expect((await s.t.sends.checkAndStop()).kind).toBe('sent');
    return s;
  },
  'a call out in this tab': async () => {
    const w = world();
    const t = w.tab();
    w.answer.send = 'hang';
    void t.sends.send(A());
    await tick();
    return { w, t };
  },
  'a call out in another tab': async () => {
    const w = world();
    w.answer.send = 'hang';
    void w.tab().sends.send(A());
    await tick();
    return { w, t: w.tab() };
  },
  'signed out': async () => {
    const { w, t } = await lostSend();
    t.session.signOut();
    t.sends.dropIntents();
    return { w, t };
  },
  'no browser locks, free': async () => {
    const w = world();
    return { w, t: w.tab({ locks: 'none' }) };
  },
  'no browser locks, a key found': async () => {
    const { w } = await lostSend();
    return { w, t: w.tab({ locks: 'none' }) };
  },
};

async function apply(w: World, t: Tab, event: Event): Promise<string> {
  const [op, answer] = event.split('/') as [string, string | undefined];
  const before = w.moneyCalls().length;
  let outcome: Promise<SendOutcome> | undefined;
  let kind = '-';
  if (op === 'send' || op === 'same' || op === 'retry') {
    w.answer.send = answer as SendAnswer;
    outcome = op === 'retry' ? t.sends.retry() : t.sends.send(op === 'same' ? A() : B());
  } else if (op === 'stop') {
    w.answer.close = answer as CloseAnswer;
    outcome = t.sends.checkAndStop();
  } else if (op === 'clear') outcome = t.sends.clearUnreadable();
  else if (op === 'ack') {
    const k = kept(t.sends);
    kind = k ? ((await t.sends.acknowledge(k.id)) ? 'acked' : 'not_acked') : 'nothing_to_ack';
  }
  else if (op === 'purse') kind = await t.sends.pass(async () => 'passed').catch((e: unknown) => `blocked:${(e as { why: string }).why}`);
  else {
    t.session.signOut();
    t.sends.dropIntents();
    t.session.signIn(tokens(MEMBER, 2));
  }
  if (outcome) kind = (await outcome).kind;
  const made = w.moneyCalls().slice(before).map((c) => `/${c.op}`);
  return `${kind}>${shown(t.sends)}${made.join('')}`;
}

/** One row per state; `all` is every event's cell, then the ones that differ. */
type Row = Partial<Record<Event, string>> & { all?: string };
const calls = (row: Row, events: readonly Event[], cell: string): Row => ({ ...row, ...Object.fromEntries(events.map((e) => [e, cell])) });
const SENDS = ['send/201', 'send/4xx', 'send/lost', 'send/passkey'] as const;
const RETRIES = ['retry/201', 'retry/4xx', 'retry/lost', 'retry/passkey'] as const;
const STOPS = ['stop/send', 'stop/closed', 'stop/other', 'stop/429', 'stop/404', 'stop/lost'] as const;

const FREE: Row = {
  'send/201': 'sent>free!/send',
  'send/4xx': 'nothing_sent>free!/send',
  'send/lost': 'no_answer>locked+/send',
  'send/passkey': 'nothing_sent>free!/send',
  'same/201': 'sent>free!/send',
  ...calls({}, [...RETRIES, ...STOPS], 'nothing_to_do>free'),
  purse: 'passed>free',
  clear: 'nothing_to_do>free',
  signOutIn: '->free',
  ack: 'nothing_to_ack>free',
};
const KEPT: Row = {
  ...calls({}, SENDS, 'locked>locked+'),
  'same/201': 'sent>free!/send',
  'retry/201': 'sent>free!/send',
  'retry/4xx': 'refused>locked+/send',
  'retry/lost': 'no_answer>locked+/send',
  'retry/passkey': 'locked>locked+/send',
  'stop/send': 'sent>free!/close',
  'stop/closed': 'nothing_sent>free!/close',
  'stop/other': 'look>free!/close',
  'stop/429': 'wait>locked+/close',
  'stop/404': 'refused>locked+/close',
  'stop/lost': 'no_answer>locked+/close',
  purse: 'blocked:locked>locked+',
  clear: 'locked>locked+',
  signOutIn: '->locked',
  ack: 'nothing_to_ack>locked+',
};
const FOUND: Row = {
  ...calls({}, [...SENDS, 'same/201', ...RETRIES], 'locked>locked'),
  'stop/send': 'sent>free!/close',
  'stop/closed': 'nothing_sent>free!/close',
  'stop/other': 'look>free!/close',
  'stop/429': 'wait>locked/close',
  'stop/404': 'refused>locked/close',
  'stop/lost': 'no_answer>locked/close',
  purse: 'blocked:locked>locked',
  clear: 'locked>locked',
  signOutIn: '->locked',
  ack: 'nothing_to_ack>locked',
};

const TABLE: Record<keyof typeof STATES, Row> = {
  'free': FREE,
  'no record': FREE,
  'no record, a send under way': { ...FREE, ...calls({}, [...SENDS, 'same/201'], 'confirm>free') },
  'open, the intent kept': KEPT,
  'open, the intent kept, the record emptied': KEPT,
  'open, found after a restart': FOUND,
  'two keys: one kept, another on the record': {
    ...FOUND,
    'stop/send': 'sent>locked!/close',
    'stop/closed': 'one_settled>locked!/close',
    'stop/other': 'look>locked!/close',
  },
  'unreadable, clearable': {
    ...calls({}, [...SENDS, 'same/201'], 'unreadable>unreadable+'),
    ...calls({}, [...RETRIES, ...STOPS], 'nothing_to_do>unreadable+'),
    purse: 'passed>unreadable+',
    clear: 'cleared>free',
    signOutIn: '->unreadable+',
    ack: 'nothing_to_ack>unreadable+',
  },
  'unreadable, the store down': {
    ...calls({}, [...SENDS, 'same/201'], 'unreadable>unreadable'),
    ...calls({}, [...RETRIES, ...STOPS, 'clear'], 'nothing_to_do>unreadable'),
    purse: 'passed>unreadable',
    signOutIn: '->unreadable',
    ack: 'nothing_to_ack>unreadable',
  },
  'settled, the record not written': {
    ...calls({}, [...SENDS, 'same/201'], 'unwritable>unwritable'),
    ...calls({}, [...RETRIES, ...STOPS, 'clear'], 'nothing_to_do>unwritable'),
    purse: 'passed>unwritable',
    signOutIn: '->unwritable',
    ack: 'nothing_to_ack>unwritable',
  },
  'an outcome not yet seen': {
    ...calls({}, [...SENDS, 'same/201'], 'unseen>free!'),
    ...calls({}, [...RETRIES, ...STOPS, 'clear'], 'nothing_to_do>free!'),
    purse: 'blocked:unseen>free!',
    signOutIn: '->free!',
    ack: 'acked>free',
  },
  'an outcome not yet seen, another key open': {
    ...calls({}, [...SENDS, 'same/201', ...RETRIES, 'clear'], 'locked>locked!'),
    'stop/send': 'sent>free!/close',
    'stop/closed': 'nothing_sent>free!/close',
    'stop/other': 'look>free!/close',
    'stop/429': 'wait>locked!/close',
    'stop/404': 'refused>locked!/close',
    'stop/lost': 'no_answer>locked!/close',
    purse: 'blocked:locked>locked!',
    signOutIn: '->locked!',
    ack: 'acked>locked',
  },
  'a call out in this tab': { all: 'busy>busy', purse: 'blocked:busy>busy', signOutIn: '->busy', ack: 'nothing_to_ack>busy' },
  'a call out in another tab': { all: 'busy>locked', purse: 'blocked:locked>locked', signOutIn: '->locked', ack: 'nothing_to_ack>locked' },
  'signed out': { all: 'signed_out>signed_out', purse: 'blocked:signed_out>signed_out', signOutIn: '->locked', ack: 'nothing_to_ack>signed_out' },
  'no browser locks, free': {
    ...calls({}, [...SENDS, 'same/201', ...RETRIES, 'clear'], 'no_locks>free'),
    ...calls({}, STOPS, 'nothing_to_do>free'),
    purse: 'passed>free',
    signOutIn: '->free',
    ack: 'nothing_to_ack>free',
  },
  'no browser locks, a key found': { ...FOUND, ...calls({}, [...SENDS, 'same/201', ...RETRIES, 'clear'], 'no_locks>locked') },
};

describe('TST-PAY-005 the state table: every state against every event (T-1937)', () => {
  for (const [state, setUp] of Object.entries(STATES)) {
    it.each(EVENTS)(`${state} + %s`, async (event) => {
      const { w, t } = await setUp();
      const row = TABLE[state]!;
      expect(await apply(w, t, event)).toBe(row[event] ?? row.all);
    });
  }
});

// ------------------------------------------------------------------ the card's cases

describe('TST-PAY-005 one key for one intent (T-1937)', () => {
  it('writes the key before the call and sends the party read at the start', async () => {
    const w = world();
    const t = w.tab();
    const seen_: (string | undefined)[] = [];
    const real = w.api.send;
    w.api.send = async (...a) => (seen_.push(w.d.items.get(RECORD)), real(...a));
    await t.sends.send(A());
    expect(seen_).toEqual([w.moneyCalls()[0]!.key]);
    expect(w.moneyCalls()[0]).toMatchObject({ partyId: MEMBER, enrolmentId: 'e1', body: A().body });
    expect(w.d.items.get(RECORD)).toBe(seen_[0]);
    await seen(t);
    expect(w.d.items.get(RECORD)).toBe('none');
  });

  it.each([intent('900'), intent('2500', 'e2')])('a definite 4xx on the first call, then a changed intent: a new key', async (changed) => {
    const w = world();
    const t = w.tab();
    w.answer.send = '4xx';
    expect(await t.sends.send(A())).toMatchObject({ kind: 'nothing_sent', problem: { code: 'LIMIT_EXCEEDED' } });
    w.answer.send = '201';
    await seen(t);
    await t.sends.send(changed);
    const [first, second] = w.moneyCalls();
    expect(second!.key).not.toBe(first!.key);
  });

  it('a lost answer, then the same intent again: one key, and the body first sent', async () => {
    const { w, t, key } = await lostSend();
    const again = A();
    Object.assign(again.body, { recipientContext: { category: 'student' } });
    expect((await t.sends.send(again)).kind).toBe('sent');
    expect(w.moneyCalls().map((c) => c.key)).toEqual([key, key]);
    expect(w.moneyCalls()[1]!.body).toEqual(A().body);
  });

  it('keeps its own copy of the body', async () => {
    const w = world();
    const t = w.tab();
    w.answer.send = 'lost';
    const typed = A();
    const first = t.sends.send(typed);
    Object.assign(typed.body.amount, { minor: '999999' });
    await first;
    w.answer.send = '201';
    await t.sends.retry();
    expect(w.moneyCalls()[1]!.body).toEqual(A().body);
  });

  it.each([
    ['another enrolment', intent('2500', 'e2')],
    ['another amount', intent('2501')],
    ['a note added', intent('2500', 'e1', 'rent')],
    ['another recipient', { enrolmentId: 'e1', body: { ...A().body, toPartyId: MEMBER } }],
  ])('%s is another intent: refused with no call', async (_, changed) => {
    const { w, t } = await lostSend();
    expect((await t.sends.send(changed as SendIntent)).kind).toBe('locked');
    expect(w.moneyCalls()).toHaveLength(1);
  });

  it('a double tap makes one call', async () => {
    const w = world();
    const t = w.tab();
    const both = await Promise.all([t.sends.send(A()), t.sends.send(A())]);
    expect(both.map((o) => o.kind).sort()).toEqual(['busy', 'sent']);
    expect(w.moneyCalls()).toHaveLength(1);
  });

  it.each([
    ['a network failure', lost()],
    ['a timeout', new Error('The call took too long')],
    ['a 500', refusal(500, 'PROVIDER_UNAVAILABLE')],
    ['a 503', refusal(503, 'PROVIDER_UNAVAILABLE')],
  ])('after %s a changed intent and a purse send are refused with no call, and each 4xx to a retry keeps the key', async (_, error) => {
    const w = world();
    const t = w.tab();
    const real = w.api.send;
    let next: unknown = error;
    w.api.send = async (...a) => {
      await real(...a);
      throw next;
    };
    expect((await t.sends.send(A())).kind).toBe('no_answer');
    const purse = vi.fn(async () => 1);
    expect((await t.sends.send(B())).kind).toBe('locked');
    await expect(t.sends.pass(purse)).rejects.toMatchObject({ why: 'locked' });
    expect(purse).not.toHaveBeenCalled();
    for (const [status, code] of [[400, 'VALIDATION_FAILED'], [401, 'STEP_UP_REQUIRED'], [404, 'FEATURE_OFF'], [409, 'IDEMPOTENCY_CONFLICT'], [422, 'INSUFFICIENT_FUNDS'], [429, 'RATE_LIMITED']] as const) {
      next = refusal(status, code);
      expect(await t.sends.retry()).toMatchObject({ kind: 'refused', problem: { code } });
      expect(shown(t.sends)).toBe('locked+');
    }
    expect(new Set(w.moneyCalls().map((c) => c.key)).size).toBe(1);
    expect(w.d.items.get(RECORD)).toBe(w.moneyCalls()[0]!.key);
  });

  it('a 409 other_operation to a send opens the lock and never says nothing was sent', async () => {
    const { w, t } = await lostSend();
    w.api.send = async () => {
      throw refusal(409, 'IDEMPOTENCY_CONFLICT', { reason: 'other_operation' });
    };
    expect((await t.sends.retry()).kind).toBe('look');
    expect(shown(t.sends)).toBe('free!');
  });

  it.each(['held', 'pending', 'in_review', 'settled', 'returned', 'failed', 'cancelled'])('a 201 to the retry in state %s settles the key', async (state) => {
    const { w, t } = await lostSend();
    w.api.send = async () => sendOf(state);
    expect(await t.sends.retry()).toMatchObject({ kind: 'sent', send: { state } });
    expect(shown(t.sends)).toBe('free!');
    await seen(t);
    expect(shown(t.sends)).toBe('free');
    expect(w.d.items.get(RECORD)).toBe('none');
  });

  it.each(['held', 'pending', 'in_review', 'settled', 'returned', 'failed', 'cancelled'])('"Check and stop" answering a send in state %s settles the key', async (state) => {
    const { w, t } = await lostSend();
    w.api.closeSendKey = async () => ({ closed: false, send: sendOf(state) });
    expect(await t.sends.checkAndStop()).toMatchObject({ kind: 'sent', send: { state } });
    expect(shown(t.sends)).toBe('free!');
  });

  it('after "closed" the next send has a new key', async () => {
    const { w, t, key } = await lostSend();
    // On web another tab may have been at this key, so the member is asked to look first (T-1974).
    expect(await t.sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
    await seen(t);
    await t.sends.send(A());
    expect(w.moneyCalls().at(-1)!.key).not.toBe(key);
  });

  it('a phone has no other tab: "Check and stop" says plainly that nothing was sent', async () => {
    const w = world();
    const t = w.tab({ locks: 'phone' });
    w.answer.send = 'lost';
    await t.sends.send(A());
    expect(await t.sends.checkAndStop()).toEqual({ kind: 'nothing_sent' });
  });

  it('a failed, refused or lost "Check and stop" can be pressed again', async () => {
    const { w, t, key } = await lostSend();
    for (const close of ['lost', '429', '404'] as const) {
      w.answer.close = close;
      await t.sends.checkAndStop();
      expect(shown(t.sends)).toBe('locked+');
    }
    w.answer.close = 'closed';
    expect((await t.sends.checkAndStop()).kind).toBe('nothing_sent');
    expect(w.moneyCalls().slice(1).map((c) => c.key)).toEqual([key, key, key, key]);
  });
});

describe('TST-PAY-005 restart, sign-out and two devices (T-1937)', () => {
  it('a new instance over the same store is locked before any call, sends nothing by itself, and is freed by "Check and stop"', async () => {
    const { w } = await lostSend();
    const made = w.moneyCalls().length;
    const t = w.tab();
    expect(shown(t.sends)).toBe('locked');
    await tick();
    expect(w.moneyCalls()).toHaveLength(made);
    expect((await t.sends.checkAndStop()).kind).toBe('nothing_sent');
    expect(shown(t.sends)).toBe('free!');
  });

  it('the same with the app closed while the call was in flight', async () => {
    const w = world();
    const first = w.tab();
    w.answer.send = 'hang';
    void first.sends.send(A());
    await tick();
    first.close();
    const t = w.tab();
    expect(shown(t.sends)).toBe('locked');
    expect((await t.sends.checkAndStop()).kind).toBe('nothing_sent');
  });

  it('after a sign-out the same member is locked with only "Check and stop", another member is not', async () => {
    const { w, t } = await lostSend();
    t.session.signOut();
    t.sends.dropIntents();
    t.session.signIn(tokens(OTHER));
    expect(shown(t.sends)).toBe('free');
    await expect(t.sends.pass(async () => 1)).resolves.toBe(1);
    t.session.signOut();
    t.session.signIn(tokens(MEMBER, 3));
    expect(shown(t.sends)).toBe('locked');
    expect((await t.sends.send(A())).kind).toBe('locked');
    expect(w.moneyCalls()).toHaveLength(1);
  });

  it('tells a listener when the state changes', async () => {
    const w = world();
    const t = w.tab();
    const states: string[] = [];
    t.sends.store.subscribe(() => states.push(t.sends.store.get().state));
    w.answer.send = 'lost';
    await t.sends.send(A());
    expect(states).toEqual(['busy', 'locked']);
  });

  it.each(['write', 'drop'] as const)('a store that refuses the write (%s): send is uncalled and the record is read again', async (how) => {
    const w = world();
    const t = w.tab();
    w.d.items.set(RECORD, 'none');
    w.d.fault[how] = true;
    const read = vi.spyOn(w.d.store, 'getItem');
    expect(await t.sends.send(A())).toEqual({ kind: 'nothing_sent', lookFirst: true });
    expect(w.moneyCalls()).toEqual([]);
    expect(read.mock.calls.length).toBeGreaterThan(2);
    expect(shown(t.sends)).toBe('free!');
  });

  it('a second device over an empty store is not locked, and its send has its own key', async () => {
    const { w, key } = await lostSend();
    const second = world();
    await second.tab({ locks: 'phone' }).sends.send(A());
    expect(second.moneyCalls()[0]!.key).not.toBe(key);
    expect(w.moneyCalls()).toHaveLength(1);
  });

  it('a phone needs no browser locks', async () => {
    const w = world();
    expect((await w.tab({ locks: 'phone' }).sends.send(A())).kind).toBe('sent');
  });
});

describe('TST-PAY-005 A: no record', () => {
  it.each(['held', 'pending', 'in_review', 'something_new'])('a send that is %s is shown first and sent only once confirmed', async (state) => {
    const w = world();
    const t = w.tab();
    w.answer.sends['e1'] = [sendOf(state, 'old')];
    expect(await t.sends.send(A())).toMatchObject({ kind: 'confirm', sends: [{ id: 'old', state }] });
    expect(w.moneyCalls()).toEqual([]);
    expect((await t.sends.send(A(), ['old'])).kind).toBe('sent');
  });

  it('one that appeared since the confirmation is shown again', async () => {
    const w = world();
    const t = w.tab();
    w.answer.sends['e1'] = [sendOf('held', 'old'), sendOf('pending', 'newer')];
    expect(await t.sends.send(A(), ['old'])).toMatchObject({ kind: 'confirm', sends: [{ id: 'old' }, { id: 'newer' }] });
    expect(w.moneyCalls()).toEqual([]);
  });

  it.each(['settled', 'returned', 'failed', 'cancelled'])('an ended one (%s) is not shown', async (state) => {
    const w = world();
    w.answer.sends['e1'] = [sendOf(state)];
    expect((await w.tab().sends.send(A())).kind).toBe('sent');
  });

  it('reads every per-diem the member holds, not only the source', async () => {
    const w = world();
    w.answer.perDiems = ['e1', 'e2'];
    w.answer.sends['e2'] = [sendOf('held', 'second')];
    expect(await w.tab().sends.send(A())).toMatchObject({ kind: 'confirm', sends: [{ id: 'second' }] });
    expect(w.calls.filter((c) => c.op === 'sends').map((c) => c.enrolmentId)).toEqual(['e1', 'e2']);
  });

  it('a failed read starts no send, and writes nothing', async () => {
    const w = world();
    const t = w.tab();
    w.answer.reads = 'fail';
    expect(await t.sends.send(A())).toEqual({ kind: 'check_failed' });
    expect(w.moneyCalls()).toEqual([]);
    expect(w.d.items.has(RECORD)).toBe(false);
  });

  it('a read that never answers is failed after the limit, and leaves the service free', async () => {
    vi.useFakeTimers();
    const w = world();
    const t = w.tab();
    w.answer.reads = 'hang';
    const out = t.sends.send(A());
    await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
    expect(await out).toEqual({ kind: 'check_failed' });
    expect(shown(t.sends)).toBe('free');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a sign-out during the reads sends nothing, also when the same member is back', async () => {
    const w = world();
    const t = w.tab();
    const real = w.api.sends;
    w.api.sends = async (e) => {
      t.session.signOut();
      t.sends.dropIntents();
      t.session.signIn(tokens(MEMBER, 2));
      return real(e);
    };
    expect((await t.sends.send(A())).kind).toBe('signed_out');
    expect(w.moneyCalls()).toEqual([]);
  });

  it('a token refresh during the reads does not stop the send', async () => {
    const w = world();
    const t = w.tab();
    const real = w.api.sends;
    w.api.sends = async (e) => (t.session.signIn(tokens(MEMBER, 2)), real(e));
    expect((await t.sends.send(A())).kind).toBe('sent');
  });
});

describe('TST-PAY-005 B: an unreadable record', () => {
  const garbled = () => {
    const w = world();
    w.d.items.set(RECORD, 'x y');
    return { w, t: w.tab() };
  };

  it('starts nothing and leaves a purse send free', async () => {
    const { w, t } = garbled();
    expect(await t.sends.send(A())).toEqual({ kind: 'unreadable', clearable: true });
    await expect(t.sends.pass(async () => 'ok')).resolves.toBe('ok');
    expect(w.moneyCalls()).toEqual([]);
  });

  it('is not cleared before the sends check, nor after a failed one', async () => {
    const { w, t } = garbled();
    w.answer.sends['e1'] = [sendOf('pending', 'old')];
    expect((await t.sends.clearUnreadable()).kind).toBe('confirm');
    w.answer.reads = 'fail';
    expect((await t.sends.clearUnreadable(['old'])).kind).toBe('check_failed');
    expect(w.d.items.get(RECORD)).toBe('x y');
    w.answer.reads = 'ok';
    expect((await t.sends.clearUnreadable(['old'])).kind).toBe('cleared');
    expect(w.d.items.get(RECORD)).toBe('none');
  });

  it('says so when the record could not be cleared', async () => {
    const { w, t } = garbled();
    w.d.fault.write = true;
    expect(await t.sends.clearUnreadable()).toEqual({ kind: 'unreadable', clearable: true });
  });
});

describe('TST-PAY-005 C: one call at a time', () => {
  it('send, "Try again" and "Check and stop" pressed together, from two instances: one call', async () => {
    const { w, t } = await lostSend();
    const second = w.tab();
    w.answer.send = 'hang';
    w.answer.close = 'hang';
    const made = w.moneyCalls().length;
    void t.sends.retry();
    const rest = await Promise.all([t.sends.send(A()), t.sends.retry(), t.sends.checkAndStop(), second.sends.send(A()), second.sends.retry(), second.sends.checkAndStop()]);
    expect(rest.map((o) => o.kind)).toEqual(['busy', 'busy', 'busy', 'busy', 'busy', 'busy']);
    expect(w.moneyCalls()).toHaveLength(made + 1);
  });

  it('a second tab is told "busy" at once, and nothing runs for it later', async () => {
    const w = world();
    const first = w.tab();
    const second = w.tab();
    let answer!: (s: PerDiemSend) => void;
    const real = w.api.send;
    w.api.send = (...a) => (void real(...a), new Promise((r) => (answer = r)));
    const out = first.sends.send(A());
    await tick();
    expect((await second.sends.send(A())).kind).toBe('busy');
    answer(sendOf('pending'));
    expect((await out).kind).toBe('sent');
    await tick();
    expect(w.moneyCalls()).toHaveLength(1);
  });

  it('a lock request that throws is no locks for a send, and does not stop "Check and stop"', async () => {
    const { w } = await lostSend();
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const sends = createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks: { request: () => Promise.reject(new Error('SecurityError')) } });
    expect((await sends.send(A())).kind).toBe('no_locks');
    expect((await sends.checkAndStop()).kind).toBe('nothing_sent');
  });
});

describe('TST-PAY-005 keys are settled one by one (T-1937)', () => {
  /** Tab A keeps K1; tab B closes K1, sends again under K2 and gets no answer. */
  async function twoKeys() {
    const { w, t: a, key: k1 } = await lostSend();
    const b = w.tab();
    expect((await b.sends.checkAndStop()).kind).toBe('nothing_sent');
    await seen(b);
    w.answer.send = 'lost';
    await b.sends.send(B());
    const k2 = w.moneyCalls().at(-1)!.key!;
    expect(k2).not.toBe(k1);
    return { w, a, b, k1, k2 };
  }

  it('closing one never drops or hides the other, and "nothing was sent" waits for the last', async () => {
    const { w, a, k1, k2 } = await twoKeys();
    expect(shown(a.sends)).toBe('locked');
    expect((await a.sends.checkAndStop()).kind).toBe('one_settled');
    expect(shown(a.sends)).toBe('locked!');
    expect(w.d.items.get(RECORD)).toBe(k2);
    await seen(a);
    expect(await a.sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
    await seen(a);
    expect(w.moneyCalls().filter((c) => c.op === 'close').map((c) => c.key)).toEqual([k1, k1, k2]);
    expect(shown(a.sends)).toBe('free');
  });

  it('a refused close of one key does not keep the other from being asked about', async () => {
    const { w, a, k1, k2 } = await twoKeys();
    w.answer.close = '404';
    await a.sends.checkAndStop();
    await a.sends.checkAndStop();
    expect(w.moneyCalls().slice(-2).map((c) => c.key)).toEqual([k1, k2]);
  });

  it('a key this tab saw stays open here when the record loses it', async () => {
    const { w } = await lostSend();
    const t = w.tab();
    expect(shown(t.sends)).toBe('locked');
    w.d.items.clear();
    expect(shown(t.sends)).toBe('locked');
    expect((await t.sends.send(A())).kind).toBe('locked');
  });

  it('a key settled while the record no longer held it asks the member to look first', async () => {
    const { w, t: a } = await lostSend();
    const b = w.tab();
    await b.sends.checkAndStop();
    await seen(b);
    await b.sends.send(A());
    await seen(b);
    expect(await a.sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
  });

  it('"Try again" writing the key back does not hide that the record had moved on', async () => {
    const { w, t: a } = await lostSend();
    const b = w.tab();
    await b.sends.checkAndStop();
    await seen(b);
    await b.sends.send(A());
    await seen(b);
    w.answer.send = '4xx';
    expect((await a.sends.retry()).kind).toBe('refused');
    expect(await a.sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
  });

  it('a retry is not called while the record holds another key', async () => {
    const { w, a } = await twoKeys();
    const made = w.moneyCalls().length;
    w.answer.send = '201';
    expect((await a.sends.retry()).kind).toBe('locked');
    expect(w.moneyCalls()).toHaveLength(made);
  });
});

describe('TST-PAY-005 "Check and stop" needs no write', () => {
  it.each(['write', 'drop'] as const)('the record cannot be written (%s): the close still goes out; purse sends are free and per-diem sends are not', async (how) => {
    const { w, t, key } = await lostSend();
    w.d.fault[how] = true;
    expect((await t.sends.checkAndStop()).kind).toBe('nothing_sent');
    await seen(t);
    expect(shown(t.sends)).toBe('unwritable');
    await expect(t.sends.pass(async () => 'ok')).resolves.toBe('ok');
    expect((await t.sends.send(B())).kind).toBe('unwritable');
    expect((await t.sends.send(A())).kind).toBe('unwritable');
    expect(w.d.items.get(RECORD)).toBe(key);
    // A new run finds the key and has the same way out.
    const next = w.tab();
    expect(shown(next.sends)).toBe('locked');
    expect((await next.sends.checkAndStop()).kind).toBe('nothing_sent');
    await seen(next);
    await expect(next.sends.pass(async () => 'ok')).resolves.toBe('ok');
  });

  it('writes the record at the next press once the store works again, and never outside the lock', async () => {
    const { w, t, key } = await lostSend();
    w.d.fault.write = true;
    await t.sends.checkAndStop();
    await seen(t);
    w.d.fault.write = false;
    // A read holds no browser lock, so it writes nothing: another tab may be writing.
    expect(shown(t.sends)).toBe('unwritable');
    await expect(t.sends.pass(async () => 'ok')).resolves.toBe('ok');
    expect(w.d.items.get(RECORD)).toBe(key);
    expect((await t.sends.send(B())).kind).toBe('sent');
    expect(w.d.items.get(RECORD)).toBe(w.moneyCalls().at(-1)!.key);
    await seen(t);
    expect(w.d.items.get(RECORD)).toBe('none');
  });

  it('runs with the store down, for a key kept in memory', async () => {
    const { w, t } = await lostSend();
    w.d.fault.read = true;
    expect(await t.sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
  });
});

describe('TST-PAY-005 J: the store says no', () => {
  it('a key another screen wrote during the check: no call, and that lock is shown', async () => {
    const w = world();
    const t = w.tab();
    const real = w.api.sends;
    w.api.sends = async (e) => (w.d.items.set(RECORD, 'key-of-another-tab'), real(e));
    expect((await t.sends.send(A())).kind).toBe('locked');
    expect(w.moneyCalls()).toEqual([]);
    expect(shown(t.sends)).toBe('locked');
  });

  it('a write that lands but cannot be read back is not left as an open key', async () => {
    const w = world();
    const t = w.tab();
    w.d.items.set(RECORD, 'none');
    let readsToFail = 0;
    const { getItem, setItem } = w.d.store;
    w.d.store.setItem = (k, v) => {
      setItem(k, v);
      if (v !== 'none') readsToFail = 1;
    };
    w.d.store.getItem = (k) => {
      if (readsToFail-- > 0) throw new Error('store down');
      return getItem(k);
    };
    expect(await t.sends.send(A())).toEqual({ kind: 'nothing_sent', lookFirst: true });
    expect(w.d.items.get(RECORD)).toBe('none');
    expect(w.moneyCalls()).toEqual([]);
  });
});

describe('TST-PAY-005 F and G: earlier unanswered calls', () => {
  it('a cancelled passkey step on the first call empties the record; on a retry it keeps the key', async () => {
    const w = world();
    const t = w.tab();
    w.answer.send = 'passkey';
    expect(await t.sends.send(A())).toEqual({ kind: 'nothing_sent', lookFirst: true });
    expect(w.d.items.get(RECORD)).toBe('none');
    await seen(t);
    w.answer.send = 'lost';
    await t.sends.send(A());
    w.answer.send = 'passkey';
    expect((await t.sends.retry()).kind).toBe('locked');
    expect(w.d.items.get(RECORD)).toBe(w.moneyCalls().at(-1)!.key);
  });

  it('a definite 4xx after an unanswered call never reads as nothing sent', async () => {
    const { w, t, key } = await lostSend();
    w.answer.send = '4xx';
    expect((await t.sends.send(A())).kind).toBe('refused');
    expect((await t.sends.retry()).kind).toBe('refused');
    expect(w.d.items.get(RECORD)).toBe(key);
  });
});

// ------------------------------------------------------------------ an outcome is kept until a screen has shown it

describe('TST-PAY-005 an outcome is kept until it is acknowledged (T-1937)', () => {
  it('the sheet closed while the send was out: the next opening shows "sent" and starts no second send', async () => {
    const w = world();
    const t = w.tab();
    let answer!: (s: PerDiemSend) => void;
    const real = w.api.send;
    w.api.send = (...a) => (void real(...a), new Promise((r) => (answer = r)));
    void t.sends.send(A()); // the screen that pressed is gone before the answer
    await tick();
    answer(sendOf('pending'));
    await tick();
    expect(kept(t.sends)).toMatchObject({ outcome: { kind: 'sent', send: { id: 's1' } } });
    expect(await t.sends.send(A())).toMatchObject({ kind: 'unseen', kept: { outcome: { kind: 'sent' } } });
    await expect(t.sends.pass(async () => 1)).rejects.toMatchObject({ why: 'unseen' });
    expect(w.moneyCalls()).toHaveLength(1);
    await seen(t);
    w.api.send = real;
    expect((await t.sends.send(A())).kind).toBe('sent');
    expect(w.moneyCalls()[1]!.key).not.toBe(w.moneyCalls()[0]!.key);
  });

  it.each([
    ['send', 'sent'],
    ['closed', 'nothing_sent'],
    ['other', 'look'],
  ] as const)('what "Check and stop" found (%s) is kept too, across a sign-out, until it is acknowledged', async (close, kind) => {
    const { w, t } = await lostSend();
    w.answer.close = close;
    await t.sends.checkAndStop();
    t.session.signOut();
    t.sends.dropIntents();
    expect(t.sends.store.get()).toEqual({ state: 'signed_out' });
    t.session.signIn(tokens(OTHER));
    expect(kept(t.sends)).toBeUndefined();
    t.session.signOut();
    t.session.signIn(tokens(MEMBER, 2));
    expect(kept(t.sends)).toMatchObject({ outcome: { kind } });
    expect((await t.sends.send(A())).kind).toBe('unseen');
  });

  it('a wrong or stale id acknowledges nothing', async () => {
    const { t } = await lostSend();
    await t.sends.retry();
    const first = kept(t.sends)!;
    expect(await t.sends.acknowledge(first.id + 1)).toBe(false);
    expect(kept(t.sends)).toEqual(first);
    expect(await t.sends.acknowledge(first.id)).toBe(true);
    expect(await t.sends.acknowledge(first.id)).toBe(false);
  });

  it('two outcomes wait in turn: a later one does not replace an earlier "sent"', async () => {
    const { w, t } = await lostSend();
    w.d.items.set(RECORD, 'key-of-another-tab');
    w.answer.close = 'send';
    await t.sends.checkAndStop();
    w.answer.close = 'closed';
    await t.sends.checkAndStop();
    expect(kept(t.sends)).toMatchObject({ outcome: { kind: 'sent' } });
    await t.sends.acknowledge(kept(t.sends)!.id);
    expect(kept(t.sends)).toMatchObject({ outcome: { kind: 'nothing_sent', lookFirst: true } });
  });

  it('a "sent" that follows a moved record asks the member to look as well', async () => {
    const { w, t } = await lostSend();
    w.d.items.set(RECORD, 'key-of-another-tab');
    await t.sends.checkAndStop();
    w.answer.close = 'send';
    expect(await t.sends.checkAndStop()).toMatchObject({ kind: 'sent', lookFirst: true });
  });

  it('a restart before it is acknowledged: the key is still on the record, and "Check and stop" answers it again', async () => {
    const { w, t, key } = await lostSend();
    await t.sends.retry();
    expect(w.d.items.get(RECORD)).toBe(key);
    const next = w.tab();
    expect(shown(next.sends)).toBe('locked');
    w.answer.close = 'send';
    expect((await next.sends.checkAndStop()).kind).toBe('sent');
  });

  it('a read, a press and a second tab do not write a kept key off; the acknowledgement does, under the lock', async () => {
    const { w, t, key } = await lostSend();
    await t.sends.retry();
    shown(t.sends);
    await t.sends.send(B());
    await t.sends.checkAndStop();
    expect(w.d.items.get(RECORD)).toBe(key);
    const k = kept(t.sends)!;
    w.locks.held.set(`zuz.perDiemSend.${MEMBER}`, 99);
    expect(await t.sends.acknowledge(k.id)).toBe(false);
    expect(kept(t.sends)).toEqual(k);
    w.locks.held.clear();
    expect(await t.sends.acknowledge(k.id)).toBe(true);
    expect(w.d.items.get(RECORD)).toBe('none');
  });

  it('clearing an unreadable record stops when the member changed during the reads', async () => {
    const w = world();
    w.d.items.set(RECORD, 'x y');
    const t = w.tab();
    const real = w.api.sends;
    w.api.sends = async (e) => {
      t.session.signOut();
      t.sends.dropIntents();
      t.session.signIn(tokens(OTHER));
      return real(e);
    };
    expect((await t.sends.clearUnreadable()).kind).toBe('signed_out');
    expect(w.d.items.get(RECORD)).toBe('x y');
  });
});

// ------------------------------------------------------------------ D, E and H through the real SDK

interface Reply {
  status: number;
  body: string;
}
const json = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });
function built(reply: (path: string, signal: AbortSignal) => Reply | Promise<Reply>, o: { stepUp?: () => Promise<string>; renew?: (s: Session) => Promise<unknown> } = {}) {
  const d = device();
  d.items.set(RECORD, 'none');
  const session = memorySession('device-1');
  session.signIn(tokens(MEMBER));
  const sent: string[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    const path = new URL(url).pathname;
    sent.push(path);
    const r = await reply(path, init!.signal!);
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  const clientFor = (accessToken: string, stepUpToken?: string) =>
    createClient({ baseUrl: 'http://localhost:3000', getAccessToken: () => accessToken, ...(stepUpToken ? { getStepUpToken: () => stepUpToken } : {}), fetch });
  const api = sdkApi(clientFor(jwt(MEMBER)), session, { clientFor, stepUp: o.stepUp ?? (async () => 'su'), ...(o.renew ? { renew: () => o.renew!(session) } : {}) });
  const openSends = createOpenSends(d.store);
  const sends = createPerDiemSends({ api: api.perDiem, openSends, session, locks: 'one_screen' });
  return { d, session, sends, sent, openSends };
}
const OK = json(201, { id: 's1', state: 'pending' });

describe('TST-PAY-005 D: the member changes (T-1937)', () => {
  it('before the call: nothing is sent', async () => {
    const b: ReturnType<typeof built> = built(() => OK, { stepUp: async () => (b.session.signIn(tokens(OTHER)), 'su') });
    expect(await b.sends.send(A())).toEqual({ kind: 'nothing_sent' });
    expect(b.sent).toEqual([]);
    expect(b.openSends.open(MEMBER)).toEqual({ state: 'none' });
  });

  it('during the call: the answer does not count and the record of the first member is kept', async () => {
    const b: ReturnType<typeof built> = built(() => (b.session.signIn(tokens(OTHER)), OK));
    expect(await b.sends.send(A())).toEqual({ kind: 'no_answer' });
    expect(b.openSends.open(MEMBER).state).toBe('open');
    expect(b.openSends.open(OTHER)).toEqual({ state: 'absent' });
  });

  it('settle is given the id read at the start', async () => {
    const b = built(() => OK);
    const settle = vi.spyOn(b.openSends, 'settle');
    await b.sends.send(A());
    await seen(b);
    expect(settle.mock.calls.map((c) => c[0])).toEqual([MEMBER]);
  });
});

describe('TST-PAY-005 E: what is an answer (T-1937)', () => {
  it.each([
    ['a 408', json(408, { code: 'RATE_LIMITED', title: 'timeout', status: 408, type: 'about:blank' })],
    ['a 499', json(499, { code: 'VALIDATION_FAILED', title: 'closed', status: 499, type: 'about:blank' })],
    ['an HTML 400', { status: 400, body: '<html>bad</html>' }],
    ['a problem body with no code', json(422, { title: 'no', status: 422 })],
    ['a 201 without an id', json(201, { state: 'pending' })],
    ['a 201 without a state', json(201, { id: 's1' })],
  ])('%s keeps the key', async (_, reply) => {
    const b = built(() => reply);
    expect(await b.sends.send(A())).toEqual({ kind: 'no_answer' });
    expect(b.openSends.open(MEMBER).state).toBe('open');
  });
});

describe('TST-PAY-005 H: the time limit (T-1937)', () => {
  const silent = (_: string, signal: AbortSignal) => new Promise<Reply>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));

  it('a send and a close that never answer are no answer after the limit', async () => {
    vi.useFakeTimers();
    const b = built(silent);
    const out = b.sends.send(A());
    await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
    expect(await out).toEqual({ kind: 'no_answer' });
    const close = b.sends.checkAndStop();
    await vi.advanceTimersByTimeAsync(SEND_CALL_TIMEOUT_MS);
    expect(await close).toEqual({ kind: 'no_answer' });
    expect(b.openSends.open(MEMBER).state).toBe('open');
  });

  it('a slow passkey step is not counted', async () => {
    vi.useFakeTimers();
    const b = built(() => OK, { stepUp: () => new Promise((r) => setTimeout(() => r('su'), 3 * SEND_CALL_TIMEOUT_MS)) });
    const out = b.sends.send(A());
    await vi.advanceTimersByTimeAsync(3 * SEND_CALL_TIMEOUT_MS);
    expect((await out).kind).toBe('sent');
  });
});

describe('TST-PAY-005 I: two tabs on web', () => {
  it('one clearing an unreadable record while the other presses send: the key is kept', async () => {
    const w = world();
    w.d.items.set(RECORD, 'x y');
    const a = w.tab();
    const b = w.tab();
    let release!: () => void;
    const real = w.api.sends;
    w.api.sends = async (e) => (await new Promise<void>((r) => (release = r)), real(e));
    const clearing = a.sends.clearUnreadable();
    await tick();
    expect((await b.sends.send(A())).kind).toBe('busy');
    release();
    expect((await clearing).kind).toBe('cleared');
    w.api.sends = real;
    w.answer.send = 'lost';
    await b.sends.send(A());
    expect((await a.sends.clearUnreadable()).kind).toBe('locked');
    expect(w.d.items.get(RECORD)).toBe(w.moneyCalls()[0]!.key);
  });
});

describe('TST-PAY-005 "no money left" is never plain where another payment may have been made (T-2031)', () => {
  const UNPAID_STATES = ['failed', 'cancelled', 'returned'] as const;
  const PAID_STATES = ['held', 'pending', 'in_review', 'settled'] as const;
  const retried = async (state: string, locks?: 'phone') => {
    const w = world();
    const t = w.tab(locks ? { locks } : {});
    w.answer.send = 'lost';
    await t.sends.send(A());
    w.api.send = async () => sendOf(state);
    return t.sends.retry();
  };
  const stopped = async (state: string, locks?: 'phone') => {
    const w = world();
    const t = w.tab(locks ? { locks } : {});
    w.answer.send = 'lost';
    await t.sends.send(A());
    w.api.closeSendKey = async () => ({ closed: false, send: sendOf(state) });
    return t.sends.checkAndStop();
  };

  it.each(UNPAID_STATES)('web: "Try again" and "Check and stop" answered with a send that %s ask to look first', async (state) => {
    expect(await retried(state)).toEqual({ kind: 'sent', send: sendOf(state), lookFirst: true });
    expect(await stopped(state)).toEqual({ kind: 'sent', send: sendOf(state), lookFirst: true });
  });

  it.each(PAID_STATES)('web: a send that is %s carries no such words', async (state) => {
    expect(await retried(state)).toEqual({ kind: 'sent', send: sendOf(state) });
    expect(await stopped(state)).toEqual({ kind: 'sent', send: sendOf(state) });
  });

  it.each(['4xx', 'passkey'] as const)('web: a first send that ends with "nothing sent" (%s) asks to look first, a phone does not', async (answer) => {
    for (const locks of [undefined, 'phone'] as const) {
      const w = world();
      w.answer.send = answer;
      const said = await w.tab(locks ? { locks } : {}).sends.send(A());
      expect(said.kind).toBe('nothing_sent');
      expect('lookFirst' in said).toBe(!locks);
    }
  });

  it.each(UNPAID_STATES)('a phone, its own key: a send that %s is said plainly', async (state) => {
    expect(await retried(state, 'phone')).toEqual({ kind: 'sent', send: sendOf(state) });
    expect(await stopped(state, 'phone')).toEqual({ kind: 'sent', send: sendOf(state) });
  });

  /** A phone stops a key while the record takes no write, pays from the purse, and starts again. */
  const afterRestart = async (close: 'closed' | 'failed' | 'settled') => {
    const w = world();
    const first = w.tab({ locks: 'phone' });
    w.answer.send = 'lost';
    await first.sends.send(A());
    if (close !== 'closed') w.api.closeSendKey = async () => ({ closed: false, send: sendOf(close) });
    w.d.fault.write = true;
    await first.sends.checkAndStop();
    await seen(first);
    await first.sends.pass(async () => 'paid');
    w.d.fault.write = false;
    return w.tab({ locks: 'phone' }).sends.checkAndStop();
  };

  it('a phone, after a restart: a key found on the record is not answered with a plain "nothing was sent"', async () => {
    expect(await afterRestart('closed')).toEqual({ kind: 'nothing_sent', lookFirst: true });
    expect(await afterRestart('failed')).toEqual({ kind: 'sent', send: sendOf('failed'), lookFirst: true });
    expect(await afterRestart('settled')).toEqual({ kind: 'sent', send: sendOf('settled') });
  });

  const withLocks = (w: ReturnType<typeof world>, locks: WebLocks | undefined) => {
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    return createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks });
  };

  it('with no locks at all it is still the web: "Check and stop" asks to look first', async () => {
    const w = world();
    w.d.items.set(RECORD, 'key-of-another-run');
    expect(await withLocks(w, undefined).checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
  });

  it('and so it is when the lock request starts to throw after the send, for a key of this run', async () => {
    const w = world();
    let down = false;
    const tab = browserLocks().tab();
    const sends = withLocks(w, { request: (name, o, callback) => (down ? Promise.reject(new Error('SecurityError')) : tab.request(name, o, callback)) });
    w.answer.send = 'lost';
    await sends.send(A());
    down = true;
    expect(await sends.checkAndStop()).toEqual({ kind: 'nothing_sent', lookFirst: true });
  });
});

describe('TST-PAY-005 I: the purse and the browser lock (T-1974)', () => {
  const run = async () => 'paid';

  it('a purse payment is told "busy" while another tab has a send out, also when it cannot read the record', async () => {
    const w = world();
    const a = w.tab();
    const b = w.tab();
    w.answer.send = 'hang';
    void a.sends.send(A());
    await tick();
    w.d.fault.read = true;
    await expect(b.sends.pass(run)).rejects.toMatchObject({ why: 'busy' });
  });

  it('and no send starts in another tab while a purse payment is out', async () => {
    const w = world();
    const a = w.tab();
    const b = w.tab();
    let done!: () => void;
    const paying = a.sends.pass(() => new Promise<void>((r) => (done = r)));
    await tick();
    expect((await b.sends.send(A())).kind).toBe('busy');
    done();
    await paying;
    expect((await b.sends.send(A())).kind).toBe('sent');
  });

  it('a store that stays broken does not keep the member from the purse', async () => {
    const w = world();
    w.d.fault.read = w.d.fault.write = true;
    await expect(w.tab().sends.pass(run)).resolves.toBe('paid');
    await expect(w.tab({ locks: 'none' }).sends.pass(run)).resolves.toBe('paid');
  });

  it('a lock request that throws does not keep the member from the purse, and a purse call that fails is made once', async () => {
    const w = world();
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const sends = createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks: { request: () => Promise.reject(new Error('SecurityError')) } });
    await expect(sends.pass(run)).resolves.toBe('paid');
    const fails = vi.fn(async () => Promise.reject(lost()));
    await expect(w.tab().sends.pass(fails)).rejects.toThrow('the connection was lost');
    expect(fails).toHaveBeenCalledTimes(1);
  });

  it('a key written while the lock was being granted stops the purse payment', async () => {
    const w = world();
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const late: WebLocks = { request: async (name, _o, callback) => (w.d.items.set(RECORD, 'key-of-another-tab'), callback({ name })) };
    const sends = createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks: late });
    const paid = vi.fn(run);
    await expect(sends.pass(paid)).rejects.toMatchObject({ why: 'locked' });
    expect(paid).not.toHaveBeenCalled();
  });

  it.each([
    ['granted', (go: () => Promise<unknown>) => go()],
    ['refused by a throw', () => Promise.reject(new Error('SecurityError'))],
  ] as const)('the member is checked again once the lock is %s: after a sign-out or another sign-in nothing is paid', async (_, answer) => {
    for (const next of [MEMBER, OTHER]) {
      const w = world();
      const session = memorySession('device-1');
      session.signIn(tokens(MEMBER));
      const locks = {
        request: (name: string, _o: unknown, callback: (lock: unknown) => Promise<unknown>) => {
          session.signOut();
          sends.dropIntents();
          session.signIn(tokens(next, 2));
          return answer(() => callback({ name }));
        },
      } as unknown as WebLocks;
      const sends: PerDiemSends = createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks });
      const paid = vi.fn(run);
      await expect(sends.pass(paid)).rejects.toMatchObject({ why: 'signed_out' });
      expect(paid).not.toHaveBeenCalled();
    }
  });

  it('a lock request that throws reads the record again before the purse pays', async () => {
    const w = world();
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const locks: WebLocks = { request: () => (w.d.items.set(RECORD, 'key-of-another-tab'), Promise.reject(new Error('SecurityError'))) };
    const sends = createPerDiemSends({ api: w.api, openSends: createOpenSends(w.d.store), session, locks });
    const paid = vi.fn(run);
    await expect(sends.pass(paid)).rejects.toMatchObject({ why: 'locked' });
    expect(paid).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ random orders of events against a server that counts payments

/** A send recorded in one of these states took no money. */
const UNPAID = new Set(['failed', 'cancelled', 'returned']);
type Unpaid = 'failed' | 'cancelled' | 'returned';
type How = 'answer' | 'refuse' | 'passkey' | 'answer lost' | 'request late' | 'request lost' | `${'answer' | 'answer lost'}: ${Unpaid}`;

/** The server's side of the contract: a key is recorded once, replayed for ever, or closed for good. A payment is member and intent. */
function countingServer() {
  const recorded = new Map<string, string>();
  /** The keys whose send ended with no money taken, and how. */
  const ended = new Map<string, Unpaid>();
  const closed = new Set<string>();
  /** Requests that left the app and have not reached the server; one may arrive after the app gave up on it. */
  const late: { key: string; paid: string }[] = [];
  /** Requests whose answer the app is still waiting for. */
  const waiting: ((how: How) => void)[] = [];
  const count = (paid: string) => [...recorded].filter(([k, p]) => p === paid && !ended.has(k)).length;
  const record = (key: string, paid: string, end?: Unpaid) => {
    if (closed.has(key)) return false;
    if (!recorded.has(key)) {
      recorded.set(key, paid);
      if (end) ended.set(key, end);
    }
    return true;
  };
  const sent = (key: string) => sendOf(ended.get(key) ?? 'pending', key);
  const api = {
    list: async () => ({ items: [{ enrolmentId: 'e1', institutionId: 'i', institutionName: 'n', hasCard: false }] }),
    sends: async () => ({ items: [...recorded.keys()].map(sent) }),
    send: (_: string, body: { amount: { minor: string } }, key: string, partyId: string) =>
      new Promise<PerDiemSend>((resolve, reject) => {
        const paid = `${partyId}:${body.amount.minor}`;
        waiting.push((full) => {
          const [how, end] = full.split(': ') as [How, Unpaid | undefined];
          if (how === 'answer') return record(key, paid, end) ? resolve(sent(key)) : reject(refusal(409, 'IDEMPOTENCY_CONFLICT', { reason: 'start_new_send' }));
          if (how === 'refuse') return recorded.has(key) ? resolve(sent(key)) : reject(refusal(422, 'LIMIT_EXCEEDED'));
          if (how === 'passkey') return reject(new SendNotStarted(null));
          if (how === 'answer lost') record(key, paid, end);
          if (how === 'request late') late.push({ key, paid });
          reject(lost());
        });
      }),
    closeSendKey: (key: string) =>
      new Promise<ClosedSendKey>((resolve, reject) => {
        waiting.push((full) => {
          const how = full.split(': ')[0] as How;
          const settle = (): ClosedSendKey => (recorded.has(key) ? { closed: false, send: sent(key) } : (closed.add(key), { closed: true }));
          if (how === 'answer') return resolve(settle());
          if (how === 'refuse') return reject(refusal(429, 'RATE_LIMITED'));
          if (how === 'answer lost') settle();
          reject(lost());
        });
      }),
  };
  const arrive = () => {
    const r = late.shift();
    if (r) record(r.key, r.paid);
  };
  /** Could still turn into a payment. */
  const live = (key: string) => !closed.has(key) && !recorded.has(key) && late.some((r) => r.key === key);
  return { api, waiting, late, arrive, record, recorded, count, live };
}

/** How the answer comes, for a press that is answered before anything else happens; absent: it waits. */
const HOW = fc.constantFrom<How>(
  ...(['answer', 'answer', 'answer', 'answer lost', 'answer lost', 'request late', 'request lost', 'refuse', 'passkey'] as const),
  ...(['answer: failed', 'answer lost: failed', 'answer lost: cancelled', 'answer lost: returned'] as const),
);
const tab = fc.nat(1);
const now = fc.option(HOW, { nil: undefined, freq: 3 });
/** The member dismisses what the press led to, once it is there. */
const dismiss = fc.boolean();
const step = fc.oneof(
  { weight: 8, arbitrary: fc.record({ do: fc.constant('send' as const), tab, intent: fc.nat(1), how: now, dismiss }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('retry' as const), tab, how: now, dismiss }) },
  { weight: 6, arbitrary: fc.record({ do: fc.constant('stop' as const), tab, how: now, dismiss }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('deliver' as const), how: HOW }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('arrive' as const) }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('close' as const), tab }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('open' as const), tab }) },
  // `late`: the payment gets no answer, and may reach the server after the lock is free.
  { weight: 2, arbitrary: fc.record({ do: fc.constant('purse' as const), tab, intent: fc.nat(1), late: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('clear' as const), tab }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('garble' as const) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('restart' as const), tab }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('sign' as const), tab, other: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('fault' as const), fault: fc.constantFrom('write' as const, 'drop' as const, 'read' as const), on: fc.boolean() }) },
);
/** Two tabs that only press send and "Check and stop": the long exchanges that the wide mix seldom reaches. */
const ANSWERS = fc.constantFrom<How>('answer', 'answer lost', 'request lost');
const exchange = fc.oneof(
  fc.record({ do: fc.constant('send' as const), tab, intent: fc.nat(1), how: ANSWERS, dismiss: fc.constant(true) }),
  fc.record({ do: fc.constant('stop' as const), tab, how: fc.constant<How>('answer'), dismiss: fc.constant(true) }),
);
type Step = typeof step extends fc.Arbitrary<infer S> ? S : never;

/** Microtasks only: nothing in the fake world waits on a timer. */
const flush = async () => {
  for (let i = 0; i < 40; i++) await null;
};

/**
 * Each tab is its own screen and its own memory of what the member was told there. A tab that pressed send for an intent is OWED the
 * truth about it: until that tab is told "sent" or "look", it must not start a second payment for the intent while the first can
 * still happen or has happened, and it must not be told a plain "nothing was sent" while the intent has been paid since its press.
 * A screen may close before the answer, and then hears nothing. Lost and garbled KEYS are left out, and a restart forgets what only
 * memory could show: the record on the device is all a new run has.
 */
async function play(steps: readonly Step[], on: 'web' | 'phone' = 'web', ended?: (recorded: ReadonlyMap<string, string>, owed: string[]) => void) {
  const AMOUNTS = ['2500', '900'];
  const d = device();
  const locks = browserLocks();
  const server = countingServer();
  let purses = 0;
  // Collected, not thrown where they happen: the service catches what its calls throw.
  const broken: string[] = [];
  const load = () => {
    const session = memorySession('device-1');
    session.signIn(tokens(MEMBER));
    const handle = locks.tab();
    const lock: WebLocks | 'one_screen' = on === 'phone' ? 'one_screen' : handle;
    const dead = { is: false };
    /** What this tab pressed for and was not yet told about: payments of the intent before the press, and the key. */
    const owed = new Map<string, { base: number; key: string }>();
    const pay = (paid: string, key: string) => {
      const o = owed.get(paid);
      if (o?.key === key) return;
      if (o) {
        if (server.count(paid) !== o.base) broken.push(`a second payment of ${paid}, unwarned`);
        if (server.live(o.key)) broken.push(`a second key for ${paid} while the first can still arrive`);
      }
      owed.set(paid, { base: server.count(paid), key });
    };
    // As api.ts: an answer after a change of member does not count; a closed page hears nothing.
    const heard = <T,>(call: Promise<T>) => {
      const generation = session.generation();
      return new Promise<T>((resolve, reject) => {
        const same = () => session.generation() === generation;
        call.then(
          (v) => !dead.is && (same() ? resolve(v) : reject(lost())),
          (e: unknown) => !dead.is && reject(same() ? e : lost()),
        );
      });
    };
    const api = {
      ...server.api,
      send: (...a: Parameters<typeof server.api.send>) => (pay(`${a[3]}:${a[1].amount.minor}`, a[2]), heard(server.api.send(...a))),
      closeSendKey: (key: string) => heard(server.api.closeSendKey(key)),
    };
    const sends = createPerDiemSends({ api, openSends: createOpenSends(d.store), session, locks: lock });
    /** Owed from before a restart, by members whose record this run has not read yet; `seen`: their payments at the restart. */
    const unread = new Map<string, { base: number; key: string; seen: number }>();
    /** The member of each press that has not ended: the service is busy for them in this tab, and reads nothing. */
    const out: string[] = [];
    return { sends, session, close: handle.close, dead, owed, unread, pay, out, screen: 1, open: true, confirmed: new Set<string>() };
  };
  type Tab = ReturnType<typeof load>;
  // A phone has one screen stack: every step of either tab is its own.
  const tabs: Tab[] = on === 'phone' ? [load()] : [load(), load()];
  const who = (t: Tab) => (t.session.accessToken() === jwt(OTHER) ? OTHER : MEMBER);
  /** A run can know of an earlier run's send only from the signed-in member's record, once the store gives it. */
  const known = (t: Tab) => {
    if (d.fault.read) return;
    for (const [paid, was] of t.unread) {
      if (!paid.startsWith(who(t))) continue;
      t.unread.delete(paid);
      // What was paid before the record could be read is not this tab's to have known.
      if (d.items.get(`zuz.openSend.${who(t)}`) === was.key) t.owed.set(paid, { key: was.key, base: was.base + server.count(paid) - was.seen });
    }
  };
  /** Where the service reads the signed-in member's record: at a press, when one ends, and at each `refresh`, unless busy. */
  const reads = (t: Tab) => {
    if (!t.out.includes(who(t))) known(t);
  };
  /** As the layout does at the start of a run and at a sign-in. */
  const read = (t: Tab) => {
    t.sends.refresh();
    reads(t);
  };
  const all = (t: Tab, member: string) => [...t.owed.keys()].filter((p) => p.startsWith(member)).forEach((p) => t.owed.delete(p));
  /** The member reads an outcome or a list on this tab's screen. */
  const learn = (t: Tab, member: string, o: SendOutcome) => {
    if (o.kind === 'sent') t.owed.delete(server.recorded.get(o.send.id)!);
    // On a phone "look first" excuses nothing: there the invariants hold without it.
    if (o.kind === 'look') all(t, member);
    // The activity list shows what has been paid, not what may still arrive.
    else if (on === 'web' && (o.kind === 'sent' || o.kind === 'nothing_sent') && o.lookFirst)
      for (const [paid, was] of t.owed) if (paid.startsWith(member) && !server.live(was.key)) t.owed.delete(paid);
    if (o.kind === 'unseen') learn(t, member, o.kept.outcome);
    if (o.kind === 'confirm')
      for (const s of o.sends) {
        t.confirmed.add(s.id);
        t.owed.delete(server.recorded.get(s.id)!);
      }
  };
  /** An open screen shows what the service keeps, and the member dismisses it. */
  const look = async (t: Tab) => {
    for (let i = 0; i < 6; i++) {
      // A `refresh`, and so is what an acknowledgement ends with: the next turn's call here stands for that one.
      const k = kept(t.sends);
      reads(t);
      if (!k) return;
      learn(t, who(t), k.outcome);
      await t.sends.acknowledge(k.id);
      await flush();
    }
  };
  const press = (t: Tab, out: (member: string) => Promise<SendOutcome>) => {
    t.open = true;
    const member = who(t);
    const screen = t.screen;
    const ends = out(member);
    t.out.push(member);
    void ends.then((o) => {
      t.out.splice(t.out.indexOf(member), 1);
      // The press ended with a `refresh`, for whoever is signed in now.
      reads(t);
      // Told when it happens, whether or not anyone reads it. "No money left" is never said plainly on the web; on a phone it
      // must be true of what was pressed for.
      const unpaid = o.kind === 'sent' && UNPAID.has(o.send.state);
      if (on === 'web' && (unpaid || o.kind === 'nothing_sent') && !o.lookFirst) broken.push(`a plain "${o.kind}" with no money sent, on the web`);
      if (on === 'phone' && unpaid) {
        const paid = server.recorded.get(o.send.id)!;
        const was = t.owed.get(paid);
        if (was && server.count(paid) !== was.base) broken.push(`told no money left after ${paid} was paid`);
      }
      if (on === 'phone' && o.kind === 'nothing_sent')
        for (const [paid, was] of t.owed) {
          if (!paid.startsWith(member)) continue;
          if (server.count(paid) !== was.base) broken.push(`told nothing was sent after ${paid} was paid`);
          else if (!server.live(was.key)) t.owed.delete(paid); // told, and true: the member may send it again
        }
      if (t.open && t.screen === screen) learn(t, member, o);
    });
  };
  const deliver = async (how: How) => {
    server.waiting.shift()?.(how);
    await flush();
  };
  for (const s of steps) {
    const at = 'tab' in s ? s.tab % tabs.length : 0;
    const t = 'tab' in s ? tabs[at]! : undefined;
    const before = server.waiting.length;
    // A press reads the signed-in member's record before it does anything.
    if (s.do === 'send' || s.do === 'retry' || s.do === 'stop' || s.do === 'clear' || s.do === 'purse') reads(t!);
    if (s.do === 'send') press(t!, () => t!.sends.send(intent(AMOUNTS[s.intent]!), [...t!.confirmed]));
    if (s.do === 'retry') press(t!, () => t!.sends.retry());
    if (s.do === 'stop') press(t!, () => t!.sends.checkAndStop());
    if (s.do === 'clear') press(t!, () => t!.sends.clearUnreadable([...t!.confirmed]));
    await flush();
    if ((s.do === 'send' || s.do === 'retry' || s.do === 'stop') && s.how && server.waiting.length > before) {
      server.waiting.pop()!(s.how);
      await flush();
    }
    if ('dismiss' in s && s.dismiss && t!.open) await look(t!);
    if (s.do === 'purse') {
      const paid = `${who(t!)}:${AMOUNTS[s.intent]}`;
      await t!.sends
        .pass(async () => {
          const key = `purse-${++purses}`;
          t!.pay(paid, key);
          t!.owed.delete(paid); // what the purse screen says of its own payment is not this service's
          // A phone run's purse answers at once.
          if (!s.late || on === 'phone') return server.record(key, paid);
          server.late.push({ key, paid });
          throw lost();
        })
        .catch(() => undefined);
    }
    if (s.do === 'deliver') await deliver(s.how);
    if (s.do === 'arrive') server.arrive();
    if (s.do === 'close') {
      t!.open = false;
      t!.screen++;
    }
    if (s.do === 'open') {
      t!.open = true;
      await look(t!);
    }
    if (s.do === 'garble' && [undefined, 'none'].includes(d.items.get(RECORD))) d.items.set(RECORD, 'x y');
    if (s.do === 'restart') {
      t!.dead.is = true;
      t!.close();
      const next = load();
      // A new run can show only what its record leads to. With the store down, or for a member who is not signed in, nothing yet.
      for (const [paid, was] of t!.unread) next.unread.set(paid, was);
      for (const [paid, was] of t!.owed) if (server.recorded.has(was.key)) next.unread.set(paid, { ...was, seen: server.count(paid) });
      tabs[at] = next;
      read(next);
    }
    if (s.do === 'sign') {
      t!.session.signOut();
      t!.sends.dropIntents();
      t!.session.signIn(tokens(s.other ? OTHER : MEMBER));
      read(t!);
    }
    if (s.do === 'fault') d.fault[s.fault] = s.on;
    await flush();
    expect(broken).toEqual([]);
  }
  // The way out: with the store and the network back, "Check and stop" ends every lock.
  d.fault.write = d.fault.drop = d.fault.read = false;
  while (server.waiting.length) await deliver('request lost');
  tabs.forEach((t) => t.close());
  const last = load();
  for (let i = 0; i < 3 && last.sends.refresh().state === 'locked'; i++) {
    void last.sends.checkAndStop();
    await flush();
    await deliver('answer');
    await look(last);
  }
  expect(['free', 'unreadable']).toContain(last.sends.refresh().state);
  ended?.(
    server.recorded,
    tabs.flatMap((t) => [...t.owed.keys()]),
  );
}

/** Orders of events that once broke the rule, each run as it is and as the start of a search around it. */
const UNWRITTEN: Step[] = [
  { do: 'send', tab: 0, intent: 1, how: 'request late', dismiss: false },
  { do: 'fault', fault: 'write', on: true },
  { do: 'stop', tab: 1, how: 'answer', dismiss: true },
  { do: 'purse', tab: 1, intent: 1, late: false },
];
const ASK: Step = { do: 'stop', tab: 0, how: 'answer', dismiss: false };
/** The other tab settles the key while the record takes no write, and pays from the purse. */
const endedElsewhere = (state: Unpaid): Step[] => [
  { do: 'send', tab: 0, intent: 1, how: `answer lost: ${state}`, dismiss: false },
  { do: 'fault', fault: 'write', on: true },
  { do: 'stop', tab: 1, how: 'answer', dismiss: true },
  { do: 'purse', tab: 1, intent: 1, late: false },
];
const SIGN_OTHER: Step = { do: 'sign', tab: 0, other: true };
/** Another member's send gets no answer, and the app starts again with the first member signed in. */
const ANOTHERS: Step[] = [SIGN_OTHER, { do: 'send', tab: 0, intent: 0, how: 'answer lost', dismiss: false }, { do: 'restart', tab: 0 }];
const FIXED: readonly (readonly [string, readonly Step[]])[] = [
  ['a key another tab stopped and could not write off: the first tab is not told plainly that nothing was sent (T-1974)', [...UNWRITTEN, ASK]],
  ['nor once the store takes writes again, when nothing on the record says another tab was there (T-1974)', [...UNWRITTEN, { do: 'fault', fault: 'write', on: false }, ASK]],
  [
    'no purse payment runs while another tab waits on its passkey, the record unread (T-1974)',
    [
      { do: 'send', tab: 1, intent: 1, how: undefined, dismiss: false },
      { do: 'fault', fault: 'read', on: true },
      { do: 'purse', tab: 0, intent: 1, late: false },
      { do: 'fault', fault: 'read', on: false },
      { do: 'deliver', how: 'passkey' },
    ],
  ],
  [
    'a paid send nobody saw, stopped by the other tab, which then loses a send of its own (T-1974)',
    [
      { do: 'send', tab: 1, intent: 0, how: undefined, dismiss: false },
      { do: 'close', tab: 1 },
      { do: 'deliver', how: 'answer' },
      { do: 'stop', tab: 0, how: 'answer', dismiss: true },
      { do: 'send', tab: 0, intent: 0, how: 'request lost', dismiss: false },
      { do: 'stop', tab: 1, how: 'answer', dismiss: false },
    ],
  ],
  ...(['failed', 'cancelled', 'returned'] as const).map(
    (state) => [`"Check and stop" answered with a send that ${state}, settled by the other tab first (T-2031)`, [...endedElsewhere(state), ASK]] as const,
  ),
  ['"Try again" answered with a send that failed, settled by the other tab first (T-2031)', [...endedElsewhere('failed'), { do: 'retry', tab: 0, how: 'answer', dismiss: false }]],
  [
    'a purse payment that lands late, during a send the other tab has refused (T-2031)',
    [
      { do: 'purse', tab: 0, intent: 1, late: true },
      { do: 'send', tab: 1, intent: 1, how: undefined, dismiss: false },
      { do: 'arrive' },
      { do: 'deliver', how: 'refuse' },
    ],
  ],
  ['after a restart, a send of a member who was not signed in holds their purse once their record is read (T-2063)', [...ANOTHERS, SIGN_OTHER, { do: 'purse', tab: 0, intent: 0, late: false }]],
  ['once read at a sign-in, it holds the purse though the store then fails (T-2063)', [...ANOTHERS, SIGN_OTHER, { do: 'fault', fault: 'read', on: true }, SIGN_OTHER, { do: 'purse', tab: 0, intent: 0, late: false }]],
  ['and a store that answers again holds it at the purse, with no sign-in in between (T-2063)', [...ANOTHERS, { do: 'fault', fault: 'read', on: true }, SIGN_OTHER, { do: 'fault', fault: 'read', on: false }, { do: 'purse', tab: 0, intent: 0, late: false }]],
  [
    'a store that answered and failed again with nothing pressed between has told this run nothing (T-2066)',
    [...ANOTHERS, { do: 'fault', fault: 'read', on: true }, SIGN_OTHER, { do: 'fault', fault: 'read', on: false }, { do: 'fault', fault: 'read', on: true }, { do: 'purse', tab: 0, intent: 0, late: false }],
  ],
];

type Edit = { kind: 'insert' | 'replace' | 'remove'; at: number; step: Step };
const edit: fc.Arbitrary<Edit> = fc.record({ kind: fc.constantFrom<Edit['kind']>('insert', 'replace', 'remove'), at: fc.nat(1000), step });
/** A fixed case with up to three steps of it added, changed or taken out. */
const nearFixed = fc.tuple(fc.constantFrom(...FIXED.map(([, steps]) => steps)), fc.array(edit, { minLength: 1, maxLength: 3 })).map(([base, edits]) => {
  const steps = [...base];
  for (const e of edits) steps.splice(e.at % (steps.length + (e.kind === 'insert' ? 1 : 0) || 1), e.kind === 'insert' ? 0 : 1, ...(e.kind === 'remove' ? [] : [e.step]));
  return steps;
});

describe('TST-PAY-005 any order of taps, answers, closed screens, restarts, sign-outs, tabs and store faults (T-1937)', () => {
  it('never starts an unwarned second payment, and never leaves the member without a way out', { timeout: 240_000 }, async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 30, size: 'max' }), (steps) => play(steps)), { numRuns: 4000 });
  });

  it.each(FIXED)('%s', async (_, steps) => {
    await play(steps);
  });

  it('with a record this run never read, a store that fails does not keep that member from the purse (T-2063)', async () => {
    let paid = false;
    await play([...ANOTHERS, { do: 'fault', fault: 'read', on: true }, SIGN_OTHER, { do: 'purse', tab: 0, intent: 0, late: false }], 'phone', (recorded) => (paid = recorded.has('purse-1')));
    expect(paid).toBe(true);
  });

  it('a record first read when a press ends is one this run knows of, and holds the purse though the store then fails (T-2067)', async () => {
    let paid = true;
    let owed: string[] = [];
    await play(
      [
        ...ANOTHERS,
        // This server lists every member's sends: the first press asks to confirm them, the second goes out.
        { do: 'send', tab: 0, intent: 0, how: undefined, dismiss: false },
        { do: 'send', tab: 0, intent: 0, how: undefined, dismiss: false },
        { do: 'fault', fault: 'read', on: true },
        SIGN_OTHER,
        { do: 'fault', fault: 'read', on: false },
        { do: 'deliver', how: 'answer' },
        { do: 'fault', fault: 'read', on: true },
        { do: 'purse', tab: 0, intent: 0, late: false },
      ],
      'web',
      (recorded, o) => {
        paid = recorded.has('purse-1');
        owed = o;
      },
    );
    expect(paid).toBe(false);
    expect(owed).toContain(`${OTHER}:2500`);
  });

  it('on a phone, one tab and no look-first to lean on (T-2031)', { timeout: 240_000 }, async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 30, size: 'max' }), (steps) => play(steps, 'phone')), { numRuns: 4000 });
  });

  it('nor in any order a few steps away from those', { timeout: 240_000 }, async () => {
    await fc.assert(fc.asyncProperty(nearFixed, (steps) => play(steps)), { numRuns: 5000 });
  });

  it('nor when two tabs take turns closing and sending', { timeout: 240_000 }, async () => {
    await fc.assert(fc.asyncProperty(fc.array(exchange, { minLength: 8, maxLength: 16, size: 'max' }), (steps) => play(steps)), { numRuns: 20_000 });
  });
});
