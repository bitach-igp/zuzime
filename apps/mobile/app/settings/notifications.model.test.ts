// T-1844 REQ-NOT-001: the model behind Settings, Notifications. It shows only what the server has answered, sends one field per
// control, and keeps changes in the order the member made them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationPreferences, NotificationPreferencesApi, NotificationPreferencesPatch } from '../../src/api.ts';
import { settled } from '../../src/model.ts';
import { createNotificationsModel, deviceTimeZone, forgetNotificationSaves, NOTIFICATIONS_TIMEOUT_MS, offeredZone } from './notifications.model.ts';

const STORED: NotificationPreferences = { language: null, effectiveLanguage: 'he', optOut: [], timeZone: 'Europe/London', quietHours: null, alwaysOn: ['security', 'emergency'] };

/** A server that applies each patch as the API does, and holds every answer until the test releases it. */
function server(initial: Partial<NotificationPreferences> = {}) {
  let stored: NotificationPreferences = { ...STORED, ...initial };
  const sent: NotificationPreferencesPatch[] = [];
  const waiting: ((fail?: unknown, applied?: boolean) => void)[] = [];
  const reads = { count: 0, fail: false };
  const api: NotificationPreferencesApi = {
    get: async () => {
      reads.count += 1;
      if (reads.fail) throw new TypeError('offline');
      return stored;
    },
    set: (patch) => {
      sent.push(patch);
      return new Promise((resolve, reject) => {
        waiting.push((fail, applied) => {
          if (fail && !applied) return reject(fail);
          const q = patch.quietHours === undefined ? stored.quietHours : patch.quietHours.start === patch.quietHours.end ? null : patch.quietHours;
          stored = { ...stored, ...patch, quietHours: q };
          // Applied but the answer is lost on the way.
          if (fail) return reject(fail);
          resolve(stored);
        });
      });
    },
  };
  const answer = async (fail?: unknown, applied = false) => {
    await settled();
    waiting.shift()!(fail, applied);
    await settled();
  };
  return { api, sent, answer, waiting, reads };
}

async function loaded(initial: Partial<NotificationPreferences> = {}, phone: () => string | undefined = () => 'Europe/London') {
  const s = server(initial);
  const model = createNotificationsModel({ notificationPreferences: s.api, phoneTimeZone: phone });
  await model.load();
  return { ...s, model, prefs: () => model.store.get().prefs! };
}

