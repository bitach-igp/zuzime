// The bundled fonts in a browser (T-2042): Inter and Rubik, one file per weight the theme uses, declared under the names the
// theme asks for and served with the app, never from another site. `font-display: fallback` holds text back for about 100 ms at
// most, then draws the system font, and swaps only if the file comes soon after. A phone has the same files built in by the
// expo-font plugin (app.json), so it takes `fonts.native.ts` and loads nothing.
import inter400 from '../assets/fonts/Inter_400Regular.ttf';
import inter500 from '../assets/fonts/Inter_500Medium.ttf';
import inter600 from '../assets/fonts/Inter_600SemiBold.ttf';
import inter700 from '../assets/fonts/Inter_700Bold.ttf';
import rubik400 from '../assets/fonts/Rubik_400Regular.ttf';
import rubik500 from '../assets/fonts/Rubik_500Medium.ttf';
import rubik600 from '../assets/fonts/Rubik_600SemiBold.ttf';
import rubik700 from '../assets/fonts/Rubik_700Bold.ttf';

const FACES = [
  ['Inter', 400, inter400],
  ['Inter', 500, inter500],
  ['Inter', 600, inter600],
  ['Inter', 700, inter700],
  ['Rubik', 400, rubik400],
  ['Rubik', 500, rubik500],
  ['Rubik', 600, rubik600],
  ['Rubik', 700, rubik700],
] as const;

const ID = 'zuz-fonts';

/** Metro and Vite give a file as its address or as an object that holds it. */
const address = (file: string | { uri: string }): string => (typeof file === 'string' ? file : file.uri);

export function installFonts(doc: Document): void {
  if (doc.getElementById(ID)) return;
  const style = doc.createElement('style');
  style.id = ID;
  style.textContent = FACES.map(([family, weight, file]) => `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:fallback;src:url("${address(file)}") format("truetype")}`).join('\n');
  doc.head.appendChild(style);
}

if (typeof document !== 'undefined') installFonts(document);
