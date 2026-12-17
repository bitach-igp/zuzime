// The sandbox's contact-validation probe (T-1667): which contact details does Crowded's sandbox refuse? A diagnostic for the opt-in
// `Crowded contact validation sandbox` block of `sandbox.contract.test.ts` (run by the owner on the PC; an agent session never runs it) and the
// made-up member details of the book-move block. Test-side only: nothing in production imports it, and it is not exported from the index.
//
// `callCrowded` (contact-accounts.ts) answers a 400 or 422 with fixed text and drops the vendor's message on purpose (it can echo the name, email
// or mobile sent), so a refusal there cannot say which request or why. This probe talks to the client directly, one variant at a time, and prints
// SAFE FIELDS only: the variant letter, which request failed, the HTTP status and the error `type` and `code`, each only when it is a plain token.
// The vendor's message and body are never read into a line.
//
// Why the details cannot be a real person's: an email at the reserved `example.test` or `example.com` (RFC 2606, RFC 6761) cannot receive mail; a
// mobile in the 555 exchange is the fictional range. Outside 555 no number is provably unassigned: the mobile is random, per variant, never
// printed, never stored, and the contact create is not known to message it; the docs' own examples use such numbers.
// The probe deletes nothing: sandbox contacts persist (no delete route is known), so each run leaves up to four made-up contacts behind.
import { randomInt } from 'node:crypto';
import { CrowdedApiError, CrowdedTransportError, type CrowdedClient } from './client.ts';
import { chapterPath, findContact, type ContactScope } from './contact-accounts.ts';
import { isRecord } from './map.ts';

export type ProbeVariant = 'a' | 'b' | 'c' | 'd';
/** In the order they are tried: a is the shape the tests sent when Crowded refused; each next one changes one detail (b: the email domain; c: the mobile; d: both). */
export const PROBE_VARIANTS: readonly ProbeVariant[] = ['a', 'b', 'c', 'd'];

export type ProbeRequest = 'GET /contacts lookup' | 'POST /contacts';

type Rand = (min: number, max: number) => number;

const DOMAIN: Record<ProbeVariant, string> = { a: 'example.test', b: 'example.com', c: 'example.test', d: 'example.com' };

const digits = (n: number, width: number): string => String(n).padStart(width, '0');

/**
 * A made-up email and mobile of one variant. `local` is the email's local part (the caller makes it unique). Variants a and b send the 555
 * exchange (`+1415555` and four digits, what the tests sent); c and d send an area code of the docs' example (567) and a random exchange that is
 * neither 555 nor a service code (N11), so the number is a well-formed E.164 one, not in the fictional range.
 */
export function contactShape(variant: ProbeVariant, local: string, rand: Rand = randomInt): { email: string; mobile: string } {
  const email = `${local}@${DOMAIN[variant]}`;
  const tail = digits(rand(0, 10000), 4);
  if (variant === 'a' || variant === 'b') return { email, mobile: `+1415555${tail}` };
  let exchange = rand(200, 1000);
  while (exchange === 555 || exchange % 100 === 11) exchange = exchange + 1 > 999 ? 200 : exchange + 1;
  return { email, mobile: `+1567${digits(exchange, 3)}${tail}` };
}

/** A token the vendor sent that is plain enough to print: a letter first, then letters, digits, `_`, `.`, `-`; no run of five digits (a phone or an id). */
const plain = (v: string | undefined): string => (v === undefined ? 'none' : /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(v) && !/\d{5,}/.test(v) ? v : 'other');

/** The text after the request name for one failure: status, type and code for an API error, never its message; a fixed word for anything else. */
export function describeFailure(request: ProbeRequest, e: unknown): string {
  if (e instanceof CrowdedApiError) return `${request} HTTP ${e.status} type=${plain(e.type)} code=${plain(e.code)}`;
  if (e instanceof CrowdedTransportError) return request === 'POST /contacts' ? `${request} outcome unknown (no answer; not retried)` : `${request} no answer (nothing was created)`;
  return `${request} error ${e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'unknown'}`;
}

/** One printed line. */
export const probeLine = (variant: ProbeVariant, text: string): string => `crowded contact probe: variant ${variant}: ${text}`;

/** What the probe needs of the client. */
export type ProbeClient = Pick<CrowdedClient, 'list' | 'post'>;

export type ProbeResult = { status: 'accepted'; variant: ProbeVariant } | { status: 'none' } | { status: 'stopped'; variant: ProbeVariant };

const NO_ERRORS: ContactScope['errors'] = { isOwn: () => false, make: (_code, message) => new Error(message) };

/** The one vendor answers that mean "refused these details" (what `callCrowded` maps to VALIDATION_FAILED): the next variant is still worth trying. */
const isRefusal = (e: unknown): boolean => e instanceof CrowdedApiError && (e.status === 400 || e.status === 422);

/** The names of an entry's fields, only plain ones, never a value. */
const fieldNames = (entry: unknown): string => (isRecord(entry) ? Object.keys(entry).filter((k) => /^[A-Za-z_]{1,30}$/.test(k)).slice(0, 12).join(',') : 'none');

/**
 * Tries the variants in order, one at a time, and stops at the first accepted one (the lookup AND the create both answered). Each variant first reads
 * the lookup `findOrCreateContact` reads (`GET /contacts?search=<mobile>`), then sends the same create body; a lookup refusal does not skip the create,
 * so the two requests can be told apart. A create is sent once per variant, never again: a failure with no answer is printed as an unknown outcome
 * and the probe stops (the contact may exist), and any answer that is not a refusal (auth, 429, 5xx) stops it too. Prints through `print` only.
 */
export async function runContactProbe(client: ProbeClient, chapterId: string, opts: { unique: string; print: (line: string) => void; rand?: Rand }): Promise<ProbeResult> {
  const scope: ContactScope = { client: client as CrowdedClient, chapterId, errors: NO_ERRORS };
  for (const variant of PROBE_VARIANTS) {
    const { email, mobile } = contactShape(variant, `probe-${opts.unique}-${variant}`, opts.rand);
    const say = (text: string): void => opts.print(probeLine(variant, text));
    let lookupOk = false;
    try {
      const found = await findContact(scope, mobile);
      if (found !== undefined) {
        say('GET /contacts lookup found a contact before any create; the create was not tried');
        continue;
      }
      lookupOk = true;
    } catch (e) {
      say(describeFailure('GET /contacts lookup', e));
      if (!isRefusal(e)) return { status: 'stopped', variant };
    }
    // The body `findOrCreateContact` sends (contact-accounts.ts); contact-probe.test.ts holds the two equal.
    let created = false;
    try {
      const r = await client.post(chapterPath(chapterId, 'contacts'), [{ firstName: 'Sandbox', lastName: 'Probe', mobile, email }]);
      const entry = Array.isArray(r.data) ? r.data[0] : undefined;
      if (isRecord(entry) && entry['id'] !== undefined && entry['id'] !== null) created = true;
      else say(`POST /contacts HTTP ${r.status} answered with no contact id; entry fields: ${fieldNames(entry)}`);
    } catch (e) {
      say(describeFailure('POST /contacts', e));
      if (!isRefusal(e)) return { status: 'stopped', variant };
    }
    if (created && lookupOk) {
      say('accepted');
      return { status: 'accepted', variant };
    }
    if (created) say('POST /contacts accepted (the lookup was refused)');
  }
  return { status: 'none' };
}
