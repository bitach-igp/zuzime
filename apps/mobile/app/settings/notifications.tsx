// Settings, Notifications (T-1844): see notifications.model.ts. The view takes a model so tests drive it without the app.
import { useEffect, useMemo, useState } from 'react';
import { useApi, type NotificationPreferences } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, Toggle, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { createNotificationsModel, offeredZone, RECEIVE, timeOptions, type NotificationsModel } from './notifications.model.ts';

export default function NotificationsScreen() {
  const api = useApi();
  const model = useMemo(() => createNotificationsModel({ notificationPreferences: api.notificationPreferences }), [api]);
  return <NotificationsView model={model} />;
}

/** "23:00" as the screen's language writes a time of day: 12 hours in English, 24 in Hebrew. */
const clock = (hhmm: string, locale: Locale): string => new Date(`2000-01-01T${hhmm}:00Z`).toLocaleTimeString(intlLocale(locale), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

const LANGUAGES: readonly NotificationPreferences['language'][] = [null, 'en', 'he'];
const ENDS = [
  { end: 'start', other: 'end', label: 'notifications.quiet.from', testID: 'notifications-from' },
  { end: 'end', other: 'start', label: 'notifications.quiet.to', testID: 'notifications-to' },
] as const;

export function NotificationsView({ model }: { model: NotificationsModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const [picking, setPicking] = useState<'start' | 'end'>();
  useEffect(() => void model.load(), [model]);
  const p = s.status === 'ready' ? s.prefs : undefined;
  const zone = offeredZone(s);
  const busy = (control: (typeof s.busy)[number]) => s.busy.includes(control);

  const languageLabel = (value: NotificationPreferences['language']): string => {
    if (value) return t(`notifications.language.${value}`, locale);
    // With a choice stored, the effective language is that choice and says nothing about the agreements.
    if (p?.language) return t('notifications.language.same', locale);
    return t('notifications.language.sameAs', locale, { language: t(`notifications.language.${p?.effectiveLanguage ?? 'en'}`, locale) });
  };

  return (
    <Screen writing={s.busy.length > 0} title={t('notifications.title', locale)} testID="screen-notifications">
      {s.status === 'loading' || s.status === 'idle' ? <Skeleton /> : null}
      {s.status === 'error' ? <Banner tone="danger" body={t('common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="notifications-load-error" /> : null}
      {p && s.error ? <Banner tone="danger" body={t(s.error, locale)} {...(s.error === 'notifications.unconfirmed' ? { action: { label: t('common.retry', locale), onPress: () => void model.load() } } : {})} testID="notifications-error" /> : null}
      {p && s.busy.length ? (
        <Txt tone="secondary" testID="notifications-saving">
          {t('notifications.saving', locale)}
        </Txt>
      ) : null}
      {p ? (
        <>
          <Card>
            <Txt variant="headline">{t('notifications.language.title', locale)}</Txt>
            <Txt tone="secondary">{t('notifications.language.hint', locale)}</Txt>
            {LANGUAGES.map((value, i) => (
              <ListRow
                key={value ?? 'same'}
                title={languageLabel(value)}
                trailing={p.language === value ? '✓' : ''}
                accessibilityState={{ selected: p.language === value, busy: busy('language'), disabled: busy('language') }}
                onPress={() => void model.setLanguage(value)}
                last={i === LANGUAGES.length - 1}
                testID={`notifications-language-${value ?? 'same'}`}
              />
            ))}
          </Card>
          <Card>
            <Toggle label={t('notifications.quiet.title', locale)} hint={t('notifications.quiet.hint', locale)} value={p.quietHours !== null} disabled={busy('quiet')} onChange={(on) => void model.setQuiet(on)} testID="notifications-quiet" />
            {p.quietHours
              ? ENDS.map(({ end, label, testID }) => {
                  const q = p.quietHours!;
                  const shown = clock(q[end], locale);
                  return (
                    <ListRow
                      key={end}
                      title={t(label, locale)}
                      trailing={shown}
                      accessibilityLabel={`${t(label, locale)}. ${shown}`}
                      accessibilityState={{ busy: busy('quiet'), disabled: busy('quiet') }}
                      onPress={() => setPicking(picking === end ? undefined : end)}
                      testID={testID}
                    />
                  );
                })
              : null}
            {p.quietHours && picking && !busy('quiet')
              ? timeOptions(p.quietHours[picking], p.quietHours[ENDS.find((e) => e.end === picking)!.other]).map((value) => (
                  <ListRow
                    key={value}
                    title={clock(value, locale)}
                    trailing={p.quietHours![picking] === value ? '✓' : ''}
                    accessibilityState={{ selected: p.quietHours![picking] === value }}
                    onPress={() => {
                      setPicking(undefined);
                      void model.setTime(picking, value);
                    }}
                    testID={`notifications-time-${value}`}
                  />
                ))
              : null}
            {p.quietHours ? (
              <Txt variant="caption" tone="secondary" testID="notifications-zone">
                {t('notifications.quiet.zone', locale, { zone: p.timeZone })}
              </Txt>
            ) : null}
            {p.quietHours && zone ? <Button variant="tertiary" label={t('notifications.quiet.useZone', locale, { zone })} loading={busy('zone')} onPress={() => void model.useZone()} testID="notifications-use-zone" /> : null}
          </Card>
          <Card>
            <Txt variant="headline">{t('notifications.receive.title', locale)}</Txt>
            <Txt tone="secondary">{t('notifications.receive.hint', locale)}</Txt>
            {RECEIVE.map((c) => (
              <Toggle key={c} label={t(`notifications.receive.${c}`, locale)} value={!p.optOut.includes(c)} disabled={busy(c)} onChange={(on) => void model.setReceive(c, on)} testID={`notifications-receive-${c}`} />
            ))}
          </Card>
          <Txt variant="caption" tone="secondary" testID="notifications-always-on">
            {t('notifications.alwaysOn', locale)}
          </Txt>
        </>
      ) : null}
    </Screen>
  );
}
