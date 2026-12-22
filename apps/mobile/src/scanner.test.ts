// T-1922 (TST-PAY-013): one scan of a pay code. The camera module and the app's state are fakes; nothing here loads expo-camera.
// Every way a scan can end gives exactly one answer, the permission is asked once per press, and a code's content goes nowhere but the answer.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanResult } from './device.ts';
import { CAMERA_START_TIMEOUT_MS, createScanner, PERMISSION_RETURN_GRACE_MS, type AppStateSource, type CameraPermissionModule } from './scanner.ts';

const PAYLOAD = 'zuz://pay?to=0190a000-0000-7000-8000-000000000002';

function fakes(answer: () => Promise<{ granted: boolean }> = async () => ({ granted: true })) {
  const listeners = new Set<(state: string) => void>();
  const ask = vi.fn(answer);
  const module: CameraPermissionModule = { requestCameraPermissionsAsync: ask };
  const appState: AppStateSource = { addEventListener: (_type, l) => (listeners.add(l), { remove: () => void listeners.delete(l) }) };
  return { module, appState, ask, listeners, emit: (state: string) => [...listeners].forEach((l) => l(state)) };
}

/** A scanner with its sheet mounted, and every answer of one press. */
function mounted(answer?: () => Promise<{ granted: boolean }>) {
  const f = fakes(answer);
  const scanner = createScanner(f.module, f.appState);
  const detach = scanner.attach();
  const press = () => {
    const seen: ScanResult[] = [];
    const result = scanner.scanOnce().then((r) => (seen.push(r), r));
    return { seen, result };
  };
  return { ...f, scanner, detach, press, open: () => scanner.store.get().open };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('one scan (T-1922, TST-PAY-013)', () => {
  it('asks for no permission until a press', () => {
    const s = mounted();
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.open()).toBeUndefined();
  });

  it('granted: opens the sheet and answers the first code, asking once', async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    const id = s.open()!;
    expect(id).toBeDefined();
    s.scanner.ready(id);
    s.scanner.code(id, PAYLOAD);
    expect(s.open()).toBeUndefined();
    expect(await p.result).toEqual({ status: 'granted', payload: PAYLOAD });
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['refused', { granted: false, canAskAgain: true }],
    ['refused for good', { granted: false, canAskAgain: false }],
  ])('permission %s: answers denied and opens no sheet', async (_name, response) => {
    const s = mounted(async () => response);
    const p = s.press();
    expect(await p.result).toEqual({ status: 'denied' });
    expect(s.open()).toBeUndefined();
    expect(s.listeners.size).toBe(0);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('no module'))],
    [
      'throws',
      () => {
        throw new Error('no module');
      },
    ],
  ])('a permission request that %s answers unavailable', async (_name, answer) => {
    const s = mounted(answer);
    expect(await s.press().result).toEqual({ status: 'unavailable' });
    expect(s.open()).toBeUndefined();
  });

  it('a camera that reports a failed start answers unavailable', async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    s.scanner.failed(s.open()!);
    expect(await p.result).toEqual({ status: 'unavailable' });
    expect(s.open()).toBeUndefined();
  });

  it('a camera that never reports ready answers unavailable after the time limit; a ready one stays open', async () => {
    const s = mounted();
    const silent = s.press();
    await flush();
    await vi.advanceTimersByTimeAsync(CAMERA_START_TIMEOUT_MS - 1);
    expect(silent.seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent.seen).toEqual([{ status: 'unavailable' }]);

    const ready = s.press();
    await flush();
    s.scanner.ready(s.open()!);
    await vi.advanceTimersByTimeAsync(CAMERA_START_TIMEOUT_MS * 3);
    expect(ready.seen).toEqual([]);
    expect(s.open()).toBeDefined();
  });

  it('Close (the button and Android back both call it) answers cancelled', async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    s.scanner.close(s.open()!);
    expect(await p.result).toEqual({ status: 'cancelled' });
    expect(s.open()).toBeUndefined();
    // Closed before the camera was ready: its time limit goes with the scan.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the app going to the background while the sheet is open answers cancelled; inactive does not', async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    s.emit('inactive');
    s.emit('active');
    expect(s.open()).toBeDefined();
    s.emit('background');
    expect(await p.result).toEqual({ status: 'cancelled' });
    expect(s.open()).toBeUndefined();
  });

  it("the system's own permission question (which sends the app to the background on Android) does not end the scan", async () => {
    let grant!: (r: { granted: boolean }) => void;
    const s = mounted(() => new Promise((r) => (grant = r)));
    const p = s.press();
    s.emit('background');
    await vi.advanceTimersByTimeAsync(PERMISSION_RETURN_GRACE_MS * 3);
    expect(p.seen).toEqual([]);
    s.emit('active');
    grant({ granted: true });
    await flush();
    expect(s.open()).toBeDefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.seen).toEqual([]);
  });

  it('a permission request that never answers after the app is back answers cancelled, and a late grant opens nothing', async () => {
    let grant!: (r: { granted: boolean }) => void;
    const s = mounted(() => new Promise((r) => (grant = r)));
    const p = s.press();
    s.emit('background');
    s.emit('active');
    await vi.advanceTimersByTimeAsync(PERMISSION_RETURN_GRACE_MS);
    expect(p.seen).toEqual([{ status: 'cancelled' }]);
    grant({ granted: true });
    await flush();
    expect(s.open()).toBeUndefined();
  });

  it('a permission request that never answers, with the app in front all along, answers cancelled', async () => {
    let grant!: (r: { granted: boolean }) => void;
    const s = mounted(() => new Promise((r) => (grant = r)));
    const p = s.press();
    await vi.advanceTimersByTimeAsync(PERMISSION_RETURN_GRACE_MS);
    expect(p.seen).toEqual([{ status: 'cancelled' }]);
    grant({ granted: true });
    await flush();
    expect(s.open()).toBeUndefined();
  });

  it('leaving again during the wait holds the answer until the app is back', async () => {
    const s = mounted(() => new Promise(() => undefined));
    const p = s.press();
    s.emit('active');
    s.emit('background');
    await vi.advanceTimersByTimeAsync(PERMISSION_RETURN_GRACE_MS * 3);
    expect(p.seen).toEqual([]);
    s.emit('active');
    await vi.advanceTimersByTimeAsync(PERMISSION_RETURN_GRACE_MS);
    expect(p.seen).toEqual([{ status: 'cancelled' }]);
  });

  it('two codes in one frame: the first one only', async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    const id = s.open()!;
    s.scanner.code(id, 'first');
    s.scanner.code(id, 'second');
    await flush();
    expect(p.seen).toEqual([{ status: 'granted', payload: 'first' }]);
  });

  it("a code, a failure or a Close after closing changes nothing, and an earlier sheet's events never end a later scan", async () => {
    const s = mounted();
    const p = s.press();
    await flush();
    const old = s.open()!;
    s.scanner.close(old);
    s.scanner.code(old, PAYLOAD);
    s.scanner.failed(old);
    await flush();
    expect(p.seen).toEqual([{ status: 'cancelled' }]);

    const next = s.press();
    await flush();
    s.scanner.code(old, PAYLOAD);
    s.scanner.failed(old);
    s.scanner.close(old);
    s.scanner.ready(old);
    expect(next.seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(CAMERA_START_TIMEOUT_MS);
    expect(next.seen).toEqual([{ status: 'unavailable' }]);
  });

  it('two calls at once share one question, one sheet and one answer', async () => {
    const s = mounted();
    const a = s.press();
    const b = s.press();
    await flush();
    const c = s.press();
    expect(s.ask).toHaveBeenCalledTimes(1);
    s.scanner.code(s.open()!, PAYLOAD);
    const answer = { status: 'granted', payload: PAYLOAD };
    expect(await Promise.all([a.result, b.result, c.result])).toEqual([answer, answer, answer]);
    s.press();
    expect(s.ask).toHaveBeenCalledTimes(2);
  });

  it('the sheet unmounted (sign-out, or Android recreating the activity) answers cancelled, with the sheet open or the question pending', async () => {
    const open = mounted();
    const p = open.press();
    await flush();
    open.detach();
    expect(await p.result).toEqual({ status: 'cancelled' });
    expect(open.open()).toBeUndefined();

    const asking = mounted(() => new Promise(() => undefined));
    const q = asking.press();
    asking.detach();
    expect(await q.result).toEqual({ status: 'cancelled' });
    expect(asking.listeners.size).toBe(0);
  });

  it('one sheet leaving while another is mounted keeps the scan', async () => {
    const s = mounted();
    s.scanner.attach();
    const p = s.press();
    await flush();
    s.detach();
    s.detach();
    expect(p.seen).toEqual([]);
    expect(s.open()).toBeDefined();
  });

  it('with no sheet mounted nothing is asked and the answer is unavailable', async () => {
    const f = fakes();
    expect(await createScanner(f.module, f.appState).scanOnce()).toEqual({ status: 'unavailable' });
    expect(f.ask).not.toHaveBeenCalled();
  });

  it('writes no log, and the module keeps no picture and logs nothing', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const s = mounted();
    const p = s.press();
    await flush();
    s.scanner.code(s.open()!, PAYLOAD);
    await p.result;
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    for (const file of ['./scanner.ts', './components/ScannerSheet.tsx']) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8'), file).not.toMatch(/console\.|takePicture|recordAsync|scanFromURL|launchScanner/);
    }
  });
});
