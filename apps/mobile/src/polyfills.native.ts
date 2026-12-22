// Runs before anything else on a phone (entry.ts): see random.ts.
import { uuid } from 'expo';
import { installRandom } from './random.ts';

installRandom(globalThis, () => uuid.v4());
