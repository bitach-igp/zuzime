// T-1184 (TST-PAY-010, contract half; REQ-PAY-010): `RecipientContext` gains optional recipientName, qualificationBasis and organizationId
// (`required: [category]` stays, so the flag-off contract is unchanged); GET /p2p/organizations (`listSendOrganizations`) answers the configured
// list, 404 FEATURE_OFF unless `phase1.sendWizard` and `phase1.recipientContext` are both on; /me/capabilities reports `phase1.sendWizard` and no
// other `phase1.*` key newly.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { ROUTES } from '../routes.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { QUALIFICATION_BASES } from './qualification-basis.ts';
import { RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG } from './send.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const ORGS = [{ id: 'camp-zuz', name: 'Camp Zuz Fund' }, { id: 'yeshiva-aid', name: 'Yeshiva Aid' }];
const orgs: { id: string; name: string }[] = [...ORGS];
let db: TestDatabase;
let app: App;
let access: string;
let contextFlag = false;
let wizardFlag = false;
let p2pFlag = true;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true });
  const isOn = (k: string) => (k === RECIPIENT_CONTEXT_FLAG ? contextFlag : k === SEND_WIZARD_FLAG ? wizardFlag : k === 'p2p.enabled' ? p2pFlag : flags.isOn(k));
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: { isOn, keys: () => [...flags.keys(), RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG] }, sendWizardOrganizations: orgs });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972501184001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
}, 60_000);
afterAll(async () => db.close());

const get = (url: string, bearer = true) => dispatch(app, { method: 'GET', url, headers: bearer ? { authorization: `Bearer ${access}` } : {}, rawBody: '', now: NOW });
const setFlags = (c: boolean, w: boolean) => {
  contextFlag = c;
  wizardFlag = w;
};
const yaml = fs.readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
const schemaBlock = (name: string) => {
  const start = yaml.indexOf(`\n    ${name}:\n`);
  const rest = yaml.slice(start + 1);
  const end = rest.slice(1).search(/\n {4}\S/);
  return rest.slice(0, end + 1);
};

describe('the contract', () => {
  it('RecipientContext gains the three optional fields and still requires only category', () => {
    const block = schemaBlock('RecipientContext');
    expect(block).toMatch(/required: \[category\]/);
    expect(block).toMatch(/^ {8}recipientName: .*maxLength: 80/m);
    expect(block).toMatch(/^ {8}organizationId: /m);
    expect(block).toMatch(/^ {8}organizationId: \{ type: string, pattern: "\^\[a-z0-9-\]\{3,40\}\$"/m);
    expect(block).toMatch(/^ {8}israelConnection: /m);
    expect(block).toMatch(/additionalProperties: false/);
  });

  it('the qualificationBasis enum equals QUALIFICATION_BASES, in order', () => {
    const m = /^ {8}qualificationBasis:[\s\S]*?enum: \[([^\]]*)\]/m.exec(schemaBlock('RecipientContext'));
    expect(m).not.toBeNull();
    expect(m![1]!.split(',').map((x) => x.trim())).toEqual([...QUALIFICATION_BASES]);
  });

  it('lists listSendOrganizations as a bearer GET, with no idempotency key, step-up or new error code, and the route table has it', () => {
    expect(ROUTES).toContainEqual({ method: 'GET', path: '/p2p/organizations', operationId: 'listSendOrganizations' });
    const start = yaml.indexOf('\n  /p2p/organizations:\n');
    expect(start).toBeGreaterThan(0);
    const block = yaml.slice(start + 1, start + 1 + yaml.slice(start + 2).search(/\n {2}\/\S/));
    expect(block).toMatch(/operationId: listSendOrganizations/);
    expect(block).toMatch(/security: \[\{ bearer: \[\] \}\]/);
    expect(block).not.toMatch(/IdempotencyKey|StepUp|x-step-up/);
    expect(block).not.toMatch(/^ {4}(post|put|patch|delete):/m);
    // The listed items carry the server's own rules (config.ts: id ^[a-z0-9-]{3,40}$, name 1 to 80 code points).
    expect(block).toMatch(/additionalProperties: false\n\s+required: \[id, name\]/);
    expect(block).toMatch(/id: \{ type: string, pattern: "\^\[a-z0-9-\]\{3,40\}\$" \}/);
    expect(block).toMatch(/name: \{ type: string, minLength: 1, maxLength: 80 \}/);
  });

  it('the SDK header table is untouched: nothing for the new GET', () => {
    const src = fs.readFileSync(new URL('../../../../packages/sdk/src/client.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/p2p\/organizations/);
  });
});

describe('GET /p2p/organizations', () => {
  it('is 404 FEATURE_OFF unless both phase1.sendWizard and phase1.recipientContext are on', async () => {
    for (const [c, w] of [[false, false], [true, false], [false, true]] as const) {
      setFlags(c, w);
      const r = await get('/v1/p2p/organizations');
      expect(r.status, `${c} ${w}`).toBe(404);
      expect(r.body).toMatchObject({ code: 'FEATURE_OFF' });
    }
  });

  it('is 404 FEATURE_OFF with both on but p2p off, and needs the bearer', async () => {
    setFlags(true, true);
    p2pFlag = false;
    expect((await get('/v1/p2p/organizations')).status).toBe(404);
    p2pFlag = true;
    expect((await get('/v1/p2p/organizations', false)).status).toBe(401);
  });

  it('answers the configured organizations as { items: [{ id, name }] } and nothing else', async () => {
    setFlags(true, true);
    const r = await get('/v1/p2p/organizations');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ items: ORGS });
  });

  it('reads the list at each call: an emptied configuration answers an empty list', async () => {
    setFlags(true, true);
    const kept = orgs.splice(0);
    try {
      expect((await get('/v1/p2p/organizations')).body).toEqual({ items: [] });
    } finally {
      orgs.push(...kept);
    }
  });
});

