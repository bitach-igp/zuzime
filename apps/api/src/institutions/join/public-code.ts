// The join link opens and a phone is confirmed by a one-time code; public (T-2076, REQ-INS-031). `public.ts` stands in front of each.
// - No step looks an account up, so no answer says whether a number has one.
// - `OtpService.verify` makes a session that opens a sign-up or a recovery. It is spent here at once and never reaches the page, which
//   gets a page session of its own that only `submitJoin` takes.
import { randomBytes } from 'node:crypto';
import { DomainError } from '@zuz/domain';
import { created, ok, type Handler } from '../../http.ts';
import type { JoinDeps } from './deps.ts';
import { deadLink, publicJoin } from './public.ts';

/** Codes one address may ask for in a minute, over all links. */
const STARTS = { bucket: 'org.join_request.code_start', perMinute: 10 };
const E164 = /^\+[1-9]\d{6,14}$/;
const invalid = (field: string, detail: string): DomainError => new DomainError('VALIDATION_FAILED', detail, { field });

export function publicCodeJoinHandlers(d: JoinDeps): Record<string, Handler> {
  return {
    openJoinLink: publicJoin(d, async ({ request }) => {
      const r = await d.db.query<{ name: string }>('select name from org.institution where id = $1', [request.institutionId]);
      return ok({ institutionName: r.rows[0]!.name, expiresAt: request.linkExpiresAt.toISOString() });
    }),

    startJoinCode: publicJoin(d, async ({ token, store, body, now }) => {
      const { phone, locale = 'en' } = body;
      if (typeof phone !== 'string' || !E164.test(phone)) throw invalid('phone', 'Phone must be E.164');
      if (locale !== 'en' && locale !== 'he') throw invalid('locale', 'locale must be en or he');
      // Taken before the code is asked for, so starts at once cannot all pass; one that is then refused or not sent stays counted.
      if (!(await store.takeCodeStart(d.db, token, now))) {
        if (!(await store.live(d.db, token, now))) throw deadLink();
        throw new DomainError('RATE_LIMITED', 'Too many codes requested for this link; ask for a new link');
      }
      return created(await d.otp.start({ phone, locale }));
    }, STARTS),

    verifyJoinCode: publicJoin(d, async ({ token, store, body, now }) => {
      const { otpId, code } = body;
      if (typeof otpId !== 'string') throw invalid('otpId', 'otpId is required');
      if (typeof code !== 'string') throw invalid('code', 'Code is six digits');
      const checked = await d.otp.verify({ otpId, code, purpose: 'register' });
      if (!checked.verified || checked.otpSessionToken === undefined) return ok({ verified: false, attemptsLeft: checked.attemptsLeft });
      const { phone } = await d.otp.consumeSession(checked.otpSessionToken, 'register');
      const session = randomBytes(32).toString('base64url');
      if (!(await store.confirmPhone(d.db, token, { phone, session }, now))) throw deadLink();
      return ok({ verified: true, attemptsLeft: checked.attemptsLeft, session });
    }),
  };
}
