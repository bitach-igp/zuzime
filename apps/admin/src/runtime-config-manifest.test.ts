// T-1589: the admin half of the public runtime contract (`contracts/runtime-config/admin.json`). Key names and kinds only: no value, host,
// account id or secret. The private repository checks its Terraform against this file at the commit it deploys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { adminConfigSchema, API_MODE_KEYS, API_MODE_OPTIONAL_KEYS } from './config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MANIFEST_DIR = path.join(ROOT, 'contracts/runtime-config');
const UPDATE_COMMAND = 'UPDATE_RUNTIME_MANIFEST=1 pnpm --filter @zuz/admin test runtime-config-manifest';
const UPDATE = process.env['UPDATE_RUNTIME_MANIFEST'] === '1';

type Shape = Record<string, { safeParse(v: unknown): { success: boolean } }>;
interface SchemaLike {
  shape: Shape;
}
const schemaOf = (): SchemaLike => adminConfigSchema as unknown as SchemaLike;

/** A key is required when its field rejects `undefined`: the derivation `infra-contract.test.ts` has always used. */
const adminManifest = (schema: SchemaLike) => {
  const entries = Object.entries(schema.shape);
  return {
    required: entries.filter(([, field]) => !field.safeParse(undefined).success).map(([key]) => key).sort(),
    optional: entries.filter(([, field]) => field.safeParse(undefined).success).map(([key]) => key).sort(),
    // Optional in the schema, required when ADMIN_DATA=api (and the one read there without being required).
    apiModeRequired: [...API_MODE_KEYS].sort(),
    apiModeOptional: [...API_MODE_OPTIONAL_KEYS].sort(),
  };
};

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

describe('the admin runtime config manifest (T-1589)', () => {
  it('TST-SPL-041: admin.json equals the admin schema-derived object, and a key added to the schema without the manifest fails with the command', () => {
    checkManifest(MANIFEST_DIR, 'admin.json', adminManifest(schemaOf()), UPDATE);

    const file = JSON.parse(fs.readFileSync(path.join(MANIFEST_DIR, 'admin.json'), 'utf8')) as ReturnType<typeof adminManifest>;
    expect(file.required.length).toBeGreaterThan(0);
    // The api-mode keys are optional in the schema: they stay in `optional` and are also named in `apiModeRequired`.
    for (const k of file.apiModeRequired) expect(file.optional).toContain(k);
    for (const k of file.apiModeOptional) expect(file.optional).toContain(k);
    const strings: string[] = [];
    JSON.stringify(file, (_k, v) => (typeof v === 'string' && strings.push(v), v));
    for (const s of strings) expect(s, s).toMatch(/^[A-Za-z0-9_-]+$/);

    const extended: SchemaLike = { shape: { ...schemaOf().shape, A_NEW_REQUIRED_KEY: z.string() } };
    expect(adminManifest(extended).required).toContain('A_NEW_REQUIRED_KEY');
    expect(() => checkManifest(MANIFEST_DIR, 'admin.json', adminManifest(extended), false)).toThrow(UPDATE_COMMAND);
  });

  it('TST-SPL-043: writing twice with the update switch gives byte-identical files, equal to the committed one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-manifest-'));
    try {
      const run = (): string => {
        checkManifest(dir, 'admin.json', adminManifest(schemaOf()), true);
        return fs.readFileSync(path.join(dir, 'admin.json'), 'utf8');
      };
      const first = run();
      expect(run()).toBe(first);
      expect(first.endsWith('}\n') && !first.endsWith('\n\n')).toBe(true);
      expect(first).toBe(fs.readFileSync(path.join(MANIFEST_DIR, 'admin.json'), 'utf8'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
