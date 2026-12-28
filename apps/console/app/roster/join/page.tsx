// Add one beneficiary by name and copy their link (T-2081, REQ-INS-031), for finance and admins while phase1.joinPage is on.
import { redirect } from 'next/navigation';
import { memberApi } from '../../../src/api.ts';
import { getConfig } from '../../../src/config.ts';
import { t } from '../../../src/i18n.ts';
import { offered } from '../../../src/join.ts';
import { requestContext } from '../../../src/request.ts';
import { AddBeneficiary } from './AddBeneficiary.tsx';

export default async function JoinPage() {
  const { landing, access, locale } = await requestContext();
  if (landing.kind !== 'dashboard' || !access || !(await offered(landing.role, (signal) => memberApi(getConfig().CONSOLE_API_URL, access).capabilities(signal)))) redirect('/roster');
  return (
    <>
      <h1>{t('join.title', locale)}</h1>
      <p className="muted">{t('join.intro', locale)}</p>
      <AddBeneficiary locale={locale} />
    </>
  );
}
