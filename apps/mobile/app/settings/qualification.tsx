// Settings, "Your qualification" (T-1756): the status, its reason and, where a review can be asked for, one button. See
// qualification.model.ts. The view takes a model so tests drive it without the app.
import { useEffect, useMemo } from 'react';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { canAsk, createQualificationModel, knownStatus, reasonKey, type QualificationModel } from './qualification.model.ts';

export default function QualificationScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createQualificationModel({ qualification: api.qualification, router }), [api, router]);
  return <QualificationView model={model} />;
}

const day = (iso: string, locale: Locale): string => new Date(iso).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' });

export function QualificationView({ model }: { model: QualificationModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const q = s.phase === 'ready' ? s.standing : undefined;
  return (
    <Screen writing={s.busy} title={t('qualification.title', locale)} testID="screen-qualification">
      {s.phase === 'loading' ? <Skeleton /> : null}
      {s.phase === 'off' ? <Banner tone="info" body={t('qualification.unavailable', locale)} testID="qualification-unavailable" /> : null}
      {s.phase === 'error' ? <Banner tone="danger" body={t('common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="qualification-load-error" /> : null}
      {q ? (
        <Card testID="qualification-status">
          {q.status === null ? <Txt>{t('qualification.none', locale)}</Txt> : null}
          {knownStatus(q) ? null : <Txt>{t('qualification.unavailable', locale)}</Txt>}
          {q.status === 'pending' ? <Txt>{q.updatedAt ? t('qualification.pending.since', locale, { date: day(q.updatedAt, locale) }) : t('qualification.pending', locale)}</Txt> : null}
          {q.status === 'verified' ? <Txt>{t('qualification.verified', locale)}</Txt> : null}
          {q.status === 'needs_more' || q.status === 'rejected' ? (
            <>
              <Txt variant="headline">{t(q.status === 'rejected' ? 'qualification.rejected' : 'qualification.needsMore', locale)}</Txt>
              <Txt tone="secondary">{t(reasonKey(q.reasonCategory), locale)}</Txt>
            </>
          ) : null}
          {q.status === 'rejected' ? <Txt tone="secondary">{t('qualification.support', locale)}</Txt> : null}
        </Card>
      ) : null}
      {q && s.needsProfile ? <Banner tone="info" body={t('qualification.needsProfile', locale)} action={{ label: t('qualification.needsProfile.open', locale), onPress: model.goProfile }} testID="qualification-needs-profile" /> : null}
      {q && s.failed ? <Banner tone="danger" body={t('common.error.generic', locale)} testID="qualification-error" /> : null}
      {q && canAsk(q) ? <Button label={t(q.status === 'needs_more' ? 'qualification.askAgain' : 'qualification.ask', locale)} onPress={() => void model.ask()} loading={s.busy} testID="qualification-ask" /> : null}
    </Screen>
  );
}
