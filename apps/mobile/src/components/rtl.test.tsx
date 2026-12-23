// @vitest-environment jsdom
// T-0013 (CLUB-37): Hebrew right to left and Dynamic Type at 200%. Native mirroring under
// I18nManager.isRTL only works when every edge is start/end, so the source of every component and
// screen is held to that; text keeps font scaling on, nothing fixed-height holds a label, and the token
// line height grows with the font. The Hebrew render checks what react-native-web can show in jsdom.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { applyLayoutDirection, LocaleProvider, onward, type LayoutDirection, type Locale } from '../i18n.ts';
import { money } from '@zuz/domain';
import { mobileLight } from '@zuz/tokens';
import { Badge } from './Badge.tsx';
import { BalanceHero } from './BalanceHero.tsx';
import { ListRow } from './ListRow.tsx';
import { TabBar } from './TabBar.tsx';
import { OtpInput } from './OtpInput.tsx';
import { TextField } from './TextField.tsx';
import { MAX_FONT_SCALE, scaledLineHeight, Txt } from './Txt.tsx';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.tsx') && !e.name.includes('.test.') ? [path.join(dir, e.name)] : []));
const SOURCES = [...walk(path.join(ROOT, 'src/components')), ...walk(path.join(ROOT, 'app'))].map((file) => ({ file: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') }));

/** Physical edges that do not mirror under RTL. */
const PHYSICAL = /\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|border(Top|Bottom)(Left|Right)Radius|row-reverse/;
/** Fixed sizes on purely decorative shapes that never hold text, each with its reason. */
const DECORATIVE_FIXED = new Map<string, string>([
  ['src/components/Screen.tsx', 'the 120 × 120 empty-state illustration placeholder'],
  ['src/components/QrCode.tsx', 'the 160 × 160 QR placeholder'],
  ['app/club/esim/usage.tsx', 'the 12-point usage meter bar'],
]);

const wrap = (locale: Locale, node: React.ReactNode) => render(<LocaleProvider value={locale}>{node}</LocaleProvider>);

describe('every component and screen mirrors and scales (T-0013)', () => {
  it('uses start and end edges, never left or right', () => {
    expect(SOURCES.length).toBeGreaterThan(30);
    const offenders = SOURCES.flatMap(({ file, text }) => text.split('\n').flatMap((line, i) => (PHYSICAL.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [])));
    expect(offenders).toEqual([]);
  });

  it('keeps font scaling on for every Text and TextInput', () => {
    const tags = SOURCES.flatMap(({ file, text }) => [...text.matchAll(/<(Text|TextInput)\b/g)].map((m) => ({ file, tag: text.slice(m.index, text.indexOf('/>', m.index) + 2) })));
    expect(tags.length).toBeGreaterThan(0);
    for (const { file, tag } of tags) {
      expect(tag, file).toMatch(/\ballowFontScaling\b/);
      expect(tag, file).not.toMatch(/allowFontScaling=\{false\}/);
    }
    // One listed clamp (T-1971): an address an assistant publishes about itself, up to 200 characters, is held to two lines with its start
    // kept, so that it does not fill the consent screen. What Zuz says about the assistant, its host, is never clamped.
    const clamps = SOURCES.flatMap(({ file, text }) => [...text.matchAll(/numberOfLines=|adjustsFontSizeToFit/g)].map(() => file));
    expect(clamps).toEqual(['app/connect/[id].tsx']);
  });

  it('puts no fixed height or width on anything that holds a label; only listed decorative shapes have one', () => {
    const fixed = SOURCES.filter(({ text }) => /(?<![A-Za-z])(height|width):\s*\d/.test(text)).map((s) => s.file);
    expect(fixed.sort()).toEqual([...DECORATIVE_FIXED.keys()].sort());
  });

  it('grows the token line height with the font, up to 200%', () => {
    expect(scaledLineHeight(24, 1)).toBe(24);
    expect(scaledLineHeight(24, 1.35)).toBe(33);
    expect(scaledLineHeight(24, 2)).toBe(48);
    expect(scaledLineHeight(24, 3.1)).toBe(24 * MAX_FONT_SCALE);
    expect(scaledLineHeight(24, 0.8)).toBe(24);
  });
});

describe('Hebrew', () => {
  it('turns native RTL on for Hebrew and off for English, and says when a restart applies it', () => {
    const manager = (isRTL: boolean) => {
      const calls: string[] = [];
      const m: LayoutDirection = { isRTL, allowRTL: (b) => void calls.push(`allow:${b}`), forceRTL: (b) => void calls.push(`force:${b}`) };
      return { m, calls };
    };
    const he = manager(false);
    expect(applyLayoutDirection('he', he.m)).toBe(true);
    expect(he.calls).toEqual(['allow:true', 'force:true']);
    expect(applyLayoutDirection('he', manager(true).m)).toBe(false);
    const en = manager(true);
    expect(applyLayoutDirection('en', en.m)).toBe(true);
    expect(en.calls).toEqual(['allow:false', 'force:false']);
  });

  it('text runs right to left with natural alignment; the entry follows; a code stays left to right', () => {
    wrap(
      'he',
      <>
        <Txt testID="he-text">שלום</Txt>
        <TextField label="סכום" value="" testID="he-field" />
        <OtpInput label="קוד" value="12" onChange={() => undefined} testID="he-otp" />
      </>,
    );
    const text = screen.getByTestId('he-text');
    expect(getComputedStyle(text).direction).toBe('rtl');
    expect(getComputedStyle(text).textAlign).not.toMatch(/left|right/);
    expect(getComputedStyle(screen.getByTestId('he-field')).direction).toBe('rtl');
    const boxes = screen.getByTestId('he-otp').previousElementSibling as HTMLElement;
    expect(getComputedStyle(boxes).direction).toBe('ltr');
  });

  it('chevrons and arrows point onward in reading order', () => {
    expect(onward('en')).toEqual({ arrow: '→', chevron: '›' });
    expect(onward('he')).toEqual({ arrow: '←', chevron: '‹' });
    // The row's chevron is an icon (T-1942): the same file in both languages, mirrored in Hebrew.
    const chevron = (id: string) => {
      const file = screen.getByTestId(id).querySelector('img[src$="chevron-right.png"]');
      expect(file).not.toBeNull();
      return getComputedStyle(file!.parentElement!).transform;
    };
    const { unmount } = wrap('he', <ListRow title="הגדרות" onPress={() => undefined} testID="he-row" />);
    expect(chevron('he-row')).toContain('scaleX(-1)');
    unmount();
    wrap('en', <ListRow title="Settings" onPress={() => undefined} testID="en-row" />);
    expect(chevron('en-row')).not.toContain('scaleX(-1)');
  });

  // The banner's bar uses borderStartWidth; react-native-web resolves start to a physical edge in jsdom,
  // so its mirroring is held by the source scan above rather than by a render here.
});

describe('redesign primitives mirror, keep money exact and are reachable (T-0671)', () => {
  afterEach(cleanup);
  const big = money(123_456_789_012_345_678n, 'ILS');
  const tabs = [
    { key: 'home', label: 'Home', icon: 'tab-home' },
    { key: 'card', label: 'Card', icon: 'tab-card' },
    { key: 'help', label: 'Help', icon: 'tab-help' },
  ] as const;

  it('BalanceHero shows a bigint amount in both currencies without losing a digit, in English and Hebrew', () => {
    const { unmount } = wrap('en', <BalanceHero label="Balance" ils={big} usd={money(9_007_199_254_740_993n, 'USD')} testID="hero" />);
    const en = screen.getByTestId('hero').textContent ?? '';
    expect(en).toContain('1,234,567,890,123,456.78');
    expect(en).toContain('90,071,992,547,409.93');
    unmount();
    wrap('he', <BalanceHero label="יתרה" ils={big} testID="hero-he" />);
    expect(screen.getByTestId('hero-he').textContent).toContain('1,234,567,890,123,456.78');
    expect(getComputedStyle(screen.getByTestId('hero-he')).direction).toBe('rtl');
  });

  it('BalanceHero is a labelled summary a screen reader reads as one line', () => {
    wrap('en', <BalanceHero label="Balance" ils={money(250_000n, 'ILS')} testID="hero" />);
    const hero = screen.getByTestId('hero');
    expect(hero.getAttribute('aria-label')).toMatch(/Balance.*2,500\.00/);
  });

  it('TabBar marks the active tab, calls back with the key, and gives every tab a 44 point target', () => {
    const picked: string[] = [];
    wrap('en', <TabBar items={tabs} active="card" onSelect={(k) => picked.push(k)} testID="tabs" />);
    const items = screen.getAllByRole('tab');
    expect(items.map((e) => e.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    for (const e of items) expect(parseFloat(getComputedStyle(e).minHeight)).toBeGreaterThanOrEqual(44);
    fireEvent.click(items[2]!);
    expect(picked).toEqual(['help']);
  });

  it('TabBar keeps the tabs in reading order and sets the row direction per locale (native mirroring is I18nManager, checked on device)', () => {
    const { unmount } = wrap('he', <TabBar items={tabs.map((t) => ({ ...t, label: `ת-${t.key}` }))} active="home" onSelect={() => undefined} testID="tabs-he" />);
    expect(screen.getAllByRole('tab').map((e) => e.textContent)).toEqual(['ת-home', 'ת-card', 'ת-help']);
    expect(getComputedStyle(screen.getByTestId('tabs-he')).direction).toBe('rtl');
    unmount();
    wrap('en', <TabBar items={tabs} active="home" onSelect={() => undefined} testID="tabs-en" />);
    expect(getComputedStyle(screen.getByTestId('tabs-en')).direction).toBe('ltr');
  });

  it('TabBar puts a decorative 24 point icon over each label; the active tab has the heavier file, weight 700 and the action colour (T-1939)', () => {
    wrap('en', <TabBar items={tabs} active="card" onSelect={() => undefined} testID="tabs" />);
    const items = screen.getAllByRole('tab');
    const th = mobileLight;
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    expect(items.map((e) => e.querySelector('img')!.getAttribute('src')!.split('/').pop())).toEqual(['tab-home.png', 'tab-card-active.png', 'tab-help.png']);
    expect(items.map((e) => e.querySelector('feFlood')!.getAttribute('flood-color'))).toEqual([th.color.text.secondary, th.color.action.primary, th.color.text.secondary]);
    for (const [i, e] of items.entries()) {
      const icon = e.querySelector('[aria-hidden="true"]') as HTMLElement;
      expect(getComputedStyle(icon).width).toBe(`${th.icon.size.lg}px`);
      const label = screen.getByText(tabs[i]!.label);
      expect(icon.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const style = getComputedStyle(label);
      expect([style.fontSize, style.lineHeight, style.fontWeight, style.color]).toEqual(['12px', '16px', i === 1 ? '700' : '500', rgb(i === 1 ? th.color.action.primary : th.color.text.secondary)]);
      expect(style.textTransform).not.toBe('uppercase');
      expect(getComputedStyle(e).paddingTop).toBe('10px');
    }
    const bar = getComputedStyle(screen.getByTestId('tabs'));
    expect([bar.backgroundColor, bar.borderTopWidth, bar.borderTopColor]).toEqual([rgb(th.color.bg.surface), '1px', rgb(th.color.border.default)]);
  });

  it('Badge has a brand tone', () => {
    wrap('en', <><Badge label="New" tone="brand" testID="badge" /><Badge label="Old" testID="plain" /></>);
    expect(screen.getByTestId('badge').textContent).toBe('New');
    expect(getComputedStyle(screen.getByTestId('badge')).backgroundColor).not.toBe(getComputedStyle(screen.getByTestId('plain')).backgroundColor);
  });

  it('BalanceHero with purses folds each currency into the hero: balance first, then what is on hold, then the way in (T-0679)', () => {
    const opened: string[] = [];
    const purses = [
      { currency: 'ILS' as const, available: money(123_456_789_012_345_678n, 'ILS'), availableLabel: 'Available · ILS', seeAllLabel: 'See all', onOpen: () => opened.push('ILS') },
      { currency: 'USD' as const, available: money(30_000n, 'USD'), holds: money(2_000n, 'USD'), availableLabel: 'Available · USD', holdsText: '$20.00 on hold', seeAllLabel: 'See all', onOpen: () => opened.push('USD') },
    ];
    wrap('en', <BalanceHero label="Your balance" ils={money(0n, 'ILS')} purses={purses} testID="hero" />);
    const ils = screen.getByTestId('home-purse-ILS').textContent ?? '';
    expect(ils).toContain('1,234,567,890,123,456.78');
    expect(ils.indexOf('Available · ILS')).toBeLessThan(ils.indexOf('1,234'));
    const usd = screen.getByTestId('home-purse-USD').textContent ?? '';
    expect(usd.indexOf('$300.00')).toBeGreaterThan(-1);
    expect(usd.indexOf('$300.00')).toBeLessThan(usd.indexOf('$20.00 on hold'));
    expect(screen.getByTestId('home-holds-USD').textContent).toBe('$20.00 on hold');
    expect(screen.queryByTestId('home-holds-ILS')).toBeNull();
    fireEvent.click(screen.getByTestId('home-wallet-USD'));
    fireEvent.click(screen.getByTestId('home-wallet-ILS'));
    expect(opened).toEqual(['USD', 'ILS']);
  });

  it('with purses the hero is not one accessible node (its buttons stay reachable); without them it still reads as one line', () => {
    const purse = { currency: 'ILS' as const, available: money(250_000n, 'ILS'), availableLabel: 'Available · ILS', seeAllLabel: 'See all', onOpen: () => undefined };
    const { unmount } = wrap('en', <BalanceHero label="Your balance" ils={money(250_000n, 'ILS')} purses={[purse]} testID="hero" />);
    expect(screen.getByTestId('hero').getAttribute('aria-label')).toBeNull();
    expect(screen.getByRole('button', { name: /See all/ })).toBeTruthy();
    unmount();
    wrap('en', <BalanceHero label="Your balance" ils={money(250_000n, 'ILS')} testID="hero2" />);
    expect(screen.getByTestId('hero2').getAttribute('aria-label')).toMatch(/2,500\.00/);
  });
});
