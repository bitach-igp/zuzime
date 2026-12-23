// Settings, "Passkeys and devices" (T-1746, REQ-AUTH-006, REQ-AUTH-007): the member's passkeys and signed-in devices. Each list is read on
// its own, so one that cannot be read leaves the other. Removing a passkey and signing another device out ask once in place; the API binding
// takes the passkey step-up for each. A row goes on the 204 alone, and then both lists are read again: a removed passkey ends the sessions of
// the device it was added on. The last passkey and the device in use have no such action here, and none is sent for them.
//
// Only an answer of the API says that something was refused. No answer, a server error or a gateway's page leaves it unknown, and the lists say.
import { definiteRefusal, errorIs, type MemberDevice, type MemberPasskey, type PasskeysAndDevicesApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';

export const PASSKEYS_SETTINGS_HREF = '/settings/passkeys';

export interface Section<T> {
  mode: 'loading' | 'ready' | 'error';
  items: readonly T[];
  error?: CopyKey | undefined;
}

/** A row that can be acted on: `passkeyKey` of a passkey, or a device's id. */
export interface Target {
  kind: 'passkey' | 'device';
  key: string;
}

/** What came of the last action, shown with the list it was about. */
export interface Line {
  kind: Target['kind'];
  key: CopyKey;
  tone: 'success' | 'info' | 'danger';
}

export interface PasskeysState {
  passkeys: Section<MemberPasskey>;
  devices: Section<MemberDevice>;
  /** The row whose question is open: nothing is called until it is confirmed. */
  confirming?: Target | undefined;
  /** A removal or a sign-out is out. */
  busy: boolean;
  /** The lists are being read again after one. */
  reading: boolean;
  line?: Line | undefined;
}

export interface PasskeysModel {
  store: Store<PasskeysState>;
  load(): Promise<void>;
  retry(list: 'passkeys' | 'devices'): Promise<void>;
  /** Opens the question of a row that can be acted on; any other does nothing. */
  ask(target: Target): void;
  cancel(): void;
  confirm(): Promise<void>;
}

/** Two passkeys may share a hint, so the row is told by the time it was added too. */
export const passkeyKey = (p: MemberPasskey): string => `${p.credentialIdHint} ${p.createdAt}`;

/** The last passkey stays. */
export const canRemovePasskey = (s: PasskeysState): boolean => s.passkeys.items.length > 1;

const readError = (e: unknown): CopyKey => {
  if (e instanceof TypeError) return 'signInMethods.error.offline';
  return errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) ? 'common.error.unavailable' : 'common.error.generic';
};

/** One list. A reading that another one overtook is dropped; rows on the screen stay there until the answer. */
function reader<T>(call: () => Promise<{ items: readonly T[] }>, get: () => Section<T>, set: (s: Section<T>) => void): () => Promise<void> {
  let turn = 0;
  return async () => {
    const mine = (turn += 1);
    if (get().mode !== 'ready') set({ mode: 'loading', items: [] });
    let next: Section<T>;
    try {
      const { items } = await call();
      if (!Array.isArray(items)) throw new Error('The list could not be read');
      next = { mode: 'ready', items };
    } catch (e) {
      next = { mode: 'error', items: [], error: readError(e) };
    }
    if (mine === turn) set(next);
  };
}

/** How a call that did not answer 204 ended. `settled`: the question is over and the lists are read again; otherwise nothing was changed. */
function failure(kind: Target['kind'], e: unknown): { line: Line; settled: boolean } {
  const say = (key: CopyKey, tone: Line['tone'], settled: boolean) => ({ line: { kind, key, tone }, settled });
  if (e instanceof PasskeyCancelled) return say('signInMethods.error.cancelled', 'danger', false);
  if (e instanceof NoPasskey) return say('signin.error.noPasskey', 'danger', false);
  const refusal = definiteRefusal(e);
  switch (refusal?.code) {
    case undefined:
      return say(kind === 'passkey' ? 'passkeys.error.unknown' : 'devices.error.unknown', 'info', true);
    case 'NOT_FOUND':
      return say(kind === 'passkey' ? 'passkeys.error.gone' : 'devices.error.gone', 'info', true);
    case 'IDEMPOTENCY_CONFLICT':
      if (kind === 'device') return say('devices.error.inUse', 'danger', true);
      return say(refusal?.['reason'] === 'ambiguous_hint' ? 'passkeys.error.sharedHint' : 'passkeys.error.last', 'danger', true);
    case 'STEP_UP_REQUIRED':
      return say('signInMethods.stepUp', 'danger', false);
    case 'RATE_LIMITED':
      return say('signin.error.rateLimited', 'danger', false);
    default:
      return say('common.error.generic', 'danger', false);
  }
}

export function createPasskeysModel(api: PasskeysAndDevicesApi): PasskeysModel {
  const store = createStore<PasskeysState>({ passkeys: { mode: 'loading', items: [] }, devices: { mode: 'loading', items: [] }, busy: false, reading: false });
  const read = {
    passkeys: reader(() => api.passkeys(), () => store.get().passkeys, (passkeys) => store.patch({ passkeys })),
    devices: reader(() => api.devices(), () => store.get().devices, (devices) => store.patch({ devices })),
  };
  const readBoth = async () => void (await Promise.all([read.passkeys(), read.devices()]));
  const waiting = () => store.get().busy || store.get().reading;

  /** The call of a row, and the list without it; undefined for a row that is not there or cannot be acted on. */
  const actionOf = ({ kind, key }: Target): { call: () => Promise<void>; without: () => void } | undefined => {
    const s = store.get();
    if (kind === 'passkey') {
      const row = s.passkeys.items.find((p) => passkeyKey(p) === key);
      if (!row || !canRemovePasskey(s)) return undefined;
      return {
        call: () => api.removePasskey(row.credentialIdHint),
        without: () => store.patch({ passkeys: { mode: 'ready', items: s.passkeys.items.filter((p) => p !== row) } }),
      };
    }
    const row = s.devices.items.find((d) => d.deviceId === key);
    if (!row || row.current) return undefined;
    return {
      call: () => api.removeDevice(row.deviceId),
      without: () => store.patch({ devices: { mode: 'ready', items: s.devices.items.filter((d) => d !== row) } }),
    };
  };

  return {
    store,
    async load() {
      if (!waiting()) await readBoth();
    },
    async retry(list) {
      if (!waiting()) await read[list]();
    },
    ask(target) {
      if (!waiting() && actionOf(target)) store.patch({ confirming: target, line: undefined });
    },
    cancel() {
      if (!waiting()) store.patch({ confirming: undefined, line: undefined });
    },
    async confirm() {
      const { confirming: target } = store.get();
      const action = target && actionOf(target);
      if (waiting() || !action) return;
      store.patch({ busy: true, line: undefined });
      let end: { line: Line; settled: boolean };
      try {
        await action.call();
        action.without();
        end = { line: { kind: target.kind, key: target.kind === 'passkey' ? 'passkeys.done' : 'devices.done', tone: 'success' }, settled: true };
      } catch (e) {
        end = failure(target.kind, e);
      }
      store.patch({ busy: false, line: end.line, reading: end.settled, ...(end.settled ? { confirming: undefined } : {}) });
      if (!end.settled) return;
      await readBoth();
      store.patch({ reading: false });
    },
  };
}
