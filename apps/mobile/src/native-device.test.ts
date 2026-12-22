// T-1254 (TST-ESIM-001): the phone's device facts, location and clipboard behind the `Device` seam. The three native modules are fakes
// that record what they are asked; nothing here loads expo-device, expo-location or expo-clipboard.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { supportsOneTapInstall } from './device.ts';
import { nativeBindings } from './native-bindings.ts';
import { nativeClipboard, nativeDevice, nativeDeviceInfo, nativeLocation, type ClipboardModule, type DeviceFactsModule, type LocationModule } from './native-device.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.resolve(here, rel), 'utf8');

type Kind = DeviceFactsModule['deviceType'];
const DeviceType = { UNKNOWN: 0, PHONE: 1, TABLET: 2, DESKTOP: 3, TV: 4 } as unknown as DeviceFactsModule['DeviceType'];
const PHONE = 1 as unknown as Kind;
const TABLET = 2 as unknown as Kind;
const UNKNOWN = 0 as unknown as Kind;

function fakeFacts(over: { osVersion?: string | null; modelName?: string | null; deviceType?: Kind } = {}): DeviceFactsModule {
  // `deviceName` is the owner's own name for the phone ("Noa's iPhone"): it is on the real module, and the binding must never read it.
  return { DeviceType, osVersion: '17.4', modelName: 'iPhone 15', deviceType: PHONE, deviceName: "Noa's iPhone", ...over } as DeviceFactsModule;
}

describe('nativeDeviceInfo (TST-ESIM-001 a)', () => {
  it('takes the platform from the OS, the version from osVersion and the label from modelName', () => {
    expect(nativeDeviceInfo(fakeFacts(), 'ios')).toEqual({ platform: 'ios', osVersion: '17.4', esimCapable: true, model: 'iPhone 15' });
    expect(nativeDeviceInfo(fakeFacts({ osVersion: '14', modelName: 'Pixel 8' }), 'android')).toEqual({ platform: 'android', osVersion: '14', esimCapable: true, model: 'Pixel 8' });
  });

  it("never reads deviceName, the owner's own name for the phone", () => {
    const facts = fakeFacts({ modelName: null });
    const guarded = new Proxy(facts, { get: (t, k) => (k === 'deviceName' ? expect.unreachable('deviceName was read') : Reflect.get(t, k)) });
    const info = nativeDeviceInfo(guarded, 'ios');
    expect(info.model).toBeUndefined();
    expect(JSON.stringify(info)).not.toContain('Noa');
    expect(read('./native-device.ts').replace(/\/\/.*$/gm, '')).not.toMatch(/deviceName/);
  });

  it('has no model key when the module has no model name (an absent key, not undefined)', () => {
    for (const modelName of [null, '']) expect('model' in nativeDeviceInfo(fakeFacts({ modelName }), 'ios')).toBe(false);
  });

  it('an unknown OS version is "0", so the one-tap rule says no on iOS', () => {
    const info = nativeDeviceInfo(fakeFacts({ osVersion: null }), 'ios');
    expect(info.osVersion).toBe('0');
    expect(supportsOneTapInstall(info)).toBe(false);
  });

  // The rule in the card's Notes, one row per case: a phone can hold an eSIM; a tablet, an unknown type or no answer cannot.
  it.each([
    ['ios', PHONE, true],
    ['ios', TABLET, false],
    ['ios', UNKNOWN, false],
    ['ios', null, false],
    ['android', PHONE, true],
    ['android', TABLET, false],
    ['android', UNKNOWN, false],
    ['android', null, false],
  ] as const)('%s with deviceType %s: esimCapable %s', (os, deviceType, expected) => {
    expect(nativeDeviceInfo(fakeFacts({ deviceType }), os).esimCapable).toBe(expected);
  });

  it('supportsOneTapInstall answers as it does for the web binding: iOS 17.4 and later, any Android', () => {
    const ios = (osVersion: string) => supportsOneTapInstall(nativeDeviceInfo(fakeFacts({ osVersion }), 'ios'));
    expect(ios('17.3')).toBe(false);
    expect(ios('17.4')).toBe(true);
    expect(ios('18.0')).toBe(true);
    expect(supportsOneTapInstall(nativeDeviceInfo(fakeFacts({ osVersion: '9' }), 'android'))).toBe(true);
  });
});

