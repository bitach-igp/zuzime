// T-1945 (REQ-UX-001, REQ-UX-003, TST-UX-001): the Settings page's reads and its rows.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, type Router } from '../../src/navigation.ts';
import { createHomeModel, type HomeModel } from '../(tabs)/home.model.ts';
import { createSettingsModel, settingsGroups, type SettingsDeps, type SettingsState } from './settings.model.ts';

const never = <T>() => new Promise<T>(() => undefined);
const featureOff = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
const down = () => Promise.reject(Object.assign(new Error('boom'), { status: 500 }));
type Way = 'on' | 'off' | 'down' | 'waits';
const answer = <T>(way: Way, value: T): Promise<T> => (way === 'on' ? Promise.resolve(value) : way === 'off' ? featureOff() : way === 'down' ? down() : never<T>());

type Read = 'preferences' | 'displayName' | 'profile' | 'qualification' | 'referral' | 'signInMethods' | 'capabilities';
interface World {
  ways?: Partial<Record<Read, Way>>;
  receive?: string;
  name?: string | null;
  category?: string | null;
  status?: string | null;
  features?: Record<string, boolean>;
}

function deps(world: World = {}, router: Router = memoryRouter()): SettingsDeps {
  const way = (r: Read) => world.ways?.[r] ?? 'on';
  return {
    preferences: { get: () => answer(way('preferences'), { receiveCurrency: world.receive ?? 'USD', theme: 'light' }) },
    displayName: { get: () => answer(way('displayName'), world.name === null ? {} : { displayName: world.name ?? 'Dana E.' }) },
    recipientProfile: { get: () => answer(way('profile'), { category: world.category === undefined ? 'university_student' : world.category }) },
    qualification: { mine: () => answer(way('qualification'), { status: world.status === undefined ? 'verified' : world.status, reason: null }) },
    referral: { mine: () => answer(way('referral'), { code: null }) },
    signInMethods: { list: () => answer(way('signInMethods'), { methods: [], canLink: true }) },
    capabilities: () => answer(way('capabilities'), { features: world.features ?? { 'wallet.funderLink': true, 'billing.stripe': true } }),
    router,
  } as unknown as SettingsDeps;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
async function loaded(world: World = {}) {
  const model = createSettingsModel(deps(world));
  model.load();
  await flush();
  return model;
}
const groups = (s: SettingsState, locale: Locale = 'en', theme: 'system' | 'light' | 'dark' = 'light') => settingsGroups(s, theme, locale);
const ids = (s: SettingsState) => groups(s).flatMap((g) => g.rows.map((r) => r.id));
const rowOf = (s: SettingsState, id: string, locale: Locale = 'en', theme: 'system' | 'light' | 'dark' = 'light') => groups(s, locale, theme).flatMap((g) => g.rows).find((r) => r.id === id);

const ALL = [
  'home-receive-in', 'home-funding-links',
  'home-profile', 'home-qualification',
  'home-appearance', 'home-notifications', 'home-sign-in-methods',
  'home-referral', 'home-family', 'home-funder-entry', 'home-legal',
];
const ALWAYS = ['home-receive-in', 'home-appearance', 'home-notifications', 'home-legal'];

describe('TST-UX-001 the groups of the Settings page (T-1945)', () => {
  it('has every row in its group and order, with its icon and tint', async () => {
    const s = (await loaded()).store.get();
    expect(groups(s).map((g) => [g.title, g.rows.map((r) => [r.id, r.icon, r.tint])])).toEqual([
      ['Money', [['home-receive-in', 'arrow-down-left', 'green'], ['home-funding-links', 'link', 'green']]],
      ['About you', [['home-profile', 'user-round', 'blue'], ['home-qualification', 'shield-check', 'blue']]],
      ['App', [['home-appearance', 'moon', 'orange'], ['home-notifications', 'bell', 'orange'], ['home-sign-in-methods', 'link', 'orange']]],
      ['More', [['home-referral', 'gift', 'pink'], ['home-family', 'users', 'pink'], ['home-funder-entry', 'heart-handshake', 'pink'], ['home-legal', 'file-text', 'pink']]],
    ]);
  });

  it('has the four that always show before any read answers, and when all of them fail', async () => {
    const waiting = createSettingsModel(deps({ ways: { preferences: 'waits', displayName: 'waits', profile: 'waits', qualification: 'waits', referral: 'waits', signInMethods: 'waits', capabilities: 'waits' } }));
    expect(ids(waiting.store.get())).toEqual(ALWAYS);
    waiting.load();
    await flush();
    expect(ids(waiting.store.get())).toEqual(ALWAYS);
    for (const way of ['off', 'down'] as const) {
      const s = (await loaded({ ways: { preferences: way, displayName: way, profile: way, qualification: way, referral: way, signInMethods: way, capabilities: way } })).store.get();
      expect(ids(s), way).toEqual(ALWAYS);
      // A group with no row has no title.
      expect(groups(s).map((g) => g.title), way).toEqual(['Money', 'App', 'More']);
      expect(rowOf(s, 'home-receive-in')?.value, way).toBeUndefined();
      expect(s.name, way).toBeUndefined();
    }
  });

  const CONDITIONAL: readonly [Read, string[]][] = [
    ['profile', ['home-profile']],
    ['qualification', ['home-qualification']],
    ['referral', ['home-referral']],
    ['signInMethods', ['home-sign-in-methods']],
    ['capabilities', ['home-funding-links', 'home-family', 'home-funder-entry']],
  ];
  for (const [read, gone] of CONDITIONAL) {
    for (const way of ['off', 'down', 'waits'] as const) {
      it(`${read} ${way}: hides only its own rows`, async () => {
        const s = (await loaded({ ways: { [read]: way } })).store.get();
        expect(ids(s)).toEqual(ALL.filter((id) => !gone.includes(id)));
      });
    }
  }

  it('each flag shows its own rows only, and only when it reads true', async () => {
    const links = (await loaded({ features: { 'wallet.funderLink': true } })).store.get();
    expect(ids(links)).toEqual(ALL.filter((id) => id !== 'home-family' && id !== 'home-funder-entry'));
    const billing = (await loaded({ features: { 'billing.stripe': true, 'wallet.funderLink': false } })).store.get();
    expect(ids(billing)).toEqual(ALL.filter((id) => id !== 'home-funding-links'));
  });
});

describe('TST-UX-001 the values (T-1945)', () => {
  const RECEIVE = [['USD', 'Dollars', 'דולרים'], ['ILS', 'Shekels', 'שקלים'], ['as_sent', 'As sent', 'כפי שנשלח']] as const;
  it('receive money in, in both languages', async () => {
    for (const [value, en, he] of RECEIVE) {
      const s = (await loaded({ receive: value })).store.get();
      expect([rowOf(s, 'home-receive-in', 'en')?.value, rowOf(s, 'home-receive-in', 'he')?.value]).toEqual([en, he]);
    }
    expect(rowOf((await loaded({ receive: 'EUR' })).store.get(), 'home-receive-in')?.value).toBeUndefined();
  });

  it('the Israel profile category, in both languages; none or an unknown one shows none', async () => {
    const s = (await loaded({ category: 'lone_soldier' })).store.get();
    expect(rowOf(s, 'home-profile', 'en')?.value).toBe('Lone soldier');
    expect(rowOf(s, 'home-profile', 'he')?.value).toBe(t('profile.category.lone_soldier', 'he'));
    for (const category of [null, 'astronaut', 'label', 'toString']) {
      const other = (await loaded({ category })).store.get();
      expect(rowOf(other, 'home-profile'), String(category)).toBeDefined();
      expect(rowOf(other, 'home-profile')?.value, String(category)).toBeUndefined();
    }
  });

  const STATUSES = [['pending', 'In review', 'בבדיקה'], ['verified', 'Approved', 'אושר'], ['needs_more', 'More needed', 'נדרש מידע נוסף'], ['rejected', 'Not approved', 'לא אושר']] as const;
  it('the qualification status, in both languages; never asked or unknown shows none', async () => {
    for (const [status, en, he] of STATUSES) {
      const s = (await loaded({ status })).store.get();
      expect([rowOf(s, 'home-qualification', 'en')?.value, rowOf(s, 'home-qualification', 'he')?.value]).toEqual([en, he]);
    }
    for (const status of [null, 'expired', 'toString']) {
      const s = (await loaded({ status })).store.get();
      expect(rowOf(s, 'home-qualification'), String(status)).toBeDefined();
      expect(rowOf(s, 'home-qualification')?.value, String(status)).toBeUndefined();
    }
  });

  it('the appearance, from the theme handed in, in both languages', async () => {
    const s = (await loaded()).store.get();
    for (const theme of ['system', 'light', 'dark'] as const) for (const locale of ['en', 'he'] as const) expect(rowOf(s, 'home-appearance', locale, theme)?.value).toBe(t(`appearance.${theme}`, locale));
  });

  it('the subtitle on Home is the spoken hint here, in both languages', async () => {
    const s = (await loaded()).store.get();
    for (const locale of ['en', 'he'] as const) {
      expect(groups(s, locale).flatMap((g) => g.rows).filter((r) => r.hint !== undefined).map((r) => [r.id, r.hint])).toEqual([
        ['home-profile', t('profile.entry.hint', locale)],
        ['home-qualification', t('qualification.entry.hint', locale)],
        ['home-referral', t('referral.entry.hint', locale)],
        ['home-legal', t('legal.entry.hint', locale)],
      ]);
    }
  });

  it('a page read again drops what was read before, and a late answer to the earlier read', async () => {
    const world: World = {};
    let late: (v: unknown) => void = () => undefined;
    let calls = 0;
    const d = deps(world);
    const model = createSettingsModel({
      ...d,
      displayName: { get: () => (++calls === 1 ? Promise.resolve({ displayName: 'Old N.' }) : calls === 2 ? new Promise((r) => (late = r as never)) : Promise.reject(new Error('down'))) } as never,
    });
    model.load();
    await flush();
    expect(model.store.get().name).toBe('Old N.');
    model.load();
    expect(model.store.get().name).toBeUndefined();
    expect(ids(model.store.get())).toEqual(ALWAYS);
    model.load();
    await flush();
    late({ displayName: 'Late N.' });
    await flush();
    expect(model.store.get().name).toBeUndefined();
    expect(model.store.get().nameRead).toBe(false);
  });
});

describe('TST-UX-001 where the rows lead (T-1945)', () => {
  const HOME: readonly [string, (m: HomeModel) => void][] = [
    ['home-receive-in', (m) => m.goReceiveIn()],
    ['home-funding-links', (m) => m.goFundingLinks()],
    ['home-profile', (m) => m.goProfile()],
    ['home-qualification', (m) => m.goQualification()],
    ['home-appearance', (m) => m.goAppearance()],
    ['home-notifications', (m) => m.goNotifications()],
    ['home-sign-in-methods', (m) => m.goSignInMethods()],
    ['home-referral', (m) => m.goReferral()],
    ['home-your-name', (m) => m.goName()],
    ['home-close', (m) => m.goClose()],
  ];
  const homeSource = readFileSync(fileURLToPath(new URL('../(tabs)/home.tsx', import.meta.url)), 'utf8');

  it('each row opens the address Home’s row opens today', async () => {
    const router = memoryRouter();
    const home = createHomeModel({ router, now: () => new Date() } as never);
    const model = await loaded();
    const s = model.store.get();
    const hrefs = new Map<string, string>(groups(s).flatMap((g) => g.rows.map((r) => [r.id, r.href] as const)));
    hrefs.set('home-your-name', model.nameHref);
    hrefs.set('home-close', model.closeHref);
    for (const [id, go] of HOME) {
      go(home);
      expect(hrefs.get(id), id).toBe(router.current());
    }
    // These three are written into Home's screen, not its model.
    for (const id of ['home-family', 'home-funder-entry']) expect(homeSource, id).toMatch(new RegExp(`router\\.push\\('${hrefs.get(id)}'\\)\\}[^>]*testID="${id}"`));
    expect(homeSource).toMatch(/router\.push\(LEGAL_SETTINGS_HREF\)\} testID="home-legal"/);
    expect(hrefs.get('home-legal')).toBe('/settings/legal');
  });

  it('the page has every row that Home’s settings card has', () => {
    const card = /<Card testID="home-settings">([\s\S]*?)<\/Card>/.exec(homeSource)?.[1] ?? '';
    const inCard = [...card.matchAll(/testID=["{`']+([a-z-]+)/g)].map((m) => m[1]!);
    expect(inCard.length).toBeGreaterThanOrEqual(11);
    expect((card.match(/<(ListRow|Button)\b/g) ?? []).length).toBe(inCard.length);
    expect(inCard.filter((id) => ![...ALL, 'home-your-name', 'home-close'].includes(id))).toEqual([]);
  });
});
