// Complaints through /admin/complaints (T-0908, REQ-CMP-002), end to end over the dispatcher and
// PGlite. TST-CMP-002: acknowledge and resolve stamp the acting staff subject and the API clock, the
// SLA clocks run from openedAt (which a back-dated log keeps honest), and the export rows are the table.
// T-2182: a complaint is logged for a person with an account, whatever the account's state.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { AuditService } from '../audit/service.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { ErasureService } from '../identity/erasure.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, staffOf } from '../test-staff.ts';
import { ComplaintService, type Complaint } from './complaints.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-02T09:00:00Z'); // a Monday
const noa = uuidv7(new Date('2026-10-01T09:00:00Z'));

const staffToken = async (sub: string, roles: string[] = ['ops']) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (method: string, url: string, body?: unknown, token?: string, now = NOW) =>
  dispatch(app, { method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const log = async (sub: string, body: Record<string, unknown>, roles?: string[]) => call('POST', '/v1/admin/complaints', { partyId: noa, channel: 'phone', category: 'card_decline', summary: 'Card declined at pharmacy twice', ...body }, await staffToken(sub, roles));

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
  await signedUp(app.services.identity, noa);
}, 60_000);
afterAll(async () => db.close());

describe('logging a complaint', () => {
  it('stamps who logged it, keeps the member text as text, and back-dates openedAt when told to', async () => {
    const r = await log('ops-1', { summary: '=HYPERLINK("x") <b>declined</b> twice', openedAt: '2026-10-28T10:00:00Z', escalatedToBank: true });
    expect(r.status).toBe(201);
    const c = r.body as Complaint;
    expect(c).toMatchObject({ partyId: noa, channel: 'phone', category: 'card_decline', summary: '=HYPERLINK("x") <b>declined</b> twice', status: 'open', openedAt: '2026-10-28T10:00:00.000Z', loggedBy: staffOf(db, 'ops-1').staffId, escalatedToBank: true });
    expect(c.acknowledgedAt).toBeUndefined();
    const audit = await call('GET', `/v1/admin/audit?subject=${noa}`, undefined, await staffToken('audit-reader', ['admin']));
    const entries = (audit.body as { items: { action: string; actorId: string; payload: Record<string, unknown> }[] }).items;
    expect(entries[0]).toMatchObject({ action: 'complaint.opened', actorId: staffOf(db, 'ops-1').staffId, payload: { complaintId: c.id, channel: 'phone' } });
    // The member's text never enters the audit chain.
    expect(JSON.stringify(entries)).not.toContain('HYPERLINK');
  });

  it('audits the actor with the staff member\'s own role, never admin (T-1494)', async () => {
    const fin = await log('fin-role', { summary: 'finance logged' }, ['finance']);
    expect(fin.status).toBe(201);
    const ack = await call('POST', `/v1/admin/complaints/${(fin.body as Complaint).id}/acknowledge`, undefined, await staffToken('comp-role', ['support', 'compliance']));
    expect(ack.status).toBe(200);
    const audit = await call('GET', `/v1/admin/audit?subject=${noa}`, undefined, await staffToken('audit-reader', ['admin']));
    const roles = (audit.body as { items: { action: string; actorId: string; actorRole: string }[] }).items.filter((e) => e.action === 'complaint.opened' || e.action === 'complaint.acknowledged').filter((e) => [staffOf(db, 'fin-role').staffId, staffOf(db, 'comp-role').staffId].includes(e.actorId));
    expect(roles.map((e) => [e.action, e.actorRole]).sort()).toEqual([['complaint.acknowledged', 'compliance'], ['complaint.opened', 'finance']]);
  });

  it('validates the body and refuses a future openedAt', async () => {
    expect((await log('ops-1', { channel: 'carrier pigeon' })).status).toBe(422);
    expect((await log('ops-1', { summary: '   ' })).status).toBe(422);
    expect((await log('ops-1', { partyId: 'noa' })).status).toBe(422);
    expect((await log('ops-1', { openedAt: '2026-12-01T00:00:00Z' })).status).toBe(422);
    expect((await log('ops-1', { openedAt: 'yesterday-ish' })).status).toBe(422);
    expect((await call('POST', '/v1/admin/complaints', {}, await staffToken('ops-1'))).status).toBe(422);
  });

  it('needs a staff token', async () => {
    expect((await call('GET', '/v1/admin/complaints')).status).toBe(401);
    const member = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, noa), roles: ['member'], deviceId: 'd1' });
    expect((await call('GET', '/v1/admin/complaints', undefined, member.accessToken)).status).toBe(403);
  });
});

