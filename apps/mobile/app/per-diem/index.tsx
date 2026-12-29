// Per-diem screen (T-1357, REQ-WAL-013, REQ-CRD-004): the bank's balance and available amount, the UTC month's rows, and the card
// with Freeze or Unfreeze. Laid out as M09 (account and rows) and M20 (card footer) from the existing components. It shows money
// and moves none. The bank's memo is untrusted text: a `Txt` only, never a link.
// T-1739: for the member, Send, the sends on their way with a held one's cancel, and the other person and note on a send's row.
import { useEffect, useMemo } from 'react';
import { uuidv7, type Money } from '@zuz/domain';
import { Platform, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { useNow } from '../../src/clock.ts';
import { BalanceHero, Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, isRtl, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import type { Transaction } from '../../src/api.ts';
import { rowIcon, whenText, type RowIcon } from '../(tabs)/activity.model.ts';
import { fmt } from '../(tabs)/home.model.ts';
import { capText, diemLines, formatMoney, NOTE_MAX, WHO_NAME_MAX } from '../pay/pay.model.ts';
import { createPerDiemModel, type FunderCandidate, type PerDiemModel, type PerDiemRow } from './per-diem.model.ts';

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
  const locale = useLocale();
  // T-1538: the entry row reads the flag from the capabilities and, with it off, whether a live authorization can still be withdrawn.
  const fee = useMemo(() => ({ feeAuthorization: api.feeAuthorization, flagOn: async () => (await api.club.getCapabilities()).features['billing.monthlyFee'] === true }), [api]);
  const send = useMemo(() => ({ api: api.perDiem, p2pOn: async () => (await api.club.getCapabilities()).features['p2p.enabled'] === true }), [api]);
  return useMemo(() => createPerDiemModel({ perDiem: api.perDiem, viewer, router, now, newKey: uuidv7, enrolmentId: enrolment, fee, send, locale }), [api, viewer, router, now, enrolment, fee, send, locale]);
}

export default function PerDiemScreen() {
  return <PerDiemView model={usePerDiemModel()} viewer={useViewer()} enrolmentId={useParams()['enrolment']} />;
}

/** In Hebrew the amount is held left to right, so that its sign stays in front of the number. */
const signed = (kind: 'credit' | 'debit', amount: Money, locale: Locale): string => {
  const text = `${kind === 'credit' ? '+' : '-'}${fmt(amount, locale)}`;
  return isRtl(locale) ? `\u2066${text}\u2069` : text;
};
/** The activity rows' icon (T-1947) for what the row says it is: one of our legs, or else a kind nothing is known of. */
const LEG_KIND = { p2p_out: 'p2p', p2p_in: 'p2p', allowance: 'allowance', topup: 'load', reversal: 'reversal' } as const;
const legIcon = (r: PerDiemRow): RowIcon =>
  rowIcon({ kind: (r.leg && (LEG_KIND as Partial<Record<string, string>>)[r.leg]) || 'unknown', direction: r.kind === 'credit' ? 'in' : 'out' } as Transaction);
/** T-1686: a row that is one of our legs shows our own copy (existing keys), never the bank's text; any other row shows its memo as written. */
const LEG_COPY = { p2p_out: 'member.tx.p2p.out', p2p_in: 'member.tx.p2p.in', allowance: 'member.tx.allowance', topup: 'pay.perDiem.report.topup', reversal: 'member.tx.reversal' } as const;
/** T-1739: the same rows with the other person in them. */
const NAMED_COPY = { p2p_out: 'pay.perDiem.report.sentTo', p2p_in: 'pay.perDiem.report.receivedFrom', reversal: 'pay.perDiem.report.reversalOf' } as const;
/** Member text as one line, without direction controls, in its own run: plain text, never a link. */
const theirs = (v: string | undefined, max: number): string | undefined => {
  const clean = v === undefined ? '' : capText(v, max).trim();
  return clean ? `\u2068${clean}\u2069` : undefined;
};
const rowText = (r: PerDiemRow, locale: Locale): string | undefined => {
  if (r.leg === undefined) return r.memo;
  const key = (LEG_COPY as Record<string, (typeof LEG_COPY)[keyof typeof LEG_COPY] | undefined>)[r.leg]; // a leg this app does not know yet: no subtitle, never the memo
  if (key === undefined) return undefined;
  const name = theirs(r.counterparty, WHO_NAME_MAX);
  const named = (NAMED_COPY as Record<string, (typeof NAMED_COPY)[keyof typeof NAMED_COPY] | undefined>)[r.leg];
  const words = name && named ? t(named, locale, { name }) : t(key, locale);
  return [words, theirs(r.note, NOTE_MAX)].filter(Boolean).join(' · ');
};
const monthText = (month: string, locale: Locale): string => new Date(`${month}-01T00:00:00Z`).toLocaleDateString(intlLocale(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' });

export function PerDiemView({ model, viewer = 'member', enrolmentId }: { model: PerDiemModel; viewer?: 'member' | 'funder'; enrolmentId?: string | undefined }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  const now = useNow()();
  useEffect(() => void model.load(), [model]);
  const funder = viewer === 'funder';
  const title = funder ? (s.memberName ? t('perDiem.funded.title', locale, { name: s.memberName }) : t('perDiem.funded.titleNoName', locale)) : t('perDiem.title', locale);
  const subtitle = s.institutionName ? t('perDiem.at', locale, { institution: s.institutionName }) : undefined;
  const head = { title, ...(subtitle ? { subtitle } : {}) };
  // Every state of the screen waits for a write that is out, a cancel included.
  const writing = s.busy || s.funderBusy || s.cancelling !== undefined;
  // T-2057: the sends and a held one's cancel need no read of the account at the bank, so they do not wait for the report.
  const sends = funder ? null : <SendsSection model={model} />;

  if (s.mode === 'loading') {
    return (
      <Screen writing={writing} {...head} testID="screen-per-diem">
        <Skeleton />
        {sends}
      </Screen>
    );
  }
  if (s.mode === 'off' || s.mode === 'missing') {
    return (
      <Screen writing={writing} title={title} testID="screen-per-diem-off" footer={<Button label={t('tabs.home', locale)} onPress={model.goHome} testID="per-diem-home" />}>
        <EmptyState title={t('perDiem.title', locale)} body={t('perDiem.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'unavailable' || s.mode === 'error') {
    return (
      <Screen writing={writing} {...head} testID="screen-per-diem-unavailable" footer={<Button label={t('common.retry', locale)} onPress={() => void model.retry()} testID="per-diem-retry" />}>
        <Banner tone={s.mode === 'error' ? 'danger' : 'warning'} body={t(s.mode === 'error' && s.error ? s.error : 'perDiem.unavailable', locale, s.errorVars)} testID="per-diem-unavailable" />
        {sends}
      </Screen>
    );
  }

  const rows = s.rows ?? [];
  const canSend = !funder && s.p2p === true && s.account?.status === 'open';
  const cardAction =
    funder ? null : s.card === 'active' ? (
      <Button label={t('card.freeze', locale)} variant="secondary" onPress={() => void model.freeze()} loading={s.busy} testID="per-diem-freeze" />
    ) : s.card === 'frozen' ? (
      <Button label={t('card.unfreeze', locale)} variant={s.confirming || canSend ? 'secondary' : 'primary'} onPress={() => void model.unfreeze()} loading={s.busy} testID="per-diem-unfreeze" />
    ) : null;
  const footer =
    canSend || cardAction ? (
      <>
        {canSend ? <Button label={t('pay.home.send', locale)} variant={s.confirming ? 'secondary' : 'primary'} onPress={model.send} testID="per-diem-send" /> : null}
        {cardAction}
      </>
    ) : undefined;

  return (
    <Screen writing={writing} {...head} testID="screen-per-diem" {...(footer ? { footer } : {})}>
      {s.account ? <BalanceHero label={t('perDiem.balance', locale)} ils={s.account.balance} testID="per-diem-balance" /> : null}
      {funder ? <Txt tone="secondary" testID="per-diem-funder-note">{t('perDiem.funded.note', locale)}</Txt> : null}
      {s.account ? (
        <Txt tabular testID="per-diem-available">
          {`${t('perDiem.available', locale)} ${fmt(s.account.available, locale)}`}
        </Txt>
      ) : null}
      {sends}
      <Card>
        <Txt variant="headline">{monthText(s.month, locale)}</Txt>
        {/* Side by side where they fit. */}
        <View style={[{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[2] }, Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null]}>
          <View style={{ flexGrow: 1, flexShrink: 1, maxWidth: '100%' }}>
            <Button label={t('perDiem.prevMonth', locale)} variant="secondary" onPress={() => void model.prevMonth()} testID="per-diem-prev" />
          </View>
          <View style={{ flexGrow: 1, flexShrink: 1, maxWidth: '100%' }}>
            <Button label={t('perDiem.nextMonth', locale)} variant="secondary" onPress={() => void model.nextMonth()} disabled={!s.canNext} testID="per-diem-next" />
          </View>
        </View>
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
          {rows.map((r, i) => {
            const text = rowText(r, locale);
            return <ListRow key={`${r.postedAt}-${i}`} icon={legIcon(r)} title={whenText(r.postedAt, now, locale)} {...(text !== undefined ? { subtitle: text } : {})} trailing={signed(r.kind, r.amount, locale)} {...(r.kind === 'credit' ? { amountTone: 'in' as const } : {})} last={i === rows.length - 1} testID={`per-diem-row-${i}`} />;
          })}
        </Card>
      ) : null}
      {s.truncated ? <Txt tone="secondary">{t('perDiem.truncated', locale)}</Txt> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale, s.errorVars)} /> : null}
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
          {s.feeEntry && enrolmentId !== undefined ? (
            <Card>
              <ListRow title={t('feeAuth.title', locale)} {...(s.feeEntry === 'withdrawOnly' ? { subtitle: t('feeAuth.withdrawOnlyRow', locale) } : {})} onPress={() => router.push(`/per-diem/fee-authorization?id=${encodeURIComponent(enrolmentId)}`)} last testID="per-diem-fee-auth" />
            </Card>
          ) : null}
        </>
      )}
    </Screen>
  );
}

