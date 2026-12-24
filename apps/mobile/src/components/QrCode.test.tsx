// @vitest-environment jsdom
// T-2023: the code box draws a real QR code. What is drawn is read back from the rendered views, compared module for
// module with another encoder's (ZXing's writer) and decoded by ZXing's reader. Both come with the camera package the
// app already has; nothing is added to the lockfile.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import type { AddonOrder, CatalogueItem, ClubApi, EsimUsageApi, PayApi } from '../api.ts';
import { DeviceProvider, fakeDevice } from '../device.ts';
import { COPY, LocaleProvider, type Locale } from '../i18n.ts';
import { recordingOpener } from '../linking.ts';
import { memoryRouter, RouterProvider } from '../navigation.ts';
import { ThemeOverrideProvider, type ThemeMode } from '../theme.ts';
import { createEsimModel, forgetEsimPurchase } from '../../app/club/esim.model.ts';
import { EsimInstallView } from '../../app/club/esim/install.tsx';
import { createPayModel } from '../../app/pay/pay.model.ts';
import { QrView } from '../../app/pay/qr.tsx';
import { QrCode } from './QrCode.tsx';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (orig) => ({
  ...(await orig<typeof ReactNative>()),
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }),
}));

interface Zxing {
  prepareZXingModule(o: { overrides: { wasmBinary: Uint8Array }; fireImmediately: boolean }): Promise<unknown>;
  writeBarcode(text: string, o: { format: 'QRCode'; options: string; scale: number; addQuietZones: boolean }): Promise<{ error: string; symbol: { data: Uint8ClampedArray; width: number; height: number } }>;
  readBarcodes(image: { data: Uint8ClampedArray; width: number; height: number }, o: { formats: string[] }): Promise<{ text: string }[]>;
}
let zxing: Zxing;
beforeAll(async () => {
  // The camera package's own dependency, found where the package manager put it.
  const camera = fs.realpathSync(path.dirname(createRequire(import.meta.url).resolve('expo-camera/package.json')));
  const detector = fs.realpathSync(path.join(camera, '..', 'barcode-detector'));
  const root = fs.realpathSync(path.join(detector, '..', 'zxing-wasm'));
  zxing = (await import(/* @vite-ignore */ pathToFileURL(path.join(root, 'dist/es/full/index.js')).href)) as Zxing;
  await zxing.prepareZXingModule({ overrides: { wasmBinary: fs.readFileSync(path.join(root, 'dist/full/zxing_full.wasm')) }, fireImmediately: true });
}, 60_000);

afterEach(() => {
  cleanup();
  forgetEsimPurchase();
  phone.width = 390;
  phone.fontScale = 1;
  vi.restoreAllMocks();
});

/** What a camera would see: the square and its dark runs, a point to a pixel. */
function drawn() {
  const square = screen.getByTestId('qr-image');
  // One look at each view's styles: a long code has a thousand of them.
  const points = (style: CSSStyleDeclaration, name: string) => Number.parseFloat(style.getPropertyValue(name));
  const outer = getComputedStyle(square);
  const side = points(outer, 'width');
  expect(points(outer, 'height')).toBe(side);
  const dark = new Uint8Array(side * side);
  const runs = Array.from(square.children).map((el) => {
    const style = getComputedStyle(el);
    const run = { x: points(style, 'left'), y: points(style, 'top'), w: points(style, 'width'), h: points(style, 'height'), colour: style.backgroundColor };
    for (let y = run.y; y < run.y + run.h; y++) dark.fill(1, y * side + run.x, y * side + run.x + run.w);
    return run;
  });
  const module = Math.min(...runs.map((r) => r.h));
  return { square, side, runs, module, dark };
}

/** The symbol without its quiet zone, a string to a row. */
function matrix({ side, module, dark } = drawn()): string[] {
  const size = side / module - 8;
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => (dark[(y + 4) * module * side + (x + 4) * module] ? '1' : '0')).join(''));
}

async function read({ side, dark }: Pick<ReturnType<typeof drawn>, 'side' | 'dark'> = drawn()): Promise<string | undefined> {
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  dark.forEach((d, i) => d && data.fill(0, i * 4, i * 4 + 3));
  return (await zxing.readBarcodes({ data, width: side, height: side }, { formats: ['QRCode'] }))[0]?.text;
}

