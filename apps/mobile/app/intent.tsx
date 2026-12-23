// The 'What do you want to do today?' screen (T-1113), reached once from Home for a first-time member. Choices are shared
// ListRows (start/end edges, no fixed heights, scaling text), so it mirrors in Hebrew and grows with Dynamic Type.
import { useEffect, useMemo } from 'react';
import { useApi } from '../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton } from '../src/components/index.ts';
import type { ListRowProps } from '../src/components/ListRow.tsx';
import { t, useLocale } from '../src/i18n.ts';
import { useStore } from '../src/model.ts';
import { useRouter } from '../src/navigation.ts';
import { useSeenStore } from '../src/seen-store.ts';
import { useSession } from '../src/session.ts';
import { partyIdOf } from './pay/pay.model.ts';
import { createIntentGate, createIntentModel, type IntentKey, type IntentModel } from './intent.model.ts';
import { useRequestLinksOn } from './pay/request-link.tsx';

/** The tile of each choice (T-1949), as the actions on Home are drawn. */
const ICONS: Record<IntentKey, NonNullable<ListRowProps['icon']>> = {
  send: { name: 'arrow-up-right', tint: 'blue' },
  receive: { name: 'arrow-down-left', tint: 'green' },
  add: { name: 'plus', tint: 'pink' },
  convert: { name: 'arrow-left-right', tint: 'orange' },
};

export default function IntentScreen() {
  const api = useApi();
  // 'Receive' leads to the link screen only when request links answer for this member (T-1136); otherwise it keeps the plain request.
  const linksOn = useRequestLinksOn();
  const router = useRouter();
  const session = useSession();
  const account = partyIdOf(session.accessToken());
  const seen = useSeenStore();
  const model = useMemo(
    () => createIntentModel({ status: api.status, gate: createIntentGate({ store: seen, accountId: account }), router, requestLink: linksOn === true }),
    [api, router, account, linksOn, seen],
  );
  return <IntentView model={model} />;
}

export function IntentView({ model }: { model: IntentModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const skip = <Button label={t('intent.skip', locale)} variant="tertiary" onPress={model.skip} testID="intent-skip" />;
  return (
    <Screen title={t('intent.title', locale)} subtitle={t('intent.subtitle', locale)} testID="screen-intent" footer={skip}>
      {s.mode === 'loading' || (s.mode === 'ready' && s.choices.length === 0) ? <Skeleton /> : null}
      {s.mode === 'error' ? <Banner tone="warning" body={t('intent.error', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="intent-error" /> : null}
      {s.choices.length > 0 ? (
        <Card testID="intent-choices">
          {s.choices.map((c) => (
            <ListRow key={c.key} title={t(c.label, locale)} subtitle={t(c.hint, locale)} icon={ICONS[c.key]} onPress={() => model.choose(c.key)} testID={`intent-${c.key}`} />
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
