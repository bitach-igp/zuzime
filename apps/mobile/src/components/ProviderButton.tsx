// "Continue with Apple" and "Continue with Google" (T-1919, REQ-AUTH-004): one shape and one size for both, white with dark text in light and in
// dark. That is the outlined white button of Apple's guidelines (white with no outline on a dark screen) and Google's light button. The mark
// comes first in the reading direction, is not mirrored and grows with the text.
//
// The two marks are drawn from their outlines into 96-pixel images: Apple's in black, Google's in its four colours. They are not files from
// the brands' own kits. A designer compares both, and the size of the text beside them, with the current rules before the buttons are switched on.
import { ActivityIndicator, Image, Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import type { SocialProvider } from '../api.ts';
import { useLocale } from '../i18n.ts';
import { useTheme, useThemeMode } from '../theme.ts';
import { scaledLineHeight, Txt } from './Txt.tsx';

const WHITE = '#FFFFFF';
/** The brands' own colours, so not from the tokens. `outline` is for a light screen; on a dark one Apple's button has none. */
const BRAND: Record<SocialProvider, { ink: string; outline: string; outlineOnDark: string; mark: string }> = {
  apple: {
    ink: '#000000',
    outline: '#000000',
    outlineOnDark: WHITE,
    mark: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgBAMAAAAQtmoLAAAAMFBMVEUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABaPxwLAAAAEHRSTlP+AC2uTdCOagAAAAAAAAAAvk6RYQAAAtlJREFUeNqtmDFv00AUx599taMmEUmGdipp2QtYUSUGKtGtqAyFpRNIUYWYGOCj8A3yDRgQS6VKGdggwkulCAmlLAhKk5yQkqYJsRlsJ35n3707wS2Xuu+n/3vP797d2aqBcrj1TgU9sNX2jZ8fBQs1sHOaeWSpXLL7AGDru2T1AQBCfZfu5KrK7VkbAAA8bWA7mvZ0g7YG0VzTVbBix7RjuI04DaCKuGUqVmVF1Inm1YmmQhBNBa7rUimaDrRfXJz+tjbAJf+WvrghAICzwXUVovRv82yFSdLKxgBQGBlVK7hFg/IOAHZKub7Kgq4NJcFhgB1z6yQV6frub/hW/iwD2IYPALDzFf8N7n0/NwZ3N3r+aRRV6tplbDf90MxLK/vVjX/NRy98gOfvlinorE+yLm36KbWjrRMfpbiUASrnyib4pC0A7FLdZZ2yEPRTtT3M9rACJQDAbiCFMmUP8yYCPBIotNIuORckcAutwSJpb3OUpSoJbKLSsHqkAP6xQgo8wMU3n1AvYYgVmpRAIPjWpoBXwoobUkANK1iUvSuky6GAPwIQUkBoCngCMDMFyFE1BXxTQKzCqilgrMD/e5a4uMdRy8Hi/5hWsviYAASmxcfINmmqAI/xEk3Og4o0Vc3WQyqZtqCo7vULgK6+Nxg4J4GgivpSyOkoKmkFRldH4KWLzxnRxHc3pTDVKMDpOJ1gT4O45kZbVvK27EzBy8eW2bYb93w7056JVRQDoUbUISpDjagPEXCm22uSM581puydAVKYe5qNwM5pbspb1wIY64WwBKhtyxUB8c4pjkeZk/FAvSauJ6LCTNk6Fvc5O7dFZ8dBzmE9HGl4lFaYKk5NKzxvQ3kvB57lXsuCh13ZUujlb1lnGt8f0MXvaj+RONrvFus3fyRGV7Jblt2P5uO30ZeZ+EvL65b0Wna3DQDOy8Rg7QsAQKOnuPg1TuHexbLU2WGf1Vtpg78Utp8Jf6pVUwAAAABJRU5ErkJggg==',
  },
  google: {
    ink: '#1F1F1F',
    outline: '#747775',
    outlineOnDark: '#747775',
    mark: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAMAAADVRocKAAAAwFBMVEUvpFX/zgDxHxfvbyM7lak7ivg+jcz4qwsAf38/gvJIefNOnf+0tSD/VVU3oXM3n3xgrEFAit4AAADpQjQ0p1JBhfP6uwXoQjM7hfIyp1LpQjQzp1Izp1Izp1IxqFPpQjTpQjTpQjTnRTEzp1LuOjNBhPPpQjQzp1L5uwRAhPT6uwT6uwRBhPNBhPP/uQD7uwT7vARBhPQ5m45VqlWSsS3aSCQAf/82omlDh/RBg/VNqkltrTvTuBTtWivzhhr2mRIJ/IYXAAAAQHRSTlMJFQ346yX//wJICgX/A6////8A/v7+/kgVLHBRbtESKdGwFK0OsY+PrnKS0UjQFlFviv8D/wcC/xkm//X/////SDeWsQAAA2pJREFUeNrtmmd/2jAQh53ZzA4sW5HkiRcJ2UBG0zbf/1sVDBQPbcnv+n/Lz/egO+nuNJyRnMYQl2mSuGslaYnhWOpDR8Y4TreW20pxbA7Yx3Tj27GUsQngEqauUCnMNQFj7EoKjzUAl9Lma8RCFQATV0kJVAKMU1dZaS4PwK6WoCRA5++vVeYygDhxtZXkYgB0jRSLAIb23WTBB2BD+71AOwPb7wCgdfttQGzffgswhP0mIE8GsN8EiNZvUsJ4XCuGZSppvwHAalUl79YiUTaNFXNMtyBBUT1IVc3XwyhF9v8B2Csg4Vb1TWaEopK5YM4gvM/vGupBQGHRx0pTr5teoLCruD+QTL701kncFz36f/TtSzRee77vfw5jfw14WAL8L781/C8JmPi1OoHAI1uAe3+jViDSfWuAmy2g5aZ4ZA0w9Xc6sOugGrDnN7V108Ie4LEF2MxXWwNYASZtwDoQuUWA39OBW47sAfb6AP8ztgh4oACmI4uARwrghvOFp6LbJWBCATzYAlwzAPe2AE9LwJQCGNkCFEuAaoyVAHd0wGRowI01gPcfoAmYDA2YWgUMutC8oVPF3dDJrhg6XReMguPbzKa0kjlHFusBZZ5+gIoNuGLpllHRelH+9RMAEKlX3ycK4I3SeF2AlQJ1wB1tlvZbxzlYy1G1f0WdRL3m9/vGvvoQrqkx7rTvtfs3Qmr2z2iT6L2zAZmDhsKZ8QC8zhbqA7Sk5KQ3+jJrbgKb7lmLyNt/Keh9XWMbewH6QmYO8s4bG/E5AAaEW4/loe1RwgcABoRTeiJ6bxyGBAyAVBxOWam6AXBCFiE4EcX3mpFJj1oHUoQFACHfTejQ4w1gd6SWMQmgYqdWpwLgmTeAHQABoIxAVf3r6zF7AI1jzYBHABnpplcU7AZ9SKsEvYPZDPAVVoREKyFEgqw9K54pebQHiEKgr9cf7UrzQjscR8BEx7011j/eNyM8t7Mc9YKCGBG+9QLQv2IJjAib+VrwLonMCPV8LY6411xmXloGojgTXNQZEr6eC68akcl6qGYSl6VRpm2fSF73aoaaltkZHaLWIKg5l9mCktDC3+c+Gpip+YmcqD97iKQRIXH0Hm7MiEwsMmTy9AQF/GCEQWT8eCbq1q9GjRNutWQ3MhEJqizccsIsCwiS+vYv1T/Hpj+mMZ0AAAAASUVORK5CYII=',
  },
};

export interface ProviderButtonProps {
  provider: SocialProvider;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  testID?: string;
}

export function ProviderButton({ provider, label, onPress, disabled = false, loading = false, testID }: ProviderButtonProps) {
  const th = useTheme();
  const dark = useThemeMode() === 'dark';
  const locale = useLocale();
  const { fontScale } = useWindowDimensions();
  const brand = BRAND[provider];
  const side = scaledLineHeight(th.typography.headline.fontSize, fontScale);
  const inactive = disabled || loading;
  // As in TabBar: a phone mirrors the row itself, the browser takes the direction from the language.
  const direction = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy: loading }}
      aria-busy={loading}
      disabled={inactive}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.base,
        { paddingHorizontal: th.space[5], borderRadius: th.radius.md, borderWidth: th.borderWidth.default, borderColor: dark ? brand.outlineOnDark : brand.outline, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 },
      ]}
    >
      <View testID={testID ? `${testID}-row` : undefined} style={[styles.row, { gap: th.space[2] }, direction]}>
        {loading ? (
          <ActivityIndicator accessibilityLabel={label} color={brand.ink} />
        ) : (
          <Image source={{ uri: brand.mark }} accessible={false} accessibilityElementsHidden importantForAccessibility="no" style={{ width: side, height: side }} />
        )}
        <Txt variant="headline" style={[styles.label, { color: brand.ink }]}>
          {label}
        </Txt>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: { alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', minHeight: 52, backgroundColor: WHITE },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  label: { flexShrink: 1, textAlign: 'center', paddingVertical: 12 },
});
