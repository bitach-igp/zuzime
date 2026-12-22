// The way to the roster import page (T-1795). Every staff role may import, so there is no role check here.
import { t, type Locale } from '../../src/i18n.ts';

export function ImportLink({ locale }: { locale: Locale }) {
  return (
    <a href="/roster/import" data-testid="roster-import-link">
      {t('roster.import', locale)}
    </a>
  );
}
