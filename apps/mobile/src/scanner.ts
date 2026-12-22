// One scan of a pay code (T-1922, REQ-PAY-013), without a camera of its own: it asks for the permission, says when the sheet is open
// (`components/ScannerSheet.tsx` renders it) and gives exactly one answer per scan. The pay flow waits while a scan is open, so every
// way out ends here: a code, Close, Android back, the app going to the background, a camera that does not start, no permission, and the
// sheet leaving the tree. No picture is taken or kept, and a code's content goes only into the answer.
import type { Camera, ScanResult } from './device.ts';
import { createStore, type Store } from './model.ts';

/** What this app uses of `expo-camera`'s `Camera`: the one permission request. It answers at once when already granted or refused for good. */
export interface CameraPermissionModule {
  requestCameraPermissionsAsync(): Promise<{ granted: boolean }>;
}
/** The slice of react-native's `AppState` the scan listens to. */
export interface AppStateSource {
  addEventListener(type: 'change', listener: (state: string) => void): { remove(): void };
}

/** How long the camera may take to report ready. */
export const CAMERA_START_TIMEOUT_MS = 10_000;
/** How long the permission request may take to answer while the app is in front. */
export const PERMISSION_RETURN_GRACE_MS = 10_000;

export interface ScannerState {
  /** The number of the open sheet's scan; absent: no sheet. */
  open?: number | undefined;
}

export interface Scanner extends Camera {
  store: Store<ScannerState>;
  /** A sheet that can show a scan is mounted; the returned function says it left the tree. */
  attach(): () => void;
  /** The sheet's events. Each names the scan it belongs to, so a late one from an earlier sheet changes nothing. */
  ready(scan: number): void;
  code(scan: number, data: string): void;
  close(scan: number): void;
  failed(scan: number): void;
}

interface Running {
  scan: number;
  result: Promise<ScanResult>;
  end(answer: ScanResult): void;
}

export function createScanner(module: CameraPermissionModule, appState: AppStateSource): Scanner {
  const store = createStore<ScannerState>({});
  let sheets = 0;
  let scans = 0;
  let running: Running | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const settle = (scan: number, answer: ScanResult) => {
    if (running?.scan !== scan) return;
    const { end } = running;
    running = undefined;
    end(answer);
  };
  const limit = (scan: number, ms: number, answer: ScanResult) => {
    clearTimeout(timer);
    timer = setTimeout(() => settle(scan, answer), ms);
  };

  const scanOnce = (): Promise<ScanResult> => {
    // A second call while a scan runs gets the first one's answer.
    if (running) return running.result;
    if (sheets === 0) return Promise.resolve({ status: 'unavailable' });
    const scan = ++scans;
    let resolve!: (answer: ScanResult) => void;
    const result = new Promise<ScanResult>((r) => (resolve = r));
    const watch = appState.addEventListener('change', (state) => {
      if (store.get().open === scan) {
        if (state === 'background') settle(scan, { status: 'cancelled' });
      } else if (state === 'active') {
        // The system's question is gone: its answer is due.
        limit(scan, PERMISSION_RETURN_GRACE_MS, { status: 'cancelled' });
      } else {
        // Android reports the background while its own permission question is up, so this alone ends nothing.
        clearTimeout(timer);
      }
    });
    running = {
      scan,
      result,
      end: (answer) => {
        clearTimeout(timer);
        watch.remove();
        store.set({});
        resolve(answer);
      },
    };
    // Held while the system's question is up (the app is then not in front).
    limit(scan, PERMISSION_RETURN_GRACE_MS, { status: 'cancelled' });
    new Promise<{ granted: boolean }>((r) => r(module.requestCameraPermissionsAsync())).then(
      (permission) => {
        if (running?.scan !== scan) return;
        if (!permission.granted) return settle(scan, { status: 'denied' });
        limit(scan, CAMERA_START_TIMEOUT_MS, { status: 'unavailable' });
        store.set({ open: scan });
      },
      () => settle(scan, { status: 'unavailable' }),
    );
    return result;
  };

  return {
    store,
    scanOnce,
    attach() {
      sheets++;
      let mounted = true;
      return () => {
        if (!mounted) return;
        mounted = false;
        sheets--;
        if (sheets === 0 && running) settle(running.scan, { status: 'cancelled' });
      };
    },
    ready(scan) {
      if (store.get().open === scan) clearTimeout(timer);
    },
    code(scan, data) {
      settle(scan, { status: 'granted', payload: data });
    },
    close(scan) {
      settle(scan, { status: 'cancelled' });
    },
    failed(scan) {
      settle(scan, { status: 'unavailable' });
    },
  };
}
