// T-1666: the send wizard's "Who is this for?" screen (T-1185, T-1186), answered the way a sender does, with the screen's own
// controls. With `phase1.sendWizard` and `phase1.recipientContext` on (as in the demo) the member app opens it after the
// recipient step, and "Next" waits for all five answers. The answers are the sender's statement about the recipient; the demo's
// are fictional and the organization is the one the demo API offers (`DEMO_SEND_ORGANIZATION`). No runtime import from Playwright.
import { DEMO_SEND_ORGANIZATION } from '../personas.ts';

/** The test ids `flows.ts` uses on that screen; who.test.ts checks each still exists in apps/mobile. */
export const WHO_IDS = {
  screen: 'screen-pay-who',
  name: 'who-name',
  category: (c: string) => `who-category-${c}`,
  connection: 'who-connection',
  basis: (b: string) => `who-basis-${b}`,
  organization: (id: string) => `who-org-${id}`,
  next: 'who-next',
} as const;

export interface WhoAnswers {
  /** The recipient's name as the sender knows it. */
  name: string;
  /** One of `CONTEXT_CATEGORIES` (apps/mobile/app/pay/pay.model.ts). */
  category: string;
  /** One line, the sender's own words. */
  connection: string;
  /** One of `QUALIFICATION_BASES`. */
  basis: string;
  organizationId: string;
}

/** What a recording says unless it names someone: fictional, plain text, one line. */
export const DEFAULT_WHO: Omit<WhoAnswers, 'name'> = {
  category: 'other',
  connection: 'A friend studying in Israel this year (demo)',
  basis: 'other',
  organizationId: DEMO_SEND_ORGANIZATION.id,
};
