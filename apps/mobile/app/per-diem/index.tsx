// Per-diem screen (T-1357, REQ-WAL-013, REQ-CRD-004): the bank's balance and available amount, the UTC month's rows, and the card
// with Freeze or Unfreeze. Laid out as M09 (account and rows) and M20 (card footer) from the existing components. It shows money
// and moves none. The bank's memo is untrusted text: a `Txt` only, never a link.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { uuidv7, type Money } from '@zuz/domain';
import { useApi, type Capabilities } from '../../src/api.ts';
import { useNow } from '../../src/clock.ts';
import { BalanceHero, Banner, Button, Card, EmptyState, ListRow, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { fmt } from '../(tabs)/home.model.ts';
import { createPerDiemModel, type FunderCandidate, type PerDiemModel } from './per-diem.model.ts';

/** `?as=funder` is the read-only funder mode (T-1361); anything else reads as the member. */
export function useViewer(): 'member' | 'funder' {
  return useParams()['as'] === 'funder' ? 'funder' : 'member';
}

export function usePerDiemModel(): PerDiemModel {
  const api = useApi();
  const router = useRouter();
  const now = useNow();
  const viewer = useViewer();
  const enrolment = useParams()['enrolment'];
  return useMemo(() => createPerDiemModel({ perDiem: api.perDiem, viewer, router, now, newKey: uuidv7, enrolmentId: enrolment }), [api, viewer, router, now, enrolment]);
}

export default function PerDiemScreen() {
  const api = useApi();
  const capabilities = useCallback(() => api.club.getCapabilities(), [api]);
  return <PerDiemView model={usePerDiemModel()} viewer={useViewer()} capabilities={capabilities} enrolmentId={useParams()['enrolment']} />;
}

/** T-1528: the "Monthly fee authorization" entry shows only while `billing.monthlyFee` is on; a failed or missing read keeps it hidden. */
function useFeeEntry(capabilities: (() => Promise<Capabilities>) | undefined): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    if (!capabilities) return;
    capabilities().then(
      (c) => live && setOn(c.features['billing.monthlyFee'] === true),
      () => live && setOn(false),
    );
    return () => {
      live = false;
    };
  }, [capabilities]);
  return on;
}

