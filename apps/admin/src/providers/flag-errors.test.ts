// T-1642 (TST-ADM-001): the flag page words its `error` code from a fixed table and never prints the query text; the flip route puts no message on a redirect.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gatesFor } from '@zuz/domain';
import { flagErrorWords, gateWords, missingGateWords } from './flag-errors.ts';

const ADMIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = (rel: string) => fs.readFileSync(path.join(ADMIN, rel), 'utf8');
const ACTOR = { subject: 'zvi', roles: ['admin'], sessionId: '01932e5a-0000-7000-8000-00000000a0a0' };

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

describe('flagErrorWords', () => {
  it('(a) words every known code', () => {
    for (const code of ['GATES_INCOMPLETE', 'SAME_APPROVER', 'CONFLICT', 'FORBIDDEN', 'NOT_FOUND', 'UNAVAILABLE', 'INVALID']) {
      const words = flagErrorWords(code);
      expect(words, code).toBeTypeOf('string');
      expect(words).not.toContain(code);
    }
  });

  it('(a) gives nothing for the step-up code, empty, missing or free text', () => {
    for (const v of ['STEP_UP_REQUIRED', '', undefined, 'Call 555 0100 to restore access', 'gates_incomplete', 'constructor', '__proto__', 'toString']) expect(flagErrorWords(v), String(v)).toBeUndefined();
  });
});

describe('the words of the checklist (T-2296)', () => {
  it('every gate says what it means and what to record; an id that is no gate has no words', () => {
    for (const g of gatesFor('wallet.enabled')) {
      expect(gateWords(g.id)?.means, g.id).toMatch(/\w.*\.$/);
      expect(gateWords(g.id)?.record, g.id).toMatch(/\w.*\.$/);
    }
    for (const id of ['nope', '', 'constructor', '__proto__']) expect(gateWords(id), id).toBeUndefined();
  });

  it('a refusal names its gates by their labels, in the order of the checklist, and never prints an id it does not know', () => {
    const label = (id: string) => gatesFor('wallet.enabled').find((g) => g.id === id)!.label;
    expect(missingGateWords('wallet.enabled', ['pentest', 'tests', '<b>x</b>'])).toBe(`Not signed off yet: ${label('tests')}; ${label('pentest')}`);
    for (const none of [[], ['<b>x</b>'], ['pentest']]) expect(missingGateWords('esim.airalo', none)).toBe(flagErrorWords('GATES_INCOMPLETE'));
  });
});

describe('the flag page and the flip route', () => {
  it('(b) the page words its error through flagErrorWords and never renders the query value', () => {
    const page = source('app/providers/[key]/page.tsx');
    expect(page).toMatch(/const error = flagErrorWords\(/);
    expect(page.match(/sp\['error'\]/g)).toHaveLength(2); // the typeof test and the argument of flagErrorWords, nowhere else
    expect(page).not.toMatch(/const error = (?!flagErrorWords\()/);
  });

  it('(c) the flip route puts no error message on a redirect and stays wrapped in withStepUpRoute', () => {
    const route = source('app/providers/[key]/flip/route.ts');
    expect(route).not.toMatch(/e\.message/);
    expect(route).not.toMatch(/error=/);
    expect(route).toMatch(/export const POST = withStepUpRoute\(/);
  });

  describe('(d) the data layer refuses the flip', () => {
    beforeEach(async () => {
      vi.resetModules();
      const { AdminDataError } = await import('../data/types.ts');
      const refuse = async () => {
        throw new AdminDataError('GATES_INCOMPLETE', 'Release gates not ticked: x');
      };
      vi.doMock('../data/index.ts', () => ({ getAdminData: async () => ({ approveFlip: refuse, proposeFlip: refuse }) }));
      vi.doMock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => ACTOR }));
    });
    afterEach(() => {
      vi.doUnmock('../data/index.ts');
      vi.doUnmock('../ui/actor.ts');
    });

    it('answers the 422 problem, with no redirect', async () => {
      const { POST } = (await import('../../app/providers/[key]/flip/route.ts')) as { POST: (r: Request, c: { params: Promise<{ key: string }> }) => Promise<Response> };
      const res = await POST(new Request('https://admin.zuz.example/x', { method: 'POST', body: new URLSearchParams({ action: 'propose', to: 'true' }) }), { params: Promise.resolve({ key: 'billing.stripe' }) });
      expect(res.status).toBe(422);
      expect(res.headers.get('location')).toBeNull();
      expect(await res.json()).toMatchObject({ code: 'GATES_INCOMPLETE' });
    });
  });
});
