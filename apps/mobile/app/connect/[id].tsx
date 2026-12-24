// "Connect an assistant" (T-1017): who is asking, each scope in plain words grouped by what it allows, and
// Connect (passkey) or Not now. The assistant's name and home page are its own words: shown as text, and the
// home page is not a link. See connect.model.ts. T-1951: a kept scope is a selected row, each tier's title stands over its rows, and
// the assistant's words are their own runs without direction controls, the address left to right. T-1971: the
// card says that they are its own words, and gives its host apart from them. T-1276: with assistants off, or
// once answered, a line says so in place of the request.
import { useContext, useEffect, useMemo } from 'react';
import { Linking, Platform, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { ConsentGateContext } from '../../src/consent.ts';
import { createRefusals } from '../../src/refusals.ts';
import { useTheme } from '../../src/theme.ts';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { createConnectModel, groups, SCOPE_WORDS, type ConnectModel } from './connect.model.ts';

export default function ConnectScreen() {
  const api = useApi();
  const id = useParams()['id'] ?? '';
  // The decision goes back to the assistant in this same page on the web, as OAuth expects; a new tab would leave
  // the member looking at the consent screen. On a phone, the system opens the assistant's link.
  const open = (url: string) => (Platform.OS === 'web' ? globalThis.location.assign(url) : void Linking.openURL(url));
  const router = useRouter();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  const model = useMemo(() => createConnectModel({ refusals: createRefusals({ gate, router, locale }), agent: api.agent, capabilities: () => api.club.getCapabilities(), id, open }), [api, id, router, gate, locale]);
  return <ConnectView model={model} />;
}

export function ConnectView({ model }: { model: ConnectModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  useEffect(() => model.attach(), [model]);
  const r = s.request;
  const offered = r ? { ...r, scopes: r.scopes.filter((x) => !s.notOffered?.includes(x.scope)) } : undefined;
  // What a press of Connect or Not now answers. When the request is shown they stand beside Connect, at the end of the screen.
  const answers = (
    <>
      {s.error ? (
        <Banner tone="danger" body={t(s.error, locale, s.errorVars)} {...(s.mode === 'error' ? { action: { label: t('common.retry', locale), onPress: () => void model.load() } } : {})} testID="connect-error" />
      ) : null}
      {s.needsStepUp ? <Banner tone="info" body={t('connect.stepUp', locale)} testID="connect-stepup" /> : null}
    </>
  );
  return (
    <Screen
      writing={s.busy}
      title={t('connect.title', locale)}
      testID="screen-connect"
      footer={
        s.mode === 'ready' || s.mode === 'unshowable' ? (
          <Button label={t('connect.decline', locale)} variant="tertiary" onPress={() => void model.decline()} disabled={s.busy} testID="connect-decline" />
        ) : undefined
      }
    >
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'gone' ? <Banner tone="warning" body={t('connect.gone', locale)} testID="connect-gone" /> : null}
      {s.mode === 'unshowable' ? <Banner tone="warning" body={t('connect.unshowable', locale)} testID="connect-unshowable" /> : null}
      {s.mode === 'off' ? <Banner tone="info" body={t('connect.off', locale)} testID="connect-off" /> : null}
      {s.mode === 'connected' ? <Banner tone="success" body={t('connect.connected', locale)} testID="connect-connected" /> : null}
      {s.mode === 'declined' ? <Banner tone="info" body={t('connect.declined', locale)} testID="connect-declined" /> : null}
      {s.mode !== 'ready' ? answers : null}
      {s.mode === 'ready' && r && !r.client.host ? <Banner tone="warning" body={t('connect.noHost', locale)} testID="connect-no-host" /> : null}
      {s.mode === 'ready' && r && offered ? (
        <>
          <Card testID="connect-who">
            {/* T-1971: first on the card, so that nothing the assistant says can push it off the screen: where its details were read. */}
            {r.client.host ? (
              <Txt testID="connect-host">{t('connect.host', locale, { host: `\u2066${oneLine(r.client.host)}\u2069` })}</Txt>
            ) : null}
            {/* The assistant's own words, shown as text. */}
            <Txt variant="headline">{t('connect.asks', locale, { name: isolate(oneLine(r.client.name)) })}</Txt>
            {r.client.uri ? (
              // Two lines at most, its start kept: the one clamped text in the app (components/rtl.test.tsx).
              <Txt tone="secondary" numberOfLines={2} testID="connect-uri">
                {`\u2066${oneLine(r.client.uri)}\u2069`}
              </Txt>
            ) : null}
            <Txt tone="secondary" testID="connect-own-words">
              {t('connect.ownWords', locale)}
            </Txt>
          </Card>
          {groups(offered).map((g) => (
            <View key={g.tier} testID={`connect-tier-${g.tier}`} style={{ gap: th.space[2] }}>
              <SectionTitle title={t(g.label, locale)} small />
              {g.tier === 'T2' ? <Txt tone="secondary">{t('connect.proposeHelper', locale)}</Txt> : null}
              <Card>
                {g.scopes.map((scope, i) => {
                  const words = t(SCOPE_WORDS[scope]!, locale);
                  return (
                    <ListRow
                      key={scope}
                      title={words}
                      selected={s.kept.includes(scope)}
                      onPress={() => model.toggle(scope)}
                      accessibilityLabel={words}
                      testID={`connect-scope-${scope}`}
                      last={i === g.scopes.length - 1}
                    />
                  );
                })}
              </Card>
            </View>
          ))}
          {s.notOffered?.length ? (
            <Txt tone="secondary" testID="connect-not-offered">
              {t('connect.notOffered', locale)}
            </Txt>
          ) : null}
          {offered.scopes.length ? <Txt tone="secondary">{t('connect.revokeLater', locale)}</Txt> : null}
          {answers}
          {/* T-1971: here and not in the pinned footer, so that nobody reaches it without passing the whole host. Without the host there is
              no telling where the assistant comes from, so there is nothing to approve. */}
          {r.client.host && offered.scopes.length ? <Button label={t('connect.connect', locale)} onPress={() => void model.connect()} loading={s.busy} testID="connect-approve" /> : null}
        </>
      ) : null}
    </Screen>
  );
}
