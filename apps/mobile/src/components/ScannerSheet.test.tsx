// @vitest-environment jsdom
// T-1922 (TST-PAY-013): the scanner sheet over a fake camera view: only QR codes are asked for, the help line and the buttons in both
// languages, one answer per sheet, and the camera view leaves the tree when the sheet closes.
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScanResult } from '../device.ts';
import { COPY, LocaleProvider, type Locale } from '../i18n.ts';
import { createScanner } from '../scanner.ts';
import { ScannerSheet, type CameraViewComponent } from './ScannerSheet.tsx';

afterEach(cleanup);

type Props = ComponentProps<CameraViewComponent>;

function setup(locale: Locale = 'en') {
  const seen: Props[] = [];
  const CameraView: CameraViewComponent = (props) => {
    seen.push(props);
    return <div data-testid="camera-view" />;
  };
  const scanner = createScanner({ requestCameraPermissionsAsync: async () => ({ granted: true }) }, { addEventListener: () => ({ remove: () => undefined }) });
  const view = render(
    <LocaleProvider value={locale}>
      <ScannerSheet scanner={scanner} CameraView={CameraView} />
    </LocaleProvider>,
  );
  const open = async () => {
    const answers: ScanResult[] = [];
    let result!: Promise<ScanResult>;
    await act(async () => {
      result = scanner.scanOnce().then((r) => (answers.push(r), r));
    });
    return { answers, result };
  };
  return { scanner, view, open, props: () => seen.at(-1)! };
}

describe('the scanner sheet (T-1922)', () => {
  it('shows no camera until a scan is asked for', () => {
    setup();
    expect(screen.queryByTestId('camera-view')).toBeNull();
    expect(screen.queryByTestId('scanner-sheet')).toBeNull();
  });

  it('asks the back camera for QR codes only, with the light off', async () => {
    const s = setup();
    await s.open();
    expect(screen.getByTestId('camera-view')).toBeTruthy();
    expect(s.props().barcodeScannerSettings).toEqual({ barcodeTypes: ['qr'] });
    expect(s.props().facing).toBe('back');
    expect(s.props().enableTorch).toBe(false);
  });

  it.each(['en', 'he'] as const)('shows the help line, the frame, the light switch and Close (%s)', async (locale) => {
    const s = setup(locale);
    await s.open();
    const copy = COPY[locale];
    expect(screen.getByText(copy['scanner.help'])).toBeTruthy();
    expect(screen.getByTestId('scanner-frame')).toBeTruthy();
    expect(screen.getByText(copy['scanner.close'])).toBeTruthy();
    expect(screen.getByText(copy['scanner.lightOn'])).toBeTruthy();
    fireEvent.click(screen.getByTestId('scanner-light'));
    expect(s.props().enableTorch).toBe(true);
    expect(screen.getByText(copy['scanner.lightOff'])).toBeTruthy();
  });

  it('Close answers cancelled and takes the camera view out of the tree; the next sheet starts with the light off', async () => {
    const s = setup();
    const first = await s.open();
    fireEvent.click(screen.getByTestId('scanner-light'));
    await act(async () => void fireEvent.click(screen.getByTestId('scanner-close')));
    expect(first.answers).toEqual([{ status: 'cancelled' }]);
    expect(screen.queryByTestId('camera-view')).toBeNull();
    await s.open();
    expect(s.props().enableTorch).toBe(false);
  });

  it('the back button (onRequestClose) answers cancelled', async () => {
    const s = setup();
    const scan = await s.open();
    // react-native-web takes Escape as the back button, once its opening animation has ended (jsdom runs none).
    await act(async () => {
      for (let node: Element | null = screen.getByTestId('scanner-sheet'); node; node = node.parentElement) {
        fireEvent.animationEnd(node);
        fireEvent(node, new Event('webkitAnimationEnd', { bubbles: true }));
      }
    });
    await act(async () => void fireEvent.keyUp(document, { key: 'Escape' }));
    expect(scan.answers).toEqual([{ status: 'cancelled' }]);
    expect(screen.queryByTestId('camera-view')).toBeNull();
  });

  it('passes on the first code and closes; a second one from the same view changes nothing', async () => {
    const s = setup();
    const scan = await s.open();
    const onCode = s.props().onBarcodeScanned!;
    await act(async () => {
      onCode({ data: 'first' } as never);
      onCode({ data: 'second' } as never);
    });
    expect(scan.answers).toEqual([{ status: 'granted', payload: 'first' }]);
    expect(screen.queryByTestId('camera-view')).toBeNull();
  });

  it('a camera that fails to start answers unavailable', async () => {
    const s = setup();
    const scan = await s.open();
    await act(async () => void s.props().onMountError!({ message: 'busy' }));
    expect(scan.answers).toEqual([{ status: 'unavailable' }]);
    expect(screen.queryByTestId('camera-view')).toBeNull();
  });

  it('a camera that reports ready is not timed out', async () => {
    const s = setup();
    const ready = vi.spyOn(s.scanner, 'ready');
    await s.open();
    await act(async () => void s.props().onCameraReady!());
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('unmounted while open (sign-out) answers cancelled', async () => {
    const s = setup();
    const scan = await s.open();
    await act(async () => void s.view.unmount());
    expect(scan.answers).toEqual([{ status: 'cancelled' }]);
  });
});
