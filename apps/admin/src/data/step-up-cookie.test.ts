// T-1495 with T-1510: the console reads the step-up cookie under the name the sign-in actions write it with (`__Host-` outside a local console).
import { describe, expect, it, vi } from 'vitest';
import { STEP_UP_COOKIE_BASE } from '../auth/sign-in.ts';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));

describe('the step-up cookie name the data layer reads', () => {
  it('is the bare name in a local console and __Host- prefixed everywhere else', async () => {
    const { stepUpCookieName } = await import('./index.ts');
    expect(stepUpCookieName('local')).toBe(STEP_UP_COOKIE_BASE);
    for (const env of ['preview', 'staging', 'production']) expect(stepUpCookieName(env)).toBe(`__Host-${STEP_UP_COOKIE_BASE}`);
  });
});
