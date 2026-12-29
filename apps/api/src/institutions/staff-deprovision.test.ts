// TST-AUTH-008 directory deprovisioning (T-0790, REQ-AUTH-008): a signed directory removal deactivates the linked staff member,
// strips the role and ends the sessions within one request; forged and stale deliveries move nothing; a repeat moves nothing; the
// last admin is removed anyway and an alert row says so; create and update events never grant; the flag is checked on the route and
// again in the processor. Beyond the card (the T-0789 review): the institution comes from the directory, a stale link never reaches
// a membership elsewhere, the database part is one transaction and a replay finishes the rest, and the unlink clock never precedes
// the link's. The org IdP is the simulator, except the signature checks, which run the WorkOS adapter's own verifier.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMetrics, DomainError, Secret, uuidv7, webhookRejectReason } from '@zuz/domain';
import { fixedClock, OrgIdPSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createApp, type App } from '../app.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { createRegistry } from '../registry.ts';
import { dispatch } from '../server.ts';
import type { Database, SqlClient } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import { directoryResolver, StaffDeprovisioner, type StaffDeprovisionDeps } from './staff-deprovision.ts';
import { StaffIdpLinks } from './staff-idp-link.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let links: StaffIdpLinks;
const NOW = new Date('2026-11-25T10:00:00Z');
const LATER = new Date('2026-11-25T11:00:00Z');
const OHR = uuidv7(NOW);
const NER = uuidv7(NOW);
const SOLO = uuidv7(NOW);
const NOADM = uuidv7(NOW);
const NA2 = uuidv7(NOW);
const SYSTEM = { actorId: '00000000-0000-7000-8000-000000000000', actorRole: 'system' };
const ORGS = Object.fromEntries([[OHR, 'ohr'], [NER, 'ner'], [SOLO, 'solo'], [NOADM, 'noadm'], [NA2, 'na2']].map(([id, n]) => [id!, { directoryId: `dir_${n}`, scimBearer: `scim_${id}` }]));
const flagState = { on: true };
const flags: FeatureFlags = { isOn: (k) => k === 'auth.orgSso' && flagState.on, keys: () => ['auth.orgSso'] };
const lines: string[] = [];
const metrics = createMetrics({ write: (l) => lines.push(l) });
type Who = { partyId: string; access: string };
const people: Record<string, Who> = {};

/** Signs a person up (OTP and passkey) and gives them an access token with `roles`. */
async function person(name: string, phone: string, roles: string[]): Promise<void> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Console', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.setUserRoles(partyId, roles);
  people[name] = { partyId, access: (await s.tokens.issue({ partyId, deviceId: `web-${phone}`, roles })).accessToken };
}

let phone = 972_501_240_000;
/** A signed-in staff member (token carries org_<role>) of `institution`. */
async function staffer(name: string, institution: string, role: 'admin' | 'staff'): Promise<string> {
  await person(name, `+${phone++}`, ['member', `org_${role}`]);
  await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, true)', [people[name]!.partyId, institution, role]);
  await app.services.identity.setUserRoles(people[name]!.partyId, ['member', `org_${role}`]);
  return people[name]!.partyId;
}
const mine = (name: string) => dispatch(app, { method: 'GET', url: '/v1/me/institution', headers: { authorization: `Bearer ${people[name]!.access}` }, rawBody: '', now: NOW });
const staffRow = async (partyId: string) => (await db.query<{ institution_id: string; active: boolean }>('select institution_id, active from org.staff where party_id = $1', [partyId])).rows[0]!;
const roles = async (name: string) => (await app.services.identity.findUser(people[name]!.partyId))?.roles ?? [];
const audits = async (action: string, subject?: string) => (await db.query<{ subject: string; payload: Record<string, unknown> }>('select subject, payload from audit.entry where action = $1 and ($2::text is null or subject = $2) order by seq', [action, subject ?? null])).rows;
const linkRows = async (partyId: string) => (await db.query<{ unlinked_at: Date | null }>('select unlinked_at from org.staff_idp_link where party_id = $1', [partyId])).rows;

const body = (eventId: string, subject: string, extra: Record<string, unknown> = {}) => ({ eventId, op: 'deactivate', subject, email: `${subject}@example.com`, directoryId: 'dir_ohr', occurredAt: NOW.toISOString(), ...extra });
const hook = (payload: unknown, headers: Record<string, string> = { 'x-sim-signature': 'sim' }, theApp: App = app, at: Date = NOW) => dispatch(theApp, { method: 'POST', url: '/v1/hooks/workos', headers, rawBody: JSON.stringify(payload), now: at });
const stored = async (eventId: string) => (await db.query<{ processed_at: Date | null; error: string | null }>("select processed_at, error from ops.inbound_event where provider = 'workos' and event_id = $1", [eventId])).rows;
const asEvent = (payload: Record<string, unknown>): InboundEvent => ({ provider: 'workos', eventId: String(payload['eventId']), receivedAt: NOW.toISOString(), signatureOk: true, payload });

class FlakyAudit extends AuditService {
  failNext = false;
  override async record(...args: Parameters<AuditService['record']>) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('simulated crash');
    }
    return super.record(...args);
  }
}
const flaky = { audit: new FlakyAudit(undefined as never), revoke: false, role: false };
const make = (over: Partial<StaffDeprovisionDeps> = {}) =>
  new StaffDeprovisioner({
    db, audit: app.services.audit, links, team: app.services.team, tokens: app.services.tokens, sessions: app.services.identity, flags, port: () => host.simulators['org-idp'], mode: () => 'sim',
    directories: directoryResolver(ORGS), notify: host.simulators.notify, alertTo: 'ops@zuz.example', metrics, now: () => NOW, ...over,
  });
const crashy = (): Partial<StaffDeprovisionDeps> => ({
  tokens: { revokeAll: async (p, r, on) => { if (flaky.revoke) { flaky.revoke = false; throw new Error('simulated crash'); } return app.services.tokens.revokeAll(p, r, on); } },
  team: { deactivate: (...a) => app.services.team.deactivate(...a), clearOrgRole: async (p) => { if (flaky.role) { flaky.role = false; throw new Error('simulated crash'); } return app.services.team.clearOrgRole(p); } },
});

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  host.simulators['org-idp'] = new OrgIdPSimulator(host.clock, [OHR, NER, SOLO, NOADM, NA2]);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags, orgIdp: { orgs: ORGS, staffAlertEmail: 'ops@zuz.example' } });
  links = new StaffIdpLinks({ db, audit: app.services.audit });
  flaky.audit = new FlakyAudit(db);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Ohr', 'IL'), ($2, 'Beit Ner', 'IL'), ($3, 'Solo School', 'IL'), ($4, 'No Admin School', 'IL'), ($5, 'Two School', 'IL')`, [OHR, NER, SOLO, NOADM, NA2]);
  await staffer('rivka', OHR, 'admin');
}, 120_000);
afterAll(async () => db.close());

