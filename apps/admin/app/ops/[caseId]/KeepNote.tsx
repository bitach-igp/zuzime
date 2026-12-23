'use client';
// T-2001 (REQ-ADM-005): keeps the decision note in this tab's sessionStorage, per staff person and case, so a refused decision does not lose it (as
// the legal form does, T-1635). It saves on submit (capture phase, before the shell's step-up prompt takes the event, and it never cancels it) and puts
// the note back into an empty field on every load of the case, so an assignment in between does not lose it either. The note is dropped once the case
// takes no decision, when the person empties the field, and on sign-out. It never travels in a URL. Storage can be blocked: every access is guarded
// and the form works without it.
import { useEffect, useState } from 'react';
import { NOTE_FIELD_ID } from '../../../src/ops/note-field.ts';

export const KEPT_NOTE_COPY = 'Your note was kept in this tab.';
const KEY_PREFIX = 'zuz_admin.case_note:';
export const noteKey = (subject: string, caseId: string): string => `${KEY_PREFIX}${subject}:${caseId}`;

/** Runs one storage step; a storage that is full or blocked leaves the form as it is. */
const guarded = (step: () => void): void => {
  try {
    step();
  } catch {
    // Nothing is kept, read or removed.
  }
};

/** Every kept note of this tab; the shell's submit listener calls it on sign-out. */
export const dropKeptNotes = (): void =>
  guarded(() => {
    for (const key of Object.keys(window.sessionStorage)) if (key.startsWith(KEY_PREFIX)) window.sessionStorage.removeItem(key);
  });

export function KeepNote({ caseId, subject }: { caseId: string; subject: string }) {
  const [kept, setKept] = useState(false);

  useEffect(() => {
    const key = noteKey(subject, caseId);
    const drop = () => guarded(() => window.sessionStorage.removeItem(key));
    const input = document.getElementById(NOTE_FIELD_ID);
    if (!(input instanceof HTMLInputElement) || !input.form) return drop();
    guarded(() => {
      const note = window.sessionStorage.getItem(key);
      if (!note || input.value) return;
      input.value = note;
      setKept(true);
    });
    const form = input.form;
    const save = () => guarded(() => window.sessionStorage.setItem(key, input.value));
    const emptied = () => {
      if (!input.value.trim()) drop();
    };
    form.addEventListener('submit', save, true);
    input.addEventListener('input', emptied);
    return () => {
      form.removeEventListener('submit', save, true);
      input.removeEventListener('input', emptied);
    };
  }, [caseId, subject]);

  return kept ? (
    <p className="muted" role="status">
      {KEPT_NOTE_COPY}
    </p>
  ) : null;
}
