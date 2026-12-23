// Screen scaffold: canvas background, 20 gutters, scrolls, keyboard-safe, optional pinned footer, inside the phone's safe areas. The
// header (T-1943) is a back button when the layout gives one (`useBack`), the title beside it and an optional `headerEnd` at the far side.
// A long word of the title gets smaller with large text and is never broken inside itself, as in a row (T-1954).
import { Children, createContext, isValidElement, useContext, useEffect, useState, type ReactNode } from 'react';
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { BLOCK_MS } from '../flow-end.ts';
import { t, useLocale } from '../i18n.ts';
import { useInsets } from '../insets';
import { useBack } from '../navigation.ts';
import { useTheme } from '../theme.ts';
import { Icon } from './Icon.tsx';
import type { IconName } from './icons.generated.ts';
import { ListRow, Words } from './ListRow.tsx';
import { scaledLineHeight, Txt } from './Txt.tsx';

/** True where something above the screen, or below it (the tab bar), already keeps clear of that edge: the screen then does not. */
export const TopTakenContext = createContext(false);
export const BottomTakenContext = createContext(false);
/** How far down the window the screen starts, under a notice or the persona bar: the keyboard is measured from there. */
export const AboveContext = createContext(0);

/** `writing`, for `BLOCK_MS` at most: a call that never answers does not hold the member, as for a send (T-1957). */
export function useHeld(writing: boolean): boolean {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!writing) return;
    const timer = setTimeout(() => setWaited(true), BLOCK_MS);
    return () => {
      clearTimeout(timer);
      setWaited(false);
    };
  }, [writing]);
  return writing && !waited;
}

/** Whether the phone's keyboard is up: it covers the home bar, so the footer then keeps no room for it. A browser says nothing. */
function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(() => Keyboard.isVisible?.() ?? false);
  useEffect(() => {
    // Android has no `will` events.
    const when = Platform.OS === 'ios' ? 'Will' : 'Did';
    const shown = Keyboard.addListener(`keyboard${when}Show`, () => setOpen(true));
    const hidden = Keyboard.addListener(`keyboard${when}Hide`, () => setOpen(false));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);
  return open;
}

export interface ScreenProps {
  title: string;
  subtitle?: string;
  /** A test id for the title, where a screen's title says more than its name (T-1946). */
  titleTestID?: string;
  /** At the far side of the title row, on its first line. */
  headerEnd?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  testID?: string;
  /** The content is at least as high as the room it has, so that a child with `flexGrow` pushes what follows it to the bottom. */
  fill?: boolean;
  /**
   * A write this screen made is out: the header's back waits for its answer. A writing screen says so from the state of its write,
   * never of a read (`flow-ends.test.ts` asks each one).
   */
  writing?: boolean;
}

