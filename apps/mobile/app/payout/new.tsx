// The payout form (T-1775, REQ-PO-001, REQ-AUTH-006): the form, the review of what will be sent, then the payout's own screen (T-1776).
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { format, uuidv7, type Money } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { CONSENT_HREF } from '../../src/consent.ts';
import { href, useRouter } from '../../src/navigation.ts';
import { createPayoutModel, unanswered, type Field, type PayoutModel } from './payout.model.ts';

export default function NewPayoutScreen() {
  const api = useApi();
  const locale = useLocale();
  const model = useMemo(() => createPayoutModel({ payouts: api.payouts, status: api.status, wallet: api.wallet, newKey: uuidv7, locale }), [api, locale]);
  return <NewPayoutView model={model} />;
}

// An account number reads left to right in Hebrew too.
const LTR = { direction: 'ltr' } as const;
const FIELDS: readonly Field[] = ['name', 'iban', 'amount', 'reference'];

export function NewPayoutView({ model }: { model: PayoutModel }) {
  const s = useStore(model.store);
  useStore(unanswered);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => {
    void model.load();
    return () => model.close();
  }, [model]);
  const say = (key: CopyKey, vars?: Record<string, string>) => t(key, locale, vars);
  const amount = (m: Money) => format(m, intlLocale(locale));
  const row = (label: CopyKey, value: string) => (
    <View>
      <Txt variant="caption" tone="secondary">
        {say(label)}
      </Txt>
      <Txt>{value}</Txt>
    </View>
  );
  const { review, receipt } = s;
  // Replaced, so Back does not return to a form that was already sent. `from=new` gives that screen its "Done" (T-1958).
  useEffect(() => {
    if (receipt) router.replace(`/payout/${encodeURIComponent(receipt.id)}?from=new`);
  }, [receipt, router]);

  const footer =
    s.mode !== 'ready' || receipt ? undefined : review ? (
      <>
        <Button label={say('payout.confirm')} onPress={() => void model.confirm()} loading={s.busy} testID="payout-confirm" />
        <Button label={say('payout.edit')} variant="secondary" onPress={model.edit} disabled={s.busy} testID="payout-edit" />
      </>
    ) : (
      <Button label={say('payout.next')} onPress={model.next} testID="payout-next" />
    );

  return (
    <Screen writing={s.busy} title={say('payout.title')} testID="screen-payout-new" footer={footer}>
      {model.warnings().map((w, i) => (
        <Banner key={i} tone="warning" body={say(w.key, w.vars)} testID={`payout-warning-${i}`} />
      ))}
      {s.problem ? <Banner tone="danger" body={say(s.problem.key, s.problem.vars)} testID="payout-problem" /> : null}
      {s.problem?.key === 'payout.error.consent' ? (
        <Button label={say('payout.consent.review')} variant="secondary" onPress={() => router.push(href(CONSENT_HREF, { returnTo: '/payout/new' }))} testID="payout-consent" />
      ) : null}
      {s.needsStepUp ? <Banner tone="info" body={say('payout.stepUp')} testID="payout-stepup" /> : null}
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'off' ? <Txt>{say('payout.off')}</Txt> : null}
      {s.mode === 'error' ? (
        <>
          <Txt>{say('common.error.generic')}</Txt>
          <Button label={say('common.retry')} onPress={() => void model.load()} />
        </>
      ) : null}
      {s.mode !== 'ready' || receipt ? null : review ? (
        <Card testID="payout-review">
          {row('payout.name', review.name)}
          <View>
            <Txt variant="caption" tone="secondary">
              {say('payout.iban')}
            </Txt>
            <View style={LTR} testID="payout-review-iban">
              <Txt style={{ writingDirection: 'ltr' }}>{review.iban}</Txt>
            </View>
          </View>
          {row('payout.amount', amount(review.amount))}
          {row('payout.reference', review.reference)}
          <Txt tone="secondary">{say('payout.review.wait')}</Txt>
        </Card>
      ) : (
        <>
          {s.available ? <Txt tone="secondary">{say('payout.available', { amount: amount(s.available) })}</Txt> : null}
          {FIELDS.map((f) => (
            <TextField
              key={f}
              label={say(`payout.${f}`)}
              value={s.form[f]}
              onChangeText={(v) => model.set(f, v)}
              {...(s.errors[f] ? { error: say(s.errors[f]) } : {})}
              keyboardType={f === 'amount' ? 'decimal-pad' : 'default'}
              autoCapitalize={f === 'iban' ? 'characters' : 'sentences'}
              autoCorrect={false}
              autoComplete="off"
              testID={`payout-${f}`}
            />
          ))}
        </>
      )}
      {s.mode === 'ready' && !receipt ? <Button label={say('payout.list.title')} variant="tertiary" onPress={() => router.push('/payout')} testID="payout-list" /> : null}
    </Screen>
  );
}
