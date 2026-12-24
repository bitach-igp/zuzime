// Balance card (T-0671, purses T-0679, the new look T-1944): a gradient with facets, the shekel balance large and the dollar
// balance in a panel when the member holds one. Amounts go through `format(Money, locale)`, never a Number, so a bigint stays
// exact, and none is cut, shortened or broken inside a number: the size follows the width and the phone's text size (T-1946).
// Without `purses` the card reads as one line to a screen reader. With `purses` (Home) each purse is one button that opens that
// currency's activity, named with its label, balance, what is on hold and "See all"; then the card is not one accessible node.
import { format, type Currency, type Money } from '@zuz/domain';
import { Image, Platform, Pressable, StyleSheet, useWindowDimensions, View, type TextStyle } from 'react-native';
import facets from '../../assets/hero/facets.png';
import { fitFontSize } from '../fit-text.ts';
import { intlLocale, isRtl, useLocale } from '../i18n.ts';
import { useTheme, useThemeMode } from '../theme.ts';
import { useWholeWords, WHOLE_WORDS } from '../whole-words.ts';
import { Icon } from './Icon.tsx';
import { scaledLineHeight, Txt, type TxtProps } from './Txt.tsx';

export interface HeroPurse {
  currency: Currency;
  available: Money;
  /** Shown as `holdsText` when money is reserved; the text is built by the caller (it is copy). */
  holds?: Money;
  holdsText?: string;
  availableLabel: string;
  /** Ends the purse's spoken name; it is not drawn. */
  seeAllLabel: string;
  onOpen(): void;
}

export interface BalanceHeroProps {
  label: string;
  ils: Money;
  usd?: Money;
  purses?: readonly HeroPurse[];
  testID?: string;
}

/** The design's points that no token holds. */
const INSET = 22;
const INSET_END = 18;
/** The other purse's amount: size, line height and tracking in em. */
const PANEL_AMOUNT = { size: 22, line: 28, tracking: -0.02 };
/** For a browser; a plain object, so that it is written on the element and wins over react-native-web's own wrapping. */
const ONE_LINE = { whiteSpace: 'nowrap' } as TextStyle;

/** An amount on its own line: it shrinks as far as it takes to stay whole. */
function Amount({ style, ...rest }: TxtProps) {
  const ref = useWholeWords();
  // The sign stays with its number: a browser may otherwise break before it, and then nothing is measured as too wide.
  return <Txt ref={ref} style={[style, WHOLE_WORDS, Platform.OS === 'web' ? ONE_LINE : null]} {...rest} />;
}

/** The share of the card's width where the labels keep their contrast on the gradient (T-1938). */
const TEXT_SHARE = 0.6;