describe('the person of a complaint (T-2182, TST-CMP-002)', () => {
  const written = async () => (await db.query<{ complaints: number; audits: number }>(`select (select count(*)::int from ops.complaint) as complaints, (select count(*)::int from audit.entry where action = 'complaint.opened') as audits`)).rows[0]!;
  const account = (partyId: string, status: 'active' | 'closed') => app.services.identity.createUser({ partyId, phone: `+999${partyId.slice(-10)}`, status, roles: ['member'], createdAt: NOW.toISOString() });

  it('answers 422 naming partyId for an id that is no person we know, and writes nothing', async () => {
    const before = await written();
    for (const partyId of [uuidv7(NOW), 'noa']) {
      const r = await log('ops-1', { partyId });
      expect([r.status, r.body], partyId).toEqual([422, expect.objectContaining({ code: 'VALIDATION_FAILED', field: 'partyId' })]);
    }
    expect(await written()).toEqual(before);
  });

  it('accepts a closed person', async () => {
    const partyId = uuidv7(NOW);
    await account(partyId, 'closed');
    const r = await log('ops-1', { partyId });
    expect([r.status, (r.body as Complaint).partyId]).toEqual([201, partyId]);
  });

  it('accepts an erased person', async () => {
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const identity = new PostgresIdentityRepository(db, pii);
    const audit = new AuditService(db);
    const partyId = uuidv7(NOW);
    await identity.createUser({ partyId, phone: '+999000000001', status: 'closed', roles: ['member'], createdAt: NOW.toISOString() });
    expect(await new ErasureService({ db, pii, audit }).eraseClosed(partyId, NOW)).toBe(true);
    const c = await new ComplaintService(db, audit, identity).open({ partyId, channel: 'bank', category: 'closure', summary: 'Asked after closing' }, { subject: 's-1', partyId: uuidv7(NOW), role: 'ops' }, NOW);
    expect(c.partyId).toBe(partyId);
  });

  it('takes the id in either letter case and stores it lowercased', async () => {
    const partyId = uuidv7(NOW);
    await account(partyId, 'active');
    const r = await log('ops-1', { partyId: partyId.toUpperCase() });
    expect([r.status, (r.body as Complaint).partyId]).toEqual([201, partyId]);
  });
});

describe('acknowledge and resolve (TST-CMP-002)', () => {
  it('stamp the staff subject and the API clock, and only move forward', async () => {
    const c = (await log('ops-1', {})).body as Complaint;
    const ackAt = new Date('2026-11-03T08:00:00Z');
    const ack = await call('POST', `/v1/admin/complaints/${c.id}/acknowledge`, undefined, await staffToken('ops-2'), ackAt);
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ status: 'acknowledged', acknowledgedAt: ackAt.toISOString(), acknowledgedBy: staffOf(db, 'ops-2').staffId, owner: staffOf(db, 'ops-2').staffId });
    // Acknowledging twice is a conflict, not a second stamp.
    expect((await call('POST', `/v1/admin/complaints/${c.id}/acknowledge`, undefined, await staffToken('ops-3'), ackAt)).status).toBe(409);
    const resolveAt = new Date('2026-11-10T15:30:00Z');
    const res = await call('POST', `/v1/admin/complaints/${c.id}/resolve`, undefined, await staffToken('ops-3'), resolveAt);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'resolved', resolvedAt: resolveAt.toISOString(), resolvedBy: staffOf(db, 'ops-3').staffId, acknowledgedBy: staffOf(db, 'ops-2').staffId, owner: staffOf(db, 'ops-2').staffId });
    expect((await call('POST', `/v1/admin/complaints/${c.id}/resolve`, undefined, await staffToken('ops-3'), resolveAt)).status).toBe(409);
    expect((await call('POST', `/v1/admin/complaints/${uuidv7(NOW)}/resolve`, undefined, await staffToken('ops-3'))).status).toBe(404);
    const audit = (await call('GET', `/v1/admin/audit?subject=${noa}`, undefined, await staffToken('audit-reader', ['admin']))).body as { items: { action: string; actorId: string }[] };
    expect(audit.items.slice(0, 2)).toEqual([expect.objectContaining({ action: 'complaint.resolved', actorId: staffOf(db, 'ops-3').staffId }), expect.objectContaining({ action: 'complaint.acknowledged', actorId: staffOf(db, 'ops-2').staffId })]);
  });

  it('resolving an open complaint acknowledges it in the same stroke with the same stamps', async () => {
    const c = (await log('ops-1', {})).body as Complaint;
    const at = new Date('2026-11-04T12:00:00Z');
    const res = (await call('POST', `/v1/admin/complaints/${c.id}/resolve`, undefined, await staffToken('ops-9'), at)).body as Complaint;
    expect(res).toMatchObject({ status: 'resolved', acknowledgedAt: at.toISOString(), acknowledgedBy: staffOf(db, 'ops-9').staffId, resolvedAt: at.toISOString(), resolvedBy: staffOf(db, 'ops-9').staffId, owner: staffOf(db, 'ops-9').staffId });
  });
});

describe('the list is the export', () => {
  it('returns every row with the stamps the table holds, open ones first by age', async () => {
    const r = await call('GET', '/v1/admin/complaints', undefined, await staffToken('ops-1'));
    expect(r.status).toBe(200);
    const items = (r.body as { items: Complaint[] }).items;
    const rows = (await db.query<{ id: string; status: string; opened_at: Date; acknowledged_at: Date | null; acknowledged_by: string | null; resolved_at: Date | null; resolved_by: string | null; owner: string | null; logged_by: string; escalated_to_bank: boolean }>(`select * from ops.complaint`)).rows;
    expect(items).toHaveLength(rows.length);
    for (const row of rows) {
      const item = items.find((i) => i.id === row.id)!;
      expect(item).toMatchObject({ status: row.status, openedAt: new Date(row.opened_at).toISOString(), loggedBy: row.logged_by, escalatedToBank: row.escalated_to_bank });
      expect(item.acknowledgedAt).toBe(row.acknowledged_at ? new Date(row.acknowledged_at).toISOString() : undefined);
      expect(item.acknowledgedBy).toBe(row.acknowledged_by ?? undefined);
      expect(item.resolvedAt).toBe(row.resolved_at ? new Date(row.resolved_at).toISOString() : undefined);
      expect(item.resolvedBy).toBe(row.resolved_by ?? undefined);
      expect(item.owner).toBe(row.owner ?? undefined);
    }
    const open = items.filter((i) => i.status === 'open' || i.status === 'acknowledged');
    expect(items.slice(0, open.length)).toEqual(open);
    expect(open.map((i) => i.openedAt)).toEqual([...open.map((i) => i.openedAt)].sort());
  });
});
