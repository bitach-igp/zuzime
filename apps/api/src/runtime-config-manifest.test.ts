// T-1589: the public half of the runtime contract. `contracts/runtime-config/` holds, as sorted JSON, the configuration keys each
// process requires or accepts and the metrics the apps emit with their dimensions. The private repository checks its Terraform
// against these files at the commit it deploys, so a schema or a metric that changes without the manifest fails here.
// Key names, kinds and metric names only: no value, host, account id or secret ever goes in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { METRIC_DEFS, METRICS_NAMESPACE } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { apiConfigSchema, AUTH_PASSKEY_PORT, EVENTS_PORT, PROVIDER_PORTS, workerConfigSchema } from './config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MANIFEST_DIR = path.join(ROOT, 'contracts/runtime-config');
const UPDATE_COMMAND = 'UPDATE_RUNTIME_MANIFEST=1 pnpm --filter @zuz/api test runtime-config-manifest';
const UPDATE = process.env['UPDATE_RUNTIME_MANIFEST'] === '1';

type Shape = Record<string, { safeParse(v: unknown): { success: boolean } }>;
interface SchemaLike {
  shape: Shape;
}

/** A key is required when its field rejects `undefined`: the derivation `infra-contract.test.ts` has always used. */
const keysOf = (schema: SchemaLike): { required: string[]; optional: string[] } => {
  const entries = Object.entries(schema.shape);
  return {
    required: entries.filter(([, field]) => !field.safeParse(undefined).success).map(([key]) => key).sort(),
    optional: entries.filter(([, field]) => field.safeParse(undefined).success).map(([key]) => key).sort(),
  };
};

const sortedAdapters = (adapters: Readonly<Record<string, readonly string[]>>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(adapters).map(([adapter, keys]) => [adapter, [...keys].sort()]));

/** `PROVIDER_PORTS` plus the passkey leg of the auth port and the events port: per port the key that chooses its provider and each adapter's key set. */
const providerPorts = (): unknown[] =>
  [...Object.entries(PROVIDER_PORTS as Record<string, { env: string; adapters: Record<string, readonly string[]>; plain?: Record<string, readonly string[]> }>), ['auth-passkey', AUTH_PASSKEY_PORT as { env: string; adapters: Record<string, readonly string[]> }] as const, ['events', EVENTS_PORT as { env: string; adapters: Record<string, readonly string[]> }] as const]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([port, row]) => ({
      port,
      env: row.env,
      adapters: sortedAdapters(row.adapters),
      ...('plain' in row && row.plain ? { plain: sortedAdapters(row.plain) } : {}),
    }));

const processManifest = (schema: SchemaLike) => ({ ...keysOf(schema), providerPorts: providerPorts() });

const metricsManifest = (defs: Record<string, { dimensions: readonly string[]; optional?: readonly string[] }>) => ({
  namespace: METRICS_NAMESPACE,
  metrics: Object.entries(defs)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, def]) => ({ name, dimensions: [...def.dimensions].sort(), ...(def.optional ? { optional: [...def.optional].sort() } : {}) })),
});

/** Two-space JSON with every object's keys sorted and a trailing newline: the same bytes on every run. */
const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sortKeys(v)]))
      : value;
const serialise = (value: unknown): string => `${JSON.stringify(sortKeys(value), null, 2)}\n`;

/** Compares `<dir>/<name>` with the object, or writes it when `update` is set. The failure names the command that regenerates it. */
function checkManifest(dir: string, name: string, built: unknown, update: boolean): void {
  const file = path.join(dir, name);
  const wanted = serialise(built);
  if (update) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, wanted);
    return;
  }
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  if (have !== wanted) throw new Error(`contracts/runtime-config/${name} ${have === undefined ? 'is missing' : 'differs from the config it is generated from'}; regenerate it with: ${UPDATE_COMMAND}`);
}

const readJson = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(MANIFEST_DIR, name), 'utf8'));

describe('the runtime config manifest (T-1589)', () => {
  it('TST-SPL-040: api.json and worker.json equal the schema-derived objects, and a key added to a schema without the manifest fails with the command', () => {
    checkManifest(MANIFEST_DIR, 'api.json', processManifest(apiConfigSchema as unknown as SchemaLike), UPDATE);
    checkManifest(MANIFEST_DIR, 'worker.json', processManifest(workerConfigSchema as unknown as SchemaLike), UPDATE);

    // A copy of the schema with one more required key: the committed file no longer matches, and the message says how to fix it.
    const extended: SchemaLike = { shape: { ...(apiConfigSchema as unknown as SchemaLike).shape, A_NEW_REQUIRED_KEY: z.string() } };
    expect(keysOf(extended).required).toContain('A_NEW_REQUIRED_KEY');
    expect(() => checkManifest(MANIFEST_DIR, 'api.json', processManifest(extended), false)).toThrow(UPDATE_COMMAND);

    // The files hold names only: no URL, ARN, host or value can match this.
    for (const name of ['api.json', 'worker.json']) {
      const strings: string[] = [];
      JSON.stringify(readJson(name), (_k, v) => (typeof v === 'string' && strings.push(v), v));
      expect(strings.length).toBeGreaterThan(0);
      for (const s of strings) expect(s, s).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('TST-SPL-042: metrics.json equals METRIC_DEFS, and a metric or dimension changed without the manifest fails with the command', () => {
    checkManifest(MANIFEST_DIR, 'metrics.json', metricsManifest(METRIC_DEFS), UPDATE);

    const file = readJson('metrics.json') as { namespace: string; metrics: { name: string; dimensions: string[]; optional?: string[] }[] };
    expect(file.namespace).toBe(METRICS_NAMESPACE);
    expect(file.metrics.map((m) => m.name)).toEqual(Object.keys(METRIC_DEFS).sort());
    for (const m of file.metrics) {
      const def = (METRIC_DEFS as Record<string, { dimensions: readonly string[]; optional?: readonly string[] }>)[m.name]!;
      expect(m.dimensions, m.name).toEqual([...def.dimensions].sort());
      expect(m.optional, m.name).toEqual(def.optional ? [...def.optional].sort() : undefined);
    }

    const added = { ...METRIC_DEFS, 'a.new_metric': { unit: 'Count', dimensions: ['job'] } };
    expect(() => checkManifest(MANIFEST_DIR, 'metrics.json', metricsManifest(added), false)).toThrow(UPDATE_COMMAND);
    const changed = { ...METRIC_DEFS, 'job.failure': { unit: 'Count', dimensions: ['job', 'market'] } };
    expect(() => checkManifest(MANIFEST_DIR, 'metrics.json', metricsManifest(changed), false)).toThrow(UPDATE_COMMAND);
  });

  it('TST-SPL-043: writing twice with the update switch gives byte-identical files, equal to the committed ones', () => {
    const built = {
      'api.json': processManifest(apiConfigSchema as unknown as SchemaLike),
      'worker.json': processManifest(workerConfigSchema as unknown as SchemaLike),
      'metrics.json': metricsManifest(METRIC_DEFS),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-manifest-'));
    try {
      const run = (): Record<string, string> => {
        for (const [name, value] of Object.entries(built)) checkManifest(dir, name, value, true);
        return Object.fromEntries(Object.keys(built).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
      };
      const first = run();
      const second = run();
      expect(second).toEqual(first);
      for (const [name, text] of Object.entries(first)) {
        expect(text.endsWith('}\n') && !text.endsWith('\n\n'), name).toBe(true);
        expect(text, name).toBe(fs.readFileSync(path.join(MANIFEST_DIR, name), 'utf8'));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