describe('notification settings model (T-1844)', () => {
  it('loads the stored choices', async () => {
    const m = await loaded({ language: 'en', effectiveLanguage: 'en', optOut: ['marketing'], quietHours: { start: '22:00', end: '06:00' } });
    expect(m.model.store.get()).toMatchObject({ status: 'ready', busy: [] });
    expect(m.prefs()).toMatchObject({ language: 'en', optOut: ['marketing'], timeZone: 'Europe/London', quietHours: { start: '22:00', end: '06:00' } });
    expect(m.sent).toEqual([]);
  });

  it('each control sends only its own field', async () => {
    const m = await loaded({ quietHours: { start: '22:00', end: '06:00' } });
    void m.model.setLanguage('he');
    await m.answer();
    void m.model.setLanguage(null);
    await m.answer();
    void m.model.setReceive('service', false);
    await m.answer();
    void m.model.setTime('start', '23:30');
    await m.answer();
    void m.model.setTime('end', '05:00');
    await m.answer();
    expect(m.sent).toEqual([
      { language: 'he' },
      { language: null },
      { optOut: ['service'] },
      { quietHours: { start: '23:30', end: '06:00' } },
      { quietHours: { start: '23:30', end: '05:00' } },
    ]);
  });

  it('sends nothing for a value already stored, and never two equal times', async () => {
    const m = await loaded({ quietHours: { start: '22:00', end: '06:00' } });
    await m.model.setLanguage(null);
    await m.model.setReceive('money', true);
    await m.model.setQuiet(true);
    await m.model.setTime('start', '22:00');
    await m.model.setTime('start', '06:00');
    await m.model.setTime('end', '22:00');
    expect(m.sent).toEqual([]);
    expect(m.model.store.get().busy).toEqual([]);
  });

  it('turning quiet hours off sends equal times, on sends 23:00 and 07:00', async () => {
    const m = await loaded({ quietHours: { start: '22:00', end: '06:00' } });
    void m.model.setQuiet(false);
    await m.answer();
    expect(m.sent[0]!.quietHours!.start).toBe(m.sent[0]!.quietHours!.end);
    expect(m.prefs().quietHours).toBeNull();
    void m.model.setQuiet(true);
    await m.answer();
    expect(m.sent[1]).toEqual({ quietHours: { start: '23:00', end: '07:00' } });
    expect(m.prefs().quietHours).toEqual({ start: '23:00', end: '07:00' });
  });

  it('shows only the answered choice and marks the control busy while it saves', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    await settled();
    expect(m.prefs().optOut).toEqual([]);
    expect(m.model.store.get().busy).toEqual(['money']);
    await m.answer();
    expect(m.prefs().optOut).toEqual(['money']);
    expect(m.model.store.get().busy).toEqual([]);
  });

  it.each([
    ['a network failure', new TypeError('offline')],
    ['a recovery hold', Object.assign(new Error('held'), { code: 'RECOVERY_HOLD', status: 403 })],
    ['an ended session', Object.assign(new Error('session'), { code: 'UNAUTHENTICATED', status: 401 })],
  ])('a failed save restores the old value and says so (%s)', async (_name, failure) => {
    const m = await loaded({ quietHours: { start: '22:00', end: '06:00' } });
    void m.model.setQuiet(false);
    await m.answer(failure);
    expect(m.prefs().quietHours).toEqual({ start: '22:00', end: '06:00' });
    expect(m.model.store.get()).toMatchObject({ status: 'ready', busy: [], error: 'notifications.saveFailed' });
    void m.model.setReceive('money', false);
    await settled();
    expect(m.model.store.get().error).toBeUndefined();
  });

  it('two quick changes end on the last one', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('money', true);
    await settled();
    // The second waits for the first answer, however late it is.
    expect(m.waiting).toHaveLength(1);
    await m.answer();
    expect(m.model.store.get().busy).toEqual(['money']);
    await m.answer();
    expect(m.sent).toEqual([{ optOut: ['money'] }, { optOut: [] }]);
    expect(m.prefs().optOut).toEqual([]);
    expect(m.model.store.get().busy).toEqual([]);
  });

  it('a later change to the list keeps an earlier one that was answered', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('marketing', false);
    await m.answer();
    await m.answer();
    expect(m.sent).toEqual([{ optOut: ['money'] }, { optOut: ['money', 'marketing'] }]);
    expect(m.prefs().optOut).toEqual(['money', 'marketing']);
  });

  it('a later change leaves out an earlier one that failed, and still says that one did not save', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('marketing', false);
    await m.answer(new TypeError('offline'));
    await m.answer();
    expect(m.sent[1]).toEqual({ optOut: ['marketing'] });
    expect(m.prefs().optOut).toEqual(['marketing']);
    expect(m.model.store.get().error).toBe('notifications.saveFailed');
  });

  it('a change made while others are still going keeps the failure on screen', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('service', false);
    await m.answer(new TypeError('offline'));
    void m.model.setReceive('marketing', false);
    expect(m.model.store.get().error).toBe('notifications.saveFailed');
    await m.answer();
    await m.answer();
    expect(m.model.store.get()).toMatchObject({ busy: [], error: 'notifications.saveFailed' });
  });

  it('a failed load offers a retry and shows no switches', async () => {
    let fail = true;
    const model = createNotificationsModel({ notificationPreferences: { get: async () => (fail ? Promise.reject(Object.assign(new Error('session'), { status: 401 })) : STORED), set: async () => STORED } });
    await model.load();
    expect(model.store.get()).toMatchObject({ status: 'error' });
    expect(model.store.get().prefs).toBeUndefined();
    fail = false;
    await model.load();
    expect(model.store.get()).toMatchObject({ status: 'ready', prefs: STORED });
  });
});

