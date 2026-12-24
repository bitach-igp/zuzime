// M35 assistant proposal (T-1012): the waiting proposals, and the one opened in the member's own words,
// with the purse, what the recipient receives, the assistant, the time left, and the assistant's note set
// apart as untrusted text. Approve takes the passkey; decline does not; an expired one offers neither.
// A card change is named with its values, or offers Decline only; a purchase's shop is unchecked text (T-1868).
// What became of a proposal follows its status, and it is read again when its deadline passes here.
// An approved send says where its money is only as far as the server said (T-1895).
// T-1276: an approved load says what its load came to; a list that could not be read can be read again.
// T-2107: a send that ended says it can no longer be sent; an approved send that failed is a warning.
import { useContext, useEffect, useMemo, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { fromWire, uuidv7 } from '@zuz/domain';
import { useApi } from '../../../src/api.ts';
import { useNow } from '../../../src/clock.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, Txt } from '../../../src/components/index.ts';
import { Words } from '../../../src/components/ListRow.tsx';
import { t, useLocale } from '../../../src/i18n.ts';
import { useStore } from '../../../src/model.ts';
import { useParams, useRouter } from '../../../src/navigation.ts';
import { ConsentGateContext } from '../../../src/consent.ts';
import { createRefusals } from '../../../src/refusals.ts';
import { useTheme } from '../../../src/theme.ts';
import { actionable, canApprove, createProposalModel, fmt, limitNow, loadLine, nameable, namedChange, sendLine, sentence, stateLine, timeLeft, type ProposalModel } from './proposal.model.ts';

export function useProposalModel(): ProposalModel {
  const api = useApi();
  const now = useNow();
  const router = useRouter();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  return useMemo(() => createProposalModel({ refusals: createRefusals({ gate, router, locale }), capabilities: () => api.club.getCapabilities(), proposals: api.proposals, pay: api.pay, newKey: uuidv7, now }), [api, now, router, gate, locale]);
}

export default function ProposalScreen() {
  const id = useParams()['id'];
  return <ProposalView model={useProposalModel()} {...(id ? { initialId: id } : {})} />;
}

export function ProposalView({ model, initialId }: { model: ProposalModel; initialId?: string }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const now = useNow()();
  const th = useTheme();
  const { width } = useWindowDimensions();
  useEffect(() => model.attach(), [model]);
  const read = () => void model.load().then(() => (initialId ? model.open(initialId) : undefined));
  useEffect(read, [model, initialId]);
  // Nothing else re-renders the screen at the deadline; the tick does, whether or not the read answers.
  const [, setTick] = useState(0);
  const waitingUntil = s.current?.status === 'pending' ? s.current.expiresAt : undefined;
  const clock = useNow();
  useEffect(() => {
    if (!waitingUntil) return undefined;
    const timer = setTimeout(() => {
      setTick((n) => n + 1);
      void model.refresh();
    }, Math.max(0, Date.parse(waitingUntil) - clock().getTime() + 1));
    return () => clearTimeout(timer);
  }, [model, clock, s.current?.id, waitingUntil]);

  if (s.mode === 'loading' && !s.current) {
    return (
      <Screen writing={s.busy} title={t('proposal.title', locale)} testID="screen-proposal">
        <Skeleton />
      </Screen>
    );
  }

  const p = s.current;
  const canAct = actionable(p, now) && !s.approved;
  const footer = canAct ? (
    <View style={{ gap: th.space[2] }}>
      {canApprove(p, now) && !s.declineOnly ? <Button label={t('proposal.approve', locale)} onPress={() => void model.approve()} loading={s.busy} testID="proposal-approve" /> : null}
      <Button label={t('proposal.decline', locale)} variant="secondary" onPress={() => void model.decline()} disabled={s.busy} testID="proposal-decline" />
    </View>
  ) : undefined;

  const left = p ? timeLeft(p, now) : undefined;
  const words = p ? sentence(p, locale) : undefined;
  let done: string | undefined;
  let doneTone: 'success' | 'warning' = 'success';
  if (s.approved && p) {
    const amount = p.amount ? fmt(fromWire(p.amount), locale) : '';
    const change = namedChange(p);
    const line = sendLine(p, s.approved.transfer, locale);
    if (line) {
      if (line.key === 'proposal.sendFailed') doneTone = 'warning';
      done = t(line.key, locale, line.vars);
    }
    else if (p.kind === 'send') done = t('proposal.approvedOther', locale);
    else if (p.kind === 'load') {
      const added = loadLine(amount, s.approved.load, locale);
      if (added.key === 'proposal.loadFailed' || added.key === 'proposal.loadNeedsStep') doneTone = 'warning';
      done = t(added.key, locale, added.vars);
    }
    else if (p.kind === 'card_purchase' && p.approvalValidMinutes !== undefined) done = t('proposal.approvedPurchase', locale, { m: p.approvalValidMinutes });
    else if (change?.action === 'unfreeze') done = t('proposal.doneUnfrozen', locale);
    else if (change?.dailyLimit) done = t('proposal.doneLimit', locale, { amount: fmt(fromWire(change.dailyLimit), locale) });
    else done = t('proposal.approvedOther', locale);
  }
  const limitLine = p && canAct ? limitNow(p, locale) : undefined;
  // The done words and the decline notice already say what became of it.
  const state = p && !s.approved && !s.notice ? stateLine(p, now, locale) : undefined;
  const merchant = p?.kind === 'card_purchase' ? p.untrusted.merchantName : undefined;

  return (
    <Screen writing={s.busy} title={t('proposal.title', locale)} subtitle={t('proposal.subtitle', locale)} testID="screen-proposal" footer={footer}>
      {s.needsStepUp ? <Banner tone="info" body={t('proposal.stepUp', locale)} testID="proposal-stepup" /> : null}
      {s.error ? (
        <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} {...(s.mode === 'error' && !p ? { action: { label: t('common.retry', locale), onPress: read } } : {})} testID="proposal-error" />
      ) : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="proposal-notice" /> : null}
      {done ? <Banner tone={doneTone} body={done} testID="proposal-done" /> : null}

      {p && words ? (
        <Card testID="proposal-card">
          <Words text={t(words.key, locale, words.vars)} room={width - 2 * th.layout.gutter.mobile - 2 * th.space[4]} variant="title2" testID="proposal-sentence" />
          {limitLine ? <Txt tone="secondary" testID="proposal-limit-now">{t(limitLine.key, locale, limitLine.vars)}</Txt> : null}
          {p.amount ? <Txt tone="secondary">{t('proposal.purse', locale, { currency: p.amount.currency })}</Txt> : null}
          {s.preview && p.amount && s.preview.received.currency !== p.amount.currency ? <Txt tone="secondary" testID="proposal-receives">{t('proposal.receives', locale, { received: fmt(fromWire(s.preview.received), locale) })}</Txt> : null}
          <Txt variant="caption" tone="secondary" testID="proposal-assistant">{p.untrusted.clientName ? t('proposal.from', locale, { assistant: p.untrusted.clientName }) : t('proposal.fromUnknown', locale)}</Txt>
          {p.assistant.host ? <Txt variant="caption" testID="proposal-assistant-host">{t('connect.host', locale, { host: `\u2066${p.assistant.host}\u2069` })}</Txt> : null}
          {actionable(p, now) && left ? <Txt variant="caption" tone="secondary" testID="proposal-time-left">{left.h > 0 ? t('proposal.timeLeft', locale, left) : t('proposal.minutesLeft', locale, { m: left.m })}</Txt> : null}
          {canApprove(p, now) && !s.approved && !s.declineOnly && p.kind === 'card_purchase' && p.approvalValidMinutes !== undefined ? <Txt testID="proposal-minutes">{t('proposal.minutesToBuy', locale, { m: p.approvalValidMinutes })}</Txt> : null}
          {canAct && p.change?.lockedByFunder ? <Banner tone="warning" body={t('proposal.funderLocked', locale)} testID="proposal-funder-locked" /> : null}
          {canAct && !nameable(p) ? <Banner tone="warning" body={t('proposal.unnamed', locale)} testID="proposal-unnamed" /> : null}
          {canAct && s.declineOnly && !s.error && !s.ended ? <Banner tone="warning" body={t('proposal.off', locale)} testID="proposal-off" /> : null}
          {canAct && s.ended ? <Banner tone="warning" body={t(s.ended.key, locale, s.ended.vars)} testID="proposal-ended" /> : null}
          {state ? <Banner tone={(p.status === 'approved' && state.key !== 'proposal.sendFailed') || p.status === 'rejected' ? 'info' : 'warning'} body={t(state.key, locale, state.vars)} testID="proposal-state" /> : null}
        </Card>
      ) : null}
      {merchant ? (
        <Card testID="proposal-merchant">
          <Txt variant="caption" tone="secondary">{t('proposal.merchant.title', locale)}</Txt>
          <Txt testID="proposal-merchant-text">{merchant}</Txt>
        </Card>
      ) : null}
      {p?.untrusted.note ? (
        <Card testID="proposal-note">
          <Txt variant="caption" tone="secondary">{t('proposal.note.title', locale)}</Txt>
          <Txt testID="proposal-note-text">{p.untrusted.note}</Txt>
        </Card>
      ) : null}

      {!p ? (
        s.items.length === 0 ? (
          // A list that could not be read says nothing about what waits.
          s.mode === 'error' ? null : <Txt tone="secondary" testID="proposal-none">{t('proposal.none', locale)}</Txt>
        ) : (
          <Card>
            {s.items.map((item, i) => {
              const w = sentence(item, locale);
              return <ListRow key={item.id} title={t(w.key, locale, w.vars)} subtitle={[item.untrusted.clientName, item.assistant.host && `\u2066${item.assistant.host}\u2069`].filter(Boolean).join(' · ')} onPress={() => void model.open(item.id)} last={i === s.items.length - 1} testID={`proposal-row-${item.id}`} />;
            })}
          </Card>
        )
      ) : null}
    </Screen>
  );
}