export function Screen({ title, subtitle, titleTestID, headerEnd, children, footer, testID, writing = false, fill = false }: ScreenProps) {
  const th = useTheme();
  const locale = useLocale();
  const back = useBack();
  const insets = useInsets();
  const top = useContext(TopTakenContext) ? 0 : insets.top;
  const above = useContext(AboveContext);
  const taken = useContext(BottomTakenContext);
  const keyboard = useKeyboardOpen();
  const bottom = taken || keyboard ? 0 : insets.bottom;
  const { width, fontScale } = useWindowDimensions();
  const held = useHeld(writing);
  const off = back !== undefined && (back.off || held);
  const gutter = th.layout.gutter.mobile;
  // The title's first line and the 44-point button share a middle, whichever is the higher with the text size.
  const line = scaledLineHeight(th.typography.title1.lineHeight, fontScale);
  const beside = back !== undefined || headerEnd !== undefined;
  // The points the title has: less the gutters and the button on either side of it (T-1954).
  const room = width - 2 * gutter - (back ? th.size.touch - th.space[3] + th.space[2] : 0) - (headerEnd !== undefined ? th.size.touch + th.space[2] : 0);
  // On native the row mirrors with I18nManager. react-native-web needs `dir`, which also turns `marginStart` to the right side.
  const webDirection: object = Platform.OS === 'web' ? { dir: locale === 'he' ? 'rtl' : 'ltr' } : {};
  const canvas: ViewStyle = { backgroundColor: th.color.bg.canvas };
  return (
    // Android draws edge to edge and no longer shrinks the window for the keyboard, so it pads as iOS does; a browser does neither.
    <KeyboardAvoidingView style={[styles.fill, canvas]} behavior={Platform.OS === 'web' ? undefined : 'padding'} keyboardVerticalOffset={above} testID={testID}>
      <ScrollView contentContainerStyle={{ padding: gutter, paddingTop: gutter + top, paddingBottom: gutter + (footer ? 0 : bottom), gap: th.layout.sectionGap, ...(fill ? { flexGrow: 1 } : {}) }} keyboardShouldPersistTaps="handled">
        <View style={{ gap: th.space[2] }}>
          <View testID="screen-header" {...webDirection} style={[styles.header, { gap: th.space[2] }]}>
            {back ? (
              <Pressable
                testID="screen-back"
                accessibilityRole="button"
                accessibilityLabel={t('common.back', locale)}
                accessibilityState={{ disabled: off }}
                aria-disabled={off}
                disabled={off}
                onPress={back.press}
                style={({ pressed }) => [
                  styles.middle,
                  { minWidth: th.size.touch, minHeight: th.size.touch, marginStart: -th.space[3], marginTop: Math.max(0, (line - th.size.touch) / 2), opacity: off ? 0.4 : pressed ? 0.7 : 1 },
                ]}
              >
                <Icon name="chevron-left" size={th.icon.size.lg} color={th.color.text.primary} />
              </Pressable>
            ) : null}
            <View style={[styles.title, { paddingTop: beside ? Math.max(0, (th.size.touch - line) / 2) : 0 }]}>
              <Words text={title} room={room} variant="title1" accessibilityRole="header" testID={titleTestID} />
            </View>
            {headerEnd !== undefined ? <View style={[styles.middle, { minHeight: th.size.touch, marginTop: Math.max(0, (line - th.size.touch) / 2) }]}>{headerEnd}</View> : null}
          </View>
          {subtitle ? (
            <Txt variant="body" tone="secondary">
              {subtitle}
            </Txt>
          ) : null}
        </View>
        {children}
      </ScrollView>
      {footer ? <View style={{ padding: gutter, paddingBottom: gutter + bottom, gap: th.space[3], backgroundColor: th.color.bg.canvas }}>{footer}</View> : null}
    </KeyboardAvoidingView>
  );
}

const isRow = (node: ReactNode): boolean => isValidElement(node) && node.type === ListRow;

/** Rows that follow one another stay together, so that a heading above them does not space them apart. */
function rowsTogether(children: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  let run: ReactNode[] = [];
  const close = () => {
    if (run.length) out.push(<View key={`rows-${out.length}`}>{run}</View>);
    run = [];
  };
  for (const child of Children.toArray(children)) {
    if (isRow(child)) run.push(child);
    else {
      close();
      out.push(child);
    }
  }
  close();
  return out;
}

/**
 * A surface with the large radius. A card of rows has 4 points above and below them and no gap, since a row has its own height; one
 * that holds anything else (a heading, a field, a button) keeps that off the edges too.
 */
export function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  const th = useTheme();
  const rows = Children.toArray(children).every(isRow);
  return (
    <View testID={testID} style={{ backgroundColor: th.color.bg.surface, borderRadius: th.radius.lg, paddingHorizontal: th.space[4], paddingVertical: rows ? th.space[1] : th.space[4], gap: rows ? 0 : th.space[3] }}>
      {rows ? children : rowsTogether(children)}
    </View>
  );
}

/** An icon in a tinted circle (the screen's own, or a sheet of paper), then what is empty and what to do (T-1949). */
export function EmptyState({ title, body, action, icon = 'file-text' }: { title: string; body: string; action?: ReactNode; icon?: IconName }) {
  const th = useTheme();
  return (
    <View style={{ alignItems: 'center', gap: th.space[3], paddingVertical: th.space[8] }} accessibilityRole="summary">
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden style={{ width: 120, height: 120, borderRadius: th.radius.full, backgroundColor: th.color.tint.blue.fill, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={icon} size={th.icon.size.lg} color={th.color.tint.blue.ink} />
      </View>
      <Txt variant="title2" style={{ textAlign: 'center' }}>
        {title}
      </Txt>
      <Txt variant="body" tone="secondary" style={{ textAlign: 'center' }}>
        {body}
      </Txt>
      {action}
    </View>
  );
}

export function Skeleton({ lines = 3, testID = 'skeleton' }: { lines?: number; testID?: string }) {
  const th = useTheme();
  return (
    <View accessibilityLabel="Loading" accessibilityRole="progressbar" testID={testID} style={{ gap: th.space[3] }}>
      {Array.from({ length: lines }, (_, i) => (
        <View key={i} style={{ minHeight: 16, borderRadius: th.radius.md, backgroundColor: th.color.bg.sunken, width: i % 2 ? '60%' : '90%' }} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'flex-start' },
  title: { flex: 1 },
  middle: { alignItems: 'center', justifyContent: 'center' },
});