type Perm = { status: 'granted' | 'denied' | 'undetermined' };
function fakeLocation(opts: { permission?: Perm | Error; services?: boolean | Error; fix?: unknown; hang?: boolean } = {}) {
  const calls: string[] = [];
  const fix = opts.fix === undefined ? { coords: { latitude: 31.77, longitude: 35.21, accuracy: 12 } } : opts.fix;
  const module = {
    Accuracy: { High: 4 },
    requestForegroundPermissionsAsync: async () => {
      calls.push('permission');
      if (opts.permission instanceof Error) throw opts.permission;
      return opts.permission ?? { status: 'granted' };
    },
    hasServicesEnabledAsync: async () => {
      calls.push('services');
      if (opts.services instanceof Error) throw opts.services;
      return opts.services ?? true;
    },
    getCurrentPositionAsync: (o: unknown) => {
      calls.push(`fix:${JSON.stringify(o)}`);
      if (opts.hang) return new Promise(() => undefined);
      return fix instanceof Error ? Promise.reject(fix) : Promise.resolve(fix);
    },
    // Present on the real module and never to be called.
    requestBackgroundPermissionsAsync: async () => void calls.push('BACKGROUND'),
    startLocationUpdatesAsync: async () => void calls.push('UPDATES'),
    watchPositionAsync: async () => void calls.push('WATCH'),
    getLastKnownPositionAsync: async () => void calls.push('LAST_KNOWN'),
  };
  return { module: module as unknown as LocationModule, calls };
}

const FIX_CALL = 'fix:{"accuracy":4}';

describe('location.requestOnce (TST-ESIM-001 b)', () => {
  afterEach(() => vi.useRealTimers());

  it('permission granted gives one fix with its accuracy', async () => {
    const { module, calls } = fakeLocation();
    expect(await nativeLocation(module).requestOnce()).toEqual({ status: 'granted', position: { lat: 31.77, lng: 35.21, accuracyM: 12 } });
    expect(calls).toEqual(['permission', 'services', FIX_CALL]);
  });

  it('denied, or never answered, is `denied` and no fix is asked for', async () => {
    for (const status of ['denied', 'undetermined'] as const) {
      const { module, calls } = fakeLocation({ permission: { status } });
      expect(await nativeLocation(module).requestOnce()).toEqual({ status: 'denied' });
      expect(calls).toEqual(['permission']);
    }
  });

  it('services off is `unavailable` without asking for a fix', async () => {
    const { module, calls } = fakeLocation({ services: false });
    expect(await nativeLocation(module).requestOnce()).toEqual({ status: 'unavailable' });
    expect(calls).not.toContain(FIX_CALL);
  });

  it('a module error, no fix, or a fix without an accuracy is `unavailable`, never a throw', async () => {
    const cases = [{ permission: new Error('boom') }, { services: new Error('boom') }, { fix: new Error('E_LOCATION_UNAVAILABLE') }, { fix: null }, { fix: { coords: { latitude: 1, longitude: 2, accuracy: null } } }];
    for (const opts of cases) expect(await nativeLocation(fakeLocation(opts).module).requestOnce()).toEqual({ status: 'unavailable' });
  });

  it('a fix that never comes is `unavailable` after 15 s', async () => {
    vi.useFakeTimers();
    const pending = nativeLocation(fakeLocation({ hang: true }).module).requestOnce();
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ status: 'unavailable' });
  });

  it('caches nothing: two calls ask the module twice', async () => {
    const f = fakeLocation();
    const location = nativeLocation(f.module);
    await location.requestOnce();
    await location.requestOnce();
    expect(f.calls.filter((c) => c === 'permission')).toHaveLength(2);
    expect(f.calls.filter((c) => c === FIX_CALL)).toHaveLength(2);
  });

  it('never asks for background permission, updates, a watch or a stale fix', async () => {
    for (const opts of [{}, { permission: { status: 'denied' as const } }, { services: false }, { fix: new Error('x') }]) {
      const f = fakeLocation(opts);
      await nativeLocation(f.module).requestOnce();
      for (const never of ['BACKGROUND', 'UPDATES', 'WATCH', 'LAST_KNOWN']) expect(f.calls).not.toContain(never);
    }
    expect(read('./native-device.ts')).not.toMatch(/Background|watchPosition|LastKnown|startLocationUpdates/);
  });
});

