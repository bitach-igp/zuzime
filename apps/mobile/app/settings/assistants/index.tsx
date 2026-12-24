// Assistants: every agent grant with client, scopes and last use; one-tap revoke (T-1006); on request, what it did (T-1878).
import { useEffect, useMemo } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import { useApi } from '../../../src/api.ts';
import { Banner, Button, Card, EmptyState, Icon, Screen, Skeleton, Txt } from '../../../src/components/index.ts';
import { scaledLineHeight } from '../../../src/components/Txt.tsx';
import { useNow } from '../../../src/clock.ts';
import { t, useLocale } from '../../../src/i18n.ts';
import { useStore } from '../../../src/model.ts';
import { useTheme } from '../../../src/theme.ts';
import { createGrantsModel, outcomeCopy, relativeTime, scopeCopy, toolCopy, type GrantActivity, type GrantsModel } from './grants.model.ts';

export default function AssistantsScreen() {
  const api = useApi();
  const model = useMemo(() => createGrantsModel({ grants: api.grants }), [api]);
  return <AssistantsView model={model} />;
}

export function AssistantsView({ model }: { model: GrantsModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const now = useNow();
  const th = useTheme();
  const { fontScale } = useWindowDimensions();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  useEffect(() => void model.load(), [model]);
  return (
    <Screen writing={s.grants.some((g) => g.revoking)} title={t('grants.title', locale)} subtitle={t('grants.subtitle', locale)} testID="screen-assistants">
      {s.status === 'loading' || s.status === 'idle' ? <Skeleton /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="grants-notice" /> : null}
      {s.error ? <Banner tone={s.error === 'grants.rateLimited' ? 'warning' : 'danger'} body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="grants-error" /> : null}
      {s.status === 'ready' && s.grants.length === 0 ? <EmptyState title={t('grants.empty.title', locale)} body={t('grants.empty.body', locale)} /> : null}
      {s.grants.map((g) => {
        const used = relativeTime(g.lastUsedAt, now());
        const connected = relativeTime(g.createdAt, now());
        const activity = s.activity[g.id];
        return (
          <Card key={g.id} testID={`grant-${g.id}`}>
            {/* Client name is text supplied by the agent's metadata: rendered as data only. */}
            <Txt variant="headline">{g.clientName}</Txt>
            {g.clientHost ? (
              <Txt variant="caption" testID={`grant-${g.id}-host`}>
                {t('connect.host', locale, { host: `\u2066${g.clientHost}\u2069` })}
              </Txt>
            ) : null}
            <Txt variant="caption" tone="secondary">
              {g.lastUsedAt ? t('grants.lastUsed', locale, { when: t(used.key, locale, used.vars) }) : t('grants.neverUsed', locale)} · {t('grants.connected', locale, { when: t(connected.key, locale, connected.vars) })}
            </Txt>
            <View style={{ gap: th.space[1] }}>
              <Txt variant="caption" tone="secondary">
                {t('grants.can', locale)}
              </Txt>
              {g.scopes.map((scope) => {
                const c = scopeCopy(scope);
                return (
                  <View key={scope} testID={`grant-${g.id}-scope-${scope}`} style={[{ flexDirection: 'row', alignItems: 'flex-start', gap: th.space[2] }, webDirection]}>
                    {/* In the middle of the first line, at any text size. */}
                    <View style={{ minHeight: scaledLineHeight(th.typography.body.lineHeight, fontScale), justifyContent: 'center' }}>
                      <Icon name="check" size={th.icon.size.sm} color={th.color.icon.muted} />
                    </View>
                    <Txt variant="body" style={{ flex: 1 }}>
                      {t(c.key, locale, c.vars)}
                    </Txt>
                  </View>
                );
              })}
            </View>
            <Button label={t('grants.activity.show', locale)} variant="tertiary" onPress={() => void model.toggleActivity(g.id)} testID={`activity-${g.id}`} />
            {activity ? <Activity id={g.id} list={activity} onMore={() => void model.moreActivity(g.id)} /> : null}
            <Button label={t(g.revoking ? 'grants.revoking' : 'grants.revoke', locale)} variant="destructive" onPress={() => void model.revoke(g.id)} loading={g.revoking} testID={`revoke-${g.id}`} />
          </Card>
        );
      })}
    </Screen>
  );
}

function Activity({ id, list, onMore }: { id: string; list: GrantActivity; onMore: () => void }) {
  const locale = useLocale();
  const now = useNow();
  const th = useTheme();
  return (
    <View testID={`grant-${id}-activity`} style={{ gap: th.space[3] }}>
      {list.items.map((call, i) => {
        const when = relativeTime(call.at, now());
        const outcome = outcomeCopy(call.outcome);
        return (
          // Calls have no id of their own, and the list only grows at its end.
          <View key={i} testID={`grant-${id}-call-${i}`}>
            <Txt variant="body">{t(toolCopy(call.tool, call.outcome), locale)}</Txt>
            <Txt variant="caption" tone="secondary">
              {outcome ? `${t(outcome, locale)} · ` : ''}
              {t(when.key, locale, when.vars)}
            </Txt>
          </View>
        );
      })}
      {list.loading && list.items.length === 0 ? <Skeleton /> : null}
      {!list.loading && !list.error && list.items.length === 0 ? (
        <Txt variant="caption" tone="secondary" testID={`grant-${id}-activity-empty`}>
          {t('grants.activity.empty', locale)}
        </Txt>
      ) : null}
      {list.error ? <Banner tone={list.error === 'grants.rateLimited' ? 'warning' : 'danger'} body={t(list.error, locale)} action={{ label: t('common.retry', locale), onPress: onMore }} testID={`grant-${id}-activity-error`} /> : null}
      {list.cursor !== undefined && !list.error ? <Button label={t('grants.activity.more', locale)} variant="tertiary" onPress={onMore} loading={list.loading} testID={`activity-more-${id}`} /> : null}
    </View>
  );
}
