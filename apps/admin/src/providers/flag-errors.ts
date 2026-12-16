// The flag page's `error` words (T-1642). The query value is only ever a lookup key into this table: text that is not a known code is dropped, never printed.
const WORDS: Readonly<Record<string, string>> = Object.freeze({
  GATES_INCOMPLETE: 'The switch-on checklist is not complete, so the flag cannot be turned on yet.',
  SAME_APPROVER: 'A different admin must give the second approval.',
  CONFLICT: 'The flag changed while you were working. Reload the page and try again.',
  FORBIDDEN: 'Your role may not do this.',
  NOT_FOUND: 'That flag or request no longer exists.',
  UNAVAILABLE: 'The service is not available right now. Try again in a moment.',
  INVALID: 'That request was not valid. Nothing was changed.',
});

/** Plain-English line for a known code; `undefined` for STEP_UP_REQUIRED (the shell's prompt says its own line), an unknown code or free text. */
export function flagErrorWords(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(WORDS, code) ? WORDS[code] : undefined;
}
