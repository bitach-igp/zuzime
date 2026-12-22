// Device facts and OS permissions the screens need, behind a context so tests inject them.
// The root layout binds the browser's APIs on web (src/web-device.ts, T-0528); a phone build binds expo-device, expo-location and
// expo-clipboard (src/native-device.ts, T-1254).
import { createContext, useContext } from 'react';

export interface DeviceInfo {
  /** `web` is a desktop browser: no eSIM, no one-tap install. */
  platform: 'ios' | 'android' | 'web';
  /** "17.4" style; compared numerically by major.minor. */
  osVersion: string;
  esimCapable: boolean;
  /** The hardware model on a phone ("iPhone 15"), a label for the passkey device list; never the owner's own name for the phone. Absent on web. */
  model?: string | undefined;
}

export interface Position {
  lat: number;
  lng: number;
  accuracyM: number;
}

export type LocationResult = { status: 'granted'; position: Position } | { status: 'denied' } | { status: 'unavailable' };

export interface Location {
  /** Asks for foreground permission if needed and returns one fix. Never caches across cases. */
  requestOnce(): Promise<LocationResult>;
}

export interface Clipboard {
  copy(text: string): Promise<void>;
}

export type ScanResult = { status: 'granted'; payload: string } | { status: 'denied' } | { status: 'unavailable' } | { status: 'cancelled' };
export interface Camera {
  /** Asks for camera permission if needed and scans one QR code (M19). */
  scanOnce(): Promise<ScanResult>;
}

export interface Contact {
  name: string;
  /** As the phone holds it; `toE164` (src/phone.ts) reads it or refuses it, the app never guesses. */
  phone: string;
}
export type ContactsResult = { status: 'granted'; contact: Contact } | { status: 'denied' } | { status: 'cancelled' } | { status: 'unavailable' };
export interface Contacts {
  /** Opens the phone's own contact picker and answers the one number the member chose (M13). Asks for no access to the address book (REQ-PAY-014). */
  pickOne(): Promise<ContactsResult>;
}

export interface Device {
  info: DeviceInfo;
  location: Location;
  clipboard: Clipboard;
  /** Absent on devices without a camera (the pay screens treat it as unavailable). */
  camera?: Camera;
  contacts?: Contacts;
}

export const DeviceContext = createContext<Device | undefined>(undefined);
export const DeviceProvider = DeviceContext.Provider;
export function useDevice(): Device {
  const d = useContext(DeviceContext);
  if (!d) throw new Error('DeviceProvider is missing');
  return d;
}

/** True when the OS can open an eSIM install link in one tap: iOS 17.4+ universal link, any Android (REQ-ESIM-001). */
export function supportsOneTapInstall(info: DeviceInfo): boolean {
  if (info.platform === 'android') return true;
  const [major = 0, minor = 0] = info.osVersion.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return major > 17 || (major === 17 && minor >= 4);
}

export function fakeDevice(
  over: Partial<DeviceInfo> = {},
  location: LocationResult = { status: 'granted', position: { lat: 31.77, lng: 35.21, accuracyM: 12 } },
  extras: { scan?: ScanResult; contact?: ContactsResult } = {},
): Device & { copied: string[] } {
  const copied: string[] = [];
  return {
    info: { platform: 'ios', osVersion: '17.4', esimCapable: true, ...over },
    location: { requestOnce: async () => location },
    clipboard: { copy: async (t) => void copied.push(t) },
    ...(extras.scan ? { camera: { scanOnce: async () => extras.scan! } } : {}),
    ...(extras.contact ? { contacts: { pickOne: async () => extras.contact! } } : {}),
    copied,
  };
}
