// M31 Help hub (T-1267): the support contacts that exist (call, WhatsApp, e-mail, FAQ) and, with an emergency number, the emergency entry.
// "Write to us" (T-1859) shows with `concierge.partner` on, or when the member already has a case.
import { useEffect, useState } from 'react';
import { useApi } from '../../src/api.ts';
import { Button, Card, ListRow, Screen, type IconName, type TileTint } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useOpener } from '../../src/linking.ts';
import { useRouter } from '../../src/navigation.ts';
import { emergencyAvailable, helpRows, useSupport, type HelpRow } from '../../src/support.ts';
import { helpCasesListed } from './cases.model.ts';

const LABELS: Record<HelpRow['key'], { title: 'help.call' | 'help.whatsapp' | 'help.email' | 'help.faq'; sub: 'help.call.sub' | 'help.whatsapp.sub' | 'help.email.sub' | 'help.faq.sub'; icon: { name: IconName; tint: TileTint } }> = {
  call: { title: 'help.call', sub: 'help.call.sub', icon: { name: 'smartphone', tint: 'green' } },
  whatsapp: { title: 'help.whatsapp', sub: 'help.whatsapp.sub', icon: { name: 'users', tint: 'green' } },
  email: { title: 'help.email', sub: 'help.email.sub', icon: { name: 'file-text', tint: 'orange' } },
  faq: { title: 'help.faq', sub: 'help.faq.sub', icon: { name: 'tab-help', tint: 'pink' } },
};

export default function HelpHubScreen() {
  const locale = useLocale();
  const opener = useOpener();
  const router = useRouter();
  const support = useSupport();
  const rows = helpRows(support);
  const api = useApi();
  const [write, setWrite] = useState(false);
  useEffect(() => {
    let live = true;
    void helpCasesListed(api).then((on) => live && setWrite(on), () => undefined);
    return () => void (live = false);
  }, [api]);
  const footer = emergencyAvailable(support) ? <Button label={t('help.emergency', locale)} variant="destructive" accessibilityHint={t('help.emergency.sub', locale)} onPress={() => router.push('/help/emergency')} testID="help-emergency" /> : undefined;
  return (
    <Screen title={t('help.title', locale)} subtitle={t('help.subtitle', locale)} testID="screen-help" {...(footer ? { footer } : {})}>
      {write || rows.length > 0 ? (
        <Card>
          {write ? <ListRow title={t('help.write', locale)} subtitle={t('help.write.sub', locale)} icon={{ name: 'heart-handshake', tint: 'blue' }} onPress={() => router.push('/help/cases')} testID="help-write" last={rows.length === 0} /> : null}
          {rows.map((r, i) => (
            <ListRow key={r.key} title={t(LABELS[r.key].title, locale)} subtitle={t(LABELS[r.key].sub, locale)} icon={LABELS[r.key].icon} onPress={() => void opener.openURL(r.url)} testID={`help-${r.key}`} last={i === rows.length - 1} />
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
