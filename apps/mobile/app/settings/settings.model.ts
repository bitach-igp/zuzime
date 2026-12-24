// The Settings page (T-1945, REQ-UX-001, REQ-UX-003): the rows Home's settings card had until T-1946, in groups, each with its current
// value, and since T-2056 Pay out (the family and membership rows were here already). Its reads are one for each row that depends on one, plus the preferences for the receiving currency; they run side by side, and a read
// that fails, answers FEATURE_OFF or never answers costs its own row or value only. A new model holds nothing of an earlier one.
import { surfaceOn, type Capabilities, type DisplayNameApi, type GrantsApi, type PreferencesApi, type QualificationApi, type RecipientProfileApi, type ReferralApi, type SignInMethodsApi, type StatusApi, type Theme } from '../../src/api.ts';
import type { IconName, TileTint } from '../../src/components/index.ts';
import { LEGAL_SETTINGS_HREF } from '../../src/consent.ts';
import { COPY, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { PROFILE_SETTINGS_HREF } from '../(auth)/profile.model.ts';
import { NOTIFICATIONS_SETTINGS_HREF, QUALIFICATION_SETTINGS_HREF, REFERRAL_SETTINGS_HREF, SIGN_IN_METHODS_SETTINGS_HREF, listActions } from '../(tabs)/home.model.ts';
import { FUNDER_LINK_FLAG, FUNDING_LINKS_HREF } from './funding-links.model.ts';
import { PASSKEYS_SETTINGS_HREF } from './passkeys.model.ts';

export interface SettingsState {
  /** The name others see; `nameRead` tells a member with none from a read that has not answered. */
  name?: string | undefined;
  nameRead: boolean;
  receive?: string | undefined;
  profile: boolean;
  category?: string | undefined;
  qualification: boolean;
  status?: string | undefined;
  referral: boolean;
  signInMethods: boolean;
  fundingLinks: boolean;
  funder: boolean;
  /** T-2056: the Pay out row Home had, while the status reads `payouts` ok; unknown or any failure hides it, as on Home. */
  payout?: { title: CopyKey; href: string } | undefined;
  /** T-1871: while `mcp.enabled` is on, or while the member has a grant, so that a grant can be revoked with the flag off. */
  assistantsAvailable: boolean;
}

export interface SettingsDeps {
  preferences: Pick<PreferencesApi, 'get'>;
  displayName: Pick<DisplayNameApi, 'get'>;
  recipientProfile: Pick<RecipientProfileApi, 'get'>;
  qualification: Pick<QualificationApi, 'mine'>;
  referral: Pick<ReferralApi, 'mine'>;
  signInMethods: Pick<SignInMethodsApi, 'list'>;
  capabilities: () => Promise<Pick<Capabilities, 'features'>>;
  /** As Home takes it: with none the status is unknown and the row is hidden. */
  status?: Pick<StatusApi, 'get'>;
  /** T-1871: asked only when `mcp.enabled` does not read on; without it the flag alone decides. */
  grants?: Pick<GrantsApi, 'listAgentGrants'>;
}

export interface SettingsModel {
  store: Store<SettingsState>;
  load(): void;
  nameHref: string;
  closeHref: string;
}

/** How long the Assistants row waits for the capabilities before it takes the flag as unknown, as sign-in waits for its flag. */
export const FLAG_WAIT_MS = 3000;

/** `read`, which never rejects, or undefined once `FLAG_WAIT_MS` has passed without it. */
const soon = <T,>(read: Promise<T>): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), FLAG_WAIT_MS);
    void read.then(resolve).finally(() => clearTimeout(timer));
  });

const UNREAD: SettingsState = { nameRead: false, profile: false, qualification: false, referral: false, signInMethods: false, fundingLinks: false, funder: false, assistantsAvailable: false };

export function createSettingsModel(deps: SettingsDeps): SettingsModel {
  const store = createStore<SettingsState>(UNREAD);
  let loads = 0;
  return {
    store,
    nameHref: '/settings/name',
    closeHref: '/settings/close',
    load() {
      store.set(UNREAD);
      const load = (loads += 1);
      /** One read: its answer is kept unless the page was read again meanwhile; a failure keeps nothing. */
      const read = <T,>(call: () => Promise<T>, take: (answer: T) => Partial<SettingsState>): void =>
        void call()
          .then((answer) => (load === loads ? store.patch(take(answer)) : undefined))
          .catch(() => undefined);
      read(() => deps.preferences.get(), (p) => ({ receive: p.receiveCurrency }));
      read(() => deps.displayName.get(), (d) => ({ name: d.displayName, nameRead: true }));
      read(() => deps.recipientProfile.get(), (p) => ({ profile: true, category: p.category ?? undefined }));
      read(() => deps.qualification.mine(), (q) => ({ qualification: true, status: q.status ?? undefined }));
      read(() => deps.referral.mine(), () => ({ referral: true }));
      read(
        () => surfaceOn(() => deps.signInMethods.list()),
        (on) => ({ signInMethods: on }),
      );
      read(
        async () => deps.status?.get(),
        (status) => {
          const q = listActions(status).find((a) => a.action === 'payout');
          return { payout: q && { title: q.label, href: q.href } };
        },
      );
      // Read once for the funder rows and the Assistants row; a read that fails has no features.
      const features = deps.capabilities().then(
        (c) => c.features,
        () => undefined,
      );
      read(
        () => features,
        (f) => ({ fundingLinks: f?.[FUNDER_LINK_FLAG] === true, funder: f?.['billing.stripe'] === true, ...(f?.['mcp.enabled'] === true ? { assistantsAvailable: true } : {}) }),
      );
      // The grants are asked unless the flag reads on in time, so capabilities that never answer do not hide a grant.
      read(
        async () => (await soon(features))?.['mcp.enabled'] !== true && ((await deps.grants?.listAgentGrants())?.items.length ?? 0) > 0,
        (held) => (held ? { assistantsAvailable: true } : {}),
      );
    },
  };
}