describe('TST-PAY-008: the inbox when names cannot be read (T-2168)', () => {
  it('answers the requests without a name, and one log line says so with no person\'s id', async () => {
    const s = app.services;
    const me = (await s.tokens.verifyAccess(access)).partyId;
    const asker = await signedUp(s.identity, uuidv7(NOW));
    await s.displayNames.set(asker, { firstName: 'Avi' }, NOW);
    const req = await s.requests.create(asker, { payerPartyId: me, amount: { minor: '5000', currency: 'ILS' } }, 'names-unread-1', NOW);

    const read = vi.spyOn(s.displayNames, 'getMany').mockRejectedValue(new Error(`no row for ${asker}`));
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => undefined));
    let answer: Awaited<ReturnType<typeof get>>;
    let lines: unknown[][];
    try {
      answer = await get('/v1/requests');
      lines = logs.flatMap((l) => l.mock.calls);
    } finally {
      logs.forEach((l) => l.mockRestore());
      read.mockRestore();
    }
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ items: [req] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveLength(1);
    expect(JSON.parse(String(lines[0]![0]))).toEqual({ level: 'warn', event: 'request_names_unread', error: 'Error' });
  });
});

describe('GET /me/capabilities', () => {
  it('reports phase1.sendWizard (off by default in the registry, on with the override) and no other phase1 key besides recipientContext and joinPage', async () => {
    setFlags(true, false);
    const off = (await get('/v1/me/capabilities')).body as { features: Record<string, boolean> };
    expect(off.features[SEND_WIZARD_FLAG]).toBe(false);
    expect(off.features[RECIPIENT_CONTEXT_FLAG]).toBe(true);
    setFlags(true, true);
    const on = (await get('/v1/me/capabilities')).body as { features: Record<string, boolean> };
    expect(on.features[SEND_WIZARD_FLAG]).toBe(true);
    expect(Object.keys(on.features).filter((k) => k.startsWith('phase1.')).sort()).toEqual(['phase1.joinPage', RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG].sort());
  });

  it('the shipped registry default for phase1.sendWizard is off', () => {
    const rows = JSON.parse(fs.readFileSync(new URL('../../../../config/flags.json', import.meta.url), 'utf8')) as { key: string; defaultProd?: boolean; default?: boolean }[];
    const row = rows.find((r) => r.key === SEND_WIZARD_FLAG)!;
    expect(row.defaultProd ?? row.default ?? false).toBe(false);
  });
});
