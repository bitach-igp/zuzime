// The native build of the seam (T-1250): the ONLY file that imports a native module. Metro resolves it on iOS and Android; Vitest and
// the web bundle resolve `native-bindings.ts` and never load this one.
import { createElement } from 'react';
import { Camera, CameraView } from 'expo-camera';
import * as clipboard from 'expo-clipboard';
import constants from 'expo-constants';
import * as crypto from 'expo-crypto';
import * as deviceFacts from 'expo-device';
import * as location from 'expo-location';
import * as notifications from 'expo-notifications';
import * as secureStore from 'expo-secure-store';
import * as webBrowser from 'expo-web-browser';
import { AppState, I18nManager, Platform, Settings } from 'react-native';
import { Passkey } from 'react-native-passkey';
import contactPicker from '../modules/contact-picker/index.ts';
import { createBrowserSignIn } from './browser-sign-in.ts';
import { ScannerSheet } from './components/ScannerSheet.tsx';
import { deviceLanguage } from './device-language.ts';
import type { NativeBindings } from './native-bindings.ts';
import { nativeContactPicker } from './native-contact-picker.ts';
import { nativeDevice } from './native-device.ts';
import { nativePush } from './native-push.ts';
import { createScanner } from './scanner.ts';
import { secureInstallIdStore } from './secure-session.ts';

export type { NativeBindings } from './native-bindings.ts';

export function nativeBindings(): NativeBindings | undefined {
  // The library's methods are static on a class; wrap them so `this` and the module's other methods stay behind the seam.
  const passkey = { isSupported: () => Passkey.isSupported(), create: (r: Parameters<typeof Passkey.create>[0]) => Passkey.create(r), get: (r: Parameters<typeof Passkey.get>[0]) => Passkey.get(r) };
  const os = Platform.OS === 'ios' ? 'ios' : 'android';
  const scanner = createScanner(Camera, AppState);
  const scanSheet = () => createElement(ScannerSheet, { scanner, CameraView });
  const contacts = nativeContactPicker(contactPicker, os === 'android' ? AppState : undefined);
  const device = nativeDevice({ device: deviceFacts, location, clipboard, camera: scanner, contacts }, os);
  const push = nativePush({ notifications, constants, store: secureInstallIdStore(secureStore) }, os);
  const browserSignIn = createBrowserSignIn(webBrowser, crypto);
  const language = deviceLanguage(os, { I18nManager, Settings });
  return { secureStore, passkey, device, push, scanSheet, browserSignIn, ...(language ? { language } : {}) };
}
