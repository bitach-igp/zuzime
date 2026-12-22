// T-1844 REQ-NOT-001: the model behind Settings, Notifications. It shows only what the server has answered, sends one field per
// control, and keeps changes in the order the member made them.
import { describe, expect, it } from 'vitest';
import type { NotificationPreferences, NotificationPreferencesApi, NotificationPreferencesPatch } from '../../src/api.ts';
import { settled } from '../../src/model.ts';
import { createNotificationsModel } from './notifications.model.ts';

const STORED: NotificationPreferences = { language: null, effectiveLanguage: 'he', optOut: [], timeZone: 'Europe/London', quietHours: null, alwaysOn: ['security', 'emergency'] };

/** A server that applies each patch as the API does, and holds every answer until the test releases it. */
function server(initial: Partial<NotificationPreferences> = {}) {
  let stored: NotificationPreferences = { ...STORED, ...initial };
  const sent: NotificationPreferencesPatch[] = [];
  const waiting: ((fail?: unknown) => void)[] = [];
  const api: NotificationPreferencesApi = {
    get: async () => stored,
    set: (patch) => {
      sent.push(patch);
      return new Promise((resolve, reject) => {
        waiting.push((fail) => {
          if (fail) return reject(fail);
          const q = patch.quietHours === undefined ? stored.quietHours : patch.quietHours.start === patch.quietHours.end ? null : patch.quietHours;
          stored = { ...stored, ...patch, quietHours: q };
          resolve(stored);
        });
      });
    },
  };
  const answer = async (fail?: unknown) => {
    await settled();
    waiting.shift()!(fail);
    await settled();
  };
  return { api, sent, answer, waiting };
}

async function loaded(initial: Partial<NotificationPreferences> = {}) {
  const s = server(initial);
  const model = createNotificationsModel({ notificationPreferences: s.api });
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
