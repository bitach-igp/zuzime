// One help case (T-1859, REQ-MKT-001): its messages and, while it is open, a reply. Read again every 15 seconds while this screen
// is open and in front. A message is untrusted text: plain text only, nothing in it is tappable.
import { useEffect, useMemo } from 'react';
import { AppState, Platform, View } from 'react-native';
import { Banner, Button, Card, Screen, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { createCaseModel, MAX_MESSAGE, messageLength, plainText, type CaseModel } from './cases.model.ts';
import { useCaseDeps } from './cases.tsx';

/**
 * In a message that reads right to left, a phone number written with spaces is drawn group by group from the right. Held left to
 * right (T-1951); a message that reads left to right, and the spoken text, stay as they came.
 */
const ltrNumbers = (body: string): string => (/^[^\p{L}]*[\p{Script=Hebrew}\p{Script=Arabic}]/u.test(body) ? body.replace(/\+?\d(?:[\d ()-]*\d)+/g, '\u2066$&\u2069') : body);

/** The message's own direction, from its first letter. A browser needs its own word for it. */
const OWN_DIRECTION = (Platform.OS === 'web' ? { unicodeBidi: 'plaintext' } : { writingDirection: 'auto' }) as object;

export default function CaseScreen() {
  const deps = useCaseDeps();
  const id = useParams()['id'];
  const model = useMemo(() => createCaseModel({ ...deps, id }), [deps, id]);
  return <CaseView model={model} />;
}

export function CaseView({ model }: { model: CaseModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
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
  const thread = s.thread;
  return (
    <Screen writing={s.sending} title={thread ? t(`helpCases.kind.${thread.kind}`, locale) : t('helpCases.title', locale)} {...(thread ? { subtitle: t(`helpCases.state.${thread.state}`, locale) } : {})} testID="screen-help-case">
      {s.status === 'loading' ? <Skeleton /> : null}
      {s.status === 'notFound' ? <Banner tone="info" body={t('helpCases.notFound', locale)} testID="case-not-found" /> : null}
      {s.status === 'error' && s.loadError ? <Banner tone="danger" body={t(s.loadError, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="case-load-error" /> : null}
      {/* On native the messages mirror with I18nManager; react-native-web needs the direction. */}
      {thread?.messages.length ? (
        <View style={[{ gap: th.space[3] }, Platform.OS === 'web' ? { direction: locale === 'he' ? 'rtl' : 'ltr' } : null]}>
          {thread.messages.map((m, i) => {
        const who = t(`helpCases.from.${m.from}`, locale);
        const body = plainText(m.text);
        const at = new Date(m.at).toLocaleString(intlLocale(locale), { dateStyle: 'short', timeStyle: 'short' });
        return (
          <View
            key={`${m.at}-${i}`}
            accessible
            accessibilityLabel={`${who}. ${body}. ${at}`}
            testID={`case-message-${i}`}
            style={{
              alignSelf: m.from === 'member' ? 'flex-end' : 'flex-start',
              maxWidth: '85%',
              gap: th.space[1],
              padding: th.space[3],
              borderRadius: th.radius.lg,
              backgroundColor: m.from === 'member' ? th.color.action.primarySubtle : th.color.bg.surface,
              overflow: 'hidden',
            }}
          >
            <Txt variant="caption" tone="secondary">{who}</Txt>
            <Txt dataDetectorType="none" style={[{ flexShrink: 1 }, OWN_DIRECTION]}>{ltrNumbers(body)}</Txt>
            <Txt variant="caption" tone="secondary">{at}</Txt>
          </View>
        );
      })}
        </View>
      ) : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="case-error" /> : null}
      {model.canReply() ? (
        <Card testID="case-reply">
          <Txt>{t('helpCases.form.warning', locale)}</Txt>
          <TextField
            label={t('helpCases.reply', locale)}
            value={s.text}
            onChangeText={model.setText}
            multiline
            editable={!s.sending}
            helper={t('helpCases.count', locale, { count: length, max: MAX_MESSAGE })}
            {...(length > MAX_MESSAGE ? { error: t('helpCases.error.invalid', locale) } : {})}
            testID="case-message"
          />
          <Button
            label={t(s.failed === s.text.trim() ? 'common.retry' : 'helpCases.send', locale)}
            onPress={() => void model.send()}
            loading={s.sending}
            disabled={length < 1 || length > MAX_MESSAGE}
            testID="case-send"
          />
        </Card>
      ) : thread && (thread.state === 'resolved' || thread.state === 'closed') ? (
        <Txt tone="secondary" testID="case-closed">{t('helpCases.closed', locale)}</Txt>
      ) : null}
    </Screen>
  );
}
