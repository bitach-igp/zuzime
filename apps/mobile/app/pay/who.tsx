// T-1185 who: steps 1 to 3 of the send wizard on one scrolling screen, the recipient's name, what they are and their connection to Israel.
// T-1186 adds step 4, the qualification basis (the sender's statement, said so in plain words), and step 5, the organization, loaded from the API
// with the only one preselected and still shown; an empty or failed list is a visible state with a retry. The amount and confirm follow, as ever.
// All of it is the sender's own words, shown back as plain text and never interpreted; the example hints are hint text, never filled in.
// T-1392: when the sender has paid this person before, the answers are offered again in the same fields (plain text, editable, one notice line).
// The model still exposes the five as ordered steps (`WHO_STEPS`), so a later design can split the screen.
import { useEffect } from 'react';
import { Banner, Button, Card, ListRow, Screen, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { CONTEXT_CATEGORIES, CONTEXT_CONNECTION_MAX, QUALIFICATION_BASES, WHO_NAME_MAX, whoStepsOf, type PayModel } from './pay.model.ts';

export default function WhoScreen() {
  return <WhoView model={usePayModel()} />;
}

export function WhoView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => {
    void model.loadContext().then(() => Promise.all([model.loadOrganizations(), model.loadLastContext()]));
    void model.resolveRecipient();
  }, [model]);
  const ready = whoStepsOf(s).every((x) => x.valid);
  const orgs = s.who.organizations;
  const problem = (step: (typeof s.who)['problem']) => (s.who.problem === step ? <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite" testID={`who-problem-${step}`}>{t('pay.who.problem', locale)}</Txt> : null);
  return (
    <Screen
      title={t('pay.who.title', locale)}
      subtitle={t('pay.who.intro', locale)}
      testID="screen-pay-who"
      footer={
        <>
          {ready ? null : (
            <Txt variant="caption" tone="secondary" testID="who-incomplete">
              {t('pay.who.incomplete', locale)}
            </Txt>
          )}
          <Button label={t('pay.who.next', locale)} onPress={model.goWhoNext} disabled={!ready} testID="who-next" />
        </>
      }
    >
      <PerDiemNotice model={model} />
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="who-error" /> : null}
      {s.who.prefilled ? (
        <Txt variant="caption" tone="secondary" testID="who-prefilled">
          {t('pay.who.prefilled', locale)}
        </Txt>
      ) : null}
      <Card testID="who-name-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 1, total: 5 })}
        </Txt>
        <TextField label={t('pay.who.name.label', locale)} helper={t('pay.who.name.helper', locale, { max: WHO_NAME_MAX })} value={s.who.name} onChangeText={model.setWhoName} maxLength={WHO_NAME_MAX} testID="who-name" />
        {problem('name')}
        {s.recipientName ? (
          <Txt variant="caption" tone="secondary" testID="who-member-name">
            {t('pay.who.name.member', locale, { name: s.recipientName })}
          </Txt>
        ) : null}
      </Card>
      <Card testID="who-category-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 2, total: 5 })}
        </Txt>
        <Txt variant="headline">{t('pay.who.category.label', locale)}</Txt>
        {problem('category')}
        {CONTEXT_CATEGORIES.map((c, i) => (
          <ListRow key={c} title={t(`profile.category.${c}`, locale)} {...(s.context.category === c ? { trailing: '✓' } : {})} onPress={() => model.setContextCategory(c)} accessibilityState={{ selected: s.context.category === c }} accessibilityLabel={t(`profile.category.${c}`, locale)} testID={`who-category-${c}`} last={i === CONTEXT_CATEGORIES.length - 1} />
        ))}
      </Card>
      <Card testID="who-connection-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 3, total: 5 })}
        </Txt>
        <TextField label={t('pay.who.connection.label', locale)} helper={t('pay.who.connection.helper', locale)} value={s.context.israelConnection} onChangeText={model.setContextConnection} maxLength={CONTEXT_CONNECTION_MAX} testID="who-connection" />
        <Txt variant="caption" tone="secondary" testID="who-connection-examples">
          {t('pay.who.connection.examples', locale)}
        </Txt>
        <Txt variant="caption" tone="secondary" testID="who-connection-count">
          {t('pay.who.connection.count', locale, { count: model.contextCount(), max: CONTEXT_CONNECTION_MAX })}
        </Txt>
        {problem('connection')}
      </Card>
      <Card testID="who-basis-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 4, total: 5 })}
        </Txt>
        <Txt variant="headline">{t('pay.basis.label', locale)}</Txt>
        <Txt variant="caption" tone="secondary" testID="who-basis-statement">
          {t('pay.basis.statement', locale)}
        </Txt>
        {QUALIFICATION_BASES.map((b, i) => (
          <ListRow key={b} title={t(`pay.basis.${b}`, locale)} {...(s.who.basis === b ? { trailing: '✓' } : {})} onPress={() => model.setQualificationBasis(b)} accessibilityState={{ selected: s.who.basis === b }} accessibilityLabel={t(`pay.basis.${b}`, locale)} testID={`who-basis-${b}`} last={i === QUALIFICATION_BASES.length - 1} />
        ))}
        {problem('basis')}
      </Card>
      <Card testID="who-org-step">
        <Txt variant="caption" tone="secondary">
          {t('pay.who.step', locale, { n: 5, total: 5 })}
        </Txt>
        <Txt variant="headline">{t('pay.org.label', locale)}</Txt>
        <Txt variant="caption" tone="secondary">
          {t('pay.org.helper', locale)}
        </Txt>
        {orgs.status === 'idle' || orgs.status === 'loading' ? (
          <Txt variant="caption" tone="secondary" testID="who-org-loading">
            {t('pay.org.loading', locale)}
          </Txt>
        ) : null}
        {orgs.status === 'failed' || (orgs.status === 'ready' && orgs.items.length === 0) ? (
          <>
            <Banner tone="warning" body={t(orgs.status === 'failed' ? 'pay.org.failed' : 'pay.org.empty', locale)} testID="who-org-unavailable" />
            <Button label={t('pay.org.retry', locale)} variant="secondary" onPress={() => void model.loadOrganizations()} testID="who-org-retry" />
          </>
        ) : null}
        {orgs.items.map((o, i) => (
          <ListRow key={o.id} title={o.name} {...(s.who.organizationId === o.id ? { trailing: '✓' } : {})} onPress={() => model.setOrganization(o.id)} accessibilityState={{ selected: s.who.organizationId === o.id }} accessibilityLabel={o.name} testID={`who-org-${o.id}`} last={i === orgs.items.length - 1} />
        ))}
        {problem('organization')}
      </Card>
    </Screen>
  );
}