/**
 * T-1739: "On the way". A send's line is the pay screens' own for its state (T-1933). A held one has its cancel. Nothing to show,
 * no section.
 */
function SendsSection({ model }: { model: PerDiemModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const list = s.sends;
  const items = list?.status === 'ready' ? list.items : [];
  if (!list || (list.status === 'ready' && !items.length && !s.sendsNotice)) return null;
  return (
    <Card testID="per-diem-sends">
      <SectionTitle title={t('pay.perDiem.onWay.title', locale)} />
      {s.sendsNotice ? <Banner tone={s.sendsNotice === 'pay.perDiem.cancelled' ? 'success' : 'warning'} body={t(s.sendsNotice, locale)} testID="per-diem-sends-notice" /> : null}
      {list.status === 'failed' ? (
        <>
          <Banner tone="warning" body={t('pay.perDiem.onWay.failed', locale)} testID="per-diem-sends-failed" />
          <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.retrySends()} testID="per-diem-sends-retry" />
        </>
      ) : null}
      {items.map((x, i) => (
        <View key={x.id}>
          <ListRow
            title={theirs(x.recipientName, WHO_NAME_MAX) ?? t('pay.perDiem.onWay.member', locale)}
            subtitle={diemLines({ kind: 'sent', send: x }, undefined, locale, false)
              .map((l) => t(l.key, locale, l.vars))
              .join(' ')}
            trailing={formatMoney(x.amount, locale)}
            testID={`per-diem-send-${i}`}
          />
          {x.state === 'held' ? <Button label={t('pay.perDiem.cancel', locale)} variant="destructive" onPress={() => void model.cancelSend(x.id)} loading={s.cancelling === x.id} testID={`per-diem-send-cancel-${x.id}`} /> : null}
        </View>
      ))}
    </Card>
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
