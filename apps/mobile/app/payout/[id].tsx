// One payout (T-1776, REQ-PO-001, REQ-PO-002): what the server says about it, and Cancel while it says it can be cancelled.
// Only the last four digits of the account are shown; the server's failure code only picks one of our lines.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { format, fromWire, uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { createPayoutDetailModel, headingKey, outcomeKeys, whenText } from './payout.model.ts';

export default function PayoutDetailScreen() {
  const api = useApi();
  const params = useParams();
  const id = params['id'] ?? '';
  // Just asked for on the form (T-1958): "Done", in every state. The value chooses the button and nothing else.
  const fromForm = params['from'] === 'new';
  const leave = useFlowEnd(fromForm ? { href: FLOW_HOME } : {});
  const model = useMemo(() => createPayoutDetailModel({ payouts: api.payouts, id, newKey: uuidv7 }), [api, id]);
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const say = (key: CopyKey) => t(key, locale);
  const p = s.mode === 'ready' ? s.payout : undefined;
  const row = (label: CopyKey, value: string) => (
    <View>
      <Txt variant="caption" tone="secondary">
        {say(label)}
      </Txt>
      <Txt>{value}</Txt>
    </View>
  );

  // Never on an earlier read that could not be renewed (T-2206).
  const cancel = !p?.cancellable || s.stale ? undefined : s.asking ? (
    <>
      <Txt>{say('payout.cancel.ask')}</Txt>
      <Button label={say('payout.cancel.yes')} variant="destructive" onPress={() => void model.cancel()} testID="payout-cancel-yes" />
      <Button label={say('payout.cancel.no')} variant="secondary" onPress={model.keep} testID="payout-cancel-no" />
    </>
  ) : (
    <Button label={say('payout.cancel')} variant="secondary" onPress={model.ask} loading={s.busy} testID="payout-cancel" />
  );
  const footer = fromForm ? (
    <>
      <Button label={say('common.done')} onPress={leave} testID="flow-done" />
      {cancel}
    </>
  ) : (
    cancel
  );

  return (
    <Screen writing={s.busy} title={say('payout.detail.title')} testID="screen-payout-detail" {...(footer ? { footer } : {})}>
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'off' ? <Txt>{say('payout.off')}</Txt> : null}
      {s.mode === 'missing' ? <Txt>{say('payout.detail.missing')}</Txt> : null}
      {s.mode === 'error' ? <Txt>{say('common.error.generic')}</Txt> : null}
      {s.problem && p ? <Banner tone="warning" body={say(s.problem)} testID="payout-problem" /> : null}
      {s.mode === 'error' || (p && s.stale && !s.busy) ? <Button label={say('common.retry')} onPress={() => void model.load()} testID="payout-retry" /> : null}
      {p ? (
        <Card testID="payout-detail">
          <Txt variant="title2">{say(headingKey(p))}</Txt>
          {outcomeKeys(p).map((key) => (
            <Txt key={key}>{say(key)}</Txt>
          ))}
          {row('payout.amount', format(fromWire(p.amount), intlLocale(locale)))}
          {row('payout.name', p.payee.name)}
          <View>
            <Txt variant="caption" tone="secondary">
              {say('payout.detail.last4')}
            </Txt>
            {/* Digits read left to right in Hebrew too. */}
            <View style={{ direction: 'ltr' }} testID="payout-last4">
              <Txt style={{ writingDirection: 'ltr' }}>{p.payee.ibanLast4.slice(-4)}</Txt>
            </View>
          </View>
          {row('payout.reference', p.reference)}
          {row('payout.detail.created', whenText(p.createdAt, locale))}
          {p.state === 'cooling_off' && p.scheduledFor ? row('payout.receipt.due', whenText(p.scheduledFor, locale)) : null}
        </Card>
      ) : null}
    </Screen>
  );
}
