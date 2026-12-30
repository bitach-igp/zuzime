// The person submits their details once; public (T-2077, REQ-INS-031). `public.ts` stands in front, so the link is live here.
// - The page session comes before any field, and only an under-age answer ends it.
// - The age is `MIN_HOLDER_AGE` (T-2291). A submission opens no account: that open has its own rule, a guardian's consent included (T-2290).
// - No account, member profile or bank is asked or written, so the answer never says whether the number has an account.
// - An error names a field and never a value; nothing here logs.
import { DomainError } from '@zuz/domain';
import { ok, type Handler } from '../../http.ts';
import { RECIPIENT_CATEGORIES } from '../../identity/recipient-profile.ts';
import { parseFundingDetails } from '../../me/funding-details.ts';
import { isAtLeast, MIN_HOLDER_AGE } from '../../wallet/per-diem-eligibility.ts';
import type { JoinDeps } from './deps.ts';
import { deadLink, publicJoin } from './public.ts';
import type { JoinDetails } from './store.ts';

const FIELDS = new Set(['token', 'session', 'firstName', 'lastName', 'email', 'dateOfBirth', 'category', 'noticeVersion']);
/** The versions of the notice the page shows before the submit button. All are taken at any time, as a page may be older than the last site deploy. */
const NOTICE_VERSIONS = ['partner-email-v1', 'account-funding-v1'];
const invalid = (field: string, detail: string): DomainError => new DomainError('VALIDATION_FAILED', detail, { field });
const noSession = (): DomainError => new DomainError('UNAUTHENTICATED', 'Confirm the phone again');

function parseDetails(body: Record<string, unknown>, now: Date): JoinDetails {
  for (const k of Object.keys(body)) if (!FIELDS.has(k)) throw invalid(k.slice(0, 40), 'unknown field');
  const p = parseFundingDetails(body, now);
  if (p.inviteEmail !== undefined || p.dateOfBirth === undefined) throw invalid('dateOfBirth', 'dateOfBirth is required');
  const { category, noticeVersion } = body;
  if (typeof category !== 'string' || !(RECIPIENT_CATEGORIES as readonly string[]).includes(category)) throw invalid('category', `category must be one of ${RECIPIENT_CATEGORIES.join(', ')}`);
  if (typeof noticeVersion !== 'string' || !NOTICE_VERSIONS.includes(noticeVersion)) throw invalid('noticeVersion', `noticeVersion must be one of ${NOTICE_VERSIONS.join(', ')}`);
  return { firstName: p.firstName, lastName: p.lastName, email: p.email, dateOfBirth: p.dateOfBirth, category, noticeVersion };
}

export function publicSubmitJoinHandlers(d: JoinDeps): Record<string, Handler> {
  return {
    submitJoin: publicJoin(d, async ({ token, store, body, now }) => {
      const { session } = body;
      if (typeof session !== 'string') throw noSession();
      /** Throws where the link has died, or lives without this session. */
      const requireSession = async (): Promise<void> => {
        const live = await store.live(d.db, token, now, session);
        if (!live) throw deadLink();
        if (!live.sessionLive) throw noSession();
      };
      await requireSession();
      const details = parseDetails(body, now);
      if (!isAtLeast(details.dateOfBirth, MIN_HOLDER_AGE, now)) {
        await store.endSession(d.db, token, session, now);
        throw new DomainError('VALIDATION_FAILED', `You must be ${MIN_HOLDER_AGE} or older to join`, { field: 'dateOfBirth', reason: 'under_minimum_age' });
      }
      if (!(await store.submit(d.db, token, session, details, now))) {
        await requireSession();
        throw deadLink();
      }
      return ok({ status: 'received' });
    }),
  };
}
