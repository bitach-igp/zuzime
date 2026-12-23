// The web and test build of the native seam (T-1250): no native modules, so it answers `undefined` and `createRootDeps` falls back to
// the in-memory session over localStorage. Metro picks `native-bindings.native.ts` instead on iOS and Android, which is the only file
// that imports a native module. Importers write the path without an extension so Metro can choose; Vitest and the web bundle get this one.
//
// Later native cards add their module to `NativeBindings` in this file and the native one, in turn.
import type { ComponentType } from 'react';
import type { BrowserSignIn } from './browser-sign-in.ts';
import type { Device } from './device.ts';
import type { NativePasskeyModule } from './native-passkeys.ts';
import type { PushSource } from './push.ts';
import type { SecureKeyStore } from './secure-session.ts';

export interface NativeBindings {
  secureStore: SecureKeyStore;
  /** The phone's language tag (T-1931, device-language.ts); absent where the platform gives none. */
  language?: string;
  /** The platform passkey API (T-1252): AuthenticationServices on iOS, Credential Manager on Android. */
  passkey: NativePasskeyModule;
  /** The phone's device facts, location once, clipboard (T-1254), the code scanner (T-1922) and the picker of one contact number (T-1923). */
  device: Device;
  /** The phone's push token (T-1255): permission, the Expo token and its change event; the app registers it after sign-in. */
  push: PushSource;
  /** The scanner's full-screen sheet (T-1922): the root layout mounts it for a signed-in member. Absent: no camera in this build. */
  scanSheet?: ComponentType;
  /** The system sign-in browser (T-1919). Absent: no browser in this build. */
  browserSignIn?: BrowserSignIn;
}

export function nativeBindings(): NativeBindings | undefined {
  return undefined;
}
