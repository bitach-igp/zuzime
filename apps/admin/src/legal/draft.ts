// T-1635 (REQ-ADM-001): the pure parts of the legal propose form's draft, kept in the tab's sessionStorage and nowhere else.
// A refused proposal reloads /legal with an empty form; the browser puts the typed text back. The draft is plain text and is only
// ever written into form fields (`value`, `checked`), never into markup.
export const DRAFT_KEY = 'zuz_admin.legal_draft';
const VERSION = 1;

export const TEXT_FIELDS = ['docKey', 'titleEn', 'titleHe', 'bodyEn', 'bodyHe', 'summaryEn', 'summaryHe', 'effectiveDate', 'effectiveTime'] as const;
export const FLAG_FIELDS = ['material'] as const;
export const DRAFT_FIELDS: readonly string[] = [...TEXT_FIELDS, ...FLAG_FIELDS];

/** Text fields by name as typed, and the checkbox as a boolean. */
export type Draft = Record<string, string | boolean>;

const params = (search: string) => new URLSearchParams(search);

/** A page loaded after a refusal (`problem` from the form check, `error` from the API or the step-up check) puts the draft back. */
export const restoreWanted = (search: string): boolean => params(search).has('problem') || params(search).has('error');

/** A page loaded after the proposal was accepted drops the draft. */
export const clearWanted = (search: string): boolean => params(search).get('done') === 'proposed';

export const writeDraft = (values: Draft): string => JSON.stringify({ v: VERSION, fields: values });

/** Reads a stored draft back; anything of another shape or version, or invalid JSON, is nothing. Only known fields are kept. */
export function readDraft(raw: string | null): Draft | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed as { v?: unknown }).v !== VERSION) return undefined;
  const fields = (parsed as { fields?: unknown }).fields;
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return undefined;
  const out: Draft = {};
  for (const [name, value] of Object.entries(fields)) {
    if (!DRAFT_FIELDS.includes(name)) continue;
    const flag = (FLAG_FIELDS as readonly string[]).includes(name);
    if (flag ? typeof value !== 'boolean' : typeof value !== 'string') return undefined;
    out[name] = value as string | boolean;
  }
  return out;
}
