// T-2124 (REQ-ADM-002, REQ-INS-004, REQ-INS-020; TST-ADM-002, TST-INS-004, TST-INS-020): whose approval counts, and that every place
// that runs the approval service reads it.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SYSTEM_OWNER } from '../ledger/accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { ApprovalKind, Approver } from './service.ts';
import { roleStanding } from './standing.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const here = uuidv7();
const elsewhere = uuidv7();
let db: TestDatabase;

/** The party ids, by what each person is. */
const who: Record<string, string> = {};

async function orgStaff(name: string, institutionId: string, role: 'staff' | 'finance' | 'admin', active = true): Promise<void> {
  who[name] = uuidv7();
  await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, $4)', [who[name], institutionId, role, active]);
}
async function zuzStaff(name: string, role: string, status: 'invited' | 'active' | 'suspended' | 'removed' = 'active', revoked = false): Promise<void> {
  const id = (who[name] = uuidv7());
  await db.query(`insert into identity.staff_account (id, display_name, email_sealed, email_index, status, created_via, created_at, status_changed_at) values ($1, 'T-2124', $2, $2, $3, 'invite', $4, $4)`, [id, Buffer.from(id), status, NOW]);
  await db.query('insert into identity.staff_role (id, staff_id, role, granted_at, revoked_at) values ($1, $2, $3, $4, $5)', [uuidv7(), id, role, NOW, revoked ? NOW : null]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  for (const id of [here, elsewhere]) await db.query(`insert into org.institution (id, name, market) values ($1, 'T-2124', 'IL')`, [id]);
  await orgStaff('finance', here, 'finance');
  await orgStaff('admin', here, 'admin');
  await orgStaff('viewer', here, 'staff');
  await orgStaff('inactive finance', here, 'finance', false);
  await orgStaff('inactive admin', here, 'admin', false);
  await orgStaff('finance elsewhere', elsewhere, 'finance');
  await orgStaff('admin elsewhere', elsewhere, 'admin');
  await zuzStaff('zuz finance', 'finance');
  await zuzStaff('zuz admin', 'admin');
  await zuzStaff('zuz compliance', 'compliance');
  await zuzStaff('zuz finance revoked', 'finance', 'active', true);
  await zuzStaff('zuz finance invited', 'finance', 'invited');
  await zuzStaff('zuz finance suspended', 'finance', 'suspended');
  await zuzStaff('zuz finance removed', 'finance', 'removed');
  who['nobody'] = uuidv7();
  who['unshaped'] = 'auth0|t2124';
  who['system'] = SYSTEM_OWNER;
}, 60_000);
afterAll(async () => db.close());

/** The names, of everyone here, whose approval in `role` stands for this kind of request. */
async function standing(kind: ApprovalKind, role: string, payload: Record<string, unknown> = {}, scope = here): Promise<string[]> {
  const approvals: Approver[] = Object.values(who).map((partyId) => ({ partyId, role }));
  const held = await db.transaction((tx) => roleStanding(tx, { kind, scope, payload }, approvals));
  return Object.keys(who).filter((name) => held.some((a) => a.partyId === who[name]));
}

describe('whose approval counts (T-2124)', () => {
  it.each(['payout', 'allowance_run'] as const)('a %s of an institution: its active finance staff, and the system', async (kind) => {
    expect(await standing(kind, 'finance')).toEqual(['finance', 'system']);
    expect(await standing(kind, 'org_admin')).toEqual(['finance', 'system']);
    expect(await standing(kind, 'finance', {}, elsewhere)).toEqual(['finance elsewhere', 'system']);
    expect(await standing(kind, 'finance', {}, 'unknown')).toEqual(['system']);
  });

  it('a member\'s own payout counts as it is; that role means nothing on another kind', async () => {
    expect(await standing('payout', 'member')).toEqual(Object.keys(who));
    expect(await standing('allowance_run', 'member')).toEqual(['finance', 'system']);
    expect(await standing('flag_flip', 'member')).toEqual(['system']);
  });

  it('a staff grant approved by the institution\'s admin: an active admin of the grant\'s own institution', async () => {
    expect(await standing('staff_grant', 'org_admin', { institutionId: here }, 'platform')).toEqual(['admin', 'system']);
    expect(await standing('staff_grant', 'org_admin', { institutionId: elsewhere }, 'platform')).toEqual(['admin elsewhere', 'system']);
  });

  it('every other approval: an active Zuz staff account that holds the recorded role', async () => {
    expect(await standing('staff_grant', 'admin', { institutionId: here })).toEqual(['zuz admin', 'system']);
    expect(await standing('institution_deposit', 'finance')).toEqual(['zuz finance', 'system']);
    expect(await standing('fx_rate', 'finance')).toEqual(['zuz finance', 'system']);
    expect(await standing('kyb_decision', 'compliance')).toEqual(['zuz compliance', 'system']);
    expect(await standing('credit_limit', 'admin')).toEqual(['zuz admin', 'system']);
  });
});

describe('every place that runs the approval service passes the reader (T-2124)', () => {
  const apps = fileURLToPath(new URL('../../../', import.meta.url));
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'dist' ? [] : sources(join(dir, e.name));
      return /\.(tsx?|mjs)$/.test(e.name) && !/\.test\.(tsx?|mjs)$/.test(e.name) && e.name !== 'test-approvals.ts' ? [join(dir, e.name)] : [];
    });
  const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;

  it('no source builds it without one', () => {
    const built = sources(apps)
      .filter((file) => !basename(file).startsWith('test-'))
      .map((file) => ({ file: relative(apps, file), text: readFileSync(file, 'utf8') }))
      .filter(({ text }) => /new\s+ApprovalService\b/.test(text));
    expect(built.map((b) => b.file).sort()).toEqual(expect.arrayContaining(['api/src/app.ts', 'api/src/legal/admin.ts', 'api/src/main.ts', 'demo/src/staff.ts', 'worker/src/main.ts']));
    const without = built.filter(({ text }) => count(text, /new\s+ApprovalService\b/g) !== count(text, /new\s+ApprovalService\(\s*[\w.]+,\s*roleStanding\s*(?:,\s*[\w.]+\s*)?\)/g));
    expect(without.map((b) => b.file)).toEqual([]);
  });

  // `test-approvals.ts` removes the reader from an app it is given, and the package's `./*` export reaches it: tests alone use it.
  it('no source outside a test imports the helper that removes the reader', () => {
    const importers = ['', '../packages', '../tools']
      .flatMap((dir) => sources(join(apps, dir)))
      .filter((file) => /['"][^'"\n]*test-approvals(\.ts)?['"]/.test(readFileSync(file, 'utf8')));
    expect(importers.map((file) => relative(apps, file))).toEqual([]);
  });
});
