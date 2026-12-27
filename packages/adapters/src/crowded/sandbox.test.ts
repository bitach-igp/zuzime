import { expect, it } from 'vitest';
// eslint-disable-next-line
import { main } from './tmp-probe.mjs';

it('Crowded sandbox contact check', async () => {
  const sleep = (ms: number) => new Promise((r) => globalThis.setTimeout(r, ms));
  const code = await main([], process.env, { fetch: globalThis.fetch, sleep, out: (l: string) => process.stdout.write(`PROBE ${l}\n`) });
  expect(code).toBe(0);
}, 240_000);