export interface SettingsRow {
  id: string;
  title: string;
  value?: string;
  hint?: string;
  icon: IconName;
  tint: TileTint;
  href: string;
}

export interface SettingsGroup {
  key: CopyKey;
  title: string;
  rows: SettingsRow[];
}

/** The copy for a value the server or the store holds; a value this build has no words for has none. */
const worded = (prefix: string, value: string | undefined, locale: Locale): string | undefined => {
  if (value === undefined) return undefined;
  const key = `${prefix}.${value}`;
  // `label` is the field's own caption on the profile form, never a category.
  return value !== 'label' && Object.hasOwn(COPY.en, key) ? t(key as CopyKey, locale) : undefined;
};

/** The groups and their rows, in the order shown; a group with no row is left out. */
export function settingsGroups(s: SettingsState, theme: Theme, locale: Locale): SettingsGroup[] {
  const row = (id: string, title: CopyKey, icon: IconName, tint: TileTint, href: string, extra: { value?: string | undefined; hint?: CopyKey } = {}): SettingsRow => ({
    id,
    title: t(title, locale),
    icon,
    tint,
    href,
    ...(extra.value !== undefined ? { value: extra.value } : {}),
    ...(extra.hint ? { hint: t(extra.hint, locale) } : {}),
  });
  const group = (key: CopyKey, rows: (SettingsRow | false)[]): SettingsGroup => ({ key, title: t(key, locale), rows: rows.filter((r): r is SettingsRow => r !== false) });
  return [
    group('settings.group.money', [
      row('home-receive-in', 'home.receiveIn', 'arrow-down-left', 'green', '/settings/currency', { value: worded('settings.value', s.receive, locale) }),
      s.fundingLinks && row('home-funding-links', 'fundingLinks.title', 'link', 'green', FUNDING_LINKS_HREF),
      s.payout !== undefined && row('home-quick-payout', s.payout.title, 'landmark', 'green', s.payout.href),
    ]),
    group('settings.group.you', [
      s.profile && row('home-profile', 'profile.entry', 'user-round', 'blue', PROFILE_SETTINGS_HREF, { value: worded('profile.category', s.category, locale), hint: 'profile.entry.hint' }),
      s.qualification && row('home-qualification', 'qualification.entry', 'shield-check', 'blue', QUALIFICATION_SETTINGS_HREF, { value: worded('settings.qualification', s.status, locale), hint: 'qualification.entry.hint' }),
    ]),
    group('settings.group.app', [
      row('home-appearance', 'home.appearance', 'moon', 'orange', '/settings/appearance', { value: worded('appearance', theme, locale) }),
      row('home-notifications', 'notifications.title', 'bell', 'orange', NOTIFICATIONS_SETTINGS_HREF),
      s.signInMethods && row('home-sign-in-methods', 'signInMethods.title', 'link', 'orange', SIGN_IN_METHODS_SETTINGS_HREF),
      row('home-passkeys', 'passkeys.title', 'lock', 'orange', PASSKEYS_SETTINGS_HREF),
    ]),
    group('settings.group.more', [
      s.referral && row('home-referral', 'referral.entry', 'gift', 'pink', REFERRAL_SETTINGS_HREF, { hint: 'referral.entry.hint' }),
      s.funder && row('home-family', 'family.entry', 'users', 'pink', '/funder/family'),
      s.funder && row('home-funder-entry', 'funder.entry', 'heart-handshake', 'pink', '/funder/plans'),
      s.assistantsAvailable && row('home-assistants', 'grants.title', 'shield-check', 'pink', '/settings/assistants', { hint: 'grants.entry.hint' }),
      row('home-legal', 'legal.entry', 'file-text', 'pink', LEGAL_SETTINGS_HREF, { hint: 'legal.entry.hint' }),
    ]),
  ].filter((g) => g.rows.length > 0);
}
