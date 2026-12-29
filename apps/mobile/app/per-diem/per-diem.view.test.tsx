// @vitest-environment jsdom
// T-1357 TST-WAL-013: the per-diem screen over the T-1356 model and a fake PerDiemApi, in English and Hebrew.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type PerDiemApi, type PerDiemCard, type PerDiemFunderView, type PerDiemReport, type PerDiemSend } from '../../src/api.ts';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { BackContext, memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { NowProvider } from '../../src/clock.ts';
import { whenText } from '../(tabs)/activity.model.ts';
import { createPerDiemModel } from './per-diem.model.ts';
import PerDiemScreen, { PerDiemView } from './index.tsx';

afterEach(cleanup);
const NOW = new Date('2026-12-09T10:00:00Z');
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });

const report = (currency: 'USD' | 'ILS', memo?: string, leg?: 'p2p_out' | 'p2p_in' | 'allowance' | 'topup' | 'reversal'): PerDiemReport => ({
  month: '2026-12',
  account: { status: 'open', balance: { minor: '4250', currency }, available: { minor: '4000', currency } },
  totals: { in: { minor: '10000', currency }, out: { minor: '5750', currency }, count: 2 },
  rows: [
    { kind: 'debit', amount: { minor: '300', currency }, postedAt: '2026-12-08T09:00:00Z', ...(memo ? { memo } : {}), ...(leg ? { leg } : {}) },
    { kind: 'credit', amount: { minor: '10000', currency }, postedAt: '2026-12-02T09:00:00Z' },
  ],
});

function mount(locale: Locale, opts: { currency?: 'USD' | 'ILS'; memo?: string; leg?: 'p2p_out' | 'p2p_in' | 'allowance' | 'topup' | 'reversal'; kind?: 'credit' | 'debit'; reportErr?: Error; items?: 'none'; funder?: { memberName?: string }; fd?: PerDiemFunderView } = {}) {
  const calls: string[] = [];
  let card: PerDiemCard['status'] = 'active';
  let fd: PerDiemFunderView = opts.fd ?? { candidates: [] };
  const api: PerDiemApi = {
    async list() {
      return { items: opts.items === 'none' ? [] : [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: true }] };
    },
    async card() {
      return { status: card };
    },
    async report(_id, month) {
      calls.push(`report:${month}`);
      if (opts.reportErr) throw opts.reportErr;
      const r = report(opts.currency ?? 'USD', opts.memo, opts.leg);
      const rows = r.rows.map((x, i) => (i === 0 && opts.kind ? { ...x, kind: opts.kind } : x));
      return { ...r, rows, month };
    },
    async funded() {
      return { items: opts.funder ? [{ enrolmentId: 'e1', institutionName: 'Yeshiva', ...(opts.funder.memberName ? { memberName: opts.funder.memberName } : {}) }] : [] };
    },
    async funder() {
      calls.push('funder');
      return fd;
    },
    async setFunder(_id, funderId) {
      calls.push(`setFunder:${funderId}`);
      const c = fd.candidates.find((x) => x.funderId === funderId)!;
      fd = { ...fd, current: { funderId, ...(c.name ? { name: c.name } : {}), verified: c.verified } };
      return fd;
    },
    async removeFunder() {
      calls.push('removeFunder');
      const removed = fd.current !== undefined;
      fd = { candidates: fd.candidates };
      return { removed, ...fd };
    },
    async setCardStatus(_id, status) {
      calls.push(`set:${status}`);
      card = status;
      return { status };
    },
  };
  const router = memoryRouter('/per-diem?enrolment=e1');
  const model = createPerDiemModel({ perDiem: api, router, now: () => NOW, newKey: () => 'key-0123456789', enrolmentId: 'e1', ...(opts.funder ? { viewer: 'funder' as const } : {}) });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <NowProvider value={() => NOW}>
          <PerDiemView model={model} {...(opts.funder ? { viewer: 'funder' as const } : {})} />
        </NowProvider>
      </RouterProvider>
    </LocaleProvider>,
  );
  return { calls, router };
}
const settle = () => act(async () => undefined);

