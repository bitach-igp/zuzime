// The phone's device facts and clipboard behind the `Device` seam (T-1254): expo-device and expo-clipboard.
// This file imports only TYPES from the two modules and takes each module as an argument; `native-bindings.native.ts` is the one file
// that imports the native code, so Vitest and the web bundle never load it.
//
// Least data: the label sent at passkey registration is the MODEL ("iPhone 15"), never `Device.deviceName`, which is the owner's own name
// for the phone.
import type * as ExpoClipboard from 'expo-clipboard';
import type * as ExpoDevice from 'expo-device';
import type { Camera, Clipboard, Contacts, Device, DeviceInfo } from './device.ts';

/** What this app reads of `expo-device`. */
export type DeviceFactsModule = Pick<typeof ExpoDevice, 'osVersion' | 'modelName' | 'deviceType' | 'DeviceType'>;
/** What this app uses of `expo-clipboard`: writing a string. It never reads the clipboard. */
export type ClipboardModule = Pick<typeof ExpoClipboard, 'setStringAsync'>;

export type NativeOs = 'ios' | 'android';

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

export function nativeClipboard(module: ClipboardModule): Clipboard {
  return { copy: async (text) => void (await module.setStringAsync(text)) };
}

/** The phone's `Device`. The camera is the code scanner (T-1922), which asks only when pressed; contacts is the picker of one number (T-1923), which asks for nothing. */
export function nativeDevice(modules: { device: DeviceFactsModule; clipboard: ClipboardModule; camera: Camera; contacts: Contacts }, os: NativeOs): Device {
  return { info: nativeDeviceInfo(modules.device, os), clipboard: nativeClipboard(modules.clipboard), camera: modules.camera, contacts: modules.contacts };
}
