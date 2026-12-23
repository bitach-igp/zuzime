// The phone's safe areas (T-1943), from the provider expo-router mounts at its root. Under Vitest the package cannot be imported
// (it loads react-native itself), hence the two files.
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Insets } from './insets.ts';

export function useInsets(): Insets {
  return useSafeAreaInsets();
}
