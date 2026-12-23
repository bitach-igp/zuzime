// T-1975: the held link, transition by transition. Each row is a story told as what the root layout sees, and what is
// held at the end of it (undefined: nothing, so sign-in ends at Home).
import { describe, expect, it } from 'vitest';
import { declineLink, NO_LINK, seeLink, type HeldLink } from './held-link.ts';

const L = '/(auth)/invite?token=one';
const M = '/(auth)/link?token=two';
const CONNECT = '/connect/req-1';

/** `''` is a signed-in member whose token names nobody. */
type Step = [screen: string | undefined, who: string | undefined, extra?: 'expired' | 'waiting' | 'notNow'];

const run = (steps: readonly Step[]): HeldLink =>
  steps.reduce<HeldLink>((state, [screen, who, extra]) => {
    if (extra === 'notNow') return declineLink(state, screen);
    return seeLink(state, { screen, signedIn: who !== undefined, member: who || undefined, expired: extra === 'expired', waiting: extra === 'waiting' });
  }, NO_LINK);

const out = undefined;

describe('the held link (T-1975)', () => {
  it.each<[string, readonly Step[], string | undefined]>([
    ['opened signed out, held through sign-in', [[L, out], [out, out], [out, 'a', 'waiting']], L],
    ['reached signed in with nothing owed, opened', [[L, out], [out, 'a', 'waiting'], [L, 'a']], out],
    ['reached while a step is owed, still held', [[L, out], [L, 'a', 'waiting'], [out, 'a']], L],
    ['two links signed out: the later one', [[L, out], [M, out]], M],
    ['two links signed out, back to the first', [[L, out], [M, out], [L, out]], L],
    ['another link reached while a step is owed takes its place', [[L, out], [out, 'a', 'waiting'], [M, 'a', 'waiting'], [out, 'a']], M],
    ['another link reached and opened leaves no older one', [[L, out], [out, 'a', 'waiting'], [M, 'a'], [out, 'a']], out],
    ['declined', [[L, out], [L, out, 'notNow'], [L, out], [out, out]], out],
    ['declined, then opened again', [[L, out], [L, out, 'notNow'], [out, out], [L, out]], L],
    ['declined while a step is owed, and drawn again', [[L, 'a', 'waiting'], [L, 'a', 'notNow'], [L, 'a', 'waiting'], [out, 'a']], out],
    ['declined while a step is owed, then opened again', [[L, 'a', 'waiting'], [L, 'a', 'notNow'], [out, 'a', 'waiting'], [L, 'a', 'waiting'], [out, 'a']], L],
    ['signed out on the link screen, for nobody', [[L, 'a'], [L, out], [L, out]], out],
    ['signed out with one still held, for nobody', [[L, 'a', 'waiting'], [out, out]], out],
    ['expired on the link screen, for the same member', [[L, 'a'], [L, out, 'expired'], [L, out], [out, out], [out, 'a']], L],
    ['expired on the link screen, not for another', [[L, 'a'], [L, out, 'expired'], [out, out], [out, 'b']], out],
    ['expired with one not yet opened, for the same member', [[L, 'a', 'waiting'], [out, out, 'expired'], [out, 'a']], L],
    ['expired with one not yet opened, not for another', [[L, 'a', 'waiting'], [out, out, 'expired'], [out, 'b']], out],
    ['expired on a second link: that one, bound', [[L, out], [out, 'a', 'waiting'], [M, 'a'], [M, out, 'expired'], [out, 'b']], out],
    ['expired on a second link: that one, for its member', [[L, out], [out, 'a', 'waiting'], [M, 'a'], [M, out, 'expired'], [out, 'a']], M],
    ['expired, another link opened and back: still bound', [[L, 'a'], [L, out, 'expired'], [M, out], [L, out], [out, 'b']], out],
    ['expired, another link opened: that one is anybody’s', [[L, 'a'], [L, out, 'expired'], [M, out], [out, 'b']], M],
    ['expired, then declined: nothing', [[L, 'a'], [L, out, 'expired'], [L, out, 'notNow'], [out, out], [out, 'a']], out],
    ['expired by someone the token does not name', [[L, ''], [L, out, 'expired'], [out, 'b']], out],
    ['an assistant’s request is held through sign-in', [[CONNECT, out], [out, out], [out, 'a', 'waiting']], CONNECT],
    ['an assistant’s request still on screen at sign-out is held again', [[CONNECT, 'a'], [CONNECT, out]], CONNECT],
  ])('%s', (_name, steps, held) => {
    expect(run(steps).held).toBe(held);
  });

  it('the same look twice answers the same', () => {
    const expired = run([[L, 'a'], [L, out, 'expired']]);
    expect(seeLink(expired, { screen: L, signedIn: false, expired: true, waiting: false })).toEqual(expired);
  });
});
