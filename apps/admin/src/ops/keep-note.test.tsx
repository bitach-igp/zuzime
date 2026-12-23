// @vitest-environment jsdom
// T-2001 (TST-ADM-005): a refused decision keeps the note the person typed, in the tab's sessionStorage only and for that case only.
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeepNote, KEPT_NOTE_COPY, NOTE_FIELD_ID, noteKey } from '../../app/ops/[caseId]/KeepNote.tsx';

const at = (search: string) => window.history.replaceState({}, '', `/ops/case-1${search}`);
const Page = ({ caseId = 'case-1', decidable = true }: { caseId?: string; decidable?: boolean }) => (
  <>
    <KeepNote caseId={caseId} />
    {decidable ? (
      <form method="post" aria-label="Decide">
        <input id={NOTE_FIELD_ID} name="note" />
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
  it('comes back as typed after case_changed, and after any other refusal', () => {
    render(<Page />);
    typeAndSend('<b>Refunded</b> pay_2');
    for (const error of ['case_changed', 'CONFLICT', 'STEP_UP_REQUIRED']) {
      cleanup();
      at(`?error=${error}`);
      const r = render(<Page />);
      expect(note().value).toBe('<b>Refunded</b> pay_2');
      expect(r.getByRole('status').textContent).toBe(KEPT_NOTE_COPY);
    }
    expect(document.querySelector('b')).toBeNull();
  });

  it('is not put on another case, nor on a plain load', () => {
    render(<Page />);
    typeAndSend('For case 1');
    cleanup();
    const plain = render(<Page />);
    expect([note().value, plain.queryByRole('status')]).toEqual(['', null]);
    cleanup();
    at('?error=case_changed');
    render(<Page caseId="case-2" />);
    expect(note().value).toBe('');
  });

  it('is dropped once the case is decided, by this person or another', () => {
    for (const search of ['?done=dismissed', '?error=CONFLICT']) {
      window.sessionStorage.setItem(noteKey('case-1'), 'Old');
      at(search);
      render(<Page decidable={false} />);
      expect(window.sessionStorage.getItem(noteKey('case-1')), search).toBeNull();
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