export function BalanceHero({ label, ils, usd, purses, testID }: BalanceHeroProps) {
  const th = useTheme();
  const mode = useThemeMode();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const main = format(ils, intlLocale(locale));
  const { hero } = th.color;
  // On native, mirroring follows I18nManager (applied at the restart `applyLayoutDirection` reports); only react-native-web needs the
  // direction set, because there the page has no native layout manager.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  const frame = [styles.frame, { borderRadius: th.radius.xl, boxShadow: th.glow.hero }, webDirection];
  const inside = { padding: INSET, paddingBottom: INSET_END };

  const cardWidth = width - 2 * th.layout.gutter.mobile;
  const amountWidth = cardWidth - 2 * INSET;
  const panelAmountWidth = amountWidth - 2 * th.space[4] - th.icon.size.md - th.space[2];
  const panelInset = INSET + th.space[4];
  /** Holds a line that starts `inset` points in to the first part of the card. */
  const short = (inset: number) => ({ maxWidth: cardWidth * TEXT_SHARE - inset });
  /** The size of an amount that has `room` points: `base`, or less to stay on one line, with its line height and tracking. */
  const fitted = (text: string, type: { size: number; line: number; tracking: number }, room: number) => {
    const size = fitFontSize({ text, base: type.size, width: room, fontScale, min: 1 });
    return { fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.line) / type.size), fontScale), letterSpacing: size * type.tracking };
  };
  const money = th.typography.moneyHero;
  const mainSize = (text: string) => fitted(text, { size: money.fontSize, line: money.lineHeight, tracking: money.letterSpacing / money.fontSize }, amountWidth);
  const medium = { fontWeight: String(th.font.weight.medium) as TextStyle['fontWeight'] };

  // The gradient and the facets, one layer behind the text. In Hebrew it alone is mirrored, so the bright side stays at the
  // reading end. The plain colour shows where a gradient is not drawn.
  const backdrop = (
    <View
      testID={testID ? `${testID}-backdrop` : undefined}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        StyleSheet.absoluteFill,
        styles.backdrop,
        { borderRadius: th.radius.xl, backgroundColor: hero.mid, backgroundImage: `linear-gradient(135deg, ${hero.start} 0%, ${hero.mid} ${mode === 'dark' ? 50 : 55}%, ${hero.end} 100%)` },
        isRtl(locale) ? styles.mirrored : null,
      ]}
    >
      <Image source={facets} resizeMode="stretch" fadeDuration={0} style={[StyleSheet.absoluteFill, styles.facets]} />
    </View>
  );

  if (purses && purses.length > 0) {
    const [first, ...others] = purses as [HeroPurse, ...HeroPurse[]];
    const name = (p: HeroPurse, amount: string) => [p.availableLabel, amount, p.holdsText, p.seeAllLabel].filter(Boolean).join('. ');
    /** The line about held money. The words may wrap; the amount gets a smaller size of its own before it would be broken. */
    const held = (p: HeroPurse, room: number, cap: { maxWidth: number } | null) => {
      if (!p.holdsText) return null;
      const amount = p.holds ? format(p.holds, intlLocale(locale)) : '';
      const [before, ...after] = amount ? p.holdsText.split(amount) : [p.holdsText];
      const { fontSize } = th.typography.caption;
      const size = fitFontSize({ text: amount, base: fontSize, width: room, fontScale, min: 1 });
      return (
        <Txt variant="caption" tone="heroLabel" tabular testID={`home-holds-${p.currency}`} style={cap}>
          {after.length && size < fontSize ? (
            <>
              {before}
              <Txt variant="caption" tone="heroLabel" style={{ fontSize: size }}>
                {amount}
              </Txt>
              {after.join(amount)}
            </>
          ) : (
            p.holdsText
          )}
        </Txt>
      );
    };
    const amount = format(first.available, intlLocale(locale));
    return (
      <View testID={testID} style={frame}>
        {backdrop}
        {/* The design draws no heading over the purses; a screen reader still finds one, in the card's top inset. */}
        <Txt variant="label" accessibilityRole="header" style={styles.unseen}>
          {label}
        </Txt>
        <View style={inside}>
          <Pressable accessibilityRole="button" accessibilityLabel={name(first, amount)} onPress={first.onOpen} testID={`home-wallet-${first.currency}`} style={({ pressed }) => [styles.touch, { minHeight: th.size.touch }, pressed ? styles.pressed : null]}>
            <View testID={`home-purse-${first.currency}`}>
              <Txt variant="label" tone="heroLabel" style={[medium, short(INSET)]}>
                {first.availableLabel}
              </Txt>
              <Amount variant="moneyHero" tone="heroText" style={mainSize(amount)}>
                {amount}
              </Amount>
              {held(first, short(INSET).maxWidth, short(INSET))}
            </View>
          </Pressable>
          {others.map((p, i) => {
            const other = format(p.available, intlLocale(locale));
            return (
              <Pressable
                key={p.currency}
                accessibilityRole="button"
                accessibilityLabel={name(p, other)}
                onPress={p.onOpen}
                testID={`home-wallet-${p.currency}`}
                style={({ pressed }) => [
                  styles.panel,
                  { minHeight: th.size.touch, marginTop: i === 0 ? INSET : th.space[2], paddingVertical: th.space[3], paddingHorizontal: th.space[4], gap: th.space[2], borderRadius: th.radius.md, backgroundColor: hero.panel },
                  pressed ? styles.pressed : null,
                ]}
              >
                <View testID={`home-purse-${p.currency}`} style={styles.panelText}>
                  <Txt variant="caption" tone="heroLabel" style={short(panelInset)}>
                    {p.availableLabel}
                  </Txt>
                  <Amount variant="title2" tone="heroText" tabular style={fitted(other, PANEL_AMOUNT, panelAmountWidth)}>
                    {other}
                  </Amount>
                  {/* The dark panel holds the contrast everywhere (T-1938): no cap on this line. */}
                  {held(p, panelAmountWidth, null)}
                </View>
                <Icon name="chevron-right" size={th.icon.size.md} color={hero.accent} />
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }
  const side = usd ? format(usd, intlLocale(locale)) : undefined;
  return (
    <View testID={testID} accessible accessibilityLabel={side ? `${label}. ${main}. ${side}` : `${label}. ${main}`} style={frame}>
      {backdrop}
      <View style={inside}>
        <Txt variant="label" tone="heroLabel" style={[medium, short(INSET)]}>
          {label}
        </Txt>
        <Amount variant="moneyHero" tone="heroText" style={mainSize(main)}>
          {main}
        </Amount>
        {side ? (
          <Amount variant="title2" tone="heroText" tabular style={fitted(side, PANEL_AMOUNT, amountWidth)}>
            {side}
          </Amount>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { alignSelf: 'stretch' },
  backdrop: { overflow: 'hidden', pointerEvents: 'none' },
  mirrored: { transform: [{ scaleX: -1 }] },
  facets: { width: '100%', height: '100%' },
  touch: { justifyContent: 'center' },
  panel: { flexDirection: 'row', alignItems: 'center' },
  panelText: { flex: 1 },
  pressed: { opacity: 0.8 },
  unseen: { position: 'absolute', top: 0, color: 'transparent', pointerEvents: 'none' },
});
