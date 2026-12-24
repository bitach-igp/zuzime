// T-1945 (REQ-UX-001, REQ-UX-003, TST-UX-001): the Settings page's reads and its rows.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, type Router } from '../../src/navigation.ts';
import { createSettingsModel, FLAG_WAIT_MS, settingsGroups, type SettingsDeps, type SettingsState } from './settings.model.ts';

const never = <T>() => new Promise<T>(() => undefined);
const featureOff = () => Promise.reject(Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 }));
const down = () => Promise.reject(Object.assign(new Error('boom'), { status: 500 }));
type Way = 'on' | 'off' | 'down' | 'waits';
const answer = <T>(way: Way, value: T): Promise<T> => (way === 'on' ? Promise.resolve(value) : way === 'off' ? featureOff() : way === 'down' ? down() : never<T>());

type Read = 'preferences' | 'displayName' | 'profile' | 'qualification' | 'referral' | 'signInMethods' | 'capabilities' | 'grants' | 'status';
interface World {
  ways?: Partial<Record<Read, Way>>;
  receive?: string;
  name?: string | null;
  category?: string | null;
  status?: string | null;
  features?: Record<string, boolean>;
  /** The payouts capability the status read answers; ok by default. */
  payouts?: 'ok' | 'degraded' | 'off';
  /** How many assistant grants the member has; none by default. */
  grants?: number;
  calls?: Partial<Record<'capabilities' | 'grants', number>>;
}

