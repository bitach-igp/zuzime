// The browser's passkey ceremonies for the staff pages (T-1491): assertion for sign-in and step-up, creation for enrolment. A development build
// can sign as a seeded staff persona (T-1489); a production build drops that branch (NODE_ENV is replaced at build), so the personas never ship.
// Nothing here holds a token or the session secret: the server actions relay the ceremony and keep them in httpOnly cookies.
const PERSONA_KEY = 'zuz_admin_persona';

/** The seeded staff personas, in a development build only. */
export const loadPersonas = process.env.NODE_ENV !== 'production' ? () => import('@zuz/demo/personas') : undefined;

const noPasskeys = (): never => {
  throw new Error('This browser has no passkeys');
};

export async function webAuthnAssert(options: unknown): Promise<unknown> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) return noPasskeys();
  const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options as PublicKeyCredentialRequestOptionsJSON) });
  if (!credential) throw new Error('cancelled');
  return (credential as PublicKeyCredential).toJSON();
}

export async function webAuthnCreate(options: unknown): Promise<unknown> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) return noPasskeys();
  const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options as PublicKeyCredentialCreationOptionsJSON) });
  if (!credential) throw new Error('cancelled');
  return (credential as PublicKeyCredential).toJSON();
}

export async function personaAssert(sub: string, options: unknown): Promise<unknown> {
  const m = await loadPersonas?.();
  if (!m || !m.STAFF_PERSONAS.some((p) => p.sub === sub)) throw new Error('unknown persona');
  return (await m.staffPasskeyOf(sub)).authenticate(options as never);
}

/** Remembers (or forgets) the persona this tab signed in as, so its step-ups sign as the same person. */
export function rememberPersona(sub: string | undefined): void {
  try {
    if (sub) sessionStorage.setItem(PERSONA_KEY, sub);
    else sessionStorage.removeItem(PERSONA_KEY);
  } catch {
    // Storage blocked: step-up falls back to the platform passkey.
  }
}

function rememberedPersona(): string | null {
  try {
    return sessionStorage.getItem(PERSONA_KEY);
  } catch {
    return null;
  }
}

/** Step-up's assertion: the remembered persona in a development build, the platform passkey otherwise. */
export async function stepUpAssert(options: unknown): Promise<unknown> {
  const persona = loadPersonas ? rememberedPersona() : null;
  return persona ? personaAssert(persona, options) : webAuthnAssert(options);
}

/** The browser half of a step-up: options from the server action, the assertion here, the token into the httpOnly cookie there. False when cancelled or failed. */
export async function passkeyStepUp(): Promise<boolean> {
  const { beginStepUp, finishStepUp } = await import('../../app/step-up.ts');
  const begun = await beginStepUp();
  if (!begun.ok) return false;
  let response: unknown;
  try {
    response = await stepUpAssert(begun.options);
  } catch {
    return false;
  }
  return (await finishStepUp(response)).ok;
}