describe('PerDiemView', () => {
  it('English: balance, available, rows in order with signs, Freeze then Unfreeze', async () => {
    const { calls } = mount('en');
    await settle();
    expect(screen.getByText('$42.50')).toBeTruthy();
    expect(screen.getByTestId('per-diem-available').textContent).toContain('$40.00');
    expect(screen.getByText('-$3.00')).toBeTruthy();
    expect(screen.getByText('+$100.00')).toBeTruthy();
    const rows = [0, 1].map((i) => screen.getByTestId(`per-diem-row-${i}`).textContent ?? '');
    expect(rows[0]).toContain('-$3.00');
    expect(rows[1]).toContain('+$100.00');
    expect(screen.queryByTestId('per-diem-frozen')).toBeNull();
    fireEvent.click(screen.getByTestId('per-diem-freeze'));
    await settle();
    expect(calls).toContain('set:frozen');
    expect(screen.getByTestId('per-diem-frozen')).toBeTruthy();
    expect(screen.queryByTestId('per-diem-freeze')).toBeNull();
    expect(screen.getByTestId('per-diem-unfreeze')).toBeTruthy();
  });

  it('Hebrew: Hebrew copy and an ILS amount with its trailing sign', async () => {
    mount('he', { currency: 'ILS' });
    await settle();
    expect(screen.getByText(COPY.he['perDiem.card.title'])).toBeTruthy();
    expect(screen.getByText('42.50 ₪')).toBeTruthy();
    expect(screen.getByTestId('per-diem-available').textContent).toContain('40.00\u00a0₪');
    expect(document.body.textContent).not.toMatch(/\bperDiem\.|\bcard\.freeze\b/);
  });

  it('shows a memo as literal text and renders no link', async () => {
    mount('en', { memo: '<b>x</b> https://evil.example' });
    await settle();
    expect(screen.getByText('<b>x</b> https://evil.example')).toBeTruthy();
    expect(document.querySelector('a')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
  });

  // T-1686: a row that is one of our legs shows our own copy in the member's language; the bank's text is never drawn, even if the server sent both.
  for (const locale of ['en', 'he'] as const) {
    it.each([['p2p_out', 'member.tx.p2p.out'], ['p2p_in', 'member.tx.p2p.in'], ['allowance', 'member.tx.allowance'], ['topup', 'pay.perDiem.report.topup'], ['reversal', 'member.tx.reversal']] as const)(
      `${locale}: a %s row shows its own copy and not the bank text`,
      async (leg, key) => {
        mount(locale, { memo: 'wf-KEY-SECRET:out', leg });
        await settle();
        expect(screen.getByTestId('per-diem-row-0').textContent).toContain(COPY[locale][key]);
        expect(screen.getByTestId('per-diem-row-0').textContent).toContain('3.00');
        expect(document.body.textContent).not.toContain('wf-KEY-SECRET');
        cleanup();
      },
    );
  }

  // T-2091: the words themselves, so that a key left untranslated or drawn as a key does not pass.
  it.each([['en', 'Money you added'], ['he', 'כסף שהוספת']] as const)('%s: a top-up row reads "%s"', async (locale, words) => {
    mount(locale, { leg: 'topup', kind: 'credit' });
    await settle();
    expect(screen.getByText(words)).toBeTruthy();
  });

  it('a leg the app does not know yet shows no subtitle: not a memo, and not the word undefined', async () => {
    mount('en', { memo: 'wf-KEY-SECRET:out', leg: 'a_future_leg' as never });
    await settle();
    const row = screen.getByTestId('per-diem-row-0').textContent ?? '';
    expect(row).toContain('3.00');
    expect(row).not.toContain('undefined');
    expect(row).not.toMatch(/a_future_leg|perDiem\.|member\.tx/);
    expect(document.body.textContent).not.toContain('wf-KEY-SECRET');
  });

  it('unavailable: no amount on the screen, Retry reads the report again', async () => {
    const { calls } = mount('en', { reportErr: problem('PROVIDER_UNAVAILABLE', 503) });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.unavailable'])).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[$₪]\s?\d|\d\s?[$₪]/);
    const reports = () => calls.filter((c) => c.startsWith('report')).length;
    const before = reports();
    fireEvent.click(screen.getByTestId('per-diem-retry'));
    await settle();
    expect(reports()).toBe(before + 1);
  });

  it('off: the empty state and a button that replaces to Home', async () => {
    const { router } = mount('en', { reportErr: problem('FEATURE_OFF', 404) });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.off'])).toBeTruthy();
    fireEvent.click(screen.getByTestId('per-diem-home'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('missing enrolment shows the same plain state', async () => {
    mount('en', { items: 'none' });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.off'])).toBeTruthy();
  });

  it('Next is disabled at the current month and Previous asks for the month before', async () => {
    const { calls } = mount('en');
    await settle();
    expect((screen.getByTestId('per-diem-next') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('per-diem-prev'));
    await settle();
    expect(calls).toContain('report:2026-11');
  });
});

describe('PerDiemView as funder (T-1361, TST-WAL-014)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: balance, privacy note and signed rows; no memo, card section or Freeze button`, async () => {
      mount(locale, { currency: 'USD', memo: 'SECRET-MERCHANT', funder: { memberName: 'Dan Cohen' } });
      await settle();
      expect(screen.getByTestId('per-diem-balance').textContent).toContain('42.50');
      expect(screen.getByTestId('per-diem-funder-note').textContent).toBe(COPY[locale]['perDiem.funded.note']);
      expect(screen.getByTestId('screen-per-diem').textContent).toContain('Dan Cohen');
      expect(screen.getByTestId('per-diem-row-0').textContent).toContain('-');
      expect(screen.getByTestId('per-diem-row-0').textContent).toContain('3.00');
      expect(screen.getByTestId('per-diem-row-1').textContent).toContain('+');
      expect(screen.getByTestId('per-diem-row-1').textContent).toContain('100.00');
      expect(document.body.textContent).not.toContain('SECRET-MERCHANT');
      expect(screen.queryByTestId('per-diem-freeze')).toBeNull();
      expect(screen.queryByTestId('per-diem-unfreeze')).toBeNull();
      expect(screen.queryByText(COPY[locale]['perDiem.card.title'])).toBeNull();
      expect(screen.queryByText(COPY[locale]['perDiem.card.none'])).toBeNull();
      expect(screen.queryByTestId('per-diem-stepup')).toBeNull();
      cleanup();
    });
  }
  it('without a name the title uses the no-name copy', async () => {
    mount('en', { funder: {} });
    await settle();
    expect(screen.getByTestId('screen-per-diem').textContent).toContain(COPY.en['perDiem.funded.titleNoName']);
  });
});

describe('PerDiemView funder section (T-1363, TST-WAL-014, TST-WAL-015)', () => {
  const F1 = '0190aaaa-0000-7000-8000-000000000001';
  const F2 = '0190aaaa-0000-7000-8000-000000000002';
  const cands: PerDiemFunderView = {
    candidates: [
      { funderId: F1, name: 'Avi Levi', source: 'membership', verified: true },
      { funderId: F2, source: 'institution_link', verified: false },
    ],
  };
  for (const locale of ['en', 'he'] as const) {
    const c = COPY[locale];
    const fill = (k: keyof typeof c, name: string) => c[k].replace('{name}', name);

    it(`${locale}: none, with no candidate`, async () => {
      mount(locale);
      await settle();
      expect(screen.getByText(c['perDiem.funder.title'])).toBeTruthy();
      expect(screen.getByTestId('per-diem-funder-none').textContent).toBe(c['perDiem.funder.none']);
    });

    it(`${locale}: candidates show source and status; an unverified row cannot be pressed`, async () => {
      mount(locale, { fd: cands });
      await settle();
      const row0 = screen.getByTestId('per-diem-funder-candidate-0').textContent ?? '';
      expect(row0).toContain(fill('perDiem.funder.offer', 'Avi Levi'));
      expect(row0).toContain(c['perDiem.funder.source.membership']);
      expect(row0).toContain(c['perDiem.funder.verified']);
      const row1 = screen.getByTestId('per-diem-funder-candidate-1').textContent ?? '';
      expect(row1).toContain(fill('perDiem.funder.offer', c['perDiem.funder.noName']));
      expect(row1).toContain(c['perDiem.funder.source.institution_link']);
      expect(row1).toContain(c['perDiem.funder.unverified']);
      expect(screen.getByTestId('per-diem-funder-candidate-0').getAttribute('role')).toBe('button');
      expect(screen.getByTestId('per-diem-funder-candidate-1').getAttribute('role')).not.toBe('button');
      expect(screen.getByTestId('per-diem-funder-candidate-1').querySelector('[role="button"]')).toBeNull();
    });

    it(`${locale}: the confirm step repeats the sentence, source and status before any call, then confirms`, async () => {
      const { calls } = mount(locale, { fd: cands });
      await settle();
      fireEvent.click(screen.getByTestId('per-diem-funder-candidate-0'));
      await settle();
      expect(screen.getByTestId('per-diem-funder-sentence').textContent).toBe(fill('perDiem.funder.offer', 'Avi Levi'));
      expect(screen.getByTestId('per-diem-funder-source').textContent).toBe(c['perDiem.funder.source.membership']);
      expect(screen.getByTestId('per-diem-funder-status').textContent).toBe(c['perDiem.funder.verified']);
      expect(calls.some((x) => x.startsWith('setFunder'))).toBe(false);
      fireEvent.click(screen.getByTestId('per-diem-funder-confirm'));
      await settle();
      expect(calls).toContain(`setFunder:${F1}`);
      expect(screen.getByTestId('per-diem-funder-current').textContent).toBe(fill('perDiem.funder.current', 'Avi Levi'));
      expect(screen.getByTestId('per-diem-funder-status').textContent).toBe(c['perDiem.funder.verified']);
    });

    it(`${locale}: pressing an unverified row asks nothing; Cancel closes the confirm step`, async () => {
      const { calls } = mount(locale, { fd: cands });
      await settle();
      fireEvent.click(screen.getByTestId('per-diem-funder-candidate-1'));
      await settle();
      expect(screen.queryByTestId('per-diem-funder-sentence')).toBeNull();
      fireEvent.click(screen.getByTestId('per-diem-funder-candidate-0'));
      fireEvent.click(screen.getByTestId('per-diem-funder-cancel'));
      await settle();
      expect(screen.queryByTestId('per-diem-funder-sentence')).toBeNull();
      expect(calls.some((x) => x.startsWith('setFunder'))).toBe(false);
    });

    it(`${locale}: a funder set shows the current sentence and Remove calls removeFunder once`, async () => {
      const { calls } = mount(locale, { fd: { ...cands, current: { funderId: F1, name: 'Avi Levi', verified: true } } });
      await settle();
      expect(screen.getByTestId('per-diem-funder-current').textContent).toBe(fill('perDiem.funder.current', 'Avi Levi'));
      fireEvent.click(screen.getByTestId('per-diem-funder-remove'));
      await settle();
      expect(calls.filter((x) => x === 'removeFunder')).toHaveLength(1);
      expect(screen.queryByTestId('per-diem-funder-current')).toBeNull();
      expect(screen.getByTestId('per-diem-funder-candidate-0')).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/\bperDiem\.funder\./);
    });
  }

  it('funder mode shows no such section', async () => {
    mount('en', { funder: { memberName: 'Dan' }, fd: cands });
    await settle();
    expect(screen.queryByText(COPY.en['perDiem.funder.title'])).toBeNull();
  });
});

describe('PerDiemView rows as the activity rows (T-1953, TST-UX-001)', () => {
  const icons = (i: number) => Array.from(screen.getByTestId(`per-diem-row-${i}`).querySelectorAll('img')).map((img) => /([a-z0-9-]+)\.png$/.exec(img.getAttribute('src') ?? '')?.[1]);

  it.each([['p2p_out', 'arrow-up-right'], ['p2p_in', 'arrow-down-left'], ['allowance', 'arrow-down-left'], ['topup', 'arrow-down-left'], ['reversal', 'undo-2'], [undefined, 'receipt']] as const)('a %s row has the icon %s', async (leg, name) => {
    mount('en', leg ? { leg, ...(leg === 'p2p_in' || leg === 'allowance' || leg === 'topup' ? { kind: 'credit' as const } : {}) } : {});
    await settle();
    expect(icons(0)).toEqual([name]);
  });

  it('writes when by the activity rows\' rule', async () => {
    mount('en');
    await settle();
    const row = screen.getByTestId('per-diem-row-0').textContent;
    expect(row).toContain(whenText('2026-12-08T09:00:00Z', NOW, 'en'));
    expect(row).toContain(COPY.en['wallet.day.yesterday']);
    expect(row).not.toContain('Dec');
  });

  it('lets each month button shrink and wrap its words where large text makes it wider than the card', async () => {
    mount('en');
    await settle();
    for (const id of ['per-diem-prev', 'per-diem-next']) {
      const wrapper = getComputedStyle(screen.getByTestId(id).parentElement!);
      expect([wrapper.flexShrink, wrapper.maxWidth]).toEqual(['1', '100%']);
    }
  });

  it('keeps the sign in front of the number in Hebrew', async () => {
    mount('he', { currency: 'ILS' });
    await settle();
    expect(screen.getByTestId('per-diem-row-0').textContent).toContain('\u2066-3.00\u00a0₪\u2069');
    expect(screen.getByTestId('per-diem-row-1').textContent).toContain('\u2066+100.00\u00a0₪\u2069');
  });
});

// T-1739: Send, the sends on their way, and the other person and note on the rows.
function mountSends(locale: Locale, opts: { sends?: PerDiemSend[] | 'fail'; rows?: PerDiemReport['rows']; status?: 'open' | 'frozen' | 'closed'; p2p?: boolean; funder?: boolean; reportErr?: Error | 'hang'; holdCancel?: boolean; accountsFail?: boolean } = {}) {
  const asked: string[] = [];
  let items = opts.sends === 'fail' ? [] : (opts.sends ?? []);
  let failing = opts.sends === 'fail';
  let answer = () => {};
  let listHangs = false;
  let listFails = opts.accountsFail === true;
  const back = { off: false, press: () => undefined };
  const base = report('USD');
  const api: PerDiemApi = {
    list: async () => {
      if (listHangs) return new Promise<never>(() => {});
      if (listFails) throw problem('PROVIDER_UNAVAILABLE', 503);
      return { items: [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: false }] };
    },
    card: async () => ({ status: 'active' }),
    report: async (_id, month) => {
      if (opts.reportErr === 'hang') return new Promise<never>(() => {});
      if (opts.reportErr) throw opts.reportErr;
      return { ...base, month, account: { ...base.account, status: opts.status ?? 'open' }, rows: opts.rows ?? base.rows };
    },
    funded: async () => ({ items: [{ enrolmentId: 'e1', institutionName: 'Yeshiva' }] }),
    funder: async () => ({ candidates: [] }),
    setFunder: async () => ({ candidates: [] }),
    removeFunder: async () => ({ removed: false, candidates: [] }),
    setCardStatus: async (_id, status) => ({ status }),
  };
  const router = memoryRouter('/per-diem?enrolment=e1');
  const viewer = opts.funder ? ('funder' as const) : ('member' as const);
  const model = createPerDiemModel({
    perDiem: api,
    viewer,
    router,
    now: () => NOW,
    newKey: () => 'key-0123456789',
    enrolmentId: 'e1',
    send: {
      api: {
        sends: async () => {
          asked.push('sends');
          if (failing) throw new Error('lost');
          return { items, serverTime: NOW.toISOString() };
        },
        cancelSend: async (_id, sendId) => {
          asked.push(`cancel:${sendId}`);
          if (opts.holdCancel) await new Promise<void>((r) => (answer = r));
          const done = { ...items.find((x) => x.id === sendId)!, state: 'cancelled' as const };
          items = items.filter((x) => x.id !== sendId);
          return done;
        },
      },
      p2pOn: async () => opts.p2p ?? true,
    },
  });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <NowProvider value={() => NOW}>
          <BackContext.Provider value={back}>
            <PerDiemView model={model} viewer={viewer} />
          </BackContext.Provider>
        </NowProvider>
      </RouterProvider>
    </LocaleProvider>,
  );
  return { asked, router, heal: () => void (failing = false), answer: () => answer(), hangList: () => void (listHangs = true), failList: () => void (listFails = true) };
}
const usdSend = (id: string, state: PerDiemSend['state'], extra: Partial<PerDiemSend> = {}): PerDiemSend => ({ id, state, amount: { minor: '500', currency: 'USD' }, createdAt: '2026-12-08T09:00:00Z', ...extra });

