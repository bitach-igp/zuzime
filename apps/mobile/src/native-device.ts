// The phone's device facts, location and clipboard behind the `Device` seam (T-1254): expo-device, expo-location and expo-clipboard.
// This file imports only TYPES from the three modules and takes each module as an argument; `native-bindings.native.ts` is the one file
// that imports the native code, so Vitest and the web bundle never load it.
//
// Least data: the label sent at passkey registration is the MODEL ("iPhone 15"), never `Device.deviceName`, which is the owner's own name
// for the phone. Location asks for the foreground permission and one fix each time, keeps nothing, and never asks for background access.
import type * as ExpoClipboard from 'expo-clipboard';
import type * as ExpoDevice from 'expo-device';
import type * as ExpoLocation from 'expo-location';
import type { Camera, Clipboard, Contacts, Device, DeviceInfo, Location, LocationResult } from './device.ts';

/** What this app reads of `expo-device`. */
export type DeviceFactsModule = Pick<typeof ExpoDevice, 'osVersion' | 'modelName' | 'deviceType' | 'DeviceType'>;
/** What this app uses of `expo-location`: one foreground permission, the services switch and one fix. */
export type LocationModule = Pick<typeof ExpoLocation, 'requestForegroundPermissionsAsync' | 'hasServicesEnabledAsync' | 'getCurrentPositionAsync' | 'Accuracy'>;
/** What this app uses of `expo-clipboard`: writing a string. It never reads the clipboard. */
export type ClipboardModule = Pick<typeof ExpoClipboard, 'setStringAsync'>;

export type NativeOs = 'ios' | 'android';

/** How long one fix may take before the screen is told it is unavailable (the web binding allows the same). */
const LOCATION_TIMEOUT_MS = 15_000;

/**
 * Conservative on purpose, so a phone that cannot install is never shown one-tap: only a phone is eSIM capable. Android has no public JS
 * API for the eUICC, so its install screen's failure path stays the guard. Changing this rule is a product question.
 */
export function nativeDeviceInfo(device: DeviceFactsModule, os: NativeOs): DeviceInfo {
  const model = device.modelName;
  return {
    platform: os,
    osVersion: device.osVersion || '0',
    esimCapable: device.deviceType === device.DeviceType.PHONE,
    ...(model ? { model } : {}),
  };
}

export function nativeLocation(module: LocationModule): Location {
  return {
    requestOnce: async (): Promise<LocationResult> => {
      try {
        const permission = await module.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') return { status: 'denied' };
        if (!(await module.hasServicesEnabledAsync())) return { status: 'unavailable' };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => void (timer = setTimeout(() => resolve(null), LOCATION_TIMEOUT_MS)));
        const fix = await Promise.race([module.getCurrentPositionAsync({ accuracy: module.Accuracy.High }), timeout]).finally(() => clearTimeout(timer));
        // A fix that does not say how accurate it is cannot be shown honestly, so it is no fix.
        if (!fix || fix.coords.accuracy === null || fix.coords.accuracy === undefined) return { status: 'unavailable' };
        return { status: 'granted', position: { lat: fix.coords.latitude, lng: fix.coords.longitude, accuracyM: fix.coords.accuracy } };
      } catch {
        return { status: 'unavailable' };
      }
    },
  };
}

export function nativeClipboard(module: ClipboardModule): Clipboard {
  return { copy: async (text) => void (await module.setStringAsync(text)) };
}

/** The phone's `Device`. The camera is the code scanner (T-1922), which asks only when pressed; contacts is the picker of one number (T-1923), which asks for nothing. */
export function nativeDevice(modules: { device: DeviceFactsModule; location: LocationModule; clipboard: ClipboardModule; camera: Camera; contacts: Contacts }, os: NativeOs): Device {
  return { info: nativeDeviceInfo(modules.device, os), location: nativeLocation(modules.location), clipboard: nativeClipboard(modules.clipboard), camera: modules.camera, contacts: modules.contacts };
}
