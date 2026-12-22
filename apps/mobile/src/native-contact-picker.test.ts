// T-1923 (TST-PAY-014): one number from the phone's own picker behind the `Contacts` seam. The native module is a fake; nothing here
// loads native code.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeContactPicker, PICKER_RETURN_GRACE_MS, type ContactPickerModule } from './native-contact-picker.ts';

function fakeModule(answer: () => unknown = () => null) {
  const calls: unknown[][] = [];
  const module = { pickPhone: (...args: unknown[]) => (calls.push(args), answer()) } as unknown as ContactPickerModule;
  return { module, calls };
}
const answering = (row: unknown) => fakeModule(() => Promise.resolve(row));

/** A module whose picker stays open until the test answers it. */
function openModule() {
  const open: ((row: unknown) => void)[] = [];
  const f = fakeModule(() => new Promise((resolve) => open.push(resolve)));
  return { ...f, open };
}

function fakeAppState() {
  const listeners = new Set<(state: string) => void>();
  return {
    listeners,
    emit: (state: string) => [...listeners].forEach((l) => l(state)),
    addEventListener: (_: 'change', listener: (state: string) => void) => {
      listeners.add(listener);
      return { remove: () => void listeners.delete(listener) };
    },
  };
}

const ROW = { name: 'Avi Example', phone: '050-123 4567' };
const GRANTED = { status: 'granted', contact: ROW };

describe('one number from the picker (T-1923, TST-PAY-014)', () => {
  const consoleCalls: unknown[][] = [];
  beforeEach(() => {
    consoleCalls.length = 0;
    for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void consoleCalls.push(a));
  });
  afterEach(() => {
    expect(consoleCalls).toEqual([]);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('a chosen number is granted, with exactly a name and a number as the phone holds them', async () => {
    const f = answering({ ...ROW, email: 'avi@example.test', id: '17' });
    const result = await nativeContactPicker(f.module).pickOne();
    expect(result).toStrictEqual(GRANTED);
    expect(f.calls).toEqual([[]]);
  });

  it('a number with no name is granted with an empty name', async () => {
    for (const name of [undefined, null, '']) {
      expect(await nativeContactPicker(answering({ name, phone: '+972501234567' }).module).pickOne()).toStrictEqual({ status: 'granted', contact: { name: '', phone: '+972501234567' } });
    }
  });

  it('a row without a number is nothing', async () => {
    for (const phone of ['', '   ', null, undefined, 5]) expect(await nativeContactPicker(answering({ name: 'Avi', phone }).module).pickOne(), String(phone)).toStrictEqual({ status: 'cancelled' });
  });

  it('a closed picker is cancelled', async () => {
    for (const row of [null, undefined]) expect(await nativeContactPicker(answering(row).module).pickOne()).toStrictEqual({ status: 'cancelled' });
  });

  it('no picker, or a build without the module, is unavailable', async () => {
    expect(await nativeContactPicker(null).pickOne()).toStrictEqual({ status: 'unavailable' });
    const none = fakeModule(() => Promise.reject(Object.assign(new Error('no app answers'), { code: 'ERR_PICKER_UNAVAILABLE' })));
    expect(await nativeContactPicker(none.module).pickOne()).toStrictEqual({ status: 'unavailable' });
  });

  it('a module that throws is unavailable, never a throw, and the next press opens again', async () => {
    let first = true;
    const f = fakeModule(() => {
      if (!first) return Promise.resolve(ROW);
      first = false;
      throw new Error('boom');
    });
    const picker = nativeContactPicker(f.module);
    expect(await picker.pickOne()).toStrictEqual({ status: 'unavailable' });
    expect(await picker.pickOne()).toStrictEqual(GRANTED);
  });

  it('two calls at once open one picker and get one answer; nothing is kept for the next call', async () => {
    const f = openModule();
    const picker = nativeContactPicker(f.module);
    const a = picker.pickOne();
    const b = picker.pickOne();
    expect(f.calls).toHaveLength(1);
    f.open[0]!(ROW);
    expect(await a).toStrictEqual(GRANTED);
    expect(await b).toStrictEqual(GRANTED);
    const next = picker.pickOne();
    expect(f.calls).toHaveLength(2);
    f.open[1]!(null);
    expect(await next).toStrictEqual({ status: 'cancelled' });
  });

  it('a picker that is gone without an answer is cancelled shortly after the app is in front again', async () => {
    vi.useFakeTimers();
    const f = openModule();
    const app = fakeAppState();
    const picker = nativeContactPicker(f.module, app);
    let answer: unknown;
    void picker.pickOne().then((r) => (answer = r));
    // While the picker is in front the app is not: however long the member takes, the pick stays open.
    app.emit('background');
    await vi.advanceTimersByTimeAsync(PICKER_RETURN_GRACE_MS * 20);
    expect(answer).toBeUndefined();
    app.emit('active');
    await vi.advanceTimersByTimeAsync(PICKER_RETURN_GRACE_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toStrictEqual({ status: 'cancelled' });
    expect(app.listeners.size).toBe(0);
    void picker.pickOne();
    expect(f.calls).toHaveLength(2);
  });

  it('leaving the front again holds the pick open', async () => {
    vi.useFakeTimers();
    const f = openModule();
    const app = fakeAppState();
    let answer: unknown;
    void nativeContactPicker(f.module, app).pickOne().then((r) => (answer = r));
    app.emit('background');
    app.emit('active');
    app.emit('background');
    await vi.advanceTimersByTimeAsync(PICKER_RETURN_GRACE_MS * 2);
    expect(answer).toBeUndefined();
    f.open[0]!(ROW);
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toStrictEqual(GRANTED);
  });

  it('an answer that comes with the app in front wins, and leaves no listener and no timer', async () => {
    vi.useFakeTimers();
    const f = openModule();
    const app = fakeAppState();
    const result = nativeContactPicker(f.module, app).pickOne();
    app.emit('background');
    app.emit('active');
    f.open[0]!(ROW);
    expect(await result).toStrictEqual(GRANTED);
    expect(app.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
