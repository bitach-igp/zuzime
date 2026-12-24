// What a text asks for (T-2042). A phone takes one family name, and draws a glyph the family lacks, or the whole line if the
// family is missing, in the system font by itself. A browser draws its default serif unless the list says otherwise: the other
// bundled family (Inter has no Hebrew letters), then the system's.
import { Platform } from 'react-native';

export function fontStack(family: string, os: string = Platform.OS): string {
  if (os !== 'web') return family;
  return `${family}, ${family === 'Rubik' ? 'Inter' : 'Rubik'}, system-ui, sans-serif`;
}
