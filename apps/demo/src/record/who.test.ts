// T-1666: the ids and answers the recordings give on the send wizard's "Who is this for?" screen exist in the member app, so a
// rename or a change to the closed lists breaks this test and not a desktop run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEMO_SEND_ORGANIZATION } from '../personas.ts';
import { DEFAULT_WHO, WHO_IDS } from './who.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobile = (rel: string) => fs.readFileSync(path.resolve(here, '../../../mobile', rel), 'utf8');

describe('the send wizard screen the recordings answer (T-1666)', () => {
  const screen = mobile('app/pay/who.tsx');
  const model = mobile('app/pay/pay.model.ts');
  const listOf = (name: string): string[] => {
    const m = new RegExp(`export const ${name}[^=]*= \\[([^\\]]*)\\]`).exec(model);
    return [...(m?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
  };

  it('every test id the recordings use occurs on the screen', () => {
    expect(screen).toContain(`testID="${WHO_IDS.screen}"`);
    expect(screen).toContain(`testID="${WHO_IDS.name}"`);
    expect(screen).toContain(`testID="${WHO_IDS.connection}"`);
    expect(screen).toContain(`testID="${WHO_IDS.next}"`);
    expect(screen).toContain('testID={`who-category-${c}`}');
    expect(screen).toContain('testID={`who-basis-${b}`}');
    expect(screen).toContain('testID={`who-org-${o.id}`}');
    expect(WHO_IDS.category('x')).toBe('who-category-x');
    expect(WHO_IDS.basis('x')).toBe('who-basis-x');
    expect(WHO_IDS.organization('x')).toBe('who-org-x');
  });

  it('the default answers are values the closed lists accept, and the organization is the demo API\'s', () => {
    expect(listOf('CONTEXT_CATEGORIES')).toContain(DEFAULT_WHO.category);
    expect(listOf('QUALIFICATION_BASES')).toContain(DEFAULT_WHO.basis);
    expect(DEFAULT_WHO.organizationId).toBe(DEMO_SEND_ORGANIZATION.id);
    expect(DEFAULT_WHO.connection.trim()).not.toBe('');
    expect(DEFAULT_WHO.connection.length).toBeLessThanOrEqual(280);
  });
});
