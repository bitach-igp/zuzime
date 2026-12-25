// M31 "Write to us" (T-1859, REQ-MKT-001): the member's help cases and a form for a new one. The list reads with the flag off too.
import { useEffect, useMemo } from 'react';
import { AppState } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { subjectOf, useApi } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, TextField, Txt, type IconName, type TileTint } from '../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { emergencyAvailable, useSupport } from '../../src/support.ts';
import { createCasesModel, KINDS, MAX_MESSAGE, messageLength, type CasesModel } from './cases.model.ts';

const KIND_ICON: Record<(typeof KINDS)[number], { name: IconName; tint: TileTint }> = {
  help: { name: 'heart-handshake', tint: 'green' },
  lost_card: { name: 'credit-card', tint: 'orange' },
  travel: { name: 'calendar-days', tint: 'blue' },
};

/** What both case screens build their model from. */
export function useCaseDeps() {
  const api = useApi();
  const session = useSession();
  return useMemo(
    () => ({
      help: api.help,
      club: api.club,
      newKey: uuidv7,
      account: () => {
        const token = session.accessToken();
        return token === undefined ? undefined : (subjectOf(token) ?? 'signed-in');
      },
    }),
    [api, session],
  );
}

export default function CasesScreen() {
  const deps = useCaseDeps();
  const router = useRouter();
  const model = useMemo(() => createCasesModel({ ...deps, router }), [deps, router]);
  return <CasesView model={model} />;
}

export function CasesView({ model }: { model: CasesModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const support = useSupport();
  useEffect(() => {
    const front = (state: string | null | undefined) => state !== 'background' && state !== 'inactive';
    model.setForeground(front(AppState.currentState));
    model.start();
    const sub = AppState.addEventListener('change', (state) => model.setForeground(front(state)));
    return () => {
      sub.remove();
      model.stop();
    };
  }, [model]);
  const length = messageLength(s.text);
  return (
    <Screen writing={s.sending} title={t('helpCases.title', locale)} testID="screen-help-cases">
      {s.loadError ? <Banner tone="danger" body={t(s.loadError, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="cases-load-error" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="cases-error" /> : null}
      {s.status === 'loading' ? <Skeleton /> : null}
      {s.form ? (
        <Card testID="cases-form">
          <Txt>{t('helpCases.form.warning', locale)}</Txt>
          <Txt>{t(emergencyAvailable(support) ? 'helpCases.form.emergency' : 'helpCases.form.emergencyLocal', locale)}</Txt>
          {KINDS.map((k, i) => (
            <ListRow key={k} title={t(`helpCases.kind.${k}`, locale)} selected={s.kind === k} onPress={() => model.setKind(k)} last={i === KINDS.length - 1} testID={`cases-kind-${k}`} />
          ))}
          {s.kind === 'lost_card' ? <Button label={t('helpCases.form.card', locale)} variant="secondary" onPress={() => router.push('/card')} testID="cases-card" /> : null}
          <TextField
            label={t('helpCases.message', locale)}
            value={s.text}
            onChangeText={model.setText}
            multiline
            editable={!s.sending}
            helper={t('helpCases.count', locale, { count: length, max: MAX_MESSAGE })}
            {...(length > MAX_MESSAGE ? { error: t('helpCases.error.invalid', locale) } : {})}
            testID="cases-message"
          />
          <Button
            label={t(s.failed === s.text.trim() ? 'common.retry' : 'helpCases.send', locale)}
            onPress={() => void model.send()}
            loading={s.sending}
            disabled={length < 1 || length > MAX_MESSAGE}
            testID="cases-send"
          />
        </Card>
      ) : s.writable ? (
        <Button label={t('helpCases.new', locale)} onPress={model.openForm} testID="cases-new" />
      ) : null}
      {s.status === 'ready' && s.items.length === 0 ? <Txt tone="secondary">{t('helpCases.empty', locale)}</Txt> : null}
      {s.items.length > 0 ? (
        <Card>
          {s.items.map((c, i) => (
            <ListRow
              key={c.id}
              title={t(`helpCases.kind.${c.kind}`, locale)}
              icon={KIND_ICON[c.kind] ?? KIND_ICON.help}
              subtitle={`${t(`helpCases.state.${c.state}`, locale)} · ${new Date(c.openedAt).toLocaleDateString(intlLocale(locale))}`}
              onPress={() => router.push(`/help/case?id=${encodeURIComponent(c.id)}`)}
              last={i === s.items.length - 1}
              testID={`case-${c.id}`}
            />
          ))}
        </Card>
      ) : null}
      {s.nextCursor ? <Button label={t('helpCases.more', locale)} variant="secondary" onPress={() => void model.more()} loading={s.loadingMore} testID="cases-more" /> : null}
    </Screen>
  );
}
