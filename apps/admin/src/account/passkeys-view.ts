// "My passkeys" screen model (T-1501, REQ-AUTH-009): the rows, which one may be removed and why not, and the words. Pure: no server imports, so the
// page, the client component and the tests share it. Nicknames are the staff member's own text and are rendered as text only.
export interface PasskeyItem {
  credentialIdHint: string;
  nickname?: string | undefined;
  createdAt: string;
  lastUsedAt?: string | undefined;
}

export interface PasskeyRowView {
  hint: string;
  label: string;
  added: string;
  lastUsed: string;
  removable: boolean;
  /** Why Remove is disabled; only on the last passkey. */
  reason?: string;
  /** Where the Remove form posts: the console's own route handler, which carries the step-up. */
  action: string;
}

export const LAST_PASSKEY_REASON = 'Add another passkey before removing this one.';
export const ONE_PASSKEY_ADVICE = 'You have one passkey. Add a second passkey or a security key now: if you lose the only one, another admin has to re-enrol you.';
export const ADD_LABEL = 'Add a passkey or security key';
export const ADD_CANCELLED_COPY = 'The passkey was not added. Try again when you are ready.';
export const ADD_STEP_UP_CANCELLED_COPY = 'The passkey confirmation did not finish, so nothing was changed. Try again.';
export const ADD_FAILED_COPY = 'The passkey could not be added. Try again.';
export const ADD_EXISTS_COPY = 'That passkey is already on your account. Use a different authenticator.';
export const NICKNAME_MAX = 60;

const stamp = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The rows oldest first, as the API lists them. Remove is offered on every row but the only one. */
export function passkeysModel(items: readonly PasskeyItem[]): { rows: PasskeyRowView[]; advice?: string } {
  const only = items.length <= 1;
  const rows = items.map((i): PasskeyRowView => ({
    hint: i.credentialIdHint,
    label: i.nickname && i.nickname.trim() !== '' ? i.nickname : `Passkey ending ${i.credentialIdHint}`,
    added: stamp(i.createdAt),
    lastUsed: i.lastUsedAt ? stamp(i.lastUsedAt) : 'Not used yet',
    removable: !only,
    ...(only ? { reason: LAST_PASSKEY_REASON } : {}),
    action: `/account/passkeys/${encodeURIComponent(i.credentialIdHint)}`,
  }));
  return { rows, ...(only ? { advice: ONE_PASSKEY_ADVICE } : {}) };
}

/** The nickname field as the server action sends it: trimmed, at most 60 characters, or undefined when blank. */
export function nicknameInput(raw: string): string | undefined {
  const n = raw.trim();
  return n === '' ? undefined : [...n].slice(0, NICKNAME_MAX).join('');
}

/** The page's words for `?error=` (a plain-post refusal) and `?done=`. */
export function errorWords(code: string | undefined): string | undefined {
  if (code === undefined || code === 'STEP_UP_REQUIRED') return undefined; // the step-up prompt in the shell says its own line
  if (code === 'CONFLICT') return LAST_PASSKEY_REASON;
  if (code === 'AMBIGUOUS') return 'Two of your passkeys end with the same characters, so this one cannot be removed from here. Add a new passkey; if you need the old one gone, a second admin can re-enrol you.';
  if (code === 'NOT_FOUND') return 'That passkey is no longer on your account.';
  if (code === 'UNAVAILABLE') return 'My passkeys needs the staff API, which this console is not connected to.';
  return 'The passkey was not removed. Try again.';
}
export const doneWords = (code: string | undefined): string | undefined => (code === 'removed' ? 'Passkey removed. It can no longer sign in.' : code === 'added' ? 'Passkey added.' : undefined);
