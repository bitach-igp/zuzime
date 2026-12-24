// M13 recipient: a phone number or member id typed, a number picked with the phone's contact picker, or
// a scanned code. A picked number is shown in the field and looked up only on Continue (T-1921); no
// contact name is read. The server resolves and verifies the member.
import { useEffect } from 'react';
import { Banner, Button, Screen, TextField } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { PayErrorBanner, PerDiemNotice, usePayModel } from './index.tsx';
import type { PayModel } from './pay.model.ts';

export default function RecipientScreen() {
  return <RecipientView model={usePayModel()} />;
}

export function RecipientView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => {
    void model.loadOffers();
    return () => model.leave();
  }, [model]);
  // T-1281: the help names a way only where its button is on the screen.
  const helper = s.canScan ? (s.canPickContact ? 'pay.recipient.helper' : 'pay.recipient.helper.noContacts') : s.canPickContact ? 'pay.recipient.helper.noScan' : 'pay.recipient.helper.typed';
  return (
    <Screen writing={s.busy} title={t('pay.recipient.title', locale)} testID="screen-pay-recipient" footer={<Button label={t('common.continue', locale)} onPress={model.goAmount} disabled={!s.recipient.trim()} testID="recipient-continue" />}>
      <PerDiemNotice model={model} />
      {s.error ? <PayErrorBanner error={s.error} testID="recipient-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="recipient-notice" /> : null}
      <TextField label={t('pay.recipient.label', locale)} helper={t(helper, locale)} value={s.recipient} onChangeText={model.setRecipient} autoCapitalize="none" autoCorrect={false} testID="recipient-input" />
      {s.canInvite ? <Button label={t('pay.invite.cta', locale)} variant="secondary" onPress={() => void model.inviteRecipient()} disabled={s.busy} testID="recipient-invite" /> : null}
      {s.canPickContact ? <Button label={t('pay.recipient.contacts', locale)} variant="secondary" onPress={() => void model.pickContact()} testID="recipient-contacts" /> : null}
      {s.canScan ? <Button label={t('pay.recipient.scan', locale)} variant="secondary" onPress={() => void model.scan()} testID="recipient-scan" /> : null}
    </Screen>
  );
}
