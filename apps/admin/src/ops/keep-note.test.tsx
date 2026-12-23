// @vitest-environment jsdom
// T-2001 (TST-ADM-005): a refused decision keeps the note the person typed, in the tab's sessionStorage only, for that person and
// that case only, until the case takes no decision or the person signs out.
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StepUpPrompt } from '../../app/StepUpPrompt.tsx';
import { KeepNote, KEPT_NOTE_COPY, noteKey } from '../../app/ops/[caseId]/KeepNote.tsx';
import { NOTE_FIELD_ID } from './note-field.ts';

const at = (search: string) => window.history.replaceState({}, '', `/ops/case-1${search}`);
const Page = ({ caseId = 'case-1', subject = 'ops-1', decidable = true, typed }: { caseId?: string; subject?: string; decidable?: boolean; typed?: string }) => (
  <>
    <KeepNote caseId={caseId} subject={subject} />
    {decidable ? (
      <form method="post" aria-label="Decide">
        <input id={NOTE_FIELD_ID} name="note" defaultValue={typed} />
      </form>
    ) : null}
  </>
);
const note = () => document.getElementById(NOTE_FIELD_ID) as HTMLInputElement;
const typeAndSend = (text: string) => {
  fireEvent.change(note(), { target: { value: text } });
  return fireEvent.submit(note().form!);
};

beforeEach(() => {
  window.sessionStorage.clear();
  at('');
});
afterEach(cleanup);

describe('the note of a refused decision (T-2001)', () => {
  it('comes back as typed after a refusal, and on a later load of the case such as the one after an assignment', () => {
    render(<Page />);
    typeAndSend('<b>Refunded</b> pay_2');
    for (const search of ['?error=case_changed', '?error=STEP_UP_REQUIRED', '?done=assign', '']) {
      cleanup();
      at(search);
      const r = render(<Page />);
      expect(note().value).toBe('<b>Refunded</b> pay_2');
      expect(r.getByRole('status').textContent).toBe(KEPT_NOTE_COPY);
    }
    expect(document.querySelector('b')).toBeNull();
  });

  it("is not put on another case, nor on another person's page of the same case", () => {
    render(<Page />);
    typeAndSend('For case 1');
    at('?error=case_changed');
    for (const other of [{ caseId: 'case-2' }, { subject: 'ops-2' }]) {
      cleanup();
      const r = render(<Page {...other} />);
      expect([note().value, r.queryByRole('status')], JSON.stringify(other)).toEqual(['', null]);
    }
  });

  it('never replaces text already in the field', () => {
    window.sessionStorage.setItem(noteKey('ops-1', 'case-1'), 'Kept');
    const r = render(<Page typed="Newer" />);
    expect([note().value, r.queryByRole('status')]).toEqual(['Newer', null]);
  });

  it('is replaced by the next note sent, and dropped when the person empties the field', () => {
    render(<Page />);
    typeAndSend('First');
    typeAndSend('Second');
    expect(window.sessionStorage.getItem(noteKey('ops-1', 'case-1'))).toBe('Second');
    fireEvent.input(note(), { target: { value: ' ' } });
    expect(window.sessionStorage).toHaveLength(0);
  });

  it('is dropped for every case when the person signs out, and nothing else is', () => {
    for (const id of ['case-1', 'case-2']) window.sessionStorage.setItem(noteKey('ops-1', id), 'Kept');
    window.sessionStorage.setItem('zuz_admin.legal_draft', 'x');
    const r = render(
      <>
        <StepUpPrompt />
        <form method="post" action="/auth/sign-out" data-testid="out" />
      </>,
    );
    expect(fireEvent.submit(r.getByTestId('out'))).toBe(true);
    expect(Object.keys(window.sessionStorage)).toEqual(['zuz_admin.legal_draft']);
  });

  it('is dropped once the case is decided, by this person or another', () => {
    for (const search of ['?done=dismissed', '?error=CONFLICT']) {
      window.sessionStorage.setItem(noteKey('ops-1', 'case-1'), 'Old');
      at(search);
      render(<Page decidable={false} />);
      expect(window.sessionStorage.getItem(noteKey('ops-1', 'case-1')), search).toBeNull();
      cleanup();
    }
  });

  it('a storage that refuses stops neither the page nor the submit', () => {
    const proto = Object.getPrototypeOf(window.sessionStorage) as Storage;
    const { setItem, getItem } = proto;
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      errors.push(e.error);
      e.preventDefault();
    };
    window.addEventListener('error', onError);
    proto.setItem = proto.getItem = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    try {
      at('?error=case_changed');
      render(<Page />);
      expect(typeAndSend('x')).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      Object.assign(proto, { setItem, getItem });
      window.removeEventListener('error', onError);
    }
  });
});
