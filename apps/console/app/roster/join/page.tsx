// Add one beneficiary by name and copy their link (T-2081, REQ-INS-031), for finance and admins while phase1.joinPage is on. Below the form,
// the join requests that are open or wait for a decision (T-2082), and the invited ones whose place nobody has taken yet (T-2301).
import { redirect } from 'next/navigation';
import { institutionApi, memberApi } from '../../../src/api.ts';
import { getConfig } from '../../../src/config.ts';
import { t } from '../../../src/i18n.ts';
import { offered, rowsOf, type JoinRequest, type Row } from '../../../src/join.ts';
import { FLAG as PER_DIEM } from '../../../src/per-diem.ts';
import { requestContext } from '../../../src/request.ts';
import { AddBeneficiary } from './AddBeneficiary.tsx';
import { Requests } from './Requests.tsx';

export default async function JoinPage() {
  const { landing, access, locale } = await requestContext();
  let features: Readonly<Record<string, boolean>> = {};
  const capabilities = async (signal: AbortSignal) => {
    const c = await memberApi(getConfig().CONSOLE_API_URL, access ?? '').capabilities(signal);
    features = c.features;
    return c;
  };
  if (landing.kind !== 'dashboard' || !access || !(await offered(landing.role, capabilities))) redirect('/roster');
  let rows: Row[] | undefined;
  try {
    const api = institutionApi(getConfig().CONSOLE_API_URL, access);
    // In this order, so that a request that moves between two reads is in one of them. The API keeps at most a page of the first two together.
    const open = await api.joinRequests(landing.institution.id, { status: 'open' });
    const submitted = await api.joinRequests(landing.institution.id, { status: 'submitted' });
    const invited: JoinRequest[] = [];
    let cursor: string | undefined;
    do {
      const page = await api.joinRequests(landing.institution.id, { status: 'invited', place: 'free', ...(cursor ? { cursor } : {}) });
      invited.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    rows = rowsOf(open.items, submitted.items, locale, invited);
  } catch {
    // The form still works without the list, which says that it cannot be read.
  }
  return (
    <>
      <h1>{t('join.title', locale)}</h1>
      <p className="muted">{t('join.intro', locale)}</p>
      <AddBeneficiary locale={locale} />
      <Requests rows={rows} locale={locale} perDiem={features[PER_DIEM] === true} />
    </>
  );
}
