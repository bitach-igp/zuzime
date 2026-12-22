// The full-screen scanner (T-1922), one sheet of our own over the camera view, the same on both phones: QR codes only, a frame, one line
// of help, a light switch and Close. The camera view is passed in (`native-bindings.native.ts` is the one file that imports the module),
// and it is in the tree only while a scan is open. No picture is taken. Unmounting the sheet ends the scan.
import { useEffect, useState, type ComponentType } from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import type { CameraViewProps } from 'expo-camera';
import { t, useLocale } from '../i18n.ts';
import { useStore } from '../model.ts';
import type { Scanner } from '../scanner.ts';
import { useTheme } from '../theme.ts';
import { Button } from './Button.tsx';
import { Txt } from './Txt.tsx';

/** What the sheet asks of `expo-camera`'s `CameraView`. */
export type CameraViewComponent = ComponentType<Pick<CameraViewProps, 'style' | 'facing' | 'enableTorch' | 'barcodeScannerSettings' | 'onBarcodeScanned' | 'onCameraReady' | 'onMountError'>>;

export function ScannerSheet({ scanner, CameraView }: { scanner: Scanner; CameraView: CameraViewComponent }) {
  const { open } = useStore(scanner.store);
  useEffect(() => scanner.attach(), [scanner]);
  // Each scan mounts its own sheet, so it starts with the light off.
  return open === undefined ? null : <OpenSheet scan={open} scanner={scanner} CameraView={CameraView} />;
}

function OpenSheet({ scan, scanner, CameraView }: { scan: number; scanner: Scanner; CameraView: CameraViewComponent }) {
  const th = useTheme();
  const locale = useLocale();
  const [light, setLight] = useState(false);
  const close = () => scanner.close(scan);
  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={close}>
      <View testID="scanner-sheet" style={{ flex: 1, backgroundColor: th.color.bg.canvas }}>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            enableTorch={light}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => scanner.code(scan, data)}
            onCameraReady={() => scanner.ready(scan)}
            onMountError={() => scanner.failed(scan)}
          />
          <View testID="scanner-frame" pointerEvents="none" style={{ width: '70%', aspectRatio: 1, borderWidth: 3, borderRadius: th.radius.lg, borderColor: th.color.action.primary }} />
        </View>
        <View style={{ padding: th.layout.gutter.mobile, paddingBottom: th.space[8], gap: th.space[3] }}>
          <Txt variant="body" style={{ textAlign: 'center' }}>
            {t('scanner.help', locale)}
          </Txt>
          <Button label={t(light ? 'scanner.lightOff' : 'scanner.lightOn', locale)} variant="secondary" onPress={() => setLight((on) => !on)} testID="scanner-light" />
          <Button label={t('scanner.close', locale)} onPress={close} testID="scanner-close" />
        </View>
      </View>
    </Modal>
  );
}
