// P05 family dashboard (T-0535): a card per member the funder pays for, balance in dollars first with shekels one tap
// away, last spend and the membership's state, Add money; invited members with Send again; empty offers an invite.
import { useEffect, useMemo } from 'react';
import { Platform, useWindowDimensions, type TextStyle } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { Person } from '../../src/components/Person.tsx';
import { scaledLineHeight } from '../../src/components/Txt.tsx';
import { fitFontSize } from '../../src/fit-text.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { useWholeWords, WHOLE_WORDS } from '../../src/whole-words.ts';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { fmt } from './plans.model.ts';
import { createFamilyModel, statusKey, type FamilyModel } from './family.model.ts';

/** For a browser; a plain object, so that it is written on the element and wins over react-native-web's own wrapping. */
const ONE_LINE = { whiteSpace: 'nowrap' } as TextStyle;

/** An amount on its card's line: smaller as far as it takes to stay whole, never broken inside the number. */
function Balance({ text, testID }: { text: string; testID: string }) {
  const th = useTheme();
  const ref = useWholeWords();
  const { width, fontScale } = useWindowDimensions();
  const type = th.typography.title1;
  const size = fitFontSize({ text, base: type.fontSize, width: width - 2 * th.layout.gutter.mobile - 2 * th.space[4], fontScale, min: 1 });
  return (
    <Txt ref={ref} variant="title1" tabular testID={testID} style={[{ fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale) }, WHOLE_WORDS, Platform.OS === 'web' ? ONE_LINE : null]}>
      {text}
    </Txt>
  );
}

export default function FamilyScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createFamilyModel({ funder: api.funder, router }), [api, router]);
  return <FamilyView model={model} openBilling={() => router.push('/funder/billing')} />;
}

/** P13 (T-0311) is one tap from the family dashboard. */
export function FamilyView({ model, openBilling }: { model: FamilyModel; openBilling?: () => void }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);

  if (s.mode === 'loading') {
    return (
      <Screen title={t('family.title', locale)} testID="screen-family">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={t('family.title', locale)} testID="screen-family-off">
        <EmptyState title={t('funder.off.title', locale)} body={t('family.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={t('family.title', locale)} testID="screen-family-error" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="family-retry" />}>
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'empty') {
    return (
      <Screen title={t('family.title', locale)} testID="screen-family-empty">
        <EmptyState title={t('family.empty.title', locale)} body={t('family.empty.body', locale)} action={<Button label={t('family.invite', locale)} onPress={model.inviteSomeone} testID="family-invite" />} />
      </Screen>
    );
  }
  const other = s.shown === 'USD' ? 'ILS' : 'USD';
  return (
    <Screen writing={s.busy} title={t('family.title', locale)} testID="screen-family" footer={<Button label={t('family.invite', locale)} variant="secondary" onPress={model.inviteSomeone} testID="family-invite" />}>
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="family-notice" /> : null}
      <Button label={t('family.showIn', locale, { currency: other })} variant="tertiary" onPress={model.toggleCurrency} testID="family-currency" />
      {openBilling ? <Button label={t('billing.entry', locale)} variant="tertiary" onPress={openBilling} testID="family-billing" /> : null}
      {s.members.map((m) => {
        const status = statusKey(m);
        return (
          <Card key={m.partyId} testID={`family-member-${m.partyId}`}>
            {/* The member's own display name, its own run: a closing period stays after the initial in Hebrew. */}
            <Person name={m.name} title={isolate(oneLine(m.name))} testID={`family-person-${m.partyId}`} />
            <Balance text={fmt(m.balances[s.shown], locale)} testID={`family-balance-${m.partyId}`} />
            {status ? <Txt tone="secondary">{t(status, locale)}</Txt> : null}
            <Txt tone="secondary">{m.lastSpend ? t('family.lastSpend', locale, { amount: fmt(m.lastSpend.amount, locale), date: new Date(m.lastSpend.at).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short' }) }) : t('family.noSpend', locale)}</Txt>
            <Button label={t('family.addMoney', locale)} variant="secondary" onPress={() => model.addMoney(m.partyId)} testID={`family-add-${m.partyId}`} />
            <Button label={t('family.open', locale)} variant="tertiary" onPress={() => model.open(m.partyId)} testID={`family-open-${m.partyId}`} />
          </Card>
        );
      })}
      {s.invited.map((i) => (
        <Card key={i.inviteId} testID={`family-invited-${i.inviteId}`}>
          {/* The name the funder typed, its own run. */}
          <Person name={i.name} title={isolate(oneLine(i.name))} subtitle={t('family.inviteSent', locale)} testID={`family-person-${i.inviteId}`} />
          <Button label={t('funder.invite.resend', locale)} variant="tertiary" onPress={() => void model.resend(i.inviteId)} disabled={s.busy} testID={`family-resend-${i.inviteId}`} />
        </Card>
      ))}
    </Screen>
  );
}
