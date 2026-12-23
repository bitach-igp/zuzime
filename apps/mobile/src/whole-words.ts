// A word is never broken inside itself, a number above all (T-1946). On a phone the callers give the text a size that fits, from
// the text size the phone reports. A browser reports none, so there the line is told not to break a word and is measured: one
// drawn wider than its line is handed to the caller, which makes it smaller or gives it more room. Nothing is cut.
import { useEffect, useRef, type ComponentRef, type RefObject } from 'react';
import { Platform, type Text, type TextStyle } from 'react-native';

/** The style that goes with `useWholeWords`: react-native-web breaks long words unless told otherwise. */
export const WHOLE_WORDS = Platform.OS === 'web' ? ({ overflowWrap: 'normal', wordWrap: 'normal' } as unknown as TextStyle) : null;

/** Makes the line's size small enough for its widest word, from what the browser drew. */
export function shrinkToLine(el: HTMLElement): void {
  el.style.fontSize = `${Math.floor((parseFloat(getComputedStyle(el).fontSize) * el.clientWidth) / el.scrollWidth)}px`;
}

/** A ref for a `Txt`: in a browser, `tooWide` is called whenever a word of it is wider than its line. */
export function useWholeWords(tooWide: (el: HTMLElement) => void = shrinkToLine): RefObject<ComponentRef<typeof Text> | null> {
  const ref = useRef<ComponentRef<typeof Text>>(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof ResizeObserver === 'undefined') return;
    const el = ref.current as unknown as HTMLElement | null;
    if (!el) return;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth) tooWide(el);
    });
    watch.observe(el);
    return () => watch.disconnect();
  });
  return ref;
}
