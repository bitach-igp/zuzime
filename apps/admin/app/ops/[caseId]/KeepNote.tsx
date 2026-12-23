'use client';
// T-2001 (REQ-ADM-005): keeps the decision note in this tab's sessionStorage, per case, so a refused decision does not lose it (as the legal form
// does, T-1635). It saves on submit (capture phase, before the shell's step-up prompt takes the event, and it never cancels it), puts the note back
// on a page loaded after a refusal, and drops it once the case takes no decision. The note never travels in a URL. Storage can be blocked: every
// access is guarded and the form works without it.
import { useEffect, useState } from 'react';

export const NOTE_FIELD_ID = 'decision-note';
export const KEPT_NOTE_COPY = 'Your note was kept in this tab.';
export const noteKey = (caseId: string): string => `zuz_admin.case_note:${caseId}`;

export function KeepNote({ caseId }: { caseId: string }) {
  const [kept, setKept] = useState(false);

  useEffect(() => {
    const key = noteKey(caseId);
    const el = document.getElementById(NOTE_FIELD_ID);
    const input = el instanceof HTMLInputElement ? el : undefined;
    try {
      if (!input) window.sessionStorage.removeItem(key);
      else if (new URLSearchParams(window.location.search).has('error')) {
        const note = window.sessionStorage.getItem(key);
        if (note) {
          input.value = note;
          setKept(true);
        }
      }
    } catch {
      // Nothing can be read or removed: the form stays as the server rendered it.
    }
    const form = input?.form;
    if (!form) return;
    const save = () => {
      try {
        window.sessionStorage.setItem(key, input.value);
      } catch {
        // Storage is full or blocked: the submit goes on without a kept note.
      }
    };
    form.addEventListener('submit', save, true);
    return () => form.removeEventListener('submit', save, true);
  }, [caseId]);

  return kept ? (
    <p className="muted" role="status">
      {KEPT_NOTE_COPY}
    </p>
  ) : null;
}
