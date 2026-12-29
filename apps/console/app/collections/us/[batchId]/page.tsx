// "Collect in the US" for one fee batch (T-1813, REQ-INS-023): the batch's USD fees still due, each with a contact for its funder. Finance
// staff and admins, while institutions.usBanking is on. No contact is read here: the form starts empty. The rows come from the list of owed fees:
// when that holds fewer than are owed, the page says so, and a batch with none listed is not said to have none due (T-2224).
import { redirect } from 'next/navigation';
import { institutionApi, memberApi } from '../../../../src/api.ts';
import { monthOf, partialOwed, totalsMatch } from '../../../../src/collections.ts';
import { getConfig } from '../../../../src/config.ts';
import { t } from '../../../../src/i18n.ts';
import { requestContext } from '../../../../src/request.ts';
import { batchRows, mayCollect, offered } from '../../../../src/us-collect.ts';
import { Collect } from './Collect.tsx';

export default async function UsCollectPage({ params }: { params: Promise<{ batchId: string }> }) {
  const { landing, access, locale } = await requestContext();
  if (landing.kind !== 'dashboard' || !access) redirect('/');
  if (!mayCollect(landing.role)) redirect('/collections');
  const { batchId } = await params;
  const base = getConfig().CONSOLE_API_URL;
  const header = (
    <>
      <p><a href="/collections">{t('usCollect.back', locale)}</a></p>
      <h1>{t('usCollect.title', locale)}</h1>
    </>
  );
  if (!(await offered(landing.role, (signal) => memberApi(base, access).capabilities(signal)))) {
    return <>{header}<div className="card" role="status" data-testid="us-off">{t('usCollect.off', locale)}</div></>;
  }
  const c = await institutionApi(base, access).collections(landing.institution.id, monthOf(new Date()));
  if (!totalsMatch(c)) return <>{header}<div className="card error" role="alert">{t('collections.mismatch', locale)}</div></>;
  const partial = partialOwed(c);
  const rows = batchRows(c.owed, batchId);
  return (
    <>
      {header}
      {partial ? <p className="card" role="status" data-testid="collections-partial">{t('collections.partial', locale, partial)}</p> : null}
      {rows.length > 0 ? <Collect key={batchId} locale={locale} batchId={batchId} rows={rows} /> : partial ? null : <p className="muted">{t('usCollect.none', locale)}</p>}
    </>
  );
}