describe('PerDiemView sends (T-1739, TST-WAL-008)', () => {
  for (const locale of ['en', 'he'] as const) {
    const c = COPY[locale];

    it(`${locale}: Send opens the pay flow from this account`, async () => {
      const { router } = mountSends(locale);
      await settle();
      expect(screen.getByTestId('per-diem-send').textContent).toContain(c['pay.home.send']);
      expect(screen.queryByTestId('per-diem-sends')).toBeNull();
      fireEvent.click(screen.getByTestId('per-diem-send'));
      expect(router.current()).toBe('/pay/recipient?from=e1&currency=USD');
    });

    it(`${locale}: a held send has its release time and a cancel; a nameless one says a member`, async () => {
      const { asked } = mountSends(locale, { sends: [usdSend('h', 'held', { recipientName: 'Cal R.', holdReleasesAt: '2026-12-10T09:00:00Z' }), usdSend('p', 'pending')] });
      await settle();
      const [held, pending] = [0, 1].map((i) => screen.getByTestId(`per-diem-send-${i}`).textContent ?? '');
      expect(held).toContain('Cal R.');
      expect(held).toContain('5.00');
      expect(held).toContain(new Date('2026-12-10T09:00:00Z').toLocaleString(locale === 'he' ? 'he-IL' : 'en-US'));
      expect(pending).toContain(c['pay.perDiem.onWay.member']);
      expect(pending).toContain(c['pay.perDiem.pending'].split('{amount}')[1]);
      expect(screen.queryByTestId('per-diem-send-cancel-p')).toBeNull();
      expect(screen.getByTestId('per-diem-send-cancel-h').textContent).toContain(c['pay.perDiem.cancel']);
      fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
      await settle();
      expect(asked).toContain('cancel:h');
      expect(screen.getByTestId('per-diem-sends-notice').textContent).toContain(c['pay.perDiem.cancelled']);
      expect(screen.queryByText('Cal R.')).toBeNull();
    });

    it(`${locale}: a list that fails has its line and retry in the section, and the account stays`, async () => {
      const { heal } = mountSends(locale, { sends: 'fail' });
      await settle();
      expect(screen.getByTestId('per-diem-sends-failed').textContent).toContain(c['pay.perDiem.onWay.failed']);
      expect(screen.getByTestId('per-diem-balance')).toBeTruthy();
      expect(screen.getByTestId('per-diem-row-0')).toBeTruthy();
      heal();
      fireEvent.click(screen.getByTestId('per-diem-sends-retry'));
      await settle();
      expect(screen.queryByTestId('per-diem-sends')).toBeNull();
    });

    it(`${locale}: name and note on a debit, a credit and a reversal; a link stays text`, async () => {
      const row = (kind: 'credit' | 'debit', leg: 'p2p_out' | 'p2p_in' | 'reversal', note: string) => ({ kind, leg, amount: { minor: '100', currency: 'USD' as const }, postedAt: '2026-12-08T09:00:00Z', counterparty: 'Cal R.', untrusted: { note } });
      mountSends(locale, { rows: [row('debit', 'p2p_out', 'https://evil.example <b>x</b>'), row('credit', 'p2p_in', 'for lunch'), row('credit', 'reversal', 'back')] });
      await settle();
      const text = [0, 1, 2].map((i) => screen.getByTestId(`per-diem-row-${i}`).textContent ?? '');
      (['pay.perDiem.report.sentTo', 'pay.perDiem.report.receivedFrom', 'pay.perDiem.report.reversalOf'] as const).forEach((k, i) => expect(text[i]).toContain(c[k].replace('{name}', '\u2068Cal R.\u2069')));
      expect(text[0]).toContain('https://evil.example <b>x</b>');
      expect(text[1]).toContain('for lunch');
      expect(document.querySelector('a')).toBeNull();
      expect(document.querySelector('b')).toBeNull();
    });
  }

  it('a p2p row with no name keeps the plain words, with its note', async () => {
    mountSends('en', { rows: [{ kind: 'debit', leg: 'p2p_out', amount: { minor: '100', currency: 'USD' }, postedAt: '2026-12-08T09:00:00Z', untrusted: { note: 'for lunch' } }] });
    await settle();
    const row = screen.getByTestId('per-diem-row-0').textContent ?? '';
    expect(row).toContain(COPY.en['member.tx.p2p.out']);
    expect(row).toContain('for lunch');
  });

  it.each([['a frozen account', { status: 'frozen' as const }], ['a closed account', { status: 'closed' as const }], ['p2p off', { p2p: false }]])('%s has no Send button', async (_n, opts) => {
    mountSends('en', opts);
    await settle();
    expect(screen.getByTestId('per-diem-balance')).toBeTruthy();
    expect(screen.queryByTestId('per-diem-send')).toBeNull();
  });

  it('a funder has no Send button and no section, and the list is not asked for', async () => {
    const { asked } = mountSends('en', { funder: true, sends: [usdSend('h', 'held')] });
    await settle();
    expect(screen.queryByTestId('per-diem-send')).toBeNull();
    expect(screen.queryByTestId('per-diem-sends')).toBeNull();
    expect(asked).toEqual([]);
  });
});

