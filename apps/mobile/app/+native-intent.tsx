// expo-router's native intent hook (T-1256): every URL the system opens the app with is rewritten here before routing.
// `initial` (the launch URL) and later URLs get the same answer. Nothing is logged: a link carries tokens.
// The router reads the export named `redirectSystemPath`; a default export is not read (src/native-intent.test.ts).
import { LINK_HOST, systemPathFor } from '../src/deep-links.ts';

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  return systemPathFor(path, { linkHost: LINK_HOST });
}
