// The institution's webhook endpoints and their deliveries (T-1827, REQ-NOT-002). Every staff role reads; admins add, rotate and delete.
// With webhooks.outbound off the reads answer FEATURE_OFF and the page says only that. A read that fails otherwise keeps the same tree, so
// a secret on screen stays there.
import { redirect } from 'next/navigation';
import { codeOf, institutionApi } from '../../src/api.ts';
import { getConfig } from '../../src/config.ts';
import { intlLocale, t } from '../../src/i18n.ts';
import { requestContext } from '../../src/request.ts';
import { attemptLines, type Delivery, type Endpoint } from '../../src/webhooks.ts';
import { Endpoints } from './Webhooks.tsx';

export default async function WebhooksPage() {
  const { landing, access, locale } = await requestContext();
  if (landing.kind !== 'dashboard' || !access) redirect('/');
  const api = institutionApi(getConfig().CONSOLE_API_URL, access);
  const [endpointsRead, deliveriesRead] = await Promise.allSettled([api.webhookEndpoints(landing.institution.id), api.webhookDeliveries(landing.institution.id)]);
  if ([endpointsRead, deliveriesRead].some((r) => r.status === 'rejected' && codeOf(r.reason) === 'FEATURE_OFF')) {
    return <div className="card" role="status" data-testid="webhooks-off">{t('webhooks.off', locale)}</div>;
  }
  const endpoints: readonly Endpoint[] | undefined = endpointsRead.status === 'fulfilled' ? endpointsRead.value.items : undefined;
  const deliveries: readonly Delivery[] | undefined = deliveriesRead.status === 'fulfilled' ? deliveriesRead.value.items : undefined;
  const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(locale), { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
  return (
    <>
      <h1>{t('webhooks.title', locale)}</h1>
      <p className="muted">{t('webhooks.intro', locale)}</p>
      <Endpoints locale={locale} admin={landing.role === 'admin'} endpoints={endpoints} />
      <h2>{t('webhooks.deliveries', locale)}</h2>
      {!deliveries ? <p role="status" data-testid="deliveries-unavailable">{t('webhooks.unavailable', locale)}</p> : null}
      {deliveries?.length === 0 ? <p className="muted">{t('webhooks.deliveries.none', locale)}</p> : null}
      {deliveries?.map((d) => (
        <div className="card" key={d.messageId} data-testid={`delivery-${d.messageId}`}>
          <strong><bdi dir="ltr">{d.eventType}</bdi></strong> <span className="muted">{when(d.sentAt)}</span>
          {d.attempts.length === 0 ? <div className="muted">{t('webhooks.attempts.none', locale)}</div> : null}
          {attemptLines(d.attempts, endpoints).map(({ attempt, key, retryAt }) => {
            const url = endpoints?.find((e) => e.endpointId === attempt.endpointId)?.url;
            return (
              <div key={attempt.attemptId}>
                {t('webhooks.attempt.line', locale, { number: attempt.attemptNumber, time: when(attempt.at) })} · {t(key, locale, retryAt ? { time: when(retryAt) } : {})}
                {attempt.responseStatus !== undefined ? <> · {t('webhooks.attempt.response', locale, { status: attempt.responseStatus })}</> : null}
                {url ? <> · <bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{url}</bdi></> : null}
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}