describe('clipboard.copy (TST-ESIM-001 c)', () => {
  it('writes the text and nothing else', async () => {
    const calls: unknown[][] = [];
    const module = { setStringAsync: async (...a: unknown[]) => (calls.push(a), true), getStringAsync: async () => expect.unreachable('read the clipboard') } as unknown as ClipboardModule;
    await nativeClipboard(module).copy('LPA:1$smdp.example$ABC');
    expect(calls).toEqual([['LPA:1$smdp.example$ABC']]);
  });

  it('a module error rejects, so the screen can show its own error', async () => {
    const module = { setStringAsync: async () => Promise.reject(new Error('clipboard unavailable')) } as unknown as ClipboardModule;
    await expect(nativeClipboard(module).copy('x')).rejects.toThrow('clipboard unavailable');
  });
});

describe('nativeDevice (TST-ESIM-001 d)', () => {
  const camera = { scanOnce: async () => ({ status: 'cancelled' as const }) };
  const contacts = { pickOne: async () => ({ status: 'cancelled' as const }) };
  const device = nativeDevice({ device: fakeFacts(), location: fakeLocation().module, clipboard: { setStringAsync: async () => true } as unknown as ClipboardModule, camera, contacts }, 'android');

  it('is the Device seam: info, location and clipboard', () => {
    expect(device.info.platform).toBe('android');
    expect(typeof device.location.requestOnce).toBe('function');
    expect(typeof device.clipboard.copy).toBe('function');
  });

  it('has the camera (T-1922) and the contact picker (T-1923) it is given', () => {
    expect(device.camera).toBe(camera);
    expect(device.contacts).toBe(contacts);
    expect(read('./native-bindings.native.ts')).not.toMatch(/expo-contacts|expo-image-picker/);
  });
});

describe('only the bindings file imports the camera module (T-1922)', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));

  it('every other file imports types at most', () => {
    const importing = [...sources(here), ...sources(path.resolve(here, '../app'))].filter((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .some((l) => /(from|import\(|require\()\s*['"](expo-camera|barcode-detector)/.test(l) && !/^import type /.test(l)),
    );
    expect(importing.map((f) => path.relative(here, f))).toEqual(['native-bindings.native.ts']);
  });

  it('the bindings give the device a scanner and the sheet the camera view', () => {
    const native = read('./native-bindings.native.ts');
    expect(native).toMatch(/createScanner\(Camera, AppState\)/);
    expect(native).toMatch(/createElement\(ScannerSheet, \{ scanner, CameraView \}\)/);
    expect(native).toMatch(/camera: scanner/);
  });
});

describe('only the bindings file imports the contact picker module (T-1923)', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));

  it('every other file of the app imports nothing from modules/contact-picker', () => {
    const importing = [...sources(here), ...sources(path.resolve(here, '../app'))].filter((f) => /(from|import|import\(|require\()\s*['"][^'"]*modules\/contact-picker/.test(readFileSync(f, 'utf8')));
    expect(importing.map((f) => path.relative(here, f))).toEqual(['native-bindings.native.ts']);
  });

  it('the bindings give the device the picker, watching the app only on Android, where the picker is its own screen', () => {
    const native = read('./native-bindings.native.ts');
    expect(native).toMatch(/nativeContactPicker\(contactPicker, os === 'android' \? AppState : undefined\)/);
    expect(native).toMatch(/camera: scanner, contacts /);
  });

  it('the web build has none: its bindings and its device name no picker', () => {
    expect(nativeBindings()).toBeUndefined();
    for (const f of ['native-bindings.ts', 'web-device.ts']) expect(read(`./${f}`), f).not.toMatch(/contact-?picker|pickOne/i);
  });
});

describe('the import rule', () => {
  const MODULES = ['expo-device', 'expo-location', 'expo-clipboard'];

  it('native-device.ts imports only types from the three modules; only native-bindings.native.ts imports the code', () => {
    const own = read('./native-device.ts');
    for (const m of MODULES) {
      const lines = own.split('\n').filter((l) => l.includes(`from '${m}'`));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(l).toMatch(/^import type /);
    }
    const native = read('./native-bindings.native.ts');
    for (const m of MODULES) expect(native).toMatch(new RegExp(`import \\* as \\w+ from '${m}'`));
    for (const f of ['native-bindings.ts', 'device.ts', 'web-device.ts', 'native-passkeys.ts', '../app/_layout.tsx']) expect(read(f)).not.toMatch(/from 'expo-(device|location|clipboard)'/);
  });
});
