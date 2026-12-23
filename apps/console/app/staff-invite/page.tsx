// A staff invite (T-1802, REQ-INS-020): for a signed-in person, with or without an institution. The page is told only whether
// an invite is kept, never its token; once open it asks what the invite is for (T-1896). Opening it accepts nothing.
import { cookies } from 'next/headers';
import { t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { INVITE_COOKIE } from '../../src/session.ts';
import { isInviteToken } from '../../src/staff-invite.ts';
import { Accept } from './Accept.tsx';

export default async function StaffInvitePage() {
  const { landing, locale } = await requestContext();
  const waiting = isInviteToken((await cookies()).get(INVITE_COOKIE)?.value);
  return (
    <>
      <h1>{t('invite.title', locale)}</h1>
      <Accept locale={locale} waiting={waiting} {...(landing.kind === 'dashboard' ? { institution: landing.institution.name } : {})} />
    </>
  );
}
