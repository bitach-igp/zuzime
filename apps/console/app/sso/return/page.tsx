// Where a sign-in through the institution ends (T-1814): the API's callback sends the browser here with the outcome in the fragment,
// which no server sees. The proxy lets it through signed out.
import { t } from '../../../src/i18n.ts';
import { requestContext } from '../../../src/request.ts';
import { Return } from './Return.tsx';

export default async function SsoReturnPage() {
  const { locale } = await requestContext();
  return (
    <>
      <h1>{t('signin.title', locale)}</h1>
      <div className="card">
        <Return locale={locale} />
      </div>
    </>
  );
}
