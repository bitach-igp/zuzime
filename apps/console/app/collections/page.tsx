// I08 Collections (T-0611, REQ-INS-006): a month's paid fees with receipts, who still owes, per student,
// and the month's export. Fees only: no spend detail for any student (REQ-INS-005; see src/collections.ts).
// Finance gets Bill members (T-0629); finance and admins get Collect in the US for a USD batch (T-1813). A list that holds fewer owed fees than
// are owed says so (T-2224).
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { institutionApi, memberApi } from '../../src/api.ts';
import { fmt } from '../../src/allowances.ts';
import { byStudent, monthOf, partialOwed, shiftMonth, totalsMatch } from '../../src/collections.ts';
import { getConfig } from '../../src/config.ts';
import { t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { offered, usBatches } from '../../src/us-collect.ts';
import { ExportButtons } from './Export.tsx';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export default async function CollectionsPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const { landing, access, locale } = await requestContext();
  if (landing.kind !== 'dashboard' || !access) redirect('/');
  const asked = (await searchParams).month;
  const month = asked && MONTH.test(asked) ? asked : monthOf(new Date());
  const c = await institutionApi(getConfig().CONSOLE_API_URL, access).collections(landing.institution.id, month);
  const header = (
    <>
      <h1>{t('collections.title', locale)}</h1>
      {landing.role === 'finance' ? (
        <p>
          <Link href="/collections/new" data-testid="collections-bill">{t('collections.bill', locale)}</Link>
        </p>
      ) : null}
      <p className="row">
        <a href={`/collections?month=${shiftMonth(month, -1)}`}>{t('collections.prev', locale)}</a>
        <strong data-testid="collections-month">{t('collections.month', locale, { month })}</strong>
        <a href={`/collections?month=${shiftMonth(month, 1)}`}>{t('collections.next', locale)}</a>
      </p>
    </>
  );
  // A total that is not the sum of its rows is a bug to report, not a number to show.
  if (!totalsMatch(c)) {
    return (
      <>
        {header}
        <div className="card error" role="alert" data-testid="collections-mismatch">{t('collections.mismatch', locale)}</div>
      </>
    );
  }
  const partial = partialOwed(c);
  const students = byStudent(c);
  const batches = usBatches(c.owed);
  const usOffered = batches.length > 0 && (await offered(landing.role, (signal) => memberApi(getConfig().CONSOLE_API_URL, access).capabilities(signal)));
  const money = (minor: bigint, currency: 'USD' | 'ILS') => fmt({ minor: minor.toString(), currency }, locale);
  return (
    <>
      {header}
      {partial ? <p className="card" role="status" data-testid="collections-partial">{t('collections.partial', locale, partial)}</p> : null}
      <h2>{t('collections.students', locale)}</h2>
      {students.length === 0 ? <p className="muted">{t('collections.students.none', locale)}</p> : (
        <table data-testid="collections-students">
          <tbody>
            {students.map((s) => (
              <tr key={`${s.currency}-${s.memberName}`}>
                <td>{s.memberName}</td>
                <td className={s.owed > 0n ? 'error' : 'muted'}>{s.owed > 0n ? t('collections.owes', locale, { amount: money(s.owed, s.currency) }) : '—'}</td>
                <td>{s.paid > 0n ? t('collections.paidMonth', locale, { amount: money(s.paid, s.currency) }) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>{t('collections.owed', locale)}</h2>
      {c.owed.length === 0 ? <p className="muted">{t('collections.owed.none', locale)}</p> : (
        <table data-testid="collections-owed">
          <tbody>
            {c.owed.map((o) => (
              <tr key={o.feeItemId}>
                <td>{o.memberName}</td>
                <td>{o.description}</td>
                <td>{fmt(o.amount, locale)}</td>
                <td className="muted">{t('collections.due', locale, { date: o.dueAt })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p data-testid="collections-owed-total">{t('collections.total', locale, { amounts: c.owedTotal.map((m) => fmt(m, locale)).join(' + ') || '—' })}</p>
      {usOffered ? (
        <>
          <h2>{t('usCollect.batches', locale)}</h2>
          <table data-testid="us-batches">
            <tbody>
              {batches.map((b) => (
                <tr key={b.batchId}>
                  <td><bdi>{b.description}</bdi></td>
                  <td>{t('usCollect.batch', locale, { count: b.count, amount: money(b.totalMinor, 'USD') })}</td>
                  <td className="muted">{t('collections.due', locale, { date: b.dueAt })}</td>
                  <td><Link href={`/collections/us/${b.batchId}`} data-testid={`us-collect-${b.batchId}`}>{t('usCollect.title', locale)}</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      <h2>{t('collections.paid', locale)}</h2>
      {c.items.length === 0 ? <p className="muted">{t('collections.paid.none', locale)}</p> : (
        <table data-testid="collections-paid">
          <tbody>
            {c.items.map((i) => (
              <tr key={i.receiptNumber}>
                <td>{i.memberName}</td>
                <td>{i.description}</td>
                <td>{fmt(i.amount, locale)}</td>
                <td className="muted">{t('collections.receipt', locale, { number: i.receiptNumber })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p data-testid="collections-paid-total">{t('collections.total', locale, { amounts: c.total.map((m) => fmt(m, locale)).join(' + ') || '—' })}</p>
      <ExportButtons month={month} locale={locale} />
    </>
  );
}