describe('directory deprovisioning (TST-AUTH-008, T-0790)', () => {
  it('(1) a signed deactivation deactivates, strips the role, ends the sessions and audits once, in one request', async () => {
    const avi = await staffer('avi', OHR, 'staff');
    await links.link(OHR, 'idp-avi', avi, SYSTEM, NOW);
    expect((await mine('avi')).status).toBe(200);
    expect(await roles('avi')).toContain('org_staff');
    const r = await hook(body('evt-avi-1', 'idp-avi'));
    expect(r.status).toBe(200);
    expect(await staffRow(avi)).toMatchObject({ institution_id: OHR, active: false });
    expect(await roles('avi')).not.toContain('org_staff');
    expect((await mine('avi')).status).toBe(401);
    const a = await audits('institution.staff.deprovision', avi);
    expect(a).toHaveLength(1);
    expect(a[0]!.payload).toMatchObject({ institutionId: OHR, eventId: 'evt-avi-1', removed: true });
    expect((await linkRows(avi))[0]!.unlinked_at).not.toBeNull();
    expect((await stored('evt-avi-1'))[0]!.processed_at).not.toBeNull();
  });

  it('(3) the same event id twice moves nothing the second time', async () => {
    const before = (await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n;
    const again = await hook(body('evt-avi-1', 'idp-avi'));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true });
    // and the processor itself, run again on the same event, changes nothing
    await make().process(asEvent(body('evt-avi-1', 'idp-avi')));
    expect((await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n).toBe(before);
    expect(await audits('institution.staff.deprovision', people['avi']!.partyId)).toHaveLength(1);
  });

  it('(4) an unknown subject, an unlinked staff member and an unknown directory are no-ops, 200', async () => {
    const eli = await staffer('eli', OHR, 'staff');
    const fay = await staffer('fay', OHR, 'staff');
    await links.link(OHR, 'idp-fay', fay, SYSTEM, NOW);
    const before = (await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n;
    expect((await hook(body('evt-nobody', 'idp-nobody'))).status).toBe(200);
    expect((await hook(body('evt-eli', 'idp-eli'))).status).toBe(200);
    expect((await hook(body('evt-dir', 'idp-eli', { directoryId: 'dir_elsewhere' }))).status).toBe(200);
    // a linked member whose subject arrives under an unknown directory, or under another institution's, is not touched
    expect((await hook(body('evt-fay-1', 'idp-fay', { directoryId: 'dir_elsewhere' }))).status).toBe(200);
    expect((await hook(body('evt-fay-2', 'idp-fay', { directoryId: 'dir_ner' }))).status).toBe(200);
    expect(await staffRow(fay)).toMatchObject({ active: true });
    expect(await links.find(OHR, 'idp-fay')).toBe(fay);
    // an unknown directory is a CLEAN no-op: stored, processed, no error
    expect((await stored('evt-fay-1'))[0]).toMatchObject({ processed_at: expect.any(Date), error: null });
    expect(await staffRow(eli)).toMatchObject({ active: true });
    expect((await mine('eli')).status).toBe(200);
    expect((await db.query<{ n: number }>('select count(*)::int as n from audit.entry')).rows[0]!.n).toBe(before);
  });

  it('(5) the last active admin is deprovisioned anyway; the alert row exists and Zuz staff are told once', async () => {
    const sole = await staffer('sole', SOLO, 'admin');
    await links.link(SOLO, 'idp-sole', sole, SYSTEM, NOW);
    expect((await hook(body('evt-sole', 'idp-sole', { directoryId: 'dir_solo' }))).status).toBe(200);
    expect(await staffRow(sole)).toMatchObject({ active: false });
    expect((await mine('sole')).status).toBe(401);
    const none = await audits('institution.admin.none', SOLO);
    expect(none).toHaveLength(1);
    expect(none[0]!.payload).toMatchObject({ institutionId: SOLO, eventId: 'evt-sole' });
    const sent = host.simulators.notify.sent.filter((n) => n.to === 'ops@zuz.example' && n.template === 'institution.admin_none');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.data)).not.toContain('idp-sole');
    // an admin who is not the last raises no alert
    const second = await staffer('second', OHR, 'admin');
    await links.link(OHR, 'idp-second', second, SYSTEM, NOW);
    await hook(body('evt-second', 'idp-second'));
    expect(await staffRow(second)).toMatchObject({ active: false });
    expect(await audits('institution.admin.none', OHR)).toHaveLength(0);
  });

  it('(6) create and update events never create or raise staff; (c) a create for a new subject while the old link is live is a no-op', async () => {
    const nov = await staffer('nov', OHR, 'staff');
    await links.link(OHR, 'idp-old', nov, SYSTEM, NOW);
    const staffBefore = (await db.query('select * from org.staff order by party_id')).rows;
    const linksBefore = (await db.query('select * from org.staff_idp_link order by id')).rows;
    for (const [id, op, subject] of [['evt-c1', 'create', 'idp-new'], ['evt-c2', 'create', 'idp-brand-new'], ['evt-c3', 'update', 'idp-old'], ['evt-c4', 'create', 'idp-old']] as const) {
      const r = await hook(body(id, subject, { op, active: true }));
      expect(r.status).toBe(200);
    }
    expect((await db.query('select * from org.staff order by party_id')).rows).toEqual(staffBefore);
    expect((await db.query('select * from org.staff_idp_link order by id')).rows).toEqual(linksBefore);
    expect(await links.find(OHR, 'idp-old')).toBe(nov);
    expect(await links.find(OHR, 'idp-new')).toBeUndefined();
    expect((await mine('nov')).status).toBe(200);
    // the later removal of the old subject still works
    await hook(body('evt-c5', 'idp-old'));
    expect(await staffRow(nov)).toMatchObject({ active: false });
  });

  it('(7) flag off: the route answers 404 and the event is not stored; turned off after boot, the processor leaves the event pending', async () => {
    const lia = await staffer('lia', OHR, 'staff');
    await links.link(OHR, 'idp-lia', lia, SYSTEM, NOW);
    flagState.on = false;
    const off = await hook(body('evt-off', 'idp-lia'));
    expect(off.status).toBe(404);
    expect(await stored('evt-off')).toHaveLength(0);
    // received while on, flag turned off before it was applied
    flagState.on = true;
    await app.services.inbound.record({ provider: 'workos', eventId: 'evt-late', signatureOk: true, payload: body('evt-late', 'idp-lia'), receivedAt: NOW });
    flagState.on = false;
    expect(await app.services.webhooks.replay({ provider: 'workos', now: NOW })).toMatchObject({ succeeded: 0 });
    expect(await staffRow(lia)).toMatchObject({ active: true });
    expect((await stored('evt-late'))[0]!.processed_at).toBeNull();
    flagState.on = true;
    expect(await app.services.webhooks.replay({ provider: 'workos', now: NOW })).toMatchObject({ succeeded: 1 });
    expect(await staffRow(lia)).toMatchObject({ active: false });
  });

  it('(8) an event older than 15 minutes at processing is metered as staff.deprovision_lag_s; a fresh one is not', async () => {
    const zed = await staffer('zed', OHR, 'staff');
    const yan = await staffer('yan', OHR, 'staff');
    await links.link(OHR, 'idp-zed', zed, SYSTEM, NOW);
    await links.link(OHR, 'idp-yan', yan, SYSTEM, NOW);
    lines.length = 0;
    await make().process(asEvent(body('evt-lag-ok', 'idp-yan', { occurredAt: new Date(NOW.getTime() - 14 * 60_000).toISOString() })));
    expect(lines.filter((l) => l.includes('staff.deprovision_lag_s'))).toHaveLength(0);
    await make().process(asEvent(body('evt-lag', 'idp-zed', { occurredAt: new Date(NOW.getTime() - 20 * 60_000).toISOString() })));
    const metered = lines.filter((l) => l.includes('staff.deprovision_lag_s')).map((l) => JSON.parse(l) as Record<string, number>);
    expect(metered).toHaveLength(1);
    expect(metered[0]!['staff.deprovision_lag_s']).toBe(1200);
    expect(await staffRow(zed)).toMatchObject({ active: false });
  });

  it('(a) the institution is the event\'s: a stale live link at Ohr never deactivates a party now active staff of Ner', async () => {
    const tal = await staffer('tal', OHR, 'staff');
    await links.link(OHR, 'idp-tal', tal, SYSTEM, NOW);
    // Tal leaves Ohr and starts at Ner; the Ohr link is left live.
    await db.query(`update org.staff set institution_id = $2, role = 'staff' where party_id = $1`, [tal, NER]);
    expect(await links.find(OHR, 'idp-tal')).toBe(tal);
    const r = await hook(body('evt-tal', 'idp-tal'));
    expect(r.status).toBe(200);
    expect(await staffRow(tal)).toMatchObject({ institution_id: NER, active: true });
    expect(await roles('tal')).toContain('org_staff');
    expect((await mine('tal')).status).toBe(200);
    expect(await links.find(OHR, 'idp-tal')).toBeUndefined(); // the stale link is ended and audited
    expect((await audits('institution.staff.deprovision', tal))[0]!.payload).toMatchObject({ removed: false });
    expect(await app.services.team.deactivate(OHR, tal)).toBe(false); // the shared removal body is institution-scoped on its own
    expect(await staffRow(tal)).toMatchObject({ institution_id: NER, active: true });
    // the same subject text at Ner's directory finds nothing at Ner: no link there
    await hook(body('evt-tal-2', 'idp-tal', { directoryId: 'dir_ner' }));
    expect(await staffRow(tal)).toMatchObject({ institution_id: NER, active: true });
  });

  it('(b) a crash after the commit leaves the removal done; the replay finishes sessions and role, once', async () => {
    const mo = await staffer('mo', OHR, 'staff');
    await links.link(OHR, 'idp-mo', mo, SYSTEM, NOW);
    const p = make(crashy());
    flaky.revoke = true;
    await expect(p.process(asEvent(body('evt-mo', 'idp-mo')))).rejects.toThrow('simulated crash');
    expect(await staffRow(mo)).toMatchObject({ active: false });
    expect(await audits('institution.staff.deprovision', mo)).toHaveLength(1);
    expect(await linkRows(mo)).toEqual([{ unlinked_at: expect.any(Date) }]);
    expect((await mine('mo')).status).not.toBe(401); // the old token still lives until the replay
    await p.process(asEvent(body('evt-mo', 'idp-mo')));
    expect((await mine('mo')).status).toBe(401);
    expect(await roles('mo')).not.toContain('org_staff');
    expect(await audits('institution.staff.deprovision', mo)).toHaveLength(1);
    // a crash before the role is stripped, replayed through the real route and the replay tool
    const na = await staffer('na', OHR, 'staff');
    await links.link(OHR, 'idp-na', na, SYSTEM, NOW);
    flaky.role = true;
    await expect(make(crashy()).process(asEvent(body('evt-na', 'idp-na')))).rejects.toThrow('simulated crash');
    expect(await roles('na')).toContain('org_staff');
    await make(crashy()).process(asEvent(body('evt-na', 'idp-na')));
    expect(await roles('na')).not.toContain('org_staff');
    expect((await mine('na')).status).toBe(401);
    expect(await audits('institution.staff.deprovision', na)).toHaveLength(1);
  });

  it('(b) a crash inside the transaction leaves nothing: row, audit and link roll back together, and a retry completes', async () => {
    const ka = await staffer('ka', OHR, 'staff');
    await links.link(OHR, 'idp-ka', ka, SYSTEM, NOW);
    flaky.audit.failNext = true;
    await expect(make({ audit: flaky.audit }).process(asEvent(body('evt-ka', 'idp-ka')))).rejects.toThrow('simulated crash');
    expect(await staffRow(ka)).toMatchObject({ active: true });
    expect(await audits('institution.staff.deprovision', ka)).toHaveLength(0);
    expect(await links.find(OHR, 'idp-ka')).toBe(ka);
    expect((await mine('ka')).status).toBe(200);
    await make().process(asEvent(body('evt-ka', 'idp-ka')));
    expect(await staffRow(ka)).toMatchObject({ active: false });
    expect(await audits('institution.staff.deprovision', ka)).toHaveLength(1);
    expect((await mine('ka')).status).toBe(401);
  });

  it('(b) a replay never strips a person who has since become active staff elsewhere', async () => {
    const ra = await staffer('ra', OHR, 'staff');
    await links.link(OHR, 'idp-ra', ra, SYSTEM, NOW);
    flaky.role = true;
    const p = make(crashy());
    await expect(p.process(asEvent(body('evt-ra', 'idp-ra')))).rejects.toThrow('simulated crash');
    await db.query(`update org.staff set institution_id = $2, active = true where party_id = $1`, [ra, NER]); // hired by Ner before the replay
    await p.process(asEvent(body('evt-ra', 'idp-ra')));
    expect(await staffRow(ra)).toMatchObject({ institution_id: NER, active: true });
    expect(await roles('ra')).toContain('org_staff');
    expect((await mine('ra')).status).toBe(200);
  });

  it('(d) a link dated after the event is still unlinked (the clock never precedes linked_at)', async () => {
    const clk = await staffer('clk', OHR, 'staff');
    await links.link(OHR, 'idp-clk', clk, SYSTEM, LATER);
    await hook(body('evt-clk', 'idp-clk'));
    expect(await staffRow(clk)).toMatchObject({ active: false });
    const row = (await db.query<{ linked_at: Date; unlinked_at: Date }>('select linked_at, unlinked_at from org.staff_idp_link where party_id = $1', [clk])).rows[0]!;
    expect(row.unlinked_at.getTime()).toBe(LATER.getTime());
  });

  it('a stale signature is told apart from a forged one (the rejection reason metric)', async () => {
    const v = make({ mode: () => 'sandbox', port: () => ({ verifyWebhookSignature: () => false }) as never }).verifier();
    const raw = JSON.stringify({ id: 'evt-x' });
    const hex = 'ab'.repeat(32);
    const t = (at: Date) => `t=${at.getTime()}, v1=${hex}`;
    expect(await v.verify({ 'WorkOS-Signature': t(new Date(NOW.getTime() - 6 * 60_000)) }, raw, NOW)).toMatchObject({ ok: false, eventId: 'evt-x', reason: 'stale timestamp' });
    expect(await v.verify({ 'WorkOS-Signature': t(NOW) }, raw, NOW)).toMatchObject({ ok: false, reason: 'bad signature' });
    // future-dated beyond the window is stale too; a header in SECONDS is a 1970 date, hence stale, never accepted as seconds
    expect(await v.verify({ 'WorkOS-Signature': t(new Date(NOW.getTime() + 6 * 60_000)) }, raw, NOW)).toMatchObject({ ok: false, reason: 'stale timestamp' });
    expect(await v.verify({ 'WorkOS-Signature': `t=${Math.floor(NOW.getTime() / 1000)}, v1=${hex}` }, raw, NOW)).toMatchObject({ ok: false, reason: 'stale timestamp' });
    expect(await v.verify({ 'WorkOS-Signature': 't=abc, v1=ab' }, raw, NOW)).toMatchObject({ ok: false, reason: 'bad signature' });
    // the window edge: exactly 5 minutes is still inside (so the adapter, not this classifier, decides), one ms more is stale
    expect(await v.verify({ 'WorkOS-Signature': t(new Date(NOW.getTime() - 5 * 60_000)) }, raw, NOW)).toMatchObject({ ok: false, reason: 'bad signature' });
    expect(await v.verify({ 'WorkOS-Signature': t(new Date(NOW.getTime() - 5 * 60_000 - 1)) }, raw, NOW)).toMatchObject({ ok: false, reason: 'stale timestamp' });
  });

  it('N3: an event the adapter refuses moves nothing, is counted by its closed reason and leaves the queue (HTTP 200), never starving replay', async () => {
    const bea = await staffer('bea', OHR, 'staff');
    await links.link(OHR, 'idp-bea', bea, SYSTEM, NOW);
    lines.length = 0;
    const bad = make({ directories: directoryResolver({ [OHR]: { directoryId: 'dir_ohr', scimBearer: 'wrong' } }) });
    await bad.process(asEvent(body('evt-bea', 'idp-bea'))); // resolves: a refusal leaves the queue
    expect(await staffRow(bea)).toMatchObject({ active: true });
    const m = lines.filter((l) => l.includes('staff.deprovision_refused')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(m).toEqual([expect.objectContaining({ reason: 'scim_unauthorized', 'staff.deprovision_refused': 1 })]);
    // through the route: 200, processed, no error, and not in the replay queue
    const malformed = await hook({ eventId: 'evt-bad-shape', directoryId: 'dir_ohr', op: 'nonsense' });
    expect(malformed.status).toBe(200);
    expect((await stored('evt-bad-shape'))[0]).toMatchObject({ processed_at: expect.any(Date), error: null });
    expect((await app.services.inbound.pending(1000, 'workos')).map((e) => e.eventId)).not.toContain('evt-bad-shape');
    // two institutions claiming one directory resolve to nothing
    expect(directoryResolver({ a: { directoryId: 'd', scimBearer: 'x' }, b: { directoryId: 'd', scimBearer: 'y' } })('d')).toBeUndefined();
  });

  it('F1: a concurrent delivery whose twin committed but failed to finish does not swallow the event: it finishes, or stays unprocessed for replay', async () => {
    for (const bFails of [false, true]) {
      const name = bFails ? 'racef' : 'racet';
      const id = await staffer(name, OHR, 'staff');
      await links.link(OHR, `idp-${name}`, id, SYSTEM, NOW);
      const ev = asEvent(body(`evt-${name}`, `idp-${name}`));
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let reached = (): void => undefined;
      const atGate = new Promise<void>((r) => (reached = r));
      // B has already found the live link when A commits
      const B = make({ ...(bFails ? crashy() : {}), links: { find: async (...a) => { const r = await links.find(...a); reached(); await gate; return r; } } });
      const bRun = B.process(ev).then(() => 'ok', (e: Error) => e.message);
      await atGate;
      flaky.revoke = true;
      await expect(make(crashy()).process(ev)).rejects.toThrow('simulated crash'); // A: committed, finish threw
      expect((await mine(name)).status).not.toBe(401);
      if (bFails) flaky.revoke = true;
      release();
      const outcome = await bRun;
      if (!bFails) {
        expect(outcome).toBe('ok');
        expect((await mine(name)).status).toBe(401);
        expect(await roles(name)).not.toContain('org_staff');
      } else {
        expect(outcome).toBe('simulated crash'); // B throws, so the router leaves the event unprocessed and the replay retries
        await make().process(ev);
        expect((await mine(name)).status).toBe(401);
      }
      expect(await audits('institution.staff.deprovision', id)).toHaveLength(1);
    }
  }, 30_000);

  it('F2a: the same subject text live at two institutions: an event for one never touches the other', async () => {
    const y = await staffer('dupy', NER, 'staff');
    await links.link(NER, 'idp-dup', y, SYSTEM, NOW); // linked first, so an unscoped lookup would meet it first
    const x = await staffer('dupx', OHR, 'staff');
    await links.link(OHR, 'idp-dup', x, SYSTEM, NOW);
    await make().process(asEvent(body('evt-dup', 'idp-dup')));
    expect(await staffRow(x)).toMatchObject({ active: false });
    expect(await staffRow(y)).toMatchObject({ active: true });
    expect(await links.find(NER, 'idp-dup')).toBe(y);
    expect((await mine('dupy')).status).toBe(200);
  });

  it('F2b: the replay lookup is per institution: the same event id seen for another institution is its own work', async () => {
    const a = await staffer('shra', OHR, 'staff');
    const b = await staffer('shrb', NER, 'staff');
    await links.link(OHR, 'idp-shr', a, SYSTEM, NOW);
    await links.link(NER, 'idp-shr', b, SYSTEM, NOW);
    await make().process(asEvent(body('evt-shared', 'idp-shr')));
    await make().process(asEvent(body('evt-shared', 'idp-shr', { directoryId: 'dir_ner' })));
    expect(await staffRow(a)).toMatchObject({ active: false });
    expect(await staffRow(b)).toMatchObject({ active: false });
  });

  it('F2c: removing a non-admin from an institution that has no admin raises no institution.admin.none', async () => {
    const n = await staffer('noadm', NOADM, 'staff');
    await links.link(NOADM, 'idp-noadm', n, SYSTEM, NOW);
    await make().process(asEvent(body('evt-noadm', 'idp-noadm', { directoryId: 'dir_noadm' })));
    expect(await staffRow(n)).toMatchObject({ active: false });
    expect(await audits('institution.admin.none', NOADM)).toHaveLength(0);
  });

  it('O15: the no-admin alert counts admins only: a non-admin left behind still raises it, a kept admin does not', async () => {
    const adm = await staffer('na2adm', NA2, 'admin');
    await staffer('na2staff', NA2, 'staff');
    await links.link(NA2, 'idp-na2adm', adm, SYSTEM, NOW);
    await make().process(asEvent(body('evt-na2', 'idp-na2adm', { directoryId: 'dir_na2' })));
    expect(await audits('institution.admin.none', NA2)).toHaveLength(1);
    expect(await audits('institution.admin.none', OHR)).toHaveLength(0); // OHR kept its admins when 'second' left (test 5)
  });

  it('F2d: with no alert address configured the last admin is still removed and audited, and nobody is messaged', async () => {
    const adm = await staffer('lonely', NOADM, 'admin');
    await links.link(NOADM, 'idp-lonely', adm, SYSTEM, NOW);
    const before = host.simulators.notify.sent.length;
    await make({ alertTo: undefined }).process(asEvent(body('evt-lonely', 'idp-lonely', { directoryId: 'dir_noadm' })));
    expect(await staffRow(adm)).toMatchObject({ active: false });
    expect(await audits('institution.admin.none', NOADM)).toHaveLength(1);
    expect(host.simulators.notify.sent.length).toBe(before);
  });

});