describe("the phone's time zone (T-1844)", () => {
  it("the phone's time zone is offered only when it differs and is stored only on the press", async () => {
    const same = await loaded({}, () => 'Europe/London');
    expect(offeredZone(same.model.store.get())).toBeUndefined();
    await same.model.useZone();
    expect(same.sent).toEqual([]);

    const m = await loaded({ quietHours: { start: '22:00', end: '06:00' } }, () => 'Asia/Tokyo');
    expect(offeredZone(m.model.store.get())).toBe('Asia/Tokyo');
    expect(m.sent).toEqual([]);
    void m.model.useZone();
    await settled();
    expect(m.prefs().timeZone).toBe('Europe/London');
    expect(m.model.store.get().busy).toEqual(['zone']);
    await m.answer();
    expect(m.sent).toEqual([{ timeZone: 'Asia/Tokyo' }]);
    expect(m.prefs().timeZone).toBe('Asia/Tokyo');
    expect(offeredZone(m.model.store.get())).toBeUndefined();
  });

  it('compares zones as names, so another name for the same place is offered', async () => {
    const m = await loaded({ timeZone: 'Asia/Kolkata' }, () => 'Asia/Calcutta');
    expect(offeredZone(m.model.store.get())).toBe('Asia/Calcutta');
  });

  it.each([
    ['empty', () => ''],
    ['missing', () => undefined],
    ['unreadable', () => { throw new RangeError('no zone'); }],
  ])('offers nothing when the phone answer is %s', async (_name, phone) => {
    const m = await loaded({}, phone);
    expect(m.model.store.get().status).toBe('ready');
    expect(offeredZone(m.model.store.get())).toBeUndefined();
    await m.model.useZone();
    expect(m.sent).toEqual([]);
  });

  it("reads the phone's zone from the runtime", () => {
    expect(deviceTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('waits its turn behind an earlier save', async () => {
    const m = await loaded({}, () => 'Asia/Tokyo');
    void m.model.setReceive('money', false);
    void m.model.useZone();
    await settled();
    expect(m.sent).toEqual([{ optOut: ['money'] }]);
    await m.answer();
    await m.answer();
    expect(m.sent).toEqual([{ optOut: ['money'] }, { timeZone: 'Asia/Tokyo' }]);
  });

  it.each([
    [Object.assign(new Error('zone'), { code: 'VALIDATION_FAILED', status: 422 }), 'notifications.quiet.zoneRefused'],
    [new TypeError('offline'), 'notifications.saveFailed'],
  ])('tells a refused zone apart from a save that did not get through', async (failure, key) => {
    const m = await loaded({}, () => 'Asia/Tokyo');
    void m.model.useZone();
    await m.answer(failure);
    expect(m.prefs().timeZone).toBe('Europe/London');
    expect(m.model.store.get()).toMatchObject({ busy: [], error: key });
  });
});

describe('a save whose outcome is not known (T-1844)', () => {
  const unknown: [string, unknown][] = [
    ['no answer', new TypeError('offline')],
    ['a server error', Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 })],
    ['a request timeout', Object.assign(new Error('slow'), { status: 408 })],
  ];

  it.each(unknown)('reads again and shows what the server has, when it did save (%s)', async (_name, failure) => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    await m.answer(failure, true);
    expect(m.prefs().optOut).toEqual(['money']);
    expect(m.model.store.get()).toMatchObject({ busy: [], error: undefined });
  });

  it.each(unknown)('reads again and says it did not save, when the server has the old value (%s)', async (_name, failure) => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    await m.answer(failure);
    expect(m.reads.count).toBe(2);
    expect(m.prefs().optOut).toEqual([]);
    expect(m.model.store.get().error).toBe('notifications.saveFailed');
  });

  it('works out the next change from what was read again', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('marketing', false);
    await m.answer(new TypeError('offline'), true);
    await m.answer();
    expect(m.sent[1]).toEqual({ optOut: ['money', 'marketing'] });
  });

  it('says the change could not be confirmed when the read fails too, and a retry reads again', async () => {
    const m = await loaded();
    m.reads.fail = true;
    void m.model.setReceive('money', false);
    await m.answer(new TypeError('offline'), true);
    expect(m.model.store.get()).toMatchObject({ status: 'ready', busy: [], error: 'notifications.unconfirmed' });
    m.reads.fail = false;
    await m.model.load();
    expect(m.model.store.get()).toMatchObject({ status: 'ready', error: undefined });
    expect(m.prefs().optOut).toEqual(['money']);
  });

  it('keeps the present words for a refusal, without reading again', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    await m.answer(Object.assign(new Error('held'), { code: 'RECOVERY_HOLD', status: 403 }));
    expect(m.reads.count).toBe(1);
    expect(m.model.store.get().error).toBe('notifications.saveFailed');
  });
});