const signed = (kind: 'credit' | 'debit', amount: Money, locale: Locale): string => `${kind === 'credit' ? '+' : '-'}${fmt(amount, locale)}`;
const when = (iso: string, locale: Locale): string => new Date(iso).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const monthText = (month: string, locale: Locale): string => new Date(`${month}-01T00:00:00Z`).toLocaleDateString(intlLocale(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function PerDiemView({ model, viewer = 'member', capabilities, enrolmentId }: { model: PerDiemModel; viewer?: 'member' | 'funder'; capabilities?: () => Promise<Capabilities>; enrolmentId?: string | undefined }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const feeEntry = useFeeEntry(viewer === 'funder' ? undefined : capabilities);
  useEffect(() => void model.load(), [model]);
  const funder = viewer === 'funder';
  const title = funder ? (s.memberName ? t('perDiem.funded.title', locale, { name: s.memberName }) : t('perDiem.funded.titleNoName', locale)) : t('perDiem.title', locale);
  const subtitle = s.institutionName ? t('perDiem.at', locale, { institution: s.institutionName }) : undefined;
  const head = { title, ...(subtitle ? { subtitle } : {}) };

  if (s.mode === 'loading') {
    return (
      <Screen {...head} testID="screen-per-diem">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off' || s.mode === 'missing') {
    return (
      <Screen title={title} testID="screen-per-diem-off" footer={<Button label={t('tabs.home', locale)} onPress={model.goHome} testID="per-diem-home" />}>
        <EmptyState title={t('perDiem.title', locale)} body={t('perDiem.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'unavailable' || s.mode === 'error') {
    return (
      <Screen {...head} testID="screen-per-diem-unavailable" footer={<Button label={t('common.retry', locale)} onPress={() => void model.retry()} testID="per-diem-retry" />}>
        <Banner tone={s.mode === 'error' ? 'danger' : 'warning'} body={t(s.mode === 'error' && s.error ? s.error : 'perDiem.unavailable', locale)} testID="per-diem-unavailable" />
      </Screen>
    );
  }

  const rows = s.rows ?? [];
  const footer =
    funder ? undefined : s.card === 'active' ? (
      <Button label={t('card.freeze', locale)} variant="secondary" onPress={() => void model.freeze()} loading={s.busy} testID="per-diem-freeze" />
    ) : s.card === 'frozen' ? (
      <Button label={t('card.unfreeze', locale)} onPress={() => void model.unfreeze()} loading={s.busy} testID="per-diem-unfreeze" />
    ) : undefined;

  return (
    <Screen {...head} testID="screen-per-diem" {...(footer ? { footer } : {})}>
      {s.account ? <BalanceHero label={t('perDiem.balance', locale)} ils={s.account.balance} testID="per-diem-balance" /> : null}
      {funder ? <Txt tone="secondary" testID="per-diem-funder-note">{t('perDiem.funded.note', locale)}</Txt> : null}
      {s.account ? (
        <Txt tabular testID="per-diem-available">
          {`${t('perDiem.available', locale)} ${fmt(s.account.available, locale)}`}
        </Txt>
      ) : null}
      <Card>
        <Txt variant="headline">{monthText(s.month, locale)}</Txt>
        <Button label={t('perDiem.prevMonth', locale)} variant="secondary" onPress={() => void model.prevMonth()} testID="per-diem-prev" />
        <Button label={t('perDiem.nextMonth', locale)} variant="secondary" onPress={() => void model.nextMonth()} disabled={!s.canNext} testID="per-diem-next" />
        {s.totals ? (
          <>
            <ListRow title={t('perDiem.in', locale)} trailing={fmt(s.totals.in, locale)} />
            <ListRow title={t('perDiem.out', locale)} trailing={fmt(s.totals.out, locale)} last />
          </>
        ) : null}
      </Card>
      {rows.length === 0 ? <Txt tone="secondary">{t('perDiem.empty', locale)}</Txt> : null}
      {rows.length > 0 ? (
        <Card>
          {rows.map((r, i) => (
            <ListRow key={`${r.postedAt}-${i}`} title={when(r.postedAt, locale)} {...(r.memo !== undefined ? { subtitle: r.memo } : {})} trailing={signed(r.kind, r.amount, locale)} last={i === rows.length - 1} testID={`per-diem-row-${i}`} />
          ))}
        </Card>
      ) : null}
      {s.truncated ? <Txt tone="secondary">{t('perDiem.truncated', locale)}</Txt> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} /> : null}
      {funder ? null : (
        <>
          <Txt variant="headline">{t('perDiem.card.title', locale)}</Txt>
          {s.needsStepUp ? <Banner tone="info" body={t('perDiem.stepUp', locale)} testID="per-diem-stepup" /> : null}
          {s.cardError ? <Banner tone="danger" body={t(s.cardError, locale)} /> : null}
          {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="per-diem-notice" /> : null}
          {s.card === 'frozen' ? <Banner tone="warning" body={t('perDiem.card.frozen', locale)} testID="per-diem-frozen" /> : null}
          {s.card === 'none' ? (
            <Txt tone="secondary">{t('perDiem.card.none', locale)}</Txt>
          ) : (
            <Card>
              <ListRow title={t(`perDiem.card.status.${s.card}`, locale)} last />
            </Card>
          )}
          {s.funder ? <FunderSection model={model} /> : null}
          {feeEntry && enrolmentId !== undefined ? (
            <Card>
              <ListRow title={t('feeAuth.title', locale)} onPress={() => router.push(`/per-diem/fee-authorization?id=${encodeURIComponent(enrolmentId)}`)} last testID="per-diem-fee-auth" />
            </Card>
          ) : null}
        </>
      )}
    </Screen>
  );
}

/** T-1363: "Who can see this account". A funder is named by what the server sent (untrusted text, shown as text only). */
function FunderSection({ model }: { model: PerDiemModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const f = s.funder;
  if (!f) return null;
  const nameOf = (n: string | undefined) => n ?? t('perDiem.funder.noName', locale);
  const status = (verified: boolean) => t(verified ? 'perDiem.funder.verified' : 'perDiem.funder.unverified', locale);
  const sourceLine = (c: FunderCandidate) => t(`perDiem.funder.source.${c.source}`, locale);
  let body;
  if (s.confirming) {
    const c = s.confirming;
    body = (
      <Card>
        <Txt testID="per-diem-funder-sentence">{t('perDiem.funder.offer', locale, { name: nameOf(c.name) })}</Txt>
        <Txt tone="secondary" testID="per-diem-funder-source">{sourceLine(c)}</Txt>
        <Txt tone="secondary" testID="per-diem-funder-status">{status(c.verified)}</Txt>
        {s.funderNeedsStepUp ? <Banner tone="info" body={t('perDiem.funder.stepUp', locale)} testID="per-diem-funder-stepup" /> : null}
        <Button label={t('perDiem.funder.confirm', locale)} onPress={() => void model.confirmFunder(c.funderId)} loading={s.funderBusy} testID="per-diem-funder-confirm" />
        <Button label={t('common.cancel', locale)} variant="secondary" onPress={model.cancelFunder} disabled={s.funderBusy} testID="per-diem-funder-cancel" />
      </Card>
    );
  } else if (f.current) {
    body = (
      <Card>
        <Txt testID="per-diem-funder-current">{t('perDiem.funder.current', locale, { name: nameOf(f.current.name) })}</Txt>
        <Txt tone="secondary" testID="per-diem-funder-status">{status(f.current.verified)}</Txt>
        <Button label={t('perDiem.funder.remove', locale)} variant="secondary" onPress={() => void model.removeFunder()} loading={s.funderBusy} testID="per-diem-funder-remove" />
      </Card>
    );
  } else if (f.candidates.length > 0) {
    body = (
      <Card>
        {f.candidates.map((c, i) => (
          <ListRow
            key={c.funderId}
            title={t('perDiem.funder.offer', locale, { name: nameOf(c.name) })}
            subtitle={`${sourceLine(c)} · ${status(c.verified)}`}
            {...(c.verified ? { onPress: () => model.offerFunder(c.funderId) } : {})}
            last={i === f.candidates.length - 1}
            testID={`per-diem-funder-candidate-${i}`}
          />
        ))}
      </Card>
    );
  } else {
    body = <Txt tone="secondary" testID="per-diem-funder-none">{t('perDiem.funder.none', locale)}</Txt>;
  }
  return (
    <>
      <Txt variant="headline">{t('perDiem.funder.title', locale)}</Txt>
      {s.funderError ? <Banner tone="danger" body={t(s.funderError, locale)} /> : null}
      {body}
    </>
  );
}
