import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// eslint-disable-next-line
import { main } from './tmp-probe.mjs';

it('Crowded sandbox embed check', async () => {
  const pub = readFileSync(new URL('./tmp-probe.pub', import.meta.url), 'utf8');
  const code = await main('setup', process.env, { fetch: globalThis.fetch, pub, out: (l: string) => process.stdout.write(`PROBE ${l}\n`) });
  expect(code).toBe(0);
}, 480_000);
