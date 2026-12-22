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
import { createPayoutDetailModel, failureKey, stateKey } from './payout.model.ts';

export default function PayoutDetailScreen() {
  const api = useApi();
  const id = useParams()['id'] ?? '';
  const model = useMemo(() => createPayoutDetailModel({ payouts: api.payouts, id, newKey: uuidv7 }), [api, id]);
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const say = (key: CopyKey) => t(key, locale);
  const p = s.mode === 'ready' ? s.payout : undefined;
  const failed = p && ['failed', 'reversed', 'rejected'].includes(p.state);
  const row = (label: CopyKey, value: string) => (
    <View>
      <Txt variant="caption" tone="secondary">
        {say(label)}
      </Txt>
      <Txt>{value}</Txt>
    </View>
  );

  const footer = !p?.cancellable ? undefined : s.asking ? (
    <>
      <Txt>{say('payout.cancel.ask')}</Txt>
      <Button label={say('payout.cancel.yes')} variant="destructive" onPress={() => void model.cancel()} testID="payout-cancel-yes" />
      <Button label={say('payout.cancel.no')} variant="secondary" onPress={model.keep} testID="payout-cancel-no" />
    </>
  ) : (
    <Button label={say('payout.cancel')} variant="secondary" onPress={model.ask} loading={s.busy} testID="payout-cancel" />
  );

  return (
    <Screen title={say('payout.detail.title')} testID="screen-payout-detail" {...(footer ? { footer } : {})}>
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'off' ? <Txt>{say('payout.off')}</Txt> : null}
      {s.mode === 'missing' ? <Txt>{say('payout.detail.missing')}</Txt> : null}
      {s.mode === 'error' ? <Txt>{say('common.error.generic')}</Txt> : null}
      {s.problem && p ? <Banner tone="warning" body={say(s.problem)} testID="payout-problem" /> : null}
      {s.mode === 'error' || (p && s.stale) ? <Button label={say('common.retry')} onPress={() => void model.load()} testID="payout-retry" /> : null}
      {p ? (
        <Card testID="payout-detail">
          <Txt variant="title2">{say(stateKey(p.state))}</Txt>
          {failed ? <Txt>{say(failureKey(p.failureCode))}</Txt> : null}
          {/* A payout with nothing to set aside took nothing, so there is nothing to give back. */}
          {failed && p.failureCode !== 'INSUFFICIENT_FUNDS' ? <Txt>{say('payout.detail.returned')}</Txt> : null}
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
          {p.state === 'cooling_off' && p.scheduledFor ? row('payout.receipt.due', new Date(p.scheduledFor).toLocaleString(intlLocale(locale))) : null}
        </Card>
      ) : null}
    </Screen>
  );
}
