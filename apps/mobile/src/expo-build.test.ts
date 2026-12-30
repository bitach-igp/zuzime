// The native build settings and the one React version of the workspace (T-1929).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import appConfig from '../app.config.ts';

const root = new URL('../../../', import.meta.url);
const json = <T>(url: URL): T => JSON.parse(readFileSync(url, 'utf8')) as T;

type Plugin = string | [string, { android?: { minSdkVersion?: number } }];
type Deps = Record<string, string>;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('TST-MOB-1929 expo build', () => {
  const profiles = json<{ build: Record<string, { env?: Deps }> }>(new URL('../eas.json', import.meta.url)).build;

  it.each(Object.entries(profiles))('TST-MOB-1929 the %s build takes Android 9 (API 28) as its minimum', (_name, profile) => {
    vi.stubEnv('EXPO_PUBLIC_APP_ENV', profile.env?.['EXPO_PUBLIC_APP_ENV']);
    const { expo } = json<{ expo: Record<string, unknown> }>(new URL('../app.json', import.meta.url));
    const plugins = appConfig({ config: expo })['plugins'] as Plugin[];
    const entries = plugins.filter((p) => (Array.isArray(p) ? p[0] : p) === 'expo-build-properties');
    expect(entries).toEqual([['expo-build-properties', { android: { minSdkVersion: 28 } }]]);
  });

  it('TST-MOB-1929 the workspace has one version of react and react-dom, the two equal', () => {
    const files = [
      new URL('package.json', root),
      ...['apps/', 'packages/'].flatMap((dir) =>
        readdirSync(new URL(dir, root)).map((name) => new URL(`${dir}${name}/package.json`, root)),
      ),
    ].filter((url) => existsSync(url));
    const versions = (name: string): string[] => [
      ...new Set(
        files.flatMap((url) => {
          const pkg = json<{ dependencies?: Deps; devDependencies?: Deps }>(url);
          return [pkg.dependencies?.[name], pkg.devDependencies?.[name]].filter((v): v is string => v !== undefined);
        }),
      ),
    ];
    expect(versions('react')).toHaveLength(1);
    expect(versions('react-dom')).toEqual(versions('react'));
  });

  it('TST-MOB-1929 expo leaves react and react-dom to the workspace', () => {
    const pkg = json<{ expo?: { install?: { exclude?: string[] } } }>(new URL('../package.json', import.meta.url));
    expect(pkg.expo?.install?.exclude).toEqual(['react', 'react-dom']);
  });
});
