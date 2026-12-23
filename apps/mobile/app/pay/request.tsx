// M16 request: ask a member for a sum, payable for 14 days. T-1948: a member from the address is shown by name in place of the field,
// and the amount is the large one of the send step, with the currency control. It sends on its own button only, and nothing of a
// request changes while it is out. The name and the purses are read by the screen itself, not into the pay model: a read that fails or
// comes late leaves the form, its currency and what the request said as they are.
import { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import type { Money } from '@zuz/domain';
import { errorIs, useApi, type Account } from '../../src/api.ts';
import { AmountEntry, isAmountProblem, problemWords } from '../../src/components/AmountEntry.tsx';
import { NoteField } from '../../src/components/NoteField.tsx';
import { PersonRow } from '../../src/components/PersonRow.tsx';
import { Banner, Button, Screen, TextField } from '../../src/components/index.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { formatMoney, isMemberId, parseAmount, purseOptions, type PayModel } from './pay.model.ts';
import { useRequestLinksOn } from './request-link.tsx';

export default function RequestScreen() {
  return <RequestView model={usePayModel()} />;
}

export function RequestView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  // From what the screen opened with: an id typed into the field does not take the field away.
  const given = useMemo(() => isMemberId(model.store.get().recipient), [model]);
  // Shown only once the API answers for request links (T-1136): FEATURE_OFF, an error or no answer yet leave it hidden.
  const linksOn = useRequestLinksOn();
  const leave = useFlowEnd(s.sent ? { href: FLOW_HOME } : {});
  useStore(model.asks);
  useEffect(() => model.attach('request'), [model]);
  const api = useApi();
  const [accounts, setAccounts] = useState<readonly Account[]>([]);
  // What was read is kept with the id it was read for: another member never shows the last one's name, not even for a frame.
  const to = useMemo(() => model.store.get().recipient.trim(), [model]);
  const [read, setPerson] = useState<{ to?: string; name?: string | undefined; problem?: CopyKey | undefined }>({});
  const person = read.to === to ? read : {};
  useEffect(() => {
    let left = false;
    setAccounts([]);
    setPerson({});
    const memberId = model.store.get().recipient.trim();
    // Without the purses there is no control; without the name the row says "a Zuz member".
    void Promise.resolve()
      .then(() => api.pay.listAccounts())
      .then((r) => !left && setAccounts(r.items))
      .catch(() => undefined);
    if (given) {
      void Promise.resolve()
        .then(() => api.pay.resolveRecipient({ memberId }))
        .then((r) => {
          if (left) return;
          if (r.displayName) model.knowName(memberId, r.displayName);
          setPerson({ to: memberId, name: r.displayName, problem: r.canReceive ? undefined : 'pay.confirm.unverified' });
        })
        .catch((e: unknown) => !left && errorIs(e, { code: 'NOT_FOUND' }) && setPerson({ to: memberId, problem: 'pay.request.recipientGone' }));
    }
    return () => void (left = true);
  }, [model, api, given]);
  const held = purseOptions(accounts);
  // The currency of the screen is offered too when the member holds only the other one, or there would be no way off it.
  const purses = (['USD', 'ILS'] as const).filter((c) => held.some((p) => p.currency === c) || (held.length > 0 && c === s.currency)).map((currency) => ({ currency }));
  const unlessOut =
    <A,>(change: (a: A) => void) =>
    (a: A) => {
      if (!model.store.get().busy) change(a);
    };
  // What the last request out of this screen asked for, to name it when the answer says it was sent.
  const [asked, setAsked] = useState<Money>();
  const send = () => {
    const before = model.store.get();
    void model.request();
    // `busy` right after the call: this press is out, and these are its values.
    const amount = parseAmount(before.amountText, before.currency);
    if (!before.busy && model.store.get().busy && 'amount' in amount) setAsked(amount.amount);
  };
  const name = given ? person.name : undefined;
  const notice =
    s.notice?.key === 'pay.request.sent' && asked
      ? t(name ? 'pay.request.sentTo' : 'pay.request.sentAmount', locale, { amount: `\u2068${formatMoney(asked, locale)}\u2069`, ...(name ? { name: `\u2068${name}\u2069` } : {}) })
      : s.notice && t(s.notice.key, locale, s.notice.vars);
  const amountError = s.error && isAmountProblem(s.error.key) ? s.error : undefined;
  const error = s.error && !amountError ? (s.error.key === 'pay.confirm.recipientGone' ? { key: 'pay.request.recipientGone' as const } : s.error) : undefined;
  const late = s.sent ? [] : model.lateWords('request');
  const unanswered = !s.busy && !s.sent && model.unanswered('request');
  const toInbox = { label: t('pay.ask.check', locale), onPress: () => router.push('/pay/inbox') };
  return (
    <Screen fill writing={s.busy} title={t('pay.request.title', locale)} testID="screen-pay-request" footer={s.sent ? <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" /> : <Button label={t('pay.request.action', locale)} onPress={send} loading={s.busy} disabled={!s.recipient.trim() || !s.amountText.trim()} testID="request-send" />}>
      <PerDiemNotice model={model} />
      {error ? <Banner tone="danger" body={problemWords(error, locale)} {...(error.key.startsWith('pay.ask.') ? { action: toInbox } : {})} testID="request-error" /> : null}
      {!s.error && !s.sent && person.problem ? <Banner tone="danger" body={t(person.problem, locale)} testID="request-person-problem" /> : null}
      {late.map((w) => <Banner key={w.id} tone="warning" body={problemWords(w, locale)} action={toInbox} testID={w.word === 'made' ? 'request-landed' : 'request-refused'} />)}
      {unanswered ? <Banner tone={s.heldBack ? 'warning' : 'info'} body={t(model.sameAsk('request') ? 'pay.ask.unanswered' : 'pay.ask.unanswered.other', locale)} action={toInbox} testID="request-unanswered" /> : null}
      {notice ? <Banner tone="success" body={notice} testID="request-notice" /> : null}
      {given ? (
        <PersonRow name={person.name} onChange={s.busy || s.sent ? undefined : () => router.push('/pay/request')} testID="request-person" changeTestID="request-change" />
      ) : (
        <TextField label={t('pay.recipient.label', locale)} value={s.recipient} onChangeText={unlessOut(model.setRecipient)} editable={!s.busy} autoCapitalize="none" autoCorrect={false} testID="request-recipient" />
      )}
      <View style={{ flexGrow: 1, justifyContent: 'center', paddingVertical: th.space[3] }}>
        <AmountEntry
          currency={s.currency}
          value={s.amountText}
          onChangeText={model.setAmount}
          locked={s.busy}
          purses={purses}
          onCurrency={model.setCurrency}
          groupLabel={t('pay.request.currency', locale)}
          testPrefix="request"
          testID="request-amount"
          problem={amountError ? problemWords(amountError, locale) : undefined}
          problemTestID="request-error"
          autoFocus={given}
        />
      </View>
      {linksOn ? <Button label={t('pay.link.action', locale)} variant="secondary" onPress={() => router.push('/pay/request-link')} testID="request-link-open" /> : null}
      <NoteField value={s.note} onChangeText={unlessOut(model.setNote)} editable={!s.busy} testID="request-note" />
    </Screen>
  );
}
