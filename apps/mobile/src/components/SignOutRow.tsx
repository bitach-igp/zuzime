// The Sign out row and its question (T-1743, REQ-AUTH-007), one for Home and Settings. A tap asks once in place; the question is a polite
// live region, as the app's other messages are. Confirming clears the phone in the same tap and leaves nothing but sign-in on the stack.
import { useState, type ReactElement } from 'react';
import { t, useLocale } from '../i18n.ts';
import { finish, useRouter } from '../navigation.ts';
import { useSignOut } from '../sign-out.ts';
import { Button } from './Button.tsx';
import { ListRow, type ListRowProps } from './ListRow.tsx';
import { Card } from './Screen.tsx';
import { Txt } from './Txt.tsx';

/**
 * The row to draw, held by the screen so that an open question outlives its load. `model` is the screen's own: another member gets a new
 * one, and the question asked of the member before is closed.
 */
export function useSignOutRow(model: object, icon?: ListRowProps['icon']): ReactElement {
  const [askedOn, setAskedOn] = useState<object | undefined>(undefined);
  const signOut = useSignOut();
  const router = useRouter();
  const locale = useLocale();
  if (askedOn !== model) return <ListRow title={t('signOut.entry', locale)} {...(icon ? { icon } : {})} onPress={() => setAskedOn(model)} testID="home-sign-out" />;
  const close = () => setAskedOn(undefined);
  const confirm = () => {
    close();
    signOut();
    finish(router, '/(auth)/sign-in');
  };
  return (
    <Card testID="home-sign-out-ask">
      <Txt accessibilityLiveRegion="polite">{t('signOut.ask', locale)}</Txt>
      <Button label={t('signOut.entry', locale)} onPress={confirm} testID="home-sign-out-confirm" />
      <Button label={t('common.cancel', locale)} variant="secondary" onPress={close} testID="home-sign-out-cancel" />
    </Card>
  );
}
