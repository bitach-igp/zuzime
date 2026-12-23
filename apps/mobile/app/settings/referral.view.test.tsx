// @vitest-environment jsdom
// T-1137 view checks through react-native-web: the code and counts, share, the confirm step before a new code, the FEATURE_OFF state with no
// control, Hebrew copy, and the source rules of rtl.test.tsx for the screen.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MyReferral, ReferralApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { createReferralModel } from './referral.model.ts';
import { ReferralView } from './referral.tsx';

afterEach(cleanup);
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });

function mount(locale: Locale, start: MyReferral, opts: { off?: boolean; rotateFails?: unknown } = {}) {
  let current = start;
  const shared: string[] = [];
  const calls: string[] = [];
  const off = () => Promise.reject(problem('FEATURE_OFF', 404));
  const api: ReferralApi = {
    mine: opts.off ? off : async () => current,
    create: opts.off ? off : async () => (calls.push('create'), (current = { ...current, code: 'KM7Q2XDA' })),
    rotate: opts.off ? off : async () => (calls.push('rotate'), opts.rotateFails ? Promise.reject(opts.rotateFails) : (current = { ...current, code: 'T4HNW9RB' })),
  };
  const model = createReferralModel({ referral: api, share: async (m) => void shared.push(m), locale });
  render(
    <LocaleProvider value={locale}>
      <ReferralView model={model} />
    </LocaleProvider>,
  );
  return { shared, calls };
}

describe('ReferralView', () => {
  it('shows the code and the three counts, shares the code with neutral text, and shows nothing about who signed up', async () => {
    const m = mount('en', { code: 'KM7Q2XDA', signUps: 5, verified: 3, firstTransfer: 2 });
    await act(async () => undefined);
    expect(screen.getByTestId('referral-code').textContent).toBe('KM7Q2XDA');
    expect(screen.getByTestId('referral-count-signups').textContent).toContain('5');
    expect(screen.getByTestId('referral-count-verified').textContent).toContain('3');
    expect(screen.getByTestId('referral-count-first').textContent).toContain('2');
    expect(screen.getByTestId('referral-counts').textContent).toContain(COPY.en['referral.counts.note']);
    await act(async () => void fireEvent.click(screen.getByTestId('referral-share')));
    expect(m.shared).toEqual(['Use my code KM7Q2XDA when you sign up.']);
  });

  it('asks before replacing the code, then shows the new one and the confirmation', async () => {
    const m = mount('en', { code: 'KM7Q2XDA', signUps: 1, verified: 0, firstTransfer: 0 });
    await act(async () => undefined);
    expect(screen.queryByTestId('referral-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('referral-rotate'));
    expect(screen.getByTestId('referral-confirm').textContent).toContain(COPY.en['referral.rotate.body']);
    expect(m.calls).toEqual([]);
    fireEvent.click(screen.getByTestId('referral-confirm-no'));
    expect(screen.queryByTestId('referral-confirm')).toBeNull();
    expect(screen.getByTestId('referral-code').textContent).toBe('KM7Q2XDA');
    fireEvent.click(screen.getByTestId('referral-rotate'));
    await act(async () => void fireEvent.click(screen.getByTestId('referral-confirm-yes')));
    expect(m.calls).toEqual(['rotate']);
    expect(screen.getByTestId('referral-code').textContent).toBe('T4HNW9RB');
    expect(screen.getByTestId('referral-notice').textContent).toBe(COPY.en['referral.rotated']);
    expect(screen.getByTestId('referral-count-signups').textContent).toContain('1');
  });

  it('shows the once-a-day message when the limit answers', async () => {
    mount('en', { code: 'KM7Q2XDA', signUps: 0, verified: 0, firstTransfer: 0 }, { rotateFails: problem('LIMIT_EXCEEDED', 422) });
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('referral-rotate'));
    await act(async () => void fireEvent.click(screen.getByTestId('referral-confirm-yes')));
    expect(screen.getByTestId('referral-error').textContent).toBe(COPY.en['referral.error.tooSoon']);
    expect(screen.getByTestId('referral-code').textContent).toBe('KM7Q2XDA');
  });

  it('offers to make the first code when there is none', async () => {
    const m = mount('en', { code: null, signUps: 0, verified: 0, firstTransfer: 0 });
    await act(async () => undefined);
    expect(screen.queryByTestId('referral-share')).toBeNull();
    expect(screen.queryByTestId('referral-rotate')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('referral-make')));
    expect(m.calls).toEqual(['create']);
    expect(screen.getByTestId('referral-code').textContent).toBe('KM7Q2XDA');
  });

  it('shows one notice and no control while the flag is off', async () => {
    mount('en', { code: null, signUps: 0, verified: 0, firstTransfer: 0 }, { off: true });
    await act(async () => undefined);
    expect(screen.getByTestId('referral-unavailable').textContent).toBe(COPY.en['referral.unavailable']);
    for (const id of ['referral-code', 'referral-share', 'referral-rotate', 'referral-make', 'referral-counts']) expect(screen.queryByTestId(id)).toBeNull();
  });

  it('shows the Hebrew off line and no control while the flag is off', async () => {
    mount('he', { code: null, signUps: 0, verified: 0, firstTransfer: 0 }, { off: true });
    await act(async () => undefined);
    expect(screen.getByTestId('referral-unavailable').textContent).toBe(COPY.he['referral.unavailable']);
    for (const id of ['referral-make', 'referral-share', 'referral-rotate']) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('renders the Hebrew copy', async () => {
    mount('he', { code: 'KM7Q2XDA', signUps: 0, verified: 0, firstTransfer: 0 });
    await act(async () => undefined);
    expect(screen.getByTestId('screen-referral').textContent).toContain(COPY.he['referral.title']);
    expect(screen.getByTestId('referral-share').textContent).toContain(COPY.he['referral.share']);
    expect(screen.getByTestId('referral-rotate').textContent).toContain(COPY.he['referral.rotate']);
    expect(screen.getByTestId('referral-code').textContent).toBe('KM7Q2XDA');
  });
});

describe('the referral screen follows the component rules', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  it('uses start and end edges only, no fixed sizes, no raw Text or TextInput', () => {
    const text = fs.readFileSync(path.join(ROOT, 'app/settings/referral.tsx'), 'utf8');
    expect(text).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
    expect(text).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
    expect(text).not.toMatch(/<(Text|TextInput)\b/);
  });
});

describe('Referral in the app\u2019s look (T-1954)', () => {
  it('the code is one word that is never broken, and the counts are under a heading', async () => {
    mount('en', { code: 'KM7Q2XDA', signUps: 5, verified: 3, firstTransfer: 2 });
    await act(async () => undefined);
    const code = getComputedStyle(screen.getByTestId('referral-code'));
    expect([code.overflowWrap, code.whiteSpace]).toEqual(['normal', 'nowrap']);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toContain(COPY.en['referral.counts.title']);
  });
});
