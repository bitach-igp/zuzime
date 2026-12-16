// @vitest-environment jsdom
// T-1635, TST-ADM-001 (a) to (f): a refused legal proposal keeps the text the admin typed, in the tab's sessionStorage only.
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeepDraft } from '../../app/legal/KeepDraft.tsx';
import { clearWanted, DRAFT_FIELDS, DRAFT_KEY, readDraft, restoreWanted, writeDraft } from './draft.ts';

const setLocation = (search: string) => window.history.replaceState({}, '', `/legal${search}`);

function Form() {
  return (
    <form method="post" action="/legal/documents" aria-label="Propose a legal text" data-testid="form">
      <KeepDraft />
      <select name="docKey">
        <option value="terms">terms</option>
        <option value="privacy">privacy</option>
      </select>
      <input name="titleEn" />
      <input name="titleHe" />
      <textarea name="bodyEn" />
      <textarea name="bodyHe" />
      <textarea name="summaryEn" />
      <textarea name="summaryHe" />
      <input name="effectiveDate" type="date" />
      <input name="effectiveTime" type="time" />
      <input type="checkbox" name="material" value="yes" />
      <button type="submit">Propose</button>
    </form>
  );
}
const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement;
const SAMPLE: Record<string, string> = { docKey: 'privacy', titleEn: 'T', titleHe: 'כ', bodyEn: 'body en', bodyHe: 'גוף', summaryEn: 's', summaryHe: 'ס', effectiveDate: '2027-01-02', effectiveTime: '09:30' };
const fill = () => {
  for (const [k, v] of Object.entries(SAMPLE)) fireEvent.change(field(k), { target: { value: v } });
  field('material').checked = true;
};

beforeEach(() => {
  window.sessionStorage.clear();
  setLocation('');
});
afterEach(cleanup);

describe('T-1635 which load restores or clears (a)', () => {
  it('restores on problem or error, clears on done=proposed, neither on a bare load', () => {
    expect(restoreWanted('?problem=bodyEn')).toBe(true);
    expect(restoreWanted('?error=CONFLICT')).toBe(true);
    expect(restoreWanted('?error=STEP_UP_REQUIRED')).toBe(true);
    expect(clearWanted('?done=proposed')).toBe(true);
    expect(restoreWanted('')).toBe(false);
    expect(clearWanted('')).toBe(false);
    expect(restoreWanted('?done=proposed')).toBe(false);
  });
});

describe('T-1635 serialising (b)', () => {
  it('reads two 200 000-character Hebrew bodies back equal', () => {
    const big = 'ש'.repeat(200_000);
    const values = { ...SAMPLE, bodyEn: big, bodyHe: big + 'x', material: true };
    expect(readDraft(writeDraft(values))).toEqual(values);
  });
  it('reads a wrong shape, another version or invalid JSON as nothing', () => {
    expect(readDraft('{not json')).toBeUndefined();
    expect(readDraft(null)).toBeUndefined();
    expect(readDraft(JSON.stringify({ v: 2, fields: { titleEn: 'x' } }))).toBeUndefined();
    expect(readDraft(JSON.stringify({ v: 1, fields: { titleEn: 5 } }))).toBeUndefined();
    expect(readDraft(JSON.stringify({ v: 1, fields: { material: 'yes' } }))).toBeUndefined();
    expect(readDraft(JSON.stringify({ v: 1, fields: [] }))).toBeUndefined();
    expect(readDraft(JSON.stringify('x'))).toBeUndefined();
    expect(DRAFT_FIELDS).toHaveLength(10);
  });
});

describe('T-1635 the component (c) to (f)', () => {
  it('(c) saves every field on submit and a reload with ?problem fills them back', () => {
    const first = render(<Form />);
    fill();
    fireEvent.submit(first.getByTestId('form'));
    expect(JSON.parse(window.sessionStorage.getItem(DRAFT_KEY) ?? 'null').fields).toEqual({ ...SAMPLE, material: true });
    first.unmount();
    setLocation('?problem=bodyEn');
    const second = render(<Form />);
    for (const [k, v] of Object.entries(SAMPLE)) expect(field(k).value).toBe(v);
    expect(field('material').checked).toBe(true);
    expect(second.getByRole('status').textContent).toBe('Your text was kept in this tab.');
  });
  it('(c) a bare load neither restores nor removes', () => {
    window.sessionStorage.setItem(DRAFT_KEY, writeDraft({ ...SAMPLE, material: true }));
    const r = render(<Form />);
    expect(field('titleEn').value).toBe('');
    expect(r.queryByRole('status')).toBeNull();
    expect(window.sessionStorage.getItem(DRAFT_KEY)).not.toBeNull();
  });
  it('(d) markup in a body comes back as the value and adds no element', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    window.sessionStorage.setItem(DRAFT_KEY, writeDraft({ ...SAMPLE, bodyEn: xss, material: false }));
    setLocation('?error=INVALID');
    render(<Form />);
    expect(field('bodyEn').value).toBe(xss);
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
    // the form holds its 13 controls, the hidden marker and the status line: no element is made from the text
    expect(document.querySelectorAll('form *').length).toBe(15);
    expect(field('bodyEn').children.length).toBe(0);
  });
  it('(e) ?done=proposed removes the key and a later ?problem= restores nothing', () => {
    window.sessionStorage.setItem(DRAFT_KEY, writeDraft({ ...SAMPLE, material: true }));
    setLocation('?done=proposed');
    render(<Form />);
    expect(window.sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    cleanup();
    setLocation('?problem=bodyEn');
    const r = render(<Form />);
    expect(field('titleEn').value).toBe('');
    expect(r.queryByRole('status')).toBeNull();
  });
  it('(f) a storage whose setItem throws: the submit is not cancelled and nothing is thrown', () => {
    const spy = Object.getPrototypeOf(window.sessionStorage);
    const original = spy.setItem;
    spy.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
    try {
      const r = render(<Form />);
      fill();
      const form = r.getByTestId('form');
      let cancelled: boolean | undefined;
      form.addEventListener('submit', (e) => (cancelled = e.defaultPrevented));
      const errors: unknown[] = [];
      const onError = (e: ErrorEvent) => {
        errors.push(e.error);
        e.preventDefault();
      };
      window.addEventListener('error', onError); // a listener that throws is reported here, not thrown to the caller
      try {
        expect(() => fireEvent.submit(form)).not.toThrow();
      } finally {
        window.removeEventListener('error', onError);
      }
      expect(errors).toEqual([]);
      expect(cancelled).toBe(false);
    } finally {
      spy.setItem = original;
    }
  });
});