function deps(world: World = {}, router: Router = memoryRouter()): SettingsDeps {
  const way = (r: Read) => world.ways?.[r] ?? 'on';
  const count = (r: 'capabilities' | 'grants') => {
    if (world.calls) world.calls[r] = (world.calls[r] ?? 0) + 1;
  };
  return {
    preferences: { get: () => answer(way('preferences'), { receiveCurrency: world.receive ?? 'USD', theme: 'light' }) },
    displayName: { get: () => answer(way('displayName'), world.name === null ? {} : { displayName: world.name ?? 'Dana E.' }) },
    recipientProfile: { get: () => answer(way('profile'), { category: world.category === undefined ? 'university_student' : world.category }) },
    qualification: { mine: () => answer(way('qualification'), { status: world.status === undefined ? 'verified' : world.status, reason: null }) },
    referral: { mine: () => answer(way('referral'), { code: null }) },
    signInMethods: { list: () => answer(way('signInMethods'), { methods: [], canLink: true }) },
    capabilities: () => (count('capabilities'), answer(way('capabilities'), { features: world.features ?? { 'wallet.funderLink': true, 'billing.stripe': true } })),
    grants: { listAgentGrants: () => (count('grants'), answer(way('grants'), { items: Array.from({ length: world.grants ?? 0 }, (_, i) => ({ id: `g${i}` })) })) },
    status: { get: () => answer(way('status'), { capabilities: { wallet: 'ok', card: 'ok', p2p: 'ok', fx: 'ok', payouts: world.payouts ?? 'ok' }, features: {} }) },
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
  'home-receive-in', 'home-funding-links', 'home-quick-payout',
  'home-profile', 'home-qualification',
  'home-appearance', 'home-notifications', 'home-sign-in-methods', 'home-passkeys',
  'home-referral', 'home-family', 'home-funder-entry', 'home-legal',
];
const ALWAYS = ['home-receive-in', 'home-appearance', 'home-notifications', 'home-passkeys', 'home-legal'];

describe('TST-UX-001 the groups of the Settings page (T-1945)', () => {
  it('has every row in its group and order, with its icon and tint', async () => {
    const s = (await loaded()).store.get();
    expect(groups(s).map((g) => [g.title, g.rows.map((r) => [r.id, r.icon, r.tint])])).toEqual([
      ['Money', [['home-receive-in', 'arrow-down-left', 'green'], ['home-funding-links', 'link', 'green'], ['home-quick-payout', 'landmark', 'green']]],
      ['About you', [['home-profile', 'user-round', 'blue'], ['home-qualification', 'shield-check', 'blue']]],
      ['App', [['home-appearance', 'moon', 'orange'], ['home-notifications', 'bell', 'orange'], ['home-sign-in-methods', 'link', 'orange'], ['home-passkeys', 'lock', 'orange']]],
      ['More', [['home-referral', 'gift', 'pink'], ['home-family', 'users', 'pink'], ['home-funder-entry', 'heart-handshake', 'pink'], ['home-legal', 'file-text', 'pink']]],
    ]);
  });

  it('has the five that always show before any read answers, and when all of them fail', async () => {
    const waiting = createSettingsModel(deps({ ways: { preferences: 'waits', displayName: 'waits', profile: 'waits', qualification: 'waits', referral: 'waits', signInMethods: 'waits', capabilities: 'waits', status: 'waits' } }));
    expect(ids(waiting.store.get())).toEqual(ALWAYS);
    waiting.load();
    await flush();
    expect(ids(waiting.store.get())).toEqual(ALWAYS);
    for (const way of ['off', 'down'] as const) {
      const s = (await loaded({ ways: { preferences: way, displayName: way, profile: way, qualification: way, referral: way, signInMethods: way, capabilities: way, status: way } })).store.get();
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
    ['status', ['home-quick-payout']],
  ];
  for (const [read, gone] of CONDITIONAL) {
    for (const way of ['off', 'down', 'waits'] as const) {
      it(`${read} ${way}: hides only its own rows`, async () => {
        const s = (await loaded({ ways: { [read]: way } })).store.get();
        expect(ids(s)).toEqual(ALL.filter((id) => !gone.includes(id)));
      });
    }
  }

  it('Pay out shows only while payouts is ok (T-2056)', async () => {
    for (const payouts of ['ok', 'degraded', 'off'] as const) {
      const s = (await loaded({ payouts })).store.get();
      expect(ids(s).includes('home-quick-payout'), payouts).toBe(payouts === 'ok');
      expect(rowOf(s, 'home-quick-payout', 'he')?.title, payouts).toBe(payouts === 'ok' ? t('home.quick.payout', 'he') : undefined);
    }
  });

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
  it('each row opens its screen', async () => {
    const model = await loaded();
    const hrefs = new Map<string, string>(groups(model.store.get()).flatMap((g) => g.rows.map((r) => [r.id, r.href] as const)));
    hrefs.set('home-your-name', model.nameHref);
    hrefs.set('home-close', model.closeHref);
    expect(Object.fromEntries(hrefs)).toEqual({
      'home-receive-in': '/settings/currency',
      'home-funding-links': '/settings/funding-links',
      'home-quick-payout': '/payout/new',
      'home-profile': '/settings/profile',
      'home-qualification': '/settings/qualification',
      'home-appearance': '/settings/appearance',
      'home-notifications': '/settings/notifications',
      'home-sign-in-methods': '/settings/sign-in-methods',
      'home-passkeys': '/settings/passkeys',
      'home-referral': '/settings/referral',
      'home-family': '/funder/family',
      'home-funder-entry': '/funder/plans',
      'home-legal': '/settings/legal',
      'home-your-name': '/settings/name',
      'home-close': '/settings/close',
    });
  });
});

describe('TST-AGT-008 the Assistants row (T-1871, REQ-AGT-008)', () => {
  const FUNDER = { 'wallet.funderLink': true, 'billing.stripe': true };
  const ON = { ...FUNDER, 'mcp.enabled': true };
  afterEach(() => void vi.useRealTimers());
  /** A model loaded with the clock moved on past the longest wait for the capabilities. */
  async function settled(world: World) {
    vi.useFakeTimers();
    const model = createSettingsModel(deps(world));
    model.load();
    await vi.advanceTimersByTimeAsync(FLAG_WAIT_MS);
    return model;
  }
  const OFF = { ...FUNDER, 'mcp.enabled': false };
  const CASES: readonly [string, World, boolean, number][] = [
    ['flag on, no grants', { features: ON, grants: 0 }, true, 0],
    ['flag off, one grant', { features: OFF, grants: 1 }, true, 1],
    ['flag off, no grant', { features: OFF, grants: 0 }, false, 1],
    ['flag not answered, one grant', { features: FUNDER, grants: 1 }, true, 1],
    ['capabilities fail, one grant', { ways: { capabilities: 'down' }, grants: 1 }, true, 1],
    ['capabilities FEATURE_OFF, one grant', { ways: { capabilities: 'off' }, grants: 1 }, true, 1],
    ['capabilities never answer, one grant', { ways: { capabilities: 'waits' }, grants: 1 }, true, 1],
    ['capabilities never answer, no grant', { ways: { capabilities: 'waits' }, grants: 0 }, false, 1],
    ['both fail', { ways: { capabilities: 'down', grants: 'down' }, grants: 1 }, false, 1],
    ['neither answers', { ways: { capabilities: 'waits', grants: 'waits' }, grants: 1 }, false, 1],
    ['flag off, grants fail', { features: OFF, ways: { grants: 'down' }, grants: 1 }, false, 1],
    ['flag off, grants wait', { features: OFF, ways: { grants: 'waits' }, grants: 1 }, false, 1],
  ];
  for (const [name, world, shown, reads] of CASES) {
    it(`${name}: ${shown ? 'shown' : 'hidden'}`, async () => {
      const calls = {};
      const s = (await settled({ ...world, calls })).store.get();
      expect(ids(s).includes('home-assistants')).toBe(shown);
      expect((calls as NonNullable<World['calls']>).grants ?? 0).toBe(reads);
      // The other rows are the ones this world has without it.
      const funder = world.ways?.capabilities ? ['home-funding-links', 'home-family', 'home-funder-entry'] : [];
      expect(ids(s).filter((id) => id !== 'home-assistants')).toEqual(ALL.filter((id) => !funder.includes(id)));
    });
  }

  it('waits three seconds for the capabilities before it reads the grants', async () => {
    expect(FLAG_WAIT_MS).toBe(3000);
    vi.useFakeTimers();
    const calls: NonNullable<World['calls']> = {};
    const model = createSettingsModel(deps({ ways: { capabilities: 'waits' }, grants: 1, calls }));
    model.load();
    await vi.advanceTimersByTimeAsync(FLAG_WAIT_MS - 1);
    expect(calls.grants).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.grants).toBe(1);
    expect(ids(model.store.get())).toContain('home-assistants');
  });

  const LATE: readonly [string, Record<string, boolean>, number, boolean][] = [
    ['flag on, no grant', ON, 0, true],
    ['flag off, one grant', OFF, 1, true],
    ['flag off, no grant', OFF, 0, false],
  ];
  for (const [name, features, grants, shown] of LATE) {
    it(`capabilities that answer late still fill the funder rows: ${name}`, async () => {
      vi.useFakeTimers();
      let answered: (c: { features: Record<string, boolean> }) => void = () => undefined;
      const model = createSettingsModel({ ...deps({ grants }), capabilities: () => new Promise((r) => (answered = r)) });
      model.load();
      await vi.advanceTimersByTimeAsync(FLAG_WAIT_MS);
      expect(ids(model.store.get())).not.toContain('home-family');
      answered({ features });
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(model.store.get())).toEqual(expect.arrayContaining(['home-funding-links', 'home-family', 'home-funder-entry']));
      expect(ids(model.store.get()).includes('home-assistants')).toBe(shown);
    });
  }

  it('with no grants read given, the flag alone decides', async () => {
    for (const [features, shown] of [[ON, true], [OFF, false]] as const) {
      const { grants: _, ...without } = deps({ features, grants: 1 });
      const model = createSettingsModel(without);
      model.load();
      await flush();
      expect(ids(model.store.get()).includes('home-assistants')).toBe(shown);
      expect(ids(model.store.get())).toContain('home-family');
    }
  });

  it('the capabilities are read once a load, for this row and the funder rows alike', async () => {
    for (const billing of [true, false]) {
      const calls: NonNullable<World['calls']> = {};
      const model = createSettingsModel(deps({ features: { 'billing.stripe': billing }, grants: 1, calls }));
      model.load();
      await flush();
      expect(calls.capabilities).toBe(1);
      expect(ids(model.store.get()).includes('home-family')).toBe(billing);
      expect(ids(model.store.get())).toContain('home-assistants');
      model.load();
      await flush();
      expect(calls.capabilities).toBe(2);
    }
  });

  it('a page read again drops the row until the new reads answer', async () => {
    const model = await loaded({ grants: 1 });
    expect(ids(model.store.get())).toContain('home-assistants');
    model.load();
    expect(ids(model.store.get())).not.toContain('home-assistants');
  });

  it('stands in More before Legal, with its words in both languages, and opens the assistants screen', async () => {
    const s = (await loaded({ grants: 1 })).store.get();
    for (const locale of ['en', 'he'] as const) {
      expect(groups(s, locale).at(-1)?.rows.map((r) => r.id)).toEqual(['home-referral', 'home-family', 'home-funder-entry', 'home-assistants', 'home-legal']);
      expect(rowOf(s, 'home-assistants', locale)).toEqual({ id: 'home-assistants', title: t('grants.title', locale), hint: t('grants.entry.hint', locale), icon: 'shield-check', tint: 'pink', href: '/settings/assistants' });
    }
    expect(t('grants.entry.hint', 'en')).toBe('See what they can do, and revoke access');
    expect(t('grants.entry.hint', 'he')).not.toBe(t('grants.entry.hint', 'en'));
  });
});
