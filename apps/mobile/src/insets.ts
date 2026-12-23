// The web and test build of the safe-area seam (T-1943): there is no notch or home bar to keep clear of. Metro picks
// `insets.native.ts` on iOS and Android; importers write the path without an extension so it can choose, as for `native-bindings`.
export interface Insets {
  top: number;
  bottom: number;
}

const NONE: Insets = { top: 0, bottom: 0 };

export function useInsets(): Insets {
  return NONE;
}
