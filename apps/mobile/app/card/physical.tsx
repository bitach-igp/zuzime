// M22 physical card order: a US or Israeli address, validated field by field, sent to the processor
// once and never kept on the phone or the API: it lives in the form's state until the order lands or the
// screen closes. The form shows only while physical cards are on and none is held.
import { useEffect } from 'react';
import { Banner, Button, Screen, Skeleton, TextField, Toggle } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { CONSENT_HREF } from '../../src/consent.ts';
import { useStore } from '../../src/model.ts';
import { finish, href, useRouter } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { holdsPhysical, type AddressForm, type CardModel } from './card.model.ts';
import { useCardModel } from './index.tsx';

export default function PhysicalCardScreen() {
  return <PhysicalCardView model={useCardModel()} />;
}

const FIELDS: { key: keyof AddressForm; label: 'card.physical.name' | 'card.physical.line1' | 'card.physical.line2' | 'card.physical.city' | 'card.physical.region' | 'card.physical.postalCode' }[] = [
  { key: 'name', label: 'card.physical.name' },
  { key: 'line1', label: 'card.physical.line1' },
  { key: 'line2', label: 'card.physical.line2' },
  { key: 'city', label: 'card.physical.city' },
  { key: 'region', label: 'card.physical.region' },
  { key: 'postalCode', label: 'card.physical.postalCode' },
];

export function PhysicalCardView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => () => model.close(), [model]);
  useEffect(() => void (s.mode === 'loading' && model.load()), [model, s.mode]);
  const a = s.address;
  const done = s.notice === 'card.physical.ordered';
  const held = holdsPhysical(s.cards);
  // Ordered ends the flow (T-1958): "Back", and the phone's back, leave nothing of it behind.
  const leave = useFlowEnd(done ? { href: '/card' } : {});
  const earlier = s.earlier ? <Banner tone="info" body={t('card.physical.earlier', locale)} testID="physical-earlier" /> : null;
  if (s.mode === 'loading' || s.mode === 'error' || done || !s.physicalOn || held) {
    return (
      <Screen writing={s.busy && s.orderKey !== undefined} title={t('card.physical.title', locale)} testID="screen-card-physical" footer={<Button label={t('common.back', locale)} variant="secondary" onPress={done ? leave : () => finish(router, '/card')} testID="physical-back" />}>
        {s.mode === 'loading' ? null : earlier}
        {s.mode === 'loading' ? (
          <Skeleton />
        ) : s.mode === 'error' ? (
          s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="physical-error" /> : null
        ) : done ? (
          <Banner tone="success" body={t('card.physical.ordered', locale)} testID="physical-notice" />
        ) : !s.physicalOn ? (
          <Banner tone="info" body={t('card.physical.unavailable', locale)} testID="physical-unavailable" />
        ) : (
          <Banner tone="info" body={t('card.physical.exists', locale)} testID="physical-exists" />
        )}
      </Screen>
    );
  }
  return (
    <Screen writing={s.busy && s.orderKey !== undefined} title={t('card.physical.title', locale)} subtitle={t('card.physical.subtitle', locale)} testID="screen-card-physical" footer={<Button label={t('card.physical.order', locale)} onPress={() => void model.orderPhysical()} loading={s.busy} testID="physical-order" />}>
      {s.error ? <Banner tone="danger" body={t(s.error, locale, s.errorVars)} testID="physical-error" /> : null}
      {s.error === 'payout.error.consent' ? <Button label={t('payout.consent.review', locale)} variant="secondary" onPress={() => router.push(href(CONSENT_HREF, { returnTo: '/card/physical' }))} testID="physical-consent" /> : null}
      {s.error === 'card.physical.unread' ? <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.checkCards()} loading={s.busy} testID="physical-reread" /> : null}
      {earlier}
      <Toggle label={t('card.physical.country.US', locale)} hint={t('card.physical.country', locale)} value={a.country === 'US'} onChange={(v) => model.setAddress({ country: v ? 'US' : 'IL' })} disabled={Boolean(s.orderKey)} testID="physical-country" />
      {FIELDS.filter((f) => f.key !== 'region' || a.country === 'US').map((f) => (
        <TextField key={f.key} label={t(f.label, locale)} value={a[f.key]} onChangeText={(v) => model.setAddress({ [f.key]: v })} {...(s.fieldError?.field === f.key ? { error: t(s.fieldError.key, locale, { field: t(f.label, locale) }) } : {})} autoCapitalize={f.key === 'postalCode' ? 'characters' : 'words'} autoCorrect={false} autoComplete="off" editable={!s.orderKey} testID={`physical-${f.key}`} />
      ))}
    </Screen>
  );
}
