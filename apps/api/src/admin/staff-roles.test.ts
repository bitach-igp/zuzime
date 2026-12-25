// The complaint, alert, customer and audit routes ask for the roles that use them (T-1623, REQ-AUTH-009, ADR-020 section 1).
// TST-AUTH-009 (a) to (c): one row per operation, each role in its set is allowed and each role outside it is 403; a member
// token is 403 and no token is 401; a staff member with one role inside and one outside is allowed; the audit row of a
// complaint opened or an alert decided still names the staff id and a live role. The assistant client routes (T-1873) have rows
// too; their two writes also take a staff step-up, as the revoke of one member's grant (T-1874) does. The read of a grant's
// activity (T-1877) takes none.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor, stepUpHeaders } from '../test-staff.ts';
import { signedUp } from '../test-accounts.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-12-15T09:00:00Z');
const ALL = ['admin', 'compliance', 'finance', 'ops', 'support'] as const;
const noa = uuidv7(new Date('2026-10-01T09:00:00Z'));
const unknown = uuidv7(NOW);
const alertId = uuidv7(NOW);

const tokenFor = (label: string, roles: readonly string[]) => staffFor(db, label, roles, { key: privateKey, now: NOW }).then((s) => s.token(NOW));
let calls = 0;
const call = async (method: string, url: string, body?: unknown, token?: string) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, token ? { authorization: `Bearer ${token}`, 'idempotency-key': `roles-${++calls}-key` } : {}, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });

interface Row { op: string; method: string; url: string; body?: unknown; roles: readonly string[]; status: number }
const COMPLAINT = ['support', 'ops', 'finance', 'compliance', 'admin'];
const ALERT = ['finance', 'compliance', 'admin'];
const CUSTOMER = ['support', 'ops', 'finance', 'compliance', 'admin'];
const AUDIT = ['admin', 'compliance'];
const ASSISTANTS = ['support', 'ops', 'finance', 'compliance', 'admin'];
const ASSISTANT_WRITE = ['compliance', 'admin'];
const assistant = { clientId: 'https://nobody.example/client.json', reason: 'x' };
const complaint = { partyId: noa, channel: 'phone', category: 'card_decline', summary: 'Card declined' };
// "status" is the normal answer for a role that is let in; ids that name no row answer 404, which is behind the role check.
const ROWS: Row[] = [
  { op: 'listAdminAudit', method: 'GET', url: '/v1/admin/audit?subject=esim.airalo', roles: AUDIT, status: 200 },
  { op: 'verifyAdminAudit', method: 'POST', url: '/v1/admin/audit/verify', roles: AUDIT, status: 200 },
  { op: 'listAdminCustomers', method: 'GET', url: '/v1/admin/customers?q=nobody', roles: CUSTOMER, status: 200 },
  { op: 'getAdminCustomer', method: 'GET', url: `/v1/admin/customers/${unknown}`, roles: CUSTOMER, status: 404 },
  { op: 'listAdminComplaints', method: 'GET', url: '/v1/admin/complaints', roles: COMPLAINT, status: 200 },
  { op: 'openAdminComplaint', method: 'POST', url: '/v1/admin/complaints', body: complaint, roles: COMPLAINT, status: 201 },
  { op: 'acknowledgeAdminComplaint', method: 'POST', url: `/v1/admin/complaints/${unknown}/acknowledge`, roles: COMPLAINT, status: 404 },
  { op: 'resolveAdminComplaint', method: 'POST', url: `/v1/admin/complaints/${unknown}/resolve`, roles: COMPLAINT, status: 404 },
  { op: 'listAdminAlerts', method: 'GET', url: '/v1/admin/alerts', roles: ALERT, status: 200 },
  { op: 'decideAdminAlert', method: 'POST', url: `/v1/admin/alerts/${unknown}/decisions`, body: { decision: 'cleared', note: 'x' }, roles: ALERT, status: 404 },
  { op: 'listAdminAssistantClients', method: 'GET', url: '/v1/admin/assistant-clients', roles: ASSISTANTS, status: 200 },
  { op: 'blockAdminAssistantClient', method: 'POST', url: '/v1/admin/assistant-clients/block', body: assistant, roles: ASSISTANT_WRITE, status: 404 },
  { op: 'unblockAdminAssistantClient', method: 'POST', url: '/v1/admin/assistant-clients/unblock', body: assistant, roles: ASSISTANT_WRITE, status: 404 },
  { op: 'listAdminAgentGrantActivity', method: 'GET', url: `/v1/admin/customers/${unknown}/agent-grants/${unknown}/activity`, roles: ASSISTANTS, status: 404 },
  { op: 'revokeAdminAgentGrant', method: 'POST', url: `/v1/admin/customers/${unknown}/agent-grants/${unknown}/revoke`, body: { reason: 'x' }, roles: ASSISTANT_WRITE, status: 404 },
];

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
  await signedUp(app.services.identity, noa); // the complaint rows are about a person with an account (T-2182)
  await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'velocity', $2, 'medium', 'open', $3, $4)`, [alertId, `velocity:${alertId}`, JSON.stringify({ partyId: noa, summary: '14 sends' }), '2026-12-14T09:00:00Z']);
}, 60_000);
afterAll(async () => db.close());

describe('(a) one row per operation: the roles in the set are served, the others are FORBIDDEN', () => {
  for (const row of ROWS) {
    it(`${row.op} serves ${row.roles.join(', ')} and refuses the rest`, async () => {
      for (const role of ALL) {
        const r = await call(row.method, row.url, row.body, await tokenFor(`${role}-a`, [role]));
        if (row.roles.includes(role)) expect(r.status, `${row.op} as ${role}`).toBe(row.status);
        else {
          expect(r.status, `${row.op} as ${role}`).toBe(403);
          expect(r.body).toMatchObject({ code: 'FORBIDDEN', detail: `Needs one of: ${row.roles.join(', ')}` });
        }
      }
    });

    it(`${row.op} refuses a member token (403) and no token (401)`, async () => {
      const member = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, noa), roles: ['member'], deviceId: 'd1' });
      expect((await call(row.method, row.url, row.body, member.accessToken)).status).toBe(403);
      expect((await call(row.method, row.url, row.body)).status).toBe(401);
    });
  }
});

describe('(b) a staff member with one role inside and one outside is served', () => {
  it('a role outside the set plus a role in it is served', async () => {
    for (const row of ROWS) {
      const outside = ALL.find((r) => !row.roles.includes(r));
      if (!outside) continue; // every staff role is let in (customers, complaints)
      const inside = row.roles[0]!;
      const both = await tokenFor(`${outside}+${inside}-b`, [outside, inside]);
      expect((await call(row.method, row.url, row.body, both)).status, row.op).toBe(row.status);
    }
  });
});

describe('(c) the audit row still names the staff id and a live role', () => {
  it('openAdminComplaint and decideAdminAlert stamp the actor with its own first live role', async () => {
    const support = await staffFor(db, 'support-c', ['support'], { key: privateKey, now: NOW });
    const opened = await call('POST', '/v1/admin/complaints', complaint, await support.token(NOW));
    expect(opened.status).toBe(201);
    const compliance = await staffFor(db, 'compliance-c', ['compliance', 'support'], { key: privateKey, now: NOW });
    const decided = await call('POST', `/v1/admin/alerts/${alertId}/decisions`, { decision: 'cleared', note: 'tuition' }, await compliance.token(NOW));
    expect(decided.status).toBe(200);
    const complaintRow = (await app.services.audit.list(noa, 50)).find((e) => e.action === 'complaint.opened' && e.actorId === support.staffId);
    expect(complaintRow).toMatchObject({ actorId: support.staffId, actorRole: 'support' });
    const alertRow = (await app.services.audit.list(alertId, 50)).find((e) => e.action === 'alert.cleared');
    expect(alertRow).toMatchObject({ actorId: compliance.staffId, actorRole: 'compliance' });
  });
});
