// T-1754 (REQ-AUTH-003): the two refusals of a money action that have a next step. A consent owed holds the consent gate and goes to
// the consent screen with a way back inside the app; a recovery hold reads as copy with its end, in the member's locale. Everything
// else is left to the screen's own words.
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
