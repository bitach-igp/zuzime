// The device binding for the web build (T-0528): what a browser can honestly say about itself. The platform
// and OS version come from the user agent, so a phone's browser still gets its own install steps; a desktop
// browser is `web`, cannot hold an eSIM, and has no one-tap install. The clipboard is the browser's own API; a
// copy in a browser without it rejects. Camera scanning and the contact picker are left out, and the pay screens
// already treat them as unavailable. The native build binds its own modules (src/native-device.ts).
import type { Device, DeviceInfo } from './device.ts';

/** The browser APIs this binding reads; injected so tests need no browser. */
export interface BrowserNavigator {
  userAgent?: string | undefined;
  clipboard?: Pick<Clipboard, 'writeText'> | undefined;
}

export function webDeviceInfo(userAgent: string): DeviceInfo {
  const ios = /\b(?:iPhone|iPad|iPod)\b.*?OS (\d+)[_.](\d+)/.exec(userAgent);
  if (ios) return { platform: 'ios', osVersion: `${ios[1]}.${ios[2]}`, esimCapable: true };
  const android = /\bAndroid (\d+(?:\.\d+)?)/.exec(userAgent);
  if (android) return { platform: 'android', osVersion: android[1]!, esimCapable: true };
  return { platform: 'web', osVersion: '0', esimCapable: false };
}

export function webDevice(nav: BrowserNavigator | undefined): Device {
  return {
    info: webDeviceInfo(nav?.userAgent ?? ''),
    clipboard: {
      copy: async (text) => {
        if (!nav?.clipboard) throw new Error('Clipboard is not available in this browser');
        await nav.clipboard.writeText(text);
      },
    },
  };
}
