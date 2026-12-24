// The screen a tapped notice opens (T-1855, REQ-NOT-001). A push carries `data: { template }` (packages/adapters expo-push) and nothing else
// is read from it: the template name picks a route from the fixed map below, so no path, URL or id of the data ever reaches the router.
// An unknown, missing or malformed template answers Home. Nothing here logs.

export const NOTICE_HOME_HREF = '/(tabs)/home';

/** Every template that goes out as a push (src/notice-routes.test.ts reads the senders). */
export const NOTICE_ROUTES: Readonly<Record<string, string>> = {
  'wallet.load.released': '/wallet',
  'wallet.load.returned': '/wallet',
  'wallet.load.failed': '/wallet',
  'money.payout_failed': '/wallet',
  'money.payout_checking': '/wallet',
  // The per-diem screen opens one enrolment, which a notice does not name: Home has a row for each.
  'wallet.perdiem.debit': '/(tabs)/home',
  'wallet.perdiem.credit': '/(tabs)/home',
  'esim.low_data': '/club/esim/mine',
  'esim.expiring': '/club/esim/mine',
  'security.new_device_sign_in': '/settings/passkeys',
  'security.account_recovered': '/settings/passkeys',
  'security.passkey_added': '/settings/passkeys',
  'security.passkey_removed': '/settings/passkeys',
  'security.sign_in_method_added': '/settings/sign-in-methods',
  'security.sign_in_method_removed': '/settings/sign-in-methods',
  'billing.paused': '/funder/billing',
  'billing.resumed': '/funder/billing',
  'billing.payment_failed': '/funder/billing',
  'billing.term_complete': '/funder/billing',
  'agent.intent': '/settings/assistants/proposal',
};

export function routeForNotice(data: unknown): string {
  const template = typeof data === 'object' && data !== null && Object.hasOwn(data, 'template') ? (data as { template?: unknown }).template : undefined;
  return typeof template === 'string' && Object.hasOwn(NOTICE_ROUTES, template) ? NOTICE_ROUTES[template]! : NOTICE_HOME_HREF;
}

/** How long a tapped notice waits for the member to be signed in and past every step owed. */
export const NOTICE_WAIT_MS = 10 * 60_000;

/** A tapped notice that is not open yet: the route only, when it was tapped, and for whom (undefined: nobody has been signed in). */
export interface WaitingNotice {
  route: string;
  at: number;
  member: string | undefined;
}

export const noticeStillWaits = (notice: WaitingNotice, member: string | undefined, now: number): boolean =>
  now - notice.at <= NOTICE_WAIT_MS && (notice.member === undefined || notice.member === member);
