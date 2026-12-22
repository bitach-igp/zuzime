// The phone's own contact picker behind the `Contacts` seam (T-1923, REQ-PAY-014), over the local module `modules/contact-picker`.
// The module is an argument; `native-bindings.native.ts` is the one file that imports it. The pay flow waits while a pick is open, so
// every pick ends. Nothing is kept between picks and nothing is logged.
import type { Contacts, ContactsResult } from './device.ts';
import type { AppStateSource } from './scanner.ts';

/** The native function: the chosen row, or `null` when the picker closed without a choice; it rejects when no picker can open. */
export interface ContactPickerModule {
  pickPhone(): Promise<{ name?: string | null; phone?: string | null } | null>;
}

/** How long an answer may take once the app is in front again. */
export const PICKER_RETURN_GRACE_MS = 3_000;

function resultOf(row: Awaited<ReturnType<ContactPickerModule['pickPhone']>> | undefined): ContactsResult {
  const phone = row?.phone;
  if (typeof phone !== 'string' || phone.trim() === '') return { status: 'cancelled' };
  return { status: 'granted', contact: { name: typeof row?.name === 'string' ? row.name : '', phone } };
}

/**
 * `appState` is for Android, where the picker is a screen of its own: the app being in front again means the picker is gone. On iOS
 * the picker is a sheet inside the app, which stays in front, and the native side ends every pick.
 */
export function nativeContactPicker(module: ContactPickerModule | null, appState?: AppStateSource): Contacts {
  let running: Promise<ContactsResult> | undefined;
  const pick = (native: ContactPickerModule) =>
    new Promise<ContactsResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watch = appState?.addEventListener('change', (state) => {
        clearTimeout(timer);
        if (state === 'active') timer = setTimeout(() => end({ status: 'cancelled' }), PICKER_RETURN_GRACE_MS);
      });
      const end = (result: ContactsResult) => {
        clearTimeout(timer);
        watch?.remove();
        resolve(result);
      };
      new Promise<Awaited<ReturnType<ContactPickerModule['pickPhone']>>>((r) => r(native.pickPhone())).then(
        (row) => end(resultOf(row)),
        () => end({ status: 'unavailable' }),
      );
    });

  return {
    pickOne() {
      if (!module) return Promise.resolve({ status: 'unavailable' });
      // A second call while the picker is open gets the first one's answer.
      running ??= pick(module).finally(() => (running = undefined));
      return running;
    },
  };
}
