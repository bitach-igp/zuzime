// Sign-in (T-0608): staff sign in with the passkey of the member account they already have. A local
// console also lists the seeded demo staff (T-0034), whose passkeys the persona picker holds. With
// `?institution={uuid}` they may also sign in through that institution's IdP (T-1814).
import { isUuidShape } from '@zuz/domain';
import { getConfig } from '../../src/config.ts';
import { t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { SignIn } from './SignIn.tsx';

export default async function SignInPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> } = {}) {
  const local = getConfig().CONSOLE_ENVIRONMENT === 'local';
  const { locale } = await requestContext();
  const institution = (await searchParams)?.['institution'];
  return (
    <>
      <h1>{t('signin.title', locale)}</h1>
      <div className="card">
        <p>{t('signin.intro', locale)}</p>
        <SignIn demo={local} locale={locale} {...(typeof institution === 'string' && isUuidShape(institution) ? { institution } : {})} />
      </div>
    </>
  );
}
