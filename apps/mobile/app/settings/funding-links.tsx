// Settings, "Funding links" (T-1374, REQ-WAL-015): two lists (who supports you, whom you support), each row ended in one step after a
// confirm sentence, and a button to invite. Names are untrusted text shown as text only. No amount, account, card, phone or email.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { createFundingLinksEntryModel, createFundingLinksModel, type FundingLinkRow, type FundingLinkSection, type FundingLinksEntryModel, type FundingLinksModel } from './funding-links.model.ts';

export function useFundingLinksModel(): FundingLinksModel {
  const api = useApi();
  const router = useRouter();
  return useMemo(() => createFundingLinksModel({ fundingLinks: api.fundingLinks, router }), [api, router]);
}

export default function FundingLinksScreen() {
  return <FundingLinksView model={useFundingLinksModel()} />;
}

const day = (iso: string, locale: Locale): string => new Date(iso).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function FundingLinksView({ model }: { model: FundingLinksModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  const title = t('fundingLinks.title', locale);

  if (s.mode === 'loading') {
    return (
      <Screen title={title} testID="screen-funding-links">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={title} testID="screen-funding-links-off">
        <Txt tone="secondary" testID="funding-links-off">
          {t('perDiem.off', locale)}
        </Txt>
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={title} testID="screen-funding-links-error" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="funding-links-retry" />}>
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} testID="funding-links-error" />
      </Screen>
    );
  }

  const empty = s.funders.length === 0 && s.funded.length === 0;
  const nameOf = (r: FundingLinkRow) => (r.name?.trim() ? r.name : t('link.someone', locale));
  const confirming = [...s.funders, ...s.funded].find((r) => r.linkId === s.confirming);
  const section = (key: FundingLinkSection, rows: FundingLinkRow[], heading: 'fundingLinks.supportsYou' | 'fundingLinks.youSupport') =>
    rows.length === 0 ? null : (
      <View style={{ gap: th.space[2] }}>
        <SectionTitle title={t(heading, locale)} small testID={`funding-links-${key}-title`} />
        <Card>
          {rows.map((r, i) => (
            <ListRow
              key={r.linkId}
              title={t('fundingLinks.row', locale, { name: nameOf(r), date: day(r.since, locale) })}
              {...(s.confirming === r.linkId ? {} : { onPress: () => model.askEnd(r.linkId), accessibilityLabel: `${nameOf(r)}. ${t('fundingLinks.end', locale)}` })}
              last={i === rows.length - 1}
              testID={`funding-links-${key}-${i}`}
            />
          ))}
        </Card>
      </View>
    );

  return (
    <Screen writing={s.busy !== undefined} title={title} testID="screen-funding-links" footer={<Button label={t('fundingLinks.invite', locale)} onPress={model.invite} testID="funding-links-invite" />}>
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="funding-links-error" /> : null}
      {s.confirming ? (
        <Card testID="funding-links-confirm">
          {confirming ? (
            <Txt variant="headline" testID="funding-links-confirm-name">
              {t('fundingLinks.endConfirmName', locale, { name: nameOf(confirming) })}
            </Txt>
          ) : null}
          <Txt testID="funding-links-confirm-sentence">{t('fundingLinks.endConfirm', locale)}</Txt>
          <Button label={t('fundingLinks.end', locale)} variant="destructive" onPress={() => void model.confirmEnd()} loading={s.busy !== undefined} testID="funding-links-end" />
          <Button label={t('common.cancel', locale)} variant="secondary" onPress={model.cancelEnd} disabled={s.busy !== undefined} testID="funding-links-cancel" />
        </Card>
      ) : null}
      {empty ? <EmptyState title={title} body={t('fundingLinks.empty', locale)} /> : null}
      {section('funders', s.funders, 'fundingLinks.supportsYou')}
      {section('funded', s.funded, 'fundingLinks.youSupport')}
    </Screen>
  );
}

/** The row Settings shows while `wallet.funderLink` is on; absent otherwise (and until the capabilities are read). */
export function FundingLinksRow({ model }: { model: FundingLinksEntryModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  if (!s.visible) return null;
  return (
    <Card>
      <ListRow title={t('fundingLinks.title', locale)} onPress={model.open} last testID="settings-funding-links" />
    </Card>
  );
}

export function SettingsFundingLinksRow() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createFundingLinksEntryModel({ capabilities: () => api.club.getCapabilities(), router }), [api, router]);
  return <FundingLinksRow model={model} />;
}
