// T-1754 (REQ-AUTH-003): the two refusals of a money action that have a next step. A consent owed holds the consent gate and goes to
// the consent screen with a way back inside the app; a recovery hold reads as copy with its end, in the member's locale. Everything
// else is left to the screen's own words.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { createConsentGate } from './consent.ts';
import { COPY } from './i18n.ts';
import { memoryRouter } from './navigation.ts';
import { createRefusals } from './refusals.ts';

const refusal = (code: ApiProblem['code'], status: number, extra: Record<string, unknown> = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as ApiProblem);
const UNTIL = '2026-12-23T11:30:00Z';

function setup(locale: 'en' | 'he' = 'en') {
  const gate = createConsentGate();
  const router = memoryRouter('/pay/confirm');
  return { gate, router, refusals: createRefusals({ gate, router, locale }) };
}

describe('gated refusals (T-1754, REQ-AUTH-003)', () => {
  it('a consent owed holds the gate and goes to the consent screen once, with the way back', () => {
    const x = setup();
    const back = '/pay/confirm?to=a&amount=50';
    expect(x.refusals.handle(refusal('CONSENT_REQUIRED', 403), back)).toBe('routed');
    expect(x.gate.get()).toEqual({ pending: true, returnTo: back });
    expect(x.router.history).toEqual([`/(auth)/consent?returnTo=${encodeURIComponent(back)}`]);
    // A second answer while the consent is owed moves nobody again.
    expect(x.refusals.handle(refusal('CONSENT_REQUIRED', 403), '/pay/inbox')).toBe('routed');
    expect(x.gate.get()).toEqual({ pending: true, returnTo: back });
    expect(x.router.history).toHaveLength(1);
  });

  it.each(['https://evil.example/x', '//evil.example', '/\\evil.example', 'pay', ''])('an address outside the app (%j) is not a way back', (outside) => {
    const x = setup();
    x.refusals.handle(refusal('CONSENT_REQUIRED', 403), outside);
    expect(x.gate.get()).toEqual({ pending: true, returnTo: '/' });
    expect(x.router.current()).toBe('/(auth)/consent?returnTo=%2F');
  });

  it('with no gate to hold, a consent owed is left to the caller, and a hold still reads', () => {
    const router = memoryRouter('/pay');
    const bare = createRefusals({ gate: undefined, router, locale: 'en' });
    expect(bare.handle(refusal('CONSENT_REQUIRED', 403), '/pay')).toBeUndefined();
    expect(bare.handle(refusal('RECOVERY_HOLD', 403), '/pay')).toEqual({ key: 'common.recoveryHold.noTime' });
    expect(router.history).toEqual(['/pay']);
  });

  it.each(['en', 'he'] as const)('a recovery hold names its end in the member\'s locale (%s), and moves nobody', (locale) => {
    const x = setup(locale);
    const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(x.refusals.handle(refusal('RECOVERY_HOLD', 403, { restrictedUntil: UNTIL }), '/pay')).toEqual({ key: 'common.recoveryHold', vars: { until } });
    expect([x.gate.get().pending, x.router.history]).toEqual([false, ['/pay/confirm']]);
  });

  it.each([{}, { restrictedUntil: 'soon' }, { restrictedUntil: '' }, { restrictedUntil: 1_700_000_000 }])('a hold with no readable end (%j) says so without one', (extra) => {
    expect(setup().refusals.handle(refusal('RECOVERY_HOLD', 403, extra), '/pay')).toEqual({ key: 'common.recoveryHold.noTime' });
  });

  it('every other code, a network failure and anything else are not its business', () => {
    const x = setup();
    const codes = (Object.keys(ERROR_CODES) as ApiProblem['code'][]).filter((c) => c !== 'CONSENT_REQUIRED' && c !== 'RECOVERY_HOLD');
    expect(codes).toContain('STEP_UP_REQUIRED');
    for (const e of [...codes.map((c) => refusal(c, ERROR_CODES[c as keyof typeof ERROR_CODES])), new TypeError('offline'), new Error('boom'), undefined, null, 'CONSENT_REQUIRED']) {
      expect(x.refusals.handle(e, '/pay')).toBeUndefined();
    }
    expect([x.gate.get(), x.router.history]).toEqual([{ pending: false }, ['/pay/confirm']]);
  });

  it('has the hold sentence in English and Hebrew, with the end where there is one', () => {
    for (const locale of ['en', 'he'] as const) {
      expect(COPY[locale]['common.recoveryHold']).toContain('{until}');
      expect(COPY[locale]['common.recoveryHold.noTime']).not.toContain('{');
      expect(COPY[locale]['common.recoveryHold.noTime'].length).toBeGreaterThan(0);
    }
    expect(COPY.he['common.recoveryHold']).not.toBe(COPY.en['common.recoveryHold']);
  });
});