// T-2057: the held send and its cancel need no read of the account at the bank.
describe('PerDiemView sends while the report cannot be read (T-2057, TST-WAL-008)', () => {
  const held = [usdSend('h', 'held', { recipientName: 'Cal R.', holdReleasesAt: '2026-12-10T09:00:00Z' })];

  for (const locale of ['en', 'he'] as const) {
    const c = COPY[locale];

    it(`${locale}: an unavailable report keeps its line and retry, and the held send is shown and cancelled`, async () => {
      const { asked } = mountSends(locale, { sends: held, reportErr: problem('PROVIDER_UNAVAILABLE', 503) });
      await settle();
      expect(screen.getByTestId('per-diem-unavailable').textContent).toContain(c['perDiem.unavailable']);
      expect(screen.getByTestId('per-diem-retry')).toBeTruthy();
      expect(screen.getByTestId('per-diem-send-0').textContent).toContain('Cal R.');
      expect(screen.queryByTestId('per-diem-send')).toBeNull();
      expect(screen.queryByTestId('per-diem-balance')).toBeNull();
      fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
      await settle();
      expect(asked).toContain('cancel:h');
      expect(screen.getByTestId('per-diem-sends-notice').textContent).toContain(c['pay.perDiem.cancelled']);
      expect(screen.queryByText('Cal R.')).toBeNull();
    });
  }

  it('any other failure of the report keeps the held send and its cancel too', async () => {
    mountSends('en', { sends: held, reportErr: problem('INTERNAL', 500) });
    await settle();
    expect(screen.getByTestId('per-diem-unavailable').textContent).toContain(COPY.en['common.error.generic']);
    expect(screen.getByTestId('per-diem-send-cancel-h')).toBeTruthy();
  });

  it('a report that has not answered does not hide the held send', async () => {
    mountSends('en', { sends: held, reportErr: 'hang' });
    await settle();
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(screen.getByTestId('per-diem-send-cancel-h')).toBeTruthy();
  });

  it('a failed list keeps its own line and retry there', async () => {
    const { heal } = mountSends('en', { sends: 'fail', reportErr: problem('PROVIDER_UNAVAILABLE', 503) });
    await settle();
    expect(screen.getByTestId('per-diem-sends-failed')).toBeTruthy();
    heal();
    fireEvent.click(screen.getByTestId('per-diem-sends-retry'));
    await settle();
    expect(screen.queryByTestId('per-diem-sends')).toBeNull();
    expect(screen.getByTestId('per-diem-unavailable')).toBeTruthy();
  });

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a list of accounts that cannot be read keeps the held send and its cancel (T-2065)`, async () => {
      const { asked } = mountSends(locale, { sends: held, accountsFail: true });
      await settle();
      expect(screen.getByTestId('per-diem-unavailable').textContent).toContain(COPY[locale]['perDiem.unavailable']);
      fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
      await settle();
      expect(asked.filter((a) => a === 'cancel:h')).toHaveLength(1);
      expect(screen.getByTestId('per-diem-sends-notice').textContent).toContain(COPY[locale]['pay.perDiem.cancelled']);
    });
  }

  it('after a cancel, a retry and a failed list of accounts, the next cancel press is not dead (T-2065)', async () => {
    const { asked, answer, failList } = mountSends('en', { sends: [...held, usdSend('h2', 'held')], reportErr: problem('PROVIDER_UNAVAILABLE', 503), holdCancel: true });
    await settle();
    fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
    failList();
    fireEvent.click(screen.getByTestId('per-diem-retry'));
    await settle();
    await act(async () => answer());
    fireEvent.click(screen.getByTestId('per-diem-send-cancel-h2'));
    await act(async () => answer());
    expect(asked.filter((a) => a.startsWith('cancel:'))).toEqual(['cancel:h', 'cancel:h2']);
  });

  it('a funder sees no section and asks for no list', async () => {
    const { asked } = mountSends('en', { funder: true, sends: held, reportErr: problem('PROVIDER_UNAVAILABLE', 503) });
    await settle();
    expect(screen.getByTestId('per-diem-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('per-diem-sends')).toBeNull();
    expect(asked).toEqual([]);
  });

  const backOff = () => screen.getByTestId('screen-back').getAttribute('aria-disabled') === 'true';

  it('back waits for a cancel that is out on the unavailable screen', async () => {
    const { answer } = mountSends('en', { sends: held, reportErr: problem('PROVIDER_UNAVAILABLE', 503), holdCancel: true });
    await settle();
    expect(backOff()).toBe(false);
    fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
    expect(backOff()).toBe(true);
    await act(async () => answer());
    expect(backOff()).toBe(false);
  });

  it('back waits for it while the screen reads again', async () => {
    const { hangList } = mountSends('en', { sends: held, reportErr: problem('PROVIDER_UNAVAILABLE', 503), holdCancel: true });
    await settle();
    fireEvent.click(screen.getByTestId('per-diem-send-cancel-h'));
    hangList();
    fireEvent.click(screen.getByTestId('per-diem-retry'));
    expect(screen.getByTestId('skeleton')).toBeTruthy();
    expect(backOff()).toBe(true);
  });
});

describe.each(['en', 'he'] as const)('T-2123 an unfreeze refused in the recovery hold, %s', (locale) => {
  const UNTIL = '2026-12-10T09:00:00Z';

  it('is read out with its end, and the button can be pressed again', async () => {
    const perDiem = {
      list: async () => ({ items: [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: true }] }),
      card: async () => ({ status: 'frozen' }),
      report: async () => report('USD'),
      funder: async () => ({ candidates: [] }),
      sends: async () => ({ items: [] }),
      setCardStatus: async () => {
        throw new ApiError(403, { type: 'about:blank', title: 'RECOVERY_HOLD', status: 403, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
      },
    };
    const api = { perDiem, feeAuthorization: { get: async () => ({ enabled: false }) }, club: { getCapabilities: async () => ({ features: {} }) } } as unknown as Api;
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/per-diem?enrolment=e1')}>
          <NowProvider value={() => NOW}>
            <ApiProvider value={api}>
              <ParamsProvider value={{ enrolment: 'e1' }}>
                <PerDiemScreen />
              </ParamsProvider>
            </ApiProvider>
          </NowProvider>
        </RouterProvider>
      </LocaleProvider>,
    );
    await settle();
    fireEvent.click(screen.getByTestId('per-diem-unfreeze'));
    await settle();
    const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(screen.getByRole('alert').textContent).toContain(t('common.recoveryHold', locale, { until }));
    expect(screen.getByTestId('per-diem-unfreeze').getAttribute('aria-busy')).not.toBe('true');
    expect(screen.getByTestId('per-diem-unfreeze').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('per-diem-frozen')).toBeTruthy();
  });

  it('is said with its end also on a month that could not be read', async () => {
    let refuse = () => {};
    let reads = 0;
    const perDiem = {
      list: async () => ({ items: [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: true }] }),
      card: async () => ({ status: 'frozen' as const }),
      report: async () => {
        if (reads++) throw new Error('INTERNAL');
        return report('USD');
      },
      funder: async () => ({ candidates: [] }),
      setCardStatus: () =>
        new Promise<never>((_ok, fail) => {
          refuse = () => fail(new ApiError(403, { type: 'about:blank', title: 'RECOVERY_HOLD', status: 403, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem));
        }),
    } as unknown as PerDiemApi;
    const model = createPerDiemModel({ perDiem, router: memoryRouter('/per-diem'), now: () => NOW, newKey: () => 'key-0123456789', enrolmentId: 'e1', locale });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={memoryRouter('/per-diem')}>
          <PerDiemView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await settle();
    fireEvent.click(screen.getByTestId('per-diem-unfreeze'));
    fireEvent.click(screen.getByTestId('per-diem-prev'));
    await settle();
    await act(async () => refuse());
    const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(screen.getByTestId('per-diem-unavailable').textContent).toContain(t('common.recoveryHold', locale, { until }));
  });
});
