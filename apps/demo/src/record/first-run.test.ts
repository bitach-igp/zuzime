// T-1664: the recordings get past the member app's first-run screens. The frame is scripted: each poll reads the
// next state (which of the three ids are visible), and the last state repeats.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIRST_RUN_IDS, passFirstRun, type FirstRunFrame } from './first-run.ts';

type State = { home?: boolean; intent?: boolean; profile?: boolean };

/** A frame that reads the scripted states in order (one per poll round), moves on after `intent-skip` is clicked, and records the clicks. */
function scripted(states: State[], afterSkip?: State) {
  let round = 0;
  let skipped = false;
  const clicks: string[] = [];
  const current = (): State => (skipped && afterSkip ? afterSkip : (states[Math.min(round, states.length - 1)] ?? {}));
  const frame: FirstRunFrame = {
    getByTestId(id: string) {
      return {
        async isVisible() {
          const s = current();
          const on = id === FIRST_RUN_IDS.home ? s.home : id === FIRST_RUN_IDS.intent ? s.intent : id === FIRST_RUN_IDS.profile ? s.profile : false;
          // the three reads of one round happen in the order home, intent, profile; the round moves on after the last
          if (id === FIRST_RUN_IDS.profile) round++;
          return Boolean(on);
        },
        async click() {
          clicks.push(id);
          if (id === FIRST_RUN_IDS.skip) skipped = true;
        },
      };
    },
  };
  return { frame, clicks };
}

const fast = { timeoutMs: 600, settleMs: 40 };

describe('passFirstRun (T-1664)', () => {
  it('Home at once and steady: nothing to do, no click', async () => {
    const { frame, clicks } = scripted([{ home: true }]);
    expect(await passFirstRun(frame, fast)).toEqual([]);
    expect(clicks).toEqual([]);
  });

  it('Home for one poll, then the intent screen, then Home after the skip: one click, and the first sighting of Home was not taken as done', async () => {
    const { frame, clicks } = scripted([{ home: true }, { intent: true }], { home: true });
    expect(await passFirstRun(frame, { timeoutMs: 3000, settleMs: 400 })).toEqual(['intent skipped']);
    expect(clicks).toEqual([FIRST_RUN_IDS.skip]);
  });

  it('the intent screen first, then Home', async () => {
    const { frame, clicks } = scripted([{ intent: true }], { home: true });
    expect(await passFirstRun(frame, fast)).toEqual(['intent skipped']);
    expect(clicks).toEqual(['intent-skip']);
  });

  it('the profile step: throws naming the screen, no click', async () => {
    const { frame, clicks } = scripted([{}, { profile: true }]);
    await expect(passFirstRun(frame, fast)).rejects.toThrow(/screen-profile-onboarding/);
    expect(clicks).toEqual([]);
    // T-1666: the message says where the fix lives, so a desktop result names it instead of a guess.
    await expect(passFirstRun(scripted([{ profile: true }]).frame, fast)).rejects.toThrow(/demo seed states every persona's profile/);
  });

  it('nothing ever shows: throws "Home did not show" within the deadline, naming the last screen seen', async () => {
    const none = scripted([{}]);
    const t0 = Date.now();
    await expect(passFirstRun(none.frame, { timeoutMs: 500, settleMs: 40 })).rejects.toThrow(/Home did not show after sign-in; last seen: none/);
    expect(Date.now() - t0).toBeLessThan(2500);
    const seen = scripted([{ home: true }, {}]);
    await expect(passFirstRun(seen.frame, { timeoutMs: 700, settleMs: 5000 })).rejects.toThrow(/Home did not show after sign-in; last seen: home-purse-USD/);
  });

  it('logs each step it takes', async () => {
    const lines: string[] = [];
    const { frame } = scripted([{ intent: true }], { home: true });
    await passFirstRun(frame, { ...fast, log: (l) => lines.push(l) });
    expect(lines.join('\n')).toMatch(/intent skipped/);
  });
});

describe('the ids still exist in the member app (T-1664)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const mobile = (rel: string) => fs.readFileSync(path.resolve(here, '../../../mobile', rel), 'utf8');
  it('home-purse-, screen-intent, intent-skip and screen-profile- occur as testIDs', () => {
    expect(mobile('src/components/BalanceHero.tsx')).toContain('home-purse-');
    expect(mobile('app/intent.tsx')).toContain(`testID="${FIRST_RUN_IDS.intent}"`);
    expect(mobile('app/intent.tsx')).toContain(`testID="${FIRST_RUN_IDS.skip}"`);
    expect(mobile('app/(auth)/profile.tsx')).toContain('screen-profile-${context}');
    expect(FIRST_RUN_IDS.home).toBe('home-purse-USD');
    expect(FIRST_RUN_IDS.profile).toBe('screen-profile-onboarding');
  });
});