describe('a directory removal ends the open grants (TST-AUTH-008, T-1932)', () => {
  it('ends the open grants of the removed person at this institution only, and an approval then answers 409', async () => {
    const gone = await staffer('gone', OHR, 'staff');
    const kept = await staffer('kept', OHR, 'staff');
    await links.link(OHR, 'idp-gone', gone, SYSTEM, NOW);
    const open = async (institutionId: string, partyId: string) =>
      (await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${institutionId}:${partyId}:finance:t1932`, scope: 'platform', requestedBy: { partyId: people['rivka']!.partyId, role: 'org_admin' }, payload: { institutionId, partyId, role: 'finance', reason: 'r' } }, NOW)).id;
    const [mine_, others, elsewhere] = [await open(OHR, gone), await open(OHR, kept), await open(NER, gone)];
    expect((await hook(body('evt-gone', 'idp-gone'))).status).toBe(200);
    const status = async (id: string) => (await app.services.approvals.get(id))!.status;
    expect([await status(mine_), await status(others), await status(elsewhere)]).toEqual(['expired', 'awaiting_second_approval', 'awaiting_second_approval']);
    await expect(app.services.team.approve(OHR, people['rivka']!.partyId, mine_, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await staffRow(gone)).toMatchObject({ active: false });
  });
});

describe('a directory removal of a person already removed (TST-AUTH-008, T-1932)', () => {
  it('ends the grants still open for them at this institution', async () => {
    const party = await staffer('already', OHR, 'staff');
    await links.link(OHR, 'idp-already', party, SYSTEM, NOW);
    await db.query('update org.staff set active = false where party_id = $1', [party]);
    const id = (await app.services.approvals.request({ kind: 'staff_grant', subject: `staff:${OHR}:${party}:finance:left`, scope: 'platform', requestedBy: { partyId: people['rivka']!.partyId, role: 'org_admin' }, payload: { institutionId: OHR, partyId: party, role: 'finance', reason: 'r' } }, NOW)).id;
    expect((await hook(body('evt-already', 'idp-already'))).status).toBe(200);
    expect((await app.services.approvals.get(id))!.status).toBe('expired');
  });
});

describe('directory deprovisioning with the WorkOS verifier (TST-AUTH-008, T-0790)', () => {
  let wapp: App;
  let wreg: ReturnType<typeof createRegistry>['registry'];
  let clock: AdvanceableClock;
  const WOH = uuidv7(NOW);
  const SECRET = 'whsec_directory_test';
  const sign = (raw: string, at: Date) => {
    const t = at.getTime(); // MILLISECONDS, as WorkOS sends it (T-1116)
    return `t=${t}, v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
  };
  const dsync = (id: string, event: string, idp: string, state = 'inactive') => ({ id, event, created_at: NOW.toISOString(), data: { id: 'directory_user_1', idp_id: idp, organization_id: 'org_workos_woh', directory_id: 'directory_woh', emails: [{ primary: true, value: `${idp}@example.com` }], state } });
  const post = (payload: unknown, header: string | undefined) => hook(payload, header ? { 'workos-signature': header } : {}, wapp);

  beforeAll(async () => {
    clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
    const { registry } = (({ registry }) => ({ registry }))(createRegistry('sandbox', clock, { orgIdp: { provider: 'workos', clientId: new Secret('client_woh'), apiKey: new Secret('sk_woh'), webhookSecret: new Secret(SECRET), orgs: { [WOH]: { workosOrganizationId: 'org_workos_woh', directoryId: 'directory_woh', scimBearer: 'bearer-woh' } } } }));
    wreg = registry;
    wapp = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags, orgIdp: { orgs: { [WOH]: { directoryId: 'directory_woh', scimBearer: 'bearer-woh' } } } });
    await db.query(`insert into org.institution (id, name, market) values ($1, 'WorkOS School', 'IL')`, [WOH]);
  }, 60_000);

  const seedStaff = async (idp: string) => {
    const id = uuidv7(NOW);
    await db.query('insert into org.staff (party_id, institution_id, role, active) values ($1, $2, $3, true)', [id, WOH, 'staff']);
    await new StaffIdpLinks({ db, audit: wapp.services.audit }).link(WOH, idp, id, SYSTEM, NOW);
    return id;
  };

  it('(2) a forged signature, a missing one and one older than 5 minutes answer 401 and nothing moves; a good one deactivates', async () => {
    const wid = await seedStaff('idp-w1');
    const payload = dsync('evt-w1', 'dsync.user.deleted', 'idp-w1');
    const raw = JSON.stringify(payload);
    expect((await post(payload, `t=${NOW.getTime()}, v1=${'0'.repeat(64)}`)).status).toBe(401);
    // a correctly signed header whose t is in SECONDS (a 1970 date) is refused: the unit is not guessed
    const secs = Math.floor(NOW.getTime() / 1000);
    expect((await post(payload, `t=${secs}, v1=${createHmac('sha256', SECRET).update(`${secs}.${raw}`).digest('hex')}`)).status).toBe(401);
    expect((await post(payload, sign(raw, new Date(NOW.getTime() + 6 * 60_000)))).status).toBe(401); // future-dated
    expect((await post(payload, undefined)).status).toBe(401);
    expect((await post(payload, sign(raw, new Date(NOW.getTime() - 6 * 60_000)))).status).toBe(401);
    expect(await staffRow(wid)).toMatchObject({ active: true });
    expect(await stored('evt-w1')).toHaveLength(0); // refused deliveries claim nothing
    expect((await post(payload, sign(raw, NOW))).status).toBe(200);
    expect(await staffRow(wid)).toMatchObject({ institution_id: WOH, active: false });
    expect(await audits('institution.staff.deprovision', wid)).toHaveLength(1);
  });

  it('dsync.user.updated with the user inactive deprovisions; active, created and an organisation mismatch do not', async () => {
    const wid = await seedStaff('idp-w2');
    const send = (p: unknown) => post(p, sign(JSON.stringify(p), NOW));
    expect((await send(dsync('evt-w2a', 'dsync.user.updated', 'idp-w2', 'active'))).status).toBe(200);
    expect((await send(dsync('evt-w2b', 'dsync.user.created', 'idp-w2', 'active'))).status).toBe(200);
    const foreign = dsync('evt-w2c', 'dsync.user.deleted', 'idp-w2');
    foreign.data.organization_id = 'org_workos_other';
    expect((await send(foreign)).status).toBe(200);
    expect(await staffRow(wid)).toMatchObject({ active: true });
    expect((await send(dsync('evt-w2d', 'dsync.user.updated', 'idp-w2', 'inactive'))).status).toBe(200);
    expect(await staffRow(wid)).toMatchObject({ active: false });
  });

  it('(T-1116 2) a deleted and a deactivated user with no emails array, an empty one or null are removed (one audit row each); a created with no email is still refused', async () => {
    const send = (p: unknown) => post(p, sign(JSON.stringify(p), NOW));
    // real-shaped directory_user payloads: WorkOS sends `emails: []` for a user with no mailbox, and the removal still arrives
    const shaped = (id: string, event: string, idp: string, emails: unknown, state: string) => {
      const data: Record<string, unknown> = { object: 'directory_user', id: 'directory_user_01', directory_id: 'directory_woh', organization_id: 'org_workos_woh', idp_id: idp, first_name: null, last_name: null, state, custom_attributes: {}, raw_attributes: {}, created_at: NOW.toISOString(), updated_at: NOW.toISOString() };
      if (emails !== 'omit') data['emails'] = emails;
      return { id, event, created_at: NOW.toISOString(), data };
    };
    const cases: [string, string, unknown, string][] = [
      ['idp-ne1', 'dsync.user.deleted', 'omit', 'inactive'],
      ['idp-ne2', 'dsync.user.deleted', [], 'inactive'],
      ['idp-ne3', 'dsync.user.updated', 'omit', 'inactive'],
      ['idp-ne4', 'dsync.user.updated', [], 'inactive'],
      ['idp-ne5', 'dsync.user.deleted', null, 'inactive'],
    ];
    for (const [idp, event, emails, state] of cases) {
      const wid = await seedStaff(idp);
      expect((await send(shaped(`evt-${idp}`, event, idp, emails, state))).status).toBe(200);
      expect(await staffRow(wid), idp).toMatchObject({ active: false });
      expect(await audits('institution.staff.deprovision', wid), idp).toHaveLength(1);
    }
    const keep = await seedStaff('idp-ne6');
    expect((await send(shaped('evt-idp-ne6', 'dsync.user.created', 'idp-ne6', [], 'active'))).status).toBe(200);
    expect((await send(shaped('evt-idp-ne6b', 'dsync.user.updated', 'idp-ne6', [], 'active'))).status).toBe(200);
    expect(await staffRow(keep)).toMatchObject({ active: true });
  });

  it('B1: signed events the adapter cannot use (a group event, a creation with no email) are processed without error, counted, and never starve the replay queue', async () => {
    const send = (p: unknown) => post(p, sign(JSON.stringify(p), NOW));
    const group = { id: 'evt-grp', event: 'dsync.group.user_added', created_at: NOW.toISOString(), data: { directory_id: 'directory_woh', organization_id: 'org_workos_woh', user: { idp_id: 'x' }, group: { id: 'g' } } };
    const noEmail = (i: number) => ({ id: `evt-noemail-${i}`, event: 'dsync.user.created', created_at: NOW.toISOString(), data: { id: 'du', idp_id: 'idp-ghost', organization_id: 'org_workos_woh', directory_id: 'directory_woh', emails: [], state: 'active' } });
    expect((await send(group)).status).toBe(200);
    for (let i = 0; i < 100; i++) expect((await send(noEmail(i))).status).toBe(200);
    for (const id of ['evt-grp', 'evt-noemail-0', 'evt-noemail-99']) expect((await stored(id))[0]).toMatchObject({ processed_at: expect.any(Date), error: null });
    expect(await wapp.services.inbound.pending(1000, 'workos')).toEqual([]);
    // the refused metric, by closed reason, from the processor with the real adapter
    lines.length = 0;
    const direct = new StaffDeprovisioner({ db, audit: wapp.services.audit, links: new StaffIdpLinks({ db, audit: wapp.services.audit }), team: wapp.services.team, tokens: wapp.services.tokens, sessions: wapp.services.identity, flags, port: () => wreg.resolve('org-idp', 'IL'), mode: () => 'sandbox', directories: directoryResolver({ [WOH]: { directoryId: 'directory_woh', scimBearer: 'bearer-woh' } }), notify: host.simulators.notify, metrics, now: () => NOW });
    await direct.process({ provider: 'workos', eventId: 'evt-noemail-x', receivedAt: NOW.toISOString(), signatureOk: true, payload: noEmail(1000) });
    await direct.process({ provider: 'workos', eventId: 'evt-grp-x', receivedAt: NOW.toISOString(), signatureOk: true, payload: group });
    const refused = lines.filter((l) => l.includes('staff.deprovision_refused')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(refused).toEqual([expect.objectContaining({ reason: 'scim_malformed', 'staff.deprovision_refused': 1 })]); // the group event is an ignored no-op, not a refusal
    // a legitimate removal received after the noise is replayed and applied
    const wid = await seedStaff('idp-w3');
    await wapp.services.inbound.record({ provider: 'workos', eventId: 'evt-w3', signatureOk: true, payload: dsync('evt-w3', 'dsync.user.deleted', 'idp-w3'), receivedAt: new Date(NOW.getTime() + 1000) });
    expect(await wapp.services.webhooks.replay({ provider: 'workos', now: NOW })).toMatchObject({ attempted: 1, succeeded: 1 });
    expect(await staffRow(wid)).toMatchObject({ active: false });
  }, 60_000);
});

describe('the webhook verifier names its refusals, and the counter reads them (TST-AUTH-008, T-1124: S9)', () => {
  const HEX = 'ab'.repeat(32);
  type Stub = { verifyWebhookSignature?: (h: string, raw: string) => boolean };
  const verifier = (port: Stub) => make({ mode: () => 'sandbox', port: () => port as never }).verifier();
  const refuse = { verifyWebhookSignature: () => false };
  const fresh = `t=${NOW.getTime()}, v1=${HEX}`;
  const body = JSON.stringify({ id: 'evt-s9', event: 'dsync.user.deleted' });

  it('each refusal carries its exact reason text, and `webhook.rejected` maps it to its own closed value: missing, stale, bad, other', async () => {
    const v = verifier(refuse);
    const cases: [string, Record<string, string>, string, string, string, string][] = [
      ['no header', {}, body, 'missing signature', 'missing_signature', 'evt-s9'],
      ['an empty header', { 'WorkOS-Signature': '' }, body, 'missing signature', 'missing_signature', 'evt-s9'],
      ['a stale header', { 'workos-signature': `t=${NOW.getTime() - 6 * 60_000}, v1=${HEX}` }, body, 'stale timestamp', 'stale', 'evt-s9'],
      ['a forged header', { 'WorkOS-Signature': fresh }, body, 'bad signature', 'bad_signature', 'evt-s9'],
      ['a header that does not parse', { 'WorkOS-Signature': 'garbage' }, body, 'bad signature', 'bad_signature', 'evt-s9'],
      ['a body that is not JSON', { 'WorkOS-Signature': fresh }, '{ not json', 'malformed json', 'other', ''],
      ['an event id of the wrong type', { 'WorkOS-Signature': fresh }, JSON.stringify({ id: 7 }), 'bad signature', 'bad_signature', ''],
      ['the alternative eventId field', { 'WorkOS-Signature': fresh }, JSON.stringify({ eventId: 'evt-alt' }), 'bad signature', 'bad_signature', 'evt-alt'],
    ];
    for (const [name, headers, raw, reason, mapped, eventId] of cases) {
      const r = await v.verify(headers, raw, NOW);
      expect(r, name).toMatchObject({ ok: false, reason, eventId });
      expect(webhookRejectReason(r.reason), name).toBe(mapped);
    }
    // a port that cannot verify at all, or one that throws, refuses as a bad signature (never an error, never a pass)
    for (const port of [{}, { verifyWebhookSignature: () => { throw new Error('boom'); } }]) {
      expect(await verifier(port).verify({ 'WorkOS-Signature': fresh }, body, NOW)).toMatchObject({ ok: false, reason: 'bad signature', eventId: 'evt-s9' });
    }
  });

  it('a verified delivery carries no reason; with the flag off the verifier answers NOT_FOUND before it reads anything', async () => {
    const ok = await verifier({ verifyWebhookSignature: () => true }).verify({ 'WorkOS-Signature': fresh }, body, NOW);
    expect(ok).toMatchObject({ ok: true, eventId: 'evt-s9' });
    expect(ok.reason).toBeUndefined();
    flagState.on = false;
    try {
      await expect(verifier(refuse).verify({ 'WorkOS-Signature': fresh }, '{ not json', NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(verifier(refuse).verify({}, body, NOW)).rejects.toBeInstanceOf(DomainError);
    } finally {
      flagState.on = true;
    }
  });
});

describe('a directory removal ends the sessions behind the account row lock (TST-AUTH-008, T-2110)', () => {
  /** The session store, noting the lock and each revocation; `first` runs before the lock is taken, as a sign-in that committed just before it. */
  const observed = (seen: string[], first: () => Promise<unknown>) => {
    const id = app.services.identity;
    return Object.assign(Object.create(id) as typeof id, {
      withTransaction: <T,>(fn: Parameters<typeof id.withTransaction<T>>[0]) =>
        id.withTransaction((repo, sql) =>
          fn(Object.assign(Object.create(repo) as typeof repo, {
            lockUserByPhone: async (phone: string) => { await first(); seen.push('lock'); return repo.lockUserByPhone(phone); },
            listSessions: async (p: string) => { seen.push('list'); return repo.listSessions(p); },
            revokeSession: async (...a: Parameters<typeof repo.revokeSession>) => { seen.push('revoke'); return repo.revokeSession(...a); },
          }), sql),
        ),
    });
  };
  const live = async (party: string) => (await app.services.identity.listSessions(party)).filter((s) => !s.revokedAt).length;
  const open = (party: string, deviceId: string) => app.services.tokens.issue({ partyId: party, deviceId });

  it.each(['the event', 'a re-drive bounded by the removal time'] as const)('%s: the account is locked first, and a sign-in that committed before the lock is ended with the rest', async (how) => {
    const bounded = how !== 'the event';
    const name = bounded ? 'lockb' : 'locke';
    const party = await staffer(name, OHR, 'staff');
    await links.link(OHR, `idp-${name}`, party, SYSTEM, NOW);
    const seen: string[] = [];
    let armed = true;
    const svc = make({ sessions: observed(seen, async () => (armed ? ((armed = false), open(party, 'late')) : undefined)) });
    if (bounded) {
      await db.query('update org.staff set active = false where party_id = $1', [party]);
      await svc.finish({ institutionId: OHR, partyId: party, eventId: `evt-${name}`, adminNone: false }, { issuedBefore: new Date(Date.now() + 60_000) });
    } else await svc.remove(OHR, `idp-${name}`, `evt-${name}`, NOW, { reason: 'test' });
    expect(seen[0]).toBe('lock');
    expect(seen).toContain('revoke');
    expect(await live(party)).toBe(0);
  });

  // T-2151: the push token of a device is what a notice is sent to.
  const pushTargets = async (party: string) => (await app.services.identity.listDevices(party)).flatMap((d) => (d.pushToken ? [d.deviceId] : [])).sort();
  const device = (party: string, deviceId: string) => app.services.identity.upsertDevice({ partyId: party, deviceId, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: `ExponentPushToken[${deviceId}]` });

  it.each(['the event', 'a re-drive bounded by the removal time'] as const)('%s: a removed person\'s devices get no notice, the other staff\'s do (TST-NOT-001)', async (how) => {
    const bounded = how !== 'the event';
    const tag = bounded ? 'pushb' : 'pushe';
    const party = await staffer(tag, OHR, 'staff');
    const other = await staffer(`${tag}-other`, OHR, 'staff');
    await links.link(OHR, `idp-${tag}`, party, SYSTEM, NOW);
    for (const [who, deviceId] of [[party, `${tag}-a`], [party, `${tag}-b`], [other, `${tag}-c`]] as const) {
      await device(who, deviceId);
      await open(who, deviceId);
    }
    await open(party, `${tag}-a`);
    if (bounded) {
      await db.query('update org.staff set active = false where party_id = $1', [party]);
      await make().finish({ institutionId: OHR, partyId: party, eventId: `evt-${tag}`, adminNone: false }, { issuedBefore: new Date(Date.now() + 60_000) });
    } else await make().remove(OHR, `idp-${tag}`, `evt-${tag}`, NOW, { reason: 'test' });
    expect(await pushTargets(party)).toEqual([]);
    expect(await pushTargets(other)).toEqual([`${tag}-c`]);
  });

  it('a bounded re-drive keeps the token of a device a later member session is live on (TST-NOT-001)', async () => {
    const party = await staffer('pushlater', OHR, 'staff');
    await device(party, 'later-a');
    await open(party, 'later-a');
    await db.query('update org.staff set active = false where party_id = $1', [party]);
    // The removal time: only the sessions above and those carrying an institution role are older than it.
    const issuedBefore = new Date((await app.services.identity.listSessions(party)).reduce((max, s) => Math.max(max, Date.parse(s.createdAt)), 0) + 1);
    await app.services.identity.setUserRoles(party, ['member']);
    await app.services.identity.createSession({ sessionId: uuidv7(NOW), partyId: party, deviceId: 'later-a', roles: ['member'], currentRefreshHash: uuidv7(NOW), rotatedHashes: [], createdAt: issuedBefore.toISOString(), refreshExpiresAt: new Date(NOW.getTime() + 24 * 3_600_000).toISOString() });
    await make().finish({ institutionId: OHR, partyId: party, eventId: 'evt-pushlater', adminNone: false }, { issuedBefore });
    expect(await live(party)).toBe(1);
    expect(await pushTargets(party)).toEqual(['later-a']);
  });

  it('the same event again ends nothing opened after the removal', async () => {
    const party = await staffer('lockr', OHR, 'staff');
    await links.link(OHR, 'idp-lockr', party, SYSTEM, NOW);
    expect(await make().remove(OHR, 'idp-lockr', 'evt-lockr', NOW, { reason: 'test' })).toBe(true);
    expect(await live(party)).toBe(0);
    await open(party, 'later');
    expect(await make().remove(OHR, 'idp-lockr', 'evt-lockr', NOW, { reason: 'test' })).toBe(true);
    expect(await live(party)).toBe(1);
  });
});

describe('a directory removal asks who is an active admin as the other paths do (TST-AUTH-008, TST-INS-020, TST-WAL-005, T-2250)', () => {
  const institution = async (): Promise<string> => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'T-2250 School', 'IL')`, [id]);
    return id;
  };
  const alerts = (inst: string) => host.simulators.notify.sent.filter((n) => n.template === 'institution.admin_none' && n.data['institutionId'] === inst);
  const removeAt = (inst: string, subject: string) => make().remove(inst, subject, `evt-t2250-${subject}`, NOW, { reason: 'test' });

  it('an admin whose account is closed does not count: the entry and the alert are made once, and only then', async () => {
    const inst = await institution();
    const first = await staffer('t2250first', inst, 'admin');
    const last = await staffer('t2250last', inst, 'admin');
    const shut = await staffer('t2250shut', inst, 'admin');
    await links.link(inst, 'idp-t2250-first', first, SYSTEM, NOW);
    await links.link(inst, 'idp-t2250-last', last, SYSTEM, NOW);
    await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $2, 'closed', $3)`, [shut, Buffer.from(shut.replaceAll('-', ''), 'hex'), NOW]);
    // Another open admin is left: neither.
    expect(await removeAt(inst, 'idp-t2250-first')).toBe(true);
    expect(await audits('institution.admin.none', inst)).toHaveLength(0);
    expect(alerts(inst)).toHaveLength(0);
    // Only the closed account's admin is left, its staff row still active.
    expect(await removeAt(inst, 'idp-t2250-last')).toBe(true);
    expect(await staffRow(shut)).toMatchObject({ active: true });
    expect(await audits('institution.admin.none', inst)).toHaveLength(1);
    expect(alerts(inst)).toHaveLength(1);
    expect(await removeAt(inst, 'idp-t2250-last')).toBe(true);
    expect(await audits('institution.admin.none', inst)).toHaveLength(1);
    expect(alerts(inst)).toHaveLength(1);
  });

  it("the institution's admin lock is the first thing the removal's transaction takes, before the link's row", async () => {
    const inst = await institution();
    const party = await staffer('t2250order', inst, 'staff');
    await links.link(inst, 'idp-t2250-order', party, SYSTEM, NOW);
    const transactions: string[][] = [];
    const noting: Database = {
      query: (t, p) => db.query(t, p),
      transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
        db.transaction((tx) => {
          const statements: string[] = [];
          transactions.push(statements);
          return fn({ query: (t, p) => (statements.push(`${t} ${JSON.stringify(p)}`), tx.query(t, p)) });
        }),
    };
    expect(await make({ db: noting }).remove(inst, 'idp-t2250-order', 'evt-t2250-order', NOW, { reason: 'test' })).toBe(true);
    const removal = transactions.find((t) => t.some((q) => q.includes('from org.staff_idp_link')))!;
    expect(removal[0]).toContain("hashtextextended('institution-staff:'");
    expect(removal[0]).toContain(`admins:${inst}`);
  });
});