/** ZXing's own symbol for the text at level M. Its mask is its own choice unless one is named. */
async function reference(text: string, mask?: number): Promise<string[]> {
  const { symbol, error } = await zxing.writeBarcode(text, { format: 'QRCode', options: `ecLevel=M${mask === undefined ? '' : `,dataMask=${mask}`}`, scale: 1, addQuietZones: false });
  expect(error).toBe('');
  return Array.from({ length: symbol.height }, (_, y) => Array.from({ length: symbol.width }, (_, x) => (symbol.data[y * symbol.width + x] === 0 ? '1' : '0')).join(''));
}

/** Lower case with no run of figures, so both encoders write it as bytes. */
const LONG = `LPA:1$smdp.example.com$${'a1b2-'.repeat(46)}`;
const VERY_LONG = `LPA:1$smdp.example.com$${'ab-'.repeat(210)}`;
const ME = 'aaaabbbb-cccc-7ddd-8eee-ffffaaaabbbb';

const box = (payload: string, { locale = 'en' as Locale, mode = undefined as ThemeMode | undefined, copy = false, device = fakeDevice() } = {}) =>
  render(
    <DeviceProvider value={device}>
      <ThemeOverrideProvider value={mode}>
        <LocaleProvider value={locale}>
          <QrCode payload={payload} label="the code" copy={copy} />
        </LocaleProvider>
      </ThemeOverrideProvider>
    </DeviceProvider>,
  );

async function install(lpa: string, locale: Locale, mode: ThemeMode) {
  const plan: CatalogueItem = { sku: 'esim-il-5', kind: 'esim', title: 'Israel 5 GB', dataGb: 5, days: 30, price: { minor: '1500', currency: 'USD' } } as CatalogueItem;
  const order = { id: 'o1', state: 'fulfilled', fulfilment: { iccid: '899', installUrl: lpa } } as unknown as AddonOrder;
  const club = { listCatalogue: async () => ({ items: [plan] }), getCapabilities: async () => ({ features: {}, entitlements: {} }), createAddonOrder: async () => order, getAddonOrder: async () => ({ ...order, kind: 'esim', price: plan.price, creditApplied: { minor: '0', currency: 'USD' } }) } as unknown as ClubApi;
  const model = createEsimModel({ club, esim: {} as EsimUsageApi, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date(0), newKey: () => 'key-1' });
  await model.loadPlans();
  model.select(plan.sku);
  await model.buy();
  render(
    <ThemeOverrideProvider value={mode}>
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/club/esim/install')}>
          <EsimInstallView model={model} orderId="o1" />
        </RouterProvider>
      </LocaleProvider>
    </ThemeOverrideProvider>,
  );
  await act(async () => undefined);
  return model;
}

// Every case here lays out hundreds of views; a busy CI runner can take longer than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

describe('the drawn code is the code of the text (TST-ESIM-001)', () => {
  it.each([
    ['the longest activation code (255 characters are allowed)', LONG],
    ['a much longer one', VERY_LONG],
    // Thousands of views, each looked at: more than the usual five seconds on a busy machine.
  ])('%s: the same modules as the reference, and it reads back', async (_name, payload) => {
    box(payload);
    const code = drawn();
    expect(matrix(code)).toEqual(await reference(payload));
    expect(await read(code)).toBe(payload);
  });

  it.each([
    'LPA:1$smdp.example.com$Q7KD9X-2MFPR4TZ',
    'LPA:1$sim.zuz.example$ACT-1',
    'שלום, 5 GB ₪ %20 #&',
  ])('reads back exactly: %s', async (payload) => {
    box(payload);
    expect(await read()).toBe(payload);
  });

  it.each([
    ['en', 'light'],
    ['he', 'dark'],
  ] as const)('the eSIM install screen draws the activation code (%s, %s)', async (locale, mode) => {
    await install(LONG, locale, mode);
    const code = drawn();
    expect(matrix(code)).toEqual(await reference(LONG));
    expect(await read(code)).toBe(LONG);
  });

  it.each([
    ['en', 'light'],
    ['he', 'dark'],
  ] as const)('My code draws the pay code (%s, %s)', async (locale, mode) => {
    const model = createPayModel({ pay: {} as PayApi, router: memoryRouter('/pay/qr'), newKey: () => 'k-1', now: () => new Date(0), me: ME }, { currency: 'ILS' });
    render(
      <ThemeOverrideProvider value={mode}>
        <LocaleProvider value={locale}>
          <QrView model={model} />
        </LocaleProvider>
      </ThemeOverrideProvider>,
    );
    // ZXing would pick another mask for this text, so it is asked for the one a pay code of this member gets here.
    const code = drawn();
    expect(matrix(code)).toEqual(await reference(model.qrPayload(), 2));
    expect(await read(code)).toBe(model.qrPayload());
    fireEvent.change(screen.getByTestId('qr-amount'), { target: { value: '12.50' } });
    expect(model.qrPayload()).toContain('amount=1250');
    expect(await read()).toBe(model.qrPayload());
  });
});

