// The US bank account screen (T-0651, REQ-INS-022, REQ-INS-024): the application's state, the account once approved and funding the
// master account from it. Finance staff and admins only; a switched-off flag (the API's 404) sends the person home. Each state names its next
// step, and funding is read and shown only while institutions.deposits is on (T-2308).
import { redirect } from 'next/navigation';
import { codeOf, institutionApi, memberApi } from '../../src/api.ts';
import { fmt } from '../../src/allowances.ts';
import { getConfig } from '../../src/config.ts';
import { t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { bankingState, canFund, canStart, errorKey, fundingOffered, nextStep, partyIdOf, showsUsBanking } from '../../src/us-banking.ts';
import { Funding, Start } from './UsBanking.tsx';

export default async function UsBankingPage() {
  const { landing, access, locale } = await requestContext();
  if (landing.kind !== 'dashboard' || !access || !showsUsBanking(landing)) redirect('/');
  const config = getConfig();
  const api = institutionApi(config.CONSOLE_API_URL, access);
  let banking;
  try {
    banking = await api.usBanking(landing.institution.id);
  } catch (e) {
    const code = codeOf(e);
    if (code === 'FEATURE_OFF' || code === 'NOT_FOUND' || code === 'FORBIDDEN') redirect('/');
    throw e;
  }
  const deposits = await fundingOffered(memberApi(config.CONSOLE_API_URL, access).capabilities);
  const showFunding = deposits && canFund(banking);
  let funding: Awaited<ReturnType<typeof api.usFunding>> = { items: [] };
  if (showFunding) {
    try {
      funding = await api.usFunding(landing.institution.id);
    } catch (e) {
      const code = codeOf(e);
      if (code !== 'FEATURE_OFF' && code !== 'NOT_FOUND' && code !== 'FORBIDDEN') throw e;
      return <div className="card" role="status" data-testid="usbank-unavailable">{t(errorKey(code), locale)}</div>;
    }
  }
  return (
    <>
      <h1>{t('usbank.title', locale)}</h1>
      <p className="muted">{t(deposits ? 'usbank.intro' : 'usbank.intro.beneficiaries', locale)}</p>
      <div className="card" data-testid="usbank-state" data-status={banking.status}>
        <strong>{t(bankingState(banking), locale)}</strong>
        {banking.status === 'not_linked' ? <p className="muted">{t(deposits ? 'usbank.state.not_linked.explain' : 'usbank.state.not_linked.explain.beneficiaries', locale)}</p> : null}
        {banking.status === 'approved' && banking.last4 ? <p data-testid="usbank-last4">{t('usbank.account.last4', locale, { last4: banking.last4 })}</p> : null}
        {banking.status === 'approved' && banking.balance ? <p data-testid="usbank-balance">{t('usbank.account.balance', locale, { amount: fmt(banking.balance, locale) })}</p> : null}
        {banking.status === 'approved' ? <p className="muted">{t('usbank.account.transactions', locale)}</p> : null}
        <p data-testid="usbank-next">{t(nextStep(landing, banking, deposits), locale)}</p>
      </div>
      {canStart(landing, banking) ? <Start locale={locale} resume={banking.status !== 'not_linked'} platformHolder={config.US_BANKING_PLATFORM_HOLDER} /> : null}
      {showFunding ? <Funding locale={locale} role={landing.role} me={partyIdOf(access)} items={funding.items} /> : null}
    </>
  );
}