describe('leaving the screen during a save (T-1844)', () => {
  it('the next screen reads only after the old save is answered', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    const next = createNotificationsModel({ notificationPreferences: m.api });
    const load = next.load();
    await settled();
    expect(m.reads.count).toBe(1);
    expect(next.store.get().status).toBe('loading');
    await m.answer();
    await load;
    expect(next.store.get().prefs!.optOut).toEqual(['money']);
  });

  it('a sign-out ends the queue: what waited is not sent, and the next load does not wait', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    void m.model.setReceive('marketing', false);
    await settled();
    forgetNotificationSaves();
    const next = createNotificationsModel({ notificationPreferences: m.api });
    await next.load();
    expect(next.store.get().status).toBe('ready');
    await m.answer();
    await settled();
    expect(m.sent).toEqual([{ optOut: ['money'] }]);
  });

  it('a sign-out during a lost answer reads nothing for the old session', async () => {
    const m = await loaded();
    void m.model.setReceive('money', false);
    await settled();
    forgetNotificationSaves();
    await m.answer(new TypeError('offline'));
    expect(m.reads.count).toBe(1);
  });
});

describe('a request that never answers (T-1844)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  /** Each call is held until the test answers it, and its signal is kept. */
  function held() {
    const gets: { signal: AbortSignal | undefined; answer: (p: NotificationPreferences) => void }[] = [];
    const sets: { patch: NotificationPreferencesPatch; signal: AbortSignal | undefined; answer: (p: NotificationPreferences) => void }[] = [];
    const api: NotificationPreferencesApi = {
      get: (signal) => new Promise((answer) => void gets.push({ signal, answer })),
      set: (patch, signal) => new Promise((answer) => void sets.push({ patch, signal, answer })),
    };
    const open = async () => {
      const model = createNotificationsModel({ notificationPreferences: api });
      const load = model.load();
      await pass();
      gets.at(-1)!.answer(STORED);
      await load;
      return model;
    };
    return { api, gets, sets, open };
  }

  it('waits 15 seconds', () => {
    expect(NOTIFICATIONS_TIMEOUT_MS).toBe(15_000);
  });

  it('a save that never answers is read again, and a reopened screen loads', async () => {
    const h = held();
    const first = await h.open();
    void first.setReceive('money', false);
    const next = createNotificationsModel({ notificationPreferences: h.api });
    void next.load();
    await pass(NOTIFICATIONS_TIMEOUT_MS - 1);
    expect([h.gets.length, h.sets[0]!.signal!.aborted]).toEqual([1, false]);
    await pass(1);
    expect(h.sets[0]!.signal!.aborted).toBe(true);
    // The read after the unanswered save, then the reopened screen's own.
    h.gets[1]!.answer(STORED);
    await pass();
    h.gets[2]!.answer(STORED);
    await pass();
    expect(first.store.get()).toMatchObject({ busy: [], error: 'notifications.saveFailed' });
    expect(next.store.get()).toMatchObject({ status: 'ready', prefs: STORED });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a load that never answers offers the retry, and its late answer changes nothing', async () => {
    const h = held();
    const model = createNotificationsModel({ notificationPreferences: h.api });
    void model.load();
    await pass(NOTIFICATIONS_TIMEOUT_MS - 1);
    expect(model.store.get().status).toBe('loading');
    await pass(1);
    expect(model.store.get()).toMatchObject({ status: 'error', error: 'common.error.generic' });
    expect(h.gets[0]!.signal!.aborted).toBe(true);
    h.gets[0]!.answer(STORED);
    await pass();
    expect(model.store.get().status).toBe('error');
    expect(model.store.get().prefs).toBeUndefined();
  });

  it('a late answer to a save changes nothing', async () => {
    const h = held();
    const model = await h.open();
    void model.setReceive('money', false);
    await pass(NOTIFICATIONS_TIMEOUT_MS);
    h.gets[1]!.answer(STORED);
    await pass();
    const after = model.store.get();
    h.sets[0]!.answer({ ...STORED, optOut: ['money'] });
    await pass();
    expect(model.store.get()).toBe(after);
  });

  it('says the change could not be confirmed when the read after it never answers either', async () => {
    const h = held();
    const model = await h.open();
    void model.setReceive('money', false);
    await pass(2 * NOTIFICATIONS_TIMEOUT_MS);
    expect(model.store.get()).toMatchObject({ busy: [], error: 'notifications.unconfirmed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['answered', async () => STORED],
    ['refused', () => Promise.reject(Object.assign(new Error('no'), { status: 403 }))],
    ['thrown at once', () => { throw new Error('at once'); }],
  ])('leaves no timer running when a call is %s', async (_name, set) => {
    const model = createNotificationsModel({ notificationPreferences: { get: async () => STORED, set } });
    await model.load();
    await model.setReceive('money', false);
    expect(model.store.get().busy).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('after a change that could not be confirmed (T-1844)', () => {
  async function unconfirmed() {
    const m = await loaded();
    m.reads.fail = true;
    void m.model.setReceive('money', false);
    void m.model.setReceive('marketing', false);
    await m.answer(new TypeError('offline'), true);
    return m;
  }

  it('the next change is not sent while the server cannot be read', async () => {
    const m = await unconfirmed();
    await settled();
    expect(m.sent).toHaveLength(1);
    expect(m.model.store.get()).toMatchObject({ busy: [], error: 'notifications.unconfirmed' });
  });

  it('a change made later reads first, and keeps the unconfirmed one', async () => {
    const m = await unconfirmed();
    await settled();
    m.reads.fail = false;
    void m.model.setReceive('service', false);
    await m.answer();
    expect(m.sent[1]).toEqual({ optOut: ['money', 'service'] });
    void m.model.setReceive('marketing', false);
    await m.answer();
    // Once read, the next one goes without another read: load, two that failed, one before sending.
    expect(m.reads.count).toBe(4);
  });
});

describe('a sign-out ends what the member began (T-1844)', () => {
  const OTHER: NotificationPreferences = { ...STORED, language: 'en', effectiveLanguage: 'en', timeZone: 'Asia/Tokyo' };
  type Held<T> = { answer: (value: T) => void; fail: (e: unknown) => void };

  /** One api for the whole app, as on a phone: every call is held until the test answers it. */
  function app() {
    const gets: Held<NotificationPreferences>[] = [];
    const sets: (Held<NotificationPreferences> & { patch: NotificationPreferencesPatch })[] = [];
    const api: NotificationPreferencesApi = {
      get: () => new Promise((answer, fail) => void gets.push({ answer, fail })),
      set: (patch) => new Promise((answer, fail) => void sets.push({ patch, answer, fail })),
    };
    const model = () => createNotificationsModel({ notificationPreferences: api });
    const open = async () => {
      const m = model();
      const load = m.load();
      await settled();
      gets.at(-1)!.answer(STORED);
      await load;
      return m;
    };
    /** Sign-out, then another person opens the screen. */
    const nextPerson = async () => {
      forgetNotificationSaves();
      const m = model();
      void m.load();
      await settled();
      gets.at(-1)!.answer(OTHER);
      await settled();
      return m;
    };
    return { gets, sets, model, open, nextPerson };
  }

  const lost = new TypeError('offline');

  it('during the read before a waiting change is sent: it is not sent', async () => {
    const a = app();
    const old = await a.open();
    void old.setReceive('money', false);
    await settled();
    a.sets[0]!.fail(lost);
    await settled();
    a.gets[1]!.fail(lost);
    await settled();
    void old.setReceive('service', false);
    await settled();
    const next = await a.nextPerson();
    const before = old.store.get();
    a.gets[2]!.answer(STORED);
    await settled();
    expect(a.sets).toHaveLength(1);
    expect(old.store.get()).toBe(before);
    expect(next.store.get().prefs).toEqual(OTHER);
  });

  it.each([
    ['answered', (h: Held<NotificationPreferences>) => h.answer(STORED)],
    ['lost', (h: Held<NotificationPreferences>) => h.fail(lost)],
  ])('during the read after a lost save, %s: the waiting change is not sent', async (_name, end) => {
    const a = app();
    const old = await a.open();
    void old.setReceive('money', false);
    void old.setReceive('service', false);
    await settled();
    a.sets[0]!.fail(lost);
    await settled();
    await a.nextPerson();
    const before = old.store.get();
    end(a.gets[1]!);
    await settled();
    expect(a.sets).toHaveLength(1);
    expect(old.store.get()).toBe(before);
  });

  it.each([
    ['answered', (h: Held<NotificationPreferences>) => h.answer({ ...STORED, optOut: ['money'] })],
    ['refused', (h: Held<NotificationPreferences>) => h.fail(Object.assign(new Error('no'), { status: 401 }))],
    ['lost', (h: Held<NotificationPreferences>) => h.fail(lost)],
  ])('during a save with another waiting, %s: nothing more is sent, read or shown', async (_name, end) => {
    const a = app();
    const old = await a.open();
    void old.setReceive('money', false);
    void old.setReceive('service', false);
    await settled();
    const next = await a.nextPerson();
    const before = old.store.get();
    end(a.sets[0]!);
    await settled();
    expect([a.sets.length, a.gets.length]).toEqual([1, 2]);
    expect(old.store.get()).toBe(before);
    expect(next.store.get().prefs).toEqual(OTHER);
  });

  it.each([
    ['answered', (h: Held<NotificationPreferences>) => h.answer(STORED)],
    ['lost', (h: Held<NotificationPreferences>) => h.fail(lost)],
  ])('during a load, %s: nothing of it is shown', async (_name, end) => {
    const a = app();
    const old = a.model();
    void old.load();
    await settled();
    const next = await a.nextPerson();
    end(a.gets[0]!);
    await settled();
    expect(old.store.get().status).toBe('loading');
    expect(old.store.get().prefs).toBeUndefined();
    expect(next.store.get().prefs).toEqual(OTHER);
  });

  it('right after a press: nothing is sent for it', async () => {
    const a = app();
    const old = await a.open();
    void old.setReceive('money', false);
    forgetNotificationSaves();
    await settled();
    expect(a.sets).toEqual([]);
  });

  it('right after a load began: nothing is read for it', async () => {
    const a = app();
    void a.model().load();
    forgetNotificationSaves();
    await settled();
    expect(a.gets).toEqual([]);
  });
});
