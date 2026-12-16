'use client';
// T-1635 (REQ-ADM-001): keeps the propose form's text in this tab's sessionStorage so a refused proposal does not lose it. Rendered inside the form.
// It saves on submit (capture phase, before the shell's step-up prompt takes the event, and it never cancels it), puts the text back on a page loaded
// after a refusal and drops it after `done=proposed`. Storage can be full or blocked: every access is guarded and the form works without it.
import { useEffect, useRef, useState } from 'react';
import { clearWanted, DRAFT_KEY, FLAG_FIELDS, readDraft, restoreWanted, TEXT_FIELDS, writeDraft, type Draft } from '../../src/legal/draft.ts';

export const KEPT_COPY = 'Your text was kept in this tab.';

const control = (form: HTMLFormElement, name: string) => form.elements.namedItem(name);

export function KeepDraft() {
  const marker = useRef<HTMLSpanElement>(null);
  const [kept, setKept] = useState(false);

  useEffect(() => {
    const form = marker.current?.closest('form');
    if (!form) return;
    const save = () => {
      try {
        const values: Draft = {};
        for (const name of TEXT_FIELDS) {
          const el = control(form, name);
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) values[name] = el.value;
        }
        for (const name of FLAG_FIELDS) {
          const el = control(form, name);
          if (el instanceof HTMLInputElement) values[name] = el.checked;
        }
        window.sessionStorage.setItem(DRAFT_KEY, writeDraft(values));
      } catch {
        // Storage is full or blocked: the submit goes on without a kept draft.
      }
    };
    form.addEventListener('submit', save, true);
    try {
      const search = window.location.search;
      if (clearWanted(search)) window.sessionStorage.removeItem(DRAFT_KEY);
      else if (restoreWanted(search)) {
        const draft = readDraft(window.sessionStorage.getItem(DRAFT_KEY));
        if (draft) {
          for (const [name, value] of Object.entries(draft)) {
            const el = control(form, name);
            if (typeof value === 'boolean') {
              if (el instanceof HTMLInputElement) el.checked = value;
            } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.value = value;
          }
          setKept(true);
        }
      }
    } catch {
      // Nothing can be read or removed: the form stays as the server rendered it.
    }
    return () => form.removeEventListener('submit', save, true);
  }, []);

  return (
    <>
      <span ref={marker} hidden />
      {kept ? (
        <p className="muted" role="status">
          {KEPT_COPY}
        </p>
      ) : null}
    </>
  );
}
