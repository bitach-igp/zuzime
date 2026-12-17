// T-1664: the member app's first-run screens, passed the way a member does. Every recording opens a fresh browser
// context, so every persona's first sign-in there is a first-time member on that device: Home renders its purses,
// then the app moves to "What do you want to do today?" (T-1113). This module has no runtime import from Playwright.

/** The test ids this module looks for; first-run.test.ts checks each still exists in apps/mobile. */
export const FIRST_RUN_IDS = {
  home: 'home-purse-USD',
  intent: 'screen-intent',
  skip: 'intent-skip',
  profile: 'screen-profile-onboarding',
} as const;

/** The part of a Playwright `FrameLocator` this module uses. */
export interface FirstRunFrame {
  getByTestId(id: string): { isVisible(): Promise<boolean>; click(): Promise<void> };
}

export interface FirstRunOptions {
  /** How long to wait for Home, 60 s by default. */
  timeoutMs?: number;
  /** How long Home must stay visible, with no intent screen, before it counts, 1.5 s by default. */
  settleMs?: number;
  log?: (line: string) => void;
}

const POLL_MS = 250;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits for Home after sign-in, skipping the intent screen when it shows. Returns the steps taken (`[]` or
 * `['intent skipped']`). Throws at once on the recipient-profile step (the recordings do not answer it), and at
 * the deadline naming the last of the three screens seen.
 */
export async function passFirstRun(member: FirstRunFrame, opts: FirstRunOptions = {}): Promise<string[]> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const settleMs = opts.settleMs ?? 1500;
  const deadline = Date.now() + timeoutMs;
  const steps: string[] = [];
  let lastSeen = 'none';
  let homeSince: number | null = null;
  for (;;) {
    const home = await member.getByTestId(FIRST_RUN_IDS.home).isVisible();
    const intent = await member.getByTestId(FIRST_RUN_IDS.intent).isVisible();
    const profile = await member.getByTestId(FIRST_RUN_IDS.profile).isVisible();
    if (profile) {
      throw new Error(`The member app asks for the recipient profile (${FIRST_RUN_IDS.profile}); the recordings do not answer it; the demo seed states every persona's profile (T-1666), so this persona was made some other way`);
    }
    if (intent) {
      lastSeen = FIRST_RUN_IDS.intent;
      await member.getByTestId(FIRST_RUN_IDS.skip).click();
      steps.push('intent skipped');
      opts.log?.('first-run: intent skipped');
      homeSince = null;
    } else if (home) {
      lastSeen = FIRST_RUN_IDS.home;
      homeSince ??= Date.now();
      if (Date.now() - homeSince >= settleMs) return steps;
    } else {
      homeSince = null;
    }
    if (Date.now() >= deadline) throw new Error(`Home did not show after sign-in; last seen: ${lastSeen}`);
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
}