describe('how the code is drawn', () => {
  it.each(['light', 'dark'] as const)('dark on white in %s mode, four light modules all round, whole points', (mode) => {
    box(LONG, { mode });
    const { square, side, runs, module } = drawn();
    expect(getComputedStyle(square).backgroundColor).toBe('rgb(255, 255, 255)');
    expect(new Set(runs.map((r) => r.colour))).toEqual(new Set(['rgb(0, 0, 0)']));
    for (const r of runs) for (const n of [r.x, r.y, r.w, r.h]) expect(Number.isInteger(n / module)).toBe(true);
    expect(Number.isInteger(module)).toBe(true);
    // The finder patterns touch three edges of the symbol, so the nearest run is exactly four modules in.
    expect(Math.min(...runs.map((r) => r.x))).toBe(4 * module);
    expect(Math.min(...runs.map((r) => r.y))).toBe(4 * module);
    expect(side - Math.max(...runs.map((r) => r.x + r.w))).toBe(4 * module);
    expect(side - Math.max(...runs.map((r) => r.y + r.h))).toBe(4 * module);
  });

  it.each([
    [320, 2, 3],
    [390, 1, 4],
  ])('at %i wide and text %ix the longest code is whole in a card, at %i points a module, centred', (width, fontScale, module) => {
    phone.width = width;
    phone.fontScale = fontScale;
    box(LONG);
    const code = drawn();
    expect(code.module).toBe(module);
    // The screen's gutters and the card's sides.
    expect(code.side).toBeLessThanOrEqual(width - 2 * 20 - 2 * 16);
    expect(getComputedStyle(code.square).alignSelf).toBe('center');
  });

  it('a short code is not blown up past six points a module', () => {
    phone.width = 1200;
    box('LPA:1$a.example$b');
    expect(drawn().module).toBe(6);
  });

  it('is not mirrored in Hebrew: inside a right-to-left box the square is still laid out left to right', () => {
    render(
      <div style={{ direction: 'rtl' }}>
        <LocaleProvider value="he">
          <QrCode payload={LONG} label="the code" />
        </LocaleProvider>
      </div>,
    );
    expect(getComputedStyle(drawn().square).direction).toBe('ltr');
  });

  it('speaks as an image with its name, never the text, and writes the text to no log', () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
    box(LONG);
    const image = screen.getByRole('img', { name: 'the code' });
    expect(image).toBe(screen.getByTestId('qr-image'));
    expect(image.textContent).toBe('');
    expect(image.outerHTML).not.toContain('smdp.example');
    for (const spy of logged) expect(spy.mock.calls.flat().join(' ')).not.toContain('smdp.example');
  });

  it.each(['en', 'he'] as const)('the install screen names it as a QR code for the eSIM (%s)', async (locale) => {
    await install(LONG, locale, 'light');
    expect(screen.getByRole('img', { name: COPY[locale]['install.qr.label'] })).toBeTruthy();
  });
});

describe('a text that cannot be drawn', () => {
  it.each(['en', 'he'] as const)('too long: words and a copy button in place of a code (%s)', async (locale) => {
    const device = fakeDevice();
    const copy = vi.spyOn(device.clipboard, 'copy');
    const payload = 'x'.repeat(700);
    box(payload, { locale, copy: true, device });
    expect(screen.queryByTestId('qr-image')).toBeNull();
    expect(screen.getByText(COPY[locale]['qr.unavailable'])).toBeTruthy();
    await act(async () => void fireEvent.click(screen.getByTestId('qr-copy')));
    expect(copy).toHaveBeenCalledWith(payload);
    expect(screen.getByTestId('qr-copy').textContent).toBe(COPY[locale]['qr.copied']);
  });

  it('empty: words, and nothing to copy', () => {
    box('', { copy: true });
    expect(screen.queryByTestId('qr-image')).toBeNull();
    expect(screen.queryByTestId('qr-copy')).toBeNull();
    expect(screen.getByText(COPY.en['qr.unavailable'])).toBeTruthy();
  });

  it('the install screen has its own copy button below, so the box adds none', async () => {
    await install('x'.repeat(700), 'en', 'light');
    expect(screen.queryByTestId('qr-image')).toBeNull();
    expect(screen.queryByTestId('qr-copy')).toBeNull();
    expect(screen.getByTestId('install-copy')).toBeTruthy();
  });
});
