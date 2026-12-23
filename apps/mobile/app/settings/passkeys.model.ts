// Settings, "Passkeys and devices" (T-1746, REQ-AUTH-006, REQ-AUTH-007): the member's passkeys and signed-in devices. Each list is read on
// its own, so one that cannot be read leaves the other. Removing a passkey and signing another device out ask once in place; the API binding
// takes the passkey step-up for each. A row goes on the 204 alone, and then both lists are read again: a removed passkey ends the sessions of
// the device it was added on. The last passkey and the device in use have no such action here, and none is sent for them.
//
// Adding one (T-1747): one step-up, the options, the platform's sheet, the response; then both lists are read again. A cancelled step-up or
// sheet changes nothing and says nothing. It is added to the account that asked for it, or to none.
//
// Only an answer of the API says that something was refused. No answer, a server error or a gateway's page leaves it unknown, and the lists say.
import { definiteRefusal, errorIs, subjectOf, type MemberDevice, type MemberPasskey, type PasskeysAndDevicesApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { NoPasskey, PasskeyCancelled, PasskeyExists, type Authenticator } from '../../src/passkeys.ts';
import type { Session } from '../../src/session.ts';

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
  /** False on a platform without passkeys. */
  canAdd: boolean;
  /** A passkey is being added, from the confirmation to the answer. */
  adding: boolean;
  /** A removal or a sign-out is out. */
  busy: boolean;
  /** The lists are being read again after a change. */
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
  add(): Promise<void>;
}

/** What adding a passkey needs besides the API. */
export interface PasskeysDeps {
  session: Pick<Session, 'accessToken'>;
  authenticator: Pick<Authenticator, 'create' | 'supported'>;
  /** The phone's model; absent where the platform gives none. */
  deviceName?: string | undefined;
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

/** What came of a change. `settled`: it is over and the lists are read again; otherwise nothing was changed. */
interface End {
  line?: Line | undefined;
  settled: boolean;
}

/** How a removal or a sign-out that did not answer 204 ended. */
function failure(kind: Target['kind'], e: unknown): End {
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

const ADD_REFUSED: Partial<Record<string, CopyKey>> = {
  UNAUTHENTICATED: 'passkeys.add.error.expired',
  STEP_UP_REQUIRED: 'signInMethods.stepUp',
  RECOVERY_HOLD: 'passkeys.add.error.hold',
  RATE_LIMITED: 'signin.error.rateLimited',
};

/** Where adding a passkey stopped: before the sheet, in it, or once the response was on its way. */
type Step = 'start' | 'make' | 'store';

function addFailure(step: Step, e: unknown): End {
  if (e instanceof PasskeyCancelled) return { settled: false };
  const say = (key: CopyKey): End => ({ line: { kind: 'passkey', key, tone: 'danger' }, settled: false });
  const refusal = definiteRefusal(e);
  if (refusal) return say(ADD_REFUSED[refusal.code] ?? 'passkeys.add.error.failed');
  if (step === 'store') return { line: { kind: 'passkey', key: 'passkeys.add.error.unknown', tone: 'info' }, settled: true };
  if (e instanceof PasskeyExists) return say('passkeys.add.error.exists');
  if (e instanceof NoPasskey) return say(step === 'make' ? 'passkeys.add.error.unsupported' : 'signin.error.noPasskey');
  const read = step === 'start' ? readError(e) : undefined;
  return say(read && read !== 'common.error.generic' ? read : 'passkeys.add.error.failed');
}

export function createPasskeysModel(api: PasskeysAndDevicesApi, { session, authenticator, deviceName }: PasskeysDeps): PasskeysModel {
  const canAdd = authenticator.supported?.() ?? true;
  const store = createStore<PasskeysState>({ passkeys: { mode: 'loading', items: [] }, devices: { mode: 'loading', items: [] }, canAdd, adding: false, busy: false, reading: false });
  const signedIn = () => subjectOf(session.accessToken());
  const read = {
    passkeys: reader(() => api.passkeys(), () => store.get().passkeys, (passkeys) => store.patch({ passkeys })),
    devices: reader(() => api.devices(), () => store.get().devices, (devices) => store.patch({ devices })),
  };
  const readBoth = async () => void (await Promise.all([read.passkeys(), read.devices()]));
  const waiting = () => store.get().busy || store.get().adding || store.get().reading;

  /** Shows how a change ended and, when it is settled, reads both lists again. */
  const finish = async ({ line, settled }: End, over: Partial<PasskeysState>): Promise<void> => {
    store.patch({ ...over, line, reading: settled });
    if (!settled) return;
    await readBoth();
    store.patch({ reading: false });
  };

  const addOne = async (member: string): Promise<End> => {
    let step: Step = 'start';
    try {
      const enrolment = await api.startPasskey(member, deviceName);
      step = 'make';
      const response = await authenticator.create(enrolment.options);
      step = 'store';
      await enrolment.store(response);
      return { line: { kind: 'passkey', key: 'passkeys.add.done', tone: 'success' }, settled: true };
    } catch (e) {
      return addFailure(step, e);
    }
  };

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
      let end: End;
      try {
        await action.call();
        action.without();
        end = { line: { kind: target.kind, key: target.kind === 'passkey' ? 'passkeys.done' : 'devices.done', tone: 'success' }, settled: true };
      } catch (e) {
        end = failure(target.kind, e);
      }
      await finish(end, { busy: false, ...(end.settled ? { confirming: undefined } : {}) });
    },
    async add() {
      if (!canAdd || waiting()) return;
      // Read at the tap: the screen may have been opened before anyone was signed in.
      const member = signedIn();
      if (member === undefined) return store.patch({ line: { kind: 'passkey', key: 'consent.error.session', tone: 'danger' } });
      store.patch({ adding: true, confirming: undefined, line: undefined });
      const end = await addOne(member);
      // Whoever is signed in now did not ask for this: nothing is said, and their lists are not read here.
      await finish(signedIn() === member ? end : { settled: false }, { adding: false });
    },
  };
}