// T-1755: every operation the API gates on consent has, here, the model that gives its refusal a next step (`helper`: this file's
// helper, which the screen passes in; `own`: the model's own sentence), or the call no screen makes.
describe('consent and recovery hold (T-1755, REQ-AUTH-003)', () => {
  /** `passes`: the words by which the screen hands the helper, or what it is made of, to the model. */
  type Handled = { model: string; call: string; screen: string; passes: string; next: 'helper' } | { model: string; call: string; next: 'own' };
  type NoCaller = { noCaller: string; call: string };
  const APP: Record<string, Handled | NoCaller> = {
    createLoad: { model: 'app/fund/add-money.model.ts', call: '.createLoad(', screen: 'app/fund/add-money.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    createTransfer: { model: 'app/pay/pay.model.ts', call: '.send(', screen: 'app/pay/index.tsx', passes: 'router, gate,', next: 'helper' },
    createPerDiemSend: { model: 'app/pay/pay.model.ts', call: 'sends.send(', screen: 'app/pay/index.tsx', passes: 'router, gate,', next: 'helper' },
    setAutoReload: { model: 'app/fund/auto-reload.model.ts', call: '.reload.set(', screen: 'app/fund/auto-reload.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    createRequestLink: { model: 'app/pay/request-link.model.ts', call: '.links.create(', screen: 'app/pay/request-link.tsx', passes: 'router, gate,', next: 'helper' },
    claimRequestLink: { model: 'app/pay/request-link.model.ts', call: '.links.claim(', screen: 'app/pay/request-link.tsx', passes: 'router, gate,', next: 'helper' },
    createRecipientInvite: { model: 'app/pay/pay.model.ts', call: '.inviteRecipient(', screen: 'app/pay/index.tsx', passes: 'router, gate,', next: 'helper' },
    claimRecipientInvite: { noCaller: 'no screen takes an invite to a send', call: 'recipientInvites.claim' },
    convert: { model: 'app/convert/fx.model.ts', call: '.convert(', screen: 'app/convert/index.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    orderPhysicalCard: { model: 'app/card/card.model.ts', call: '.orderPhysical(', screen: 'app/card/index.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    replaceVirtualCard: { model: 'app/card/card.model.ts', call: '.replaceVirtual', next: 'own' },
    createPayout: { model: 'app/payout/payout.model.ts', call: '.payouts.create(', next: 'own' },
    approveIntent: { model: 'app/settings/assistants/proposal.model.ts', call: '.proposals.approve(', screen: 'app/settings/assistants/proposal.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    createMembership: { noCaller: 'the app starts no membership', call: "post('/memberships'," },
    createAddonOrder: { model: 'app/club/esim.model.ts', call: '.createAddonOrder(', screen: 'app/club/esim.tsx', passes: 'refusals: createRefusals({ gate, router, locale })', next: 'helper' },
    payPaymentRequest: { model: 'app/pay/pay.model.ts', call: '.payRequest(', screen: 'app/pay/index.tsx', passes: 'router, gate,', next: 'helper' },
    payFeeItem: { noCaller: 'no screen pays a fee item', call: '/fee-items/{id}/pay' },
  };
  const root = new URL('../', import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
  /** The app's own code, tests left out. */
  const sources = ['app', 'src'].flatMap((dir) => (readdirSync(new URL(`${dir}/`, root), { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f)).map((f) => `${dir}/${f}`));

  it('the table lists exactly the operations the API gates', () => {
    const gate = readFileSync(new URL('../api/src/legal/gate.ts', root), 'utf8');
    const list = /CONSENT_GATED_OPERATIONS[^=]*=\s*\[([^\]]*)\]/.exec(gate)![1]!;
    const operations = [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]!);
    expect(operations).toContain('createLoad');
    expect(Object.keys(APP).sort()).toEqual([...operations].sort());
  });

  it.each(Object.entries(APP))('%s: the app handles its refusal, or does not call it', (_op, row) => {
    if ('noCaller' in row) {
      expect(sources.length).toBeGreaterThan(50);
      expect(sources.filter((f) => read(f).includes(row.call)), row.noCaller).toEqual([]);
      return;
    }
    const model = read(row.model);
    expect(model).toContain(row.call);
    if (row.next === 'own') return expect(model).toContain("'CONSENT_REQUIRED'");
    expect(model).toMatch(/refusals\??\.handle\(/);
    expect(read(row.screen)).toContain(row.passes);
  });

  // A model that hears of its screen being left only from the screen: card, eSIM, convert and add money have their own view tests.
  it.each(['app/settings/assistants/proposal.tsx', 'app/fund/auto-reload.tsx', 'app/connect/[id].tsx'])('%s tells its model when it is left', (screen) => {
    expect(read(screen)).toContain('useEffect(() => model.attach(), [model]);');
  });

  it('connecting an assistant, which the hold covers, is handed the helper by its screen', () => {
    expect(read('app/connect/connect.model.ts')).toMatch(/refusals\??\.handle\(/);
    expect(read('app/connect/[id].tsx')).toContain('refusals: createRefusals({ gate, router, locale })');
  });
});
