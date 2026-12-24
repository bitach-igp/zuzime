// M25 Club hub: plan entitlements left and the add-ons grid.
import { useEffect, useMemo } from 'react';
import { Platform, Pressable, useWindowDimensions, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Card, EmptyState, IconTile, ListRow, Screen, SectionTitle, Skeleton, Txt, type IconName, type TileTint } from '../../src/components/index.ts';
import { isRtl, t, unitName, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { createHubModel, type HubModel } from './hub.model.ts';

const TILES: Record<string, { name: IconName; tint: TileTint }> = {
  esim: { name: 'smartphone', tint: 'blue' },
  insurance: { name: 'shield-check', tint: 'green' },
  concierge: { name: 'heart-handshake', tint: 'orange' },
};
/** A kind or an entitlement this build has no picture for. */
const OTHER = { name: 'gift', tint: 'pink' } as const;

export default function ClubHubScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createHubModel({ club: api.club, router }), [api, router]);
  return <ClubHubView model={model} />;
}

export function ClubHubView({ model }: { model: HubModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  const { width, fontScale } = useWindowDimensions();
  // Two tiles to a row cut a word in two on a narrow phone or with large text: then each has the row.
  const tileBasis = fontScale > 1.3 || width < 340 ? '100%' : '47%';
  // On native the tile mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  useEffect(() => void model.load(), [model]);
  const nothing = s.status === 'ready' && s.entitlements.length === 0 && s.addons.length === 0 && !s.hasOrders;
  return (
    <Screen title={t('hub.title', locale)} subtitle={t('hub.subtitle', locale)} testID="screen-club-hub">
      {s.status === 'loading' || s.status === 'idle' ? <Skeleton /> : null}
      {s.error ? <Banner tone="warning" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} /> : null}
      {nothing ? <EmptyState title={t('hub.nothing.title', locale)} body={t('hub.nothing.body', locale)} /> : null}
      {s.status === 'ready' && s.entitlements.length > 0 ? (
        <View testID="hub-entitlements" style={{ gap: th.space[3] }}>
          <SectionTitle title={t('hub.entitlements', locale)} />
          <Card>
            {s.entitlements.map((e, i) => (
              <ListRow key={e.key} title={t(e.copyKey, locale)} icon={TILES[e.key.split('.')[0]!] ?? OTHER} {...(e.resetsAt ? { subtitle: t('hub.entitlement.resets', locale, { date: e.resetsAt.slice(0, 10) }) } : {})} trailing={t('hub.entitlement.left', locale, { n: e.remaining, unit: unitName(e.unit, locale) })} last={i === s.entitlements.length - 1} />
            ))}
          </Card>
        </View>
      ) : null}
      {s.status === 'ready' && s.addons.length > 0 ? (
        <View style={{ gap: th.space[3] }}>
          <SectionTitle title={t('hub.addons', locale)} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[3] }}>
            {s.addons.map((a) => (
              <Pressable key={a.kind} accessibilityRole="button" accessibilityLabel={t(`hub.addon.${a.kind}` as CopyKey, locale)} onPress={() => model.open(a.kind)} testID={`addon-${a.kind}`} style={[{ flexBasis: tileBasis, flexGrow: 1 }, webDirection]}>
                <Card>
                  <IconTile {...(TILES[a.kind] ?? OTHER)} />
                  <Txt variant="rowTitle">{t(`hub.addon.${a.kind}` as CopyKey, locale)}</Txt>
                </Card>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {s.hasOrders ? (
        <Card>
          <ListRow title={t('orders.title', locale)} icon={{ name: 'receipt', tint: 'blue' }} onPress={model.openOrders} testID="hub-orders" last />
        </Card>
      ) : null}
    </Screen>
  );
}
