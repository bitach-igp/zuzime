// A QR code drawn with plain views (T-2023): no native module. The encoder is Nayuki's, vendored in src/third-party/qrcodegen.
// The square is black on white in both modes, with a quiet zone of four modules and whole points to a module, so no seam
// shows between them. The text is never part of the image's name, and is not logged or sent.
import { useMemo, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { useDevice } from '../device.ts';
import { t, useLocale } from '../i18n.ts';
import { useTheme } from '../theme.ts';
import qrcodegen from '../third-party/qrcodegen/qrcodegen.ts';
import { Button } from './Button.tsx';
import { Txt } from './Txt.tsx';

/** Light modules all round the symbol, as the standard asks. */
const QUIET = 4;
/** A larger symbol would not have two points a module on the narrowest screen. */
const LARGEST_VERSION = 20;
const POINTS_MAX = 6;
const POINTS_MIN = 2;
/** A camera reads dark on light; neither follows the theme. */
const DARK = '#000000';
const LIGHT = '#FFFFFF';

interface Run {
  x: number;
  y: number;
  length: number;
}

/** The dark runs of each row at error correction level M, or nothing for a text that is empty or too long. */
function encode(payload: string): { size: number; runs: Run[] } | undefined {
  if (!payload) return undefined;
  let code;
  try {
    code = qrcodegen.QrCode.encodeSegments(qrcodegen.QrSegment.makeSegments(payload), qrcodegen.QrCode.Ecc.MEDIUM, 1, LARGEST_VERSION, -1, false);
  } catch {
    // The library's error is not kept: nothing about the text goes anywhere.
    return undefined;
  }
  const runs: Run[] = [];
  for (let y = 0; y < code.size; y++) {
    for (let x = 0; x < code.size; x++) {
      if (!code.getModule(x, y)) continue;
      const from = x;
      while (code.getModule(x + 1, y)) x++;
      runs.push({ x: from, y, length: x - from + 1 });
    }
  }
  return { size: code.size, runs };
}

function CopyText({ payload }: { payload: string }) {
  const locale = useLocale();
  const { clipboard } = useDevice();
  const [copied, setCopied] = useState<string>();
  return (
    <Button
      label={t(copied === payload ? 'qr.copied' : 'qr.copy', locale)}
      variant="secondary"
      onPress={() => void clipboard.copy(payload).then(() => setCopied(payload), () => undefined)}
      testID="qr-copy"
    />
  );
}

/** `copy`: the screen has no copy button of its own, so a text that cannot be drawn gets one here. */
export function QrCode({ payload, label, copy = false, testID = 'qr' }: { payload: string; label: string; copy?: boolean; testID?: string }) {
  const th = useTheme();
  const locale = useLocale();
  const { width } = useWindowDimensions();
  const code = useMemo(() => encode(payload), [payload]);
  // Inside a card of a screen: less the gutters and the card's sides. Text size does not change a picture.
  const room = width - 2 * th.layout.gutter.mobile - 2 * th.space[4];
  const side = code ? code.size + 2 * QUIET : 0;
  // The largest version still fits the narrowest screen at the least size.
  const point = Math.max(POINTS_MIN, Math.min(POINTS_MAX, Math.floor(room / side)));
  return (
    <View testID={testID} style={{ alignSelf: 'center', alignItems: 'center', maxWidth: '100%', gap: th.space[2] }}>
      {code ? (
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={label}
          accessibilityIgnoresInvertColors
          testID={`${testID}-image`}
          // Left to right in every language: a mirrored code is another picture.
          style={{ alignSelf: 'center', direction: 'ltr', width: side * point, height: side * point, backgroundColor: LIGHT }}
        >
          {code.runs.map((r) => (
            <View key={`${r.x}-${r.y}`} style={{ position: 'absolute', start: (r.x + QUIET) * point, top: (r.y + QUIET) * point, width: r.length * point, height: point, backgroundColor: DARK }} />
          ))}
        </View>
      ) : (
        <>
          <Txt tone="secondary" style={{ textAlign: 'center' }}>
            {t('qr.unavailable', locale)}
          </Txt>
          {copy && payload ? <CopyText payload={payload} /> : null}
        </>
      )}
      <Txt variant="caption" tone="secondary" selectable style={{ fontFamily: 'monospace', textAlign: 'center' }}>
        {payload}
      </Txt>
    </View>
  );
}
