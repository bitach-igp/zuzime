// Sign-in (T-0608): staff sign in with the passkey of the member account they already have. A local
// console also lists the seeded demo staff (T-0034), whose passkeys the persona picker holds.
import { getConfig } from '../../src/config.ts';
import { t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { SignIn } from './SignIn.tsx';

export default async function SignInPage() {
  const local = getConfig().CONSOLE_ENVIRONMENT === 'local';
  const { locale } = await requestContext();
  return (
    <>
      <h1>{t('signin.title', locale)}</h1>
      <div className="card">
        <p>{t('signin.intro', locale)}</p>
        <SignIn demo={local} locale={locale} />
      </div>
    </>
  );
}
