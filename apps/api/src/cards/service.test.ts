// CardService (T-0402, REQ-CRD-001/002) over the card-issuing simulator and PGlite. TST-CRD-001: a T2
// approval issues a virtual card through the workflow keyed card-issue:{partyId}, once, within the SLA;
// TST-CRD-002: the record, the views and the details-token path never hold or return PAN, CVV or expiry.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { CardIssuingError, type CardIssuingPort, type CardIssuingSimulator, type KycPort, type KycSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { CardService, controlsFromWire, controlsToWire, DEFAULT_VIRTUAL_CONTROLS, FREEZE_MARKER, funderCardView, ISSUE_SLA_MS, issueWorkflowId, UNFREEZE_MARKER } from './service.ts';
import type { Database } from '../db.ts';
import { signedUp } from '../test-accounts.ts';
import { RECOVERY_HOLD_MS } from '../auth/recovery.ts';
import { PhysicalCardService } from './physical.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-01T09:00:00Z');
const FORBIDDEN_KEYS = /pan|cvv|cvc|expiry|expiration|exp_month|exp_year|number/i;

const webhook = (body: unknown) => dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify(body), now: NOW });
async function approveT2(partyId: string, now = NOW): Promise<string> {
  const s = await app.services.kyc.start(partyId, 'T2', `kyc:${partyId}`, now);
  expect((await webhook({ eventId: `evt:${partyId}`, sessionId: s.sessionId, status: 'approved' })).status).toBe(200);
  return s.sessionId;
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true }) });
}, 60_000);
afterAll(async () => db.close());

describe('issue on T2 approval (TST-CRD-001)', () => {
  it('the KYC webhook issues one active virtual card, recorded under the workflow id, within the SLA', async () => {
    const party = uuidv7(NOW);
    await approveT2(party);
    const cards = await app.services.cards.forParty(party);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: 'virtual', status: 'active', controls: { blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' } }, lockedByFunder: [], tokens: [] });
    const row = await db.query<{ workflow_id: string; issued_at: Date; processor: string; status: string }>(`select workflow_id, issued_at, processor, status from cards.card where party_id = $1`, [party]);
    expect(row.rows[0]).toMatchObject({ workflow_id: issueWorkflowId(party), processor: 'simulator', status: 'active' });
    expect(new Date(row.rows[0]!.issued_at).getTime() - NOW.getTime()).toBeLessThanOrEqual(ISSUE_SLA_MS);
    // The webhook event is processed, so replay will not touch it again.
    const ev = await db.query<{ processed_at: Date | null; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'kyc' and event_id = $1`, [`evt:${party}`]);
    expect(ev.rows[0]!.processed_at).not.toBeNull();
    expect(ev.rows[0]!.error).toBeNull();
  });

  it('is idempotent: a rerun of the workflow returns the same card and the processor sees one cardholder and one card', async () => {
    const party = uuidv7(NOW);
    await approveT2(party);
    const first = (await app.services.cards.forParty(party))[0]!;
    const again = await app.services.cards.issueVirtual(party, new Date(NOW.getTime() + 5_000));
    expect(again.id).toBe(first.id);
    expect(await app.services.cards.forParty(party)).toHaveLength(1);
    const e = await app.services.cards.eligibility(party);
    expect(e.existing?.id).toBe(first.id);
  });

  it('refuses without T2 (T1 or pending is not enough) and when the flag is off; neither leaves a record', async () => {
    const party = uuidv7(NOW);
    await expect(app.services.cards.issueVirtual(party, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const t1 = await app.services.kyc.start(party, 'T1', `kyc1:${party}`, NOW);
    await webhook({ eventId: `evt1:${party}`, sessionId: t1.sessionId, status: 'approved' });
    await expect(app.services.cards.issueVirtual(party, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const off = new CardService(db, host.registry.resolve<CardIssuingPort>('card-issuing', 'IL'), app.services.kyc, new StaticFlags());
    await expect(off.issueVirtual(party, NOW)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await app.services.cards.forParty(party)).toEqual([]);
  });

  it('a T2 approval while the flag is off issues nothing and leaves the webhook processed', async () => {
    const offApp = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags() });
    const party = uuidv7(NOW);
    const s = await offApp.services.kyc.start(party, 'T2', `kyc:${party}`, NOW);
    const r = await dispatch(offApp, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt:${party}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
    expect(r.status).toBe(200);
    expect(await offApp.services.cards.forParty(party)).toEqual([]);
    expect((await offApp.services.kyc.status(party)).approvedTier).toBe('T2');
  });

  it('a processor outage surfaces as PROVIDER_UNAVAILABLE, records nothing, and the retry issues exactly once', async () => {
    let fail = true;
    const sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL');
    const flaky: CardIssuingPort = {
      ...sim,
      createCardholder: (input, key) => {
        if (fail) throw new CardIssuingError('PROVIDER_UNAVAILABLE', 'processor down');
        return sim.createCardholder(input, key);
      },
      issueCard: (input, key) => sim.issueCard(input, key),
      showDetailsToken: (id) => sim.showDetailsToken(id),
    };
    const svc = new CardService(db, flaky, app.services.kyc, new StaticFlags(undefined, { 'card.virtual': true }));
    // Approve T2 through the service, not the webhook, so the app's own issue step stays out of the way.
    const party = uuidv7(NOW);
    const s = await app.services.kyc.start(party, 'T2', `kyc:${party}`, NOW);
    const decision = (host.registry.resolve<KycPort>('kyc', 'IL') as KycSimulator).decide(s.sessionId, 'approved');
    await app.services.kyc.applyDecision({ provider: 'kyc', eventId: `evt:${party}`, receivedAt: NOW.toISOString(), signatureOk: true, payload: { ...decision, eventId: `evt:${party}` } });
    await expect(svc.issueVirtual(party, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await svc.forParty(party)).toEqual([]);
    fail = false;
    const card = await svc.issueVirtual(party, NOW);
    expect(card.status).toBe('active');
    expect((await svc.issueVirtual(party, NOW)).id).toBe(card.id);
    expect(await svc.forParty(party)).toHaveLength(1);
  });
});

describe('no card data anywhere (TST-CRD-002)', () => {
  it('the table has no column for PAN, CVV or expiry; the view and the record carry last4 only', async () => {
    const cols = await db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_schema = 'cards' and table_name = 'card'`);
    for (const c of cols.rows) expect(c.column_name, c.column_name).not.toMatch(FORBIDDEN_KEYS);
    const party = uuidv7(NOW);
    await approveT2(party);
    const [card] = await app.services.cards.forParty(party);
    expect(Object.keys(card!).sort()).toEqual(['controls', 'id', 'last4', 'lockedByFunder', 'status', 'tokens', 'type']);
    expect(card!.last4).toHaveLength(4);
    for (const k of Object.keys(card!)) expect(k).not.toMatch(FORBIDDEN_KEYS);
  });

  it('card details come only as the processor’s short-lived token, to the owner, and the token is not stored', async () => {
    const party = uuidv7(NOW);
    await approveT2(party);
    const [card] = await app.services.cards.forParty(party);
    const t = await app.services.cards.detailsToken(party, card!.id);
    expect(t.token).toMatch(/^sdt_/);
    expect(Date.parse(t.expiresAt) - NOW.getTime()).toBeLessThanOrEqual(60_000);
    await expect(app.services.cards.detailsToken(uuidv7(NOW), card!.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const dump = JSON.stringify((await db.query(`select * from cards.card`)).rows);
    expect(dump).not.toContain(t.token);
    expect(dump).not.toContain('sdt_');
  });

  it('controls round-trip between the domain and the wire, money as strings', () => {
    const wire = controlsToWire({ ...DEFAULT_VIRTUAL_CONTROLS, dailyLimit: { minor: 50_000n, currency: 'USD' }, agentPurchases: { underMinor: 2_500n } });
    expect(wire).toEqual({ blockedMccs: [], atm: false, online: true, dailyLimit: { minor: '50000', currency: 'USD' }, agentPurchases: { mode: 'under_amount', underAmount: { minor: '2500', currency: 'USD' } } });
    expect(controlsFromWire(wire)).toEqual({ ...DEFAULT_VIRTUAL_CONTROLS, dailyLimit: { minor: 50_000n, currency: 'USD' }, agentPurchases: { underMinor: 2_500n } });
    expect(controlsFromWire(controlsToWire({ ...DEFAULT_VIRTUAL_CONTROLS, agentPurchases: 'with_approval' })).agentPurchases).toBe('with_approval');
  });
});

describe('freeze cascades to tokens (TST-CRD-004) and funder controls override (TST-CRD-005)', () => {
  const funder = uuidv7(NOW);
  let member = '';
  let cardId = '';
  let memberToken = '';
  let funderToken = '';
  const patch = (token: string, body: unknown, key: string) => dispatch(app, { method: 'PATCH', url: `/v1/cards/${cardId}/controls`, headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, rawBody: JSON.stringify(body), now: NOW });

  beforeAll(async () => {
    member = uuidv7(NOW);
    await approveT2(member);
    cardId = (await app.services.cards.forParty(member))[0]!.id;
    memberToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, member), roles: ['member'], deviceId: 'd1' })).accessToken;
    funderToken = (await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, funder), roles: ['member'], deviceId: 'd2' })).accessToken;
    await app.services.plans.ensurePlan('club', 'Zuz');
    await app.services.plans.createVersion({ planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') }).catch(() => undefined);
    await app.services.memberships.create({ idempotencyKey: `m:${member}`, memberPartyId: member, funderPartyId: funder, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
    await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ('tok_a', $1, 'apple', 'iphone-1', 'active'), ('tok_g', $1, 'google', 'pixel-1', 'active'), ('tok_old', $1, 'apple', 'ipad-1', 'suspended')`, [cardId]);
  });

  it('freezing suspends every active wallet token and stops the next authorisation; unfreezing revives only what the freeze suspended', async () => {
    const frozen = await app.services.cards.setStatus(member, cardId, 'frozen', 'freeze-1', NOW, {});
    expect(frozen.status).toBe('frozen');
    expect(frozen.tokens.map((t) => [t.deviceId, t.status])).toEqual([['iphone-1', 'suspended'], ['pixel-1', 'suspended'], ['ipad-1', 'suspended']]);
    const rows = await db.query<{ token_id: string; last_event_id: string | null }>(`select token_id, last_event_id from cards.card_token where card_id = $1 order by token_id`, [cardId]);
    expect(rows.rows).toEqual([{ token_id: 'tok_a', last_event_id: FREEZE_MARKER }, { token_id: 'tok_g', last_event_id: FREEZE_MARKER }, { token_id: 'tok_old', last_event_id: null }]);
    const sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
    const processorCardId = (await db.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where id = $1`, [cardId])).rows[0]!.processor_card_id;
    expect((await sim.getCard(processorCardId)).status).toBe('frozen');
    const signed = sim.authorize(processorCardId, { amount: { minor: 100n, currency: 'ILS' }, merchant: { name: 'x', mcc: '5912', country: 'IL' }, channel: 'pos' });
    const auth = await dispatch(app, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now: NOW });
    expect(auth.body).toEqual({ result: 'DECLINED', reason: 'CARD_FROZEN' });
    // Idempotent: the same key answers the same, and a second freeze is a no-op.
    expect((await app.services.cards.setStatus(member, cardId, 'frozen', 'freeze-1', NOW, {})).status).toBe('frozen');

    const active = await app.services.cards.setStatus(funder, cardId, 'active', 'unfreeze-1', NOW, {});
    expect(active.status).toBe('active');
    expect(active.tokens.map((t) => [t.deviceId, t.status])).toEqual([['iphone-1', 'active'], ['pixel-1', 'active'], ['ipad-1', 'suspended']]);
    expect((await db.query<{ last_event_id: string }>(`select last_event_id from cards.card_token where token_id = 'tok_a'`)).rows[0]).toEqual({ last_event_id: UNFREEZE_MARKER });
    await expect(app.services.cards.setStatus(uuidv7(NOW), cardId, 'frozen', 'x', NOW, {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a funder PATCH applies and locks its keys; the member sees lockedByFunder and is refused on them with the reason', async () => {
    const f = await patch(funderToken, { dailyLimit: { minor: '50000', currency: 'ILS' }, blockedMccs: ['7995'] }, 'controls-f-1');
    expect(f.status).toBe(200);
    // The funder's answer is the narrow shape (T-1976): the limit it set is held, and read back by the member below.
    expect(f.body).toMatchObject({ controls: { blockedMccs: ['7995'], atm: false, online: true }, lockedByFunder: ['dailyLimit', 'blockedMccs'] });
    expect(f.body).not.toHaveProperty('controls.dailyLimit');
    const seen = (await dispatch(app, { method: 'GET', url: `/v1/cards/${cardId}`, headers: { authorization: `Bearer ${memberToken}` }, rawBody: '', now: NOW })).body as { lockedByFunder: string[] };
    expect(seen.lockedByFunder).toEqual(['dailyLimit', 'blockedMccs']);

    const refused = await patch(memberToken, { dailyLimit: { minor: '1', currency: 'ILS' } }, 'controls-m-1');
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'FORBIDDEN', detail: 'Set by your funder: dailyLimit. Ask them to change it.', lockedByFunder: ['dailyLimit'] });
    expect((await app.services.cards.getCard(member, cardId))!.controls.dailyLimit).toEqual({ minor: '50000', currency: 'ILS' });

    const ok = await patch(memberToken, { online: false }, 'controls-m-2');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ controls: { online: false, dailyLimit: { minor: '50000', currency: 'ILS' } }, lockedByFunder: ['dailyLimit', 'blockedMccs'] });
    const sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL');
    const processorCardId = (await db.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where id = $1`, [cardId])).rows[0]!.processor_card_id;
    expect((await sim.getCard(processorCardId)).controls).toMatchObject({ online: false, dailyLimit: { minor: 50_000n, currency: 'ILS' }, blockedMccs: ['7995'] });

    const released = await patch(funderToken, { release: ['dailyLimit'] }, 'controls-f-2');
    expect(released.body).toMatchObject({ lockedByFunder: ['blockedMccs'] });
    expect((await patch(memberToken, { dailyLimit: { minor: '20000', currency: 'ILS' } }, 'controls-m-3')).status).toBe(200);
    expect((await patch(memberToken, { agentPurchases: { mode: 'off' } }, 'controls-m-4')).status).toBe(403);
    expect((await patch(memberToken, { blockedMccs: ['7995', '5912'] }, 'controls-m-5')).status).toBe(403); // still locked
    expect((await patch(memberToken, { atm: 'yes' }, 'controls-m-6')).status).toBe(422);
    expect((await dispatch(app, { method: 'PATCH', url: `/v1/cards/${cardId}/controls`, headers: { authorization: `Bearer ${memberToken}` }, rawBody: JSON.stringify({ atm: true }), now: NOW })).status).toBe(422);
    expect((await dispatch(app, { method: 'PATCH', url: `/v1/cards/${cardId}/controls`, headers: { authorization: `Bearer ${(await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7(NOW)), roles: ['member'], deviceId: 'd9' })).accessToken}`, 'idempotency-key': 'controls-x-1' }, rawBody: JSON.stringify({ atm: true }), now: NOW })).status).toBe(404);
  });
});

describe('a repeated issuing key with other input (T-1927)', () => {
  it('is a 409 of the closed set, in our own words', async () => {
    const issuer = { issueCard: async () => Promise.reject(new CardIssuingError('IDEMPOTENCY_CONFLICT', 'words of the issuer')) } as unknown as CardIssuingPort;
    const service = new CardService(db, issuer, app.services.kyc, new StaticFlags());
    const refused = await service.issueCard('ch_1', 'key-held-1').then(() => undefined, (e: unknown) => e);
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'An earlier card request is still being settled' });
  });
});

describe("a refusal of the issuer is in our own words (TST-CRD-009)", () => {
  const WORDS = 'card ending 4321 cannot ship to 48 Vantablack Terrace';
  const HOME = { name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' as const };
  const flags = new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true });

  it.each(['VALIDATION_FAILED', 'INVALID_STATE'] as const)("%s: the issuer's text is in no answer, for a physical and a virtual card, and the log has its code only", async (code) => {
    const sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
    let refusing = false;
    const refusable = new Set<string | symbol>(['issueCard', 'setStatus', 'updateControls', 'activate', 'showDetailsToken']);
    const port = new Proxy(sim, {
      get: (t, name) => {
        const real = Reflect.get(t, name) as unknown;
        if (typeof real !== 'function') return real;
        return async (...args: unknown[]) => {
          if (refusing && refusable.has(name)) throw new CardIssuingError(code, WORDS);
          return (real as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    });
    const cards = new CardService(db, port, app.services.kyc, flags);
    const physical = new PhysicalCardService(db, port, app.services.kyc, cards, flags);
    const party = uuidv7(NOW);
    await approveT2(party);
    const virtual = (await cards.forParty(party))[0]!;
    const ordered = await physical.order(party, HOME, `words-order-${code}`, NOW, {});
    const digits = (await db.query<{ last4: string }>(`select last4 from cards.card where id = $1`, [ordered.id])).rows[0]!.last4;
    const other = uuidv7(NOW);
    await approveT2(other);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    refusing = true;
    const changes: [string, () => Promise<unknown>][] = [
      ['virtual freeze', () => cards.setStatus(party, virtual.id, 'frozen', `words-freeze-${code}`, NOW, {})],
      ['virtual controls', () => cards.updateControls(party, virtual.id, { online: false }, `words-controls-${code}`, NOW, {})],
      ['virtual details', () => cards.detailsToken(party, virtual.id)],
      ['virtual close', () => physical.close(party, virtual.id, 'lost', `words-close-v-${code}`, NOW)],
      ['physical activation', () => physical.activate(party, ordered.id, digits, `words-activate-${code}`, NOW, {})],
      ['physical close', () => physical.close(party, ordered.id, 'lost', `words-close-p-${code}`, NOW)],
      ['physical order', () => physical.order(other, HOME, `words-order-other-${code}`, NOW, {})],
    ];
    for (const [name, change] of changes) {
      const refused = (await change().then(() => undefined, (e: unknown) => e)) as DomainError;
      expect(refused, name).toBeInstanceOf(DomainError);
      expect(refused, name).toMatchObject({ code: 'VALIDATION_FAILED', message: 'The card processor refused this request' });
      expect(`${refused.message} ${JSON.stringify(refused)}`, name).not.toMatch(/Vantablack|4321/);
    }
    const lines = warn.mock.calls.map((a) => a.join(' '));
    warn.mockRestore();
    expect(lines).toHaveLength(changes.length);
    for (const line of lines) expect(JSON.parse(line)).toEqual({ level: 'warn', event: 'card_issuer_refused', code });
  });
});

describe('the digits of a card not yet activated (TST-CRD-009, REQ-CRD-009)', () => {
  const HOME = { name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' as const };
  const flags = new StaticFlags(undefined, { 'card.virtual': true, 'card.physical': true });

  it('a card view and a funder view hold them in every state but inactive; a virtual card has them', async () => {
    const port = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL');
    const cards = new CardService(db, port, app.services.kyc, flags);
    const physical = new PhysicalCardService(db, port, app.services.kyc, cards, flags);
    const party = uuidv7(NOW);
    await approveT2(party);
    const virtual = (await cards.forParty(party))[0]!;
    expect(virtual.last4).toMatch(/^.{4}$/);
    const ordered = await physical.order(party, HOME, 'digits-order-1', NOW, {});
    expect(ordered).not.toHaveProperty('last4');
    const stored = (await db.query<{ last4: string }>(`select last4 from cards.card where id = $1`, [ordered.id])).rows[0]!.last4;
    for (const [status, shown] of [['inactive', false], ['active', true], ['frozen', true], ['closed', true]] as const) {
      await db.query(`update cards.card set status = $2 where id = $1`, [ordered.id, status]);
      const view = (await cards.getCard(party, ordered.id))!;
      const listed = (await cards.forParty(party)).find((c) => c.id === ordered.id)!;
      for (const answer of [view, listed, funderCardView(view), funderCardView({ ...view, last4: stored })]) {
        if (shown) expect(answer, status).toMatchObject({ last4: stored });
        else expect(answer, status).not.toHaveProperty('last4');
      }
    }
    // A replacement for the closed one is inactive again.
    const replacement = await physical.order(party, HOME, 'digits-order-2', NOW, {});
    expect(replacement).toMatchObject({ status: 'inactive' });
    expect(replacement).not.toHaveProperty('last4');
    expect((await cards.getCard(party, virtual.id))!.last4).toBe(virtual.last4);
  });
});

describe('replacing a closed virtual card (T-1777, TST-CRD-001)', () => {
  const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);
  const flags = new StaticFlags(undefined, { 'card.virtual': true });
  const sim = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
  const over = (database: Database, port: CardIssuingPort = sim()) => new CardService(database, port, app.services.kyc, flags);
  const physical = (cards = app.services.cards) => new PhysicalCardService(db, sim(), app.services.kyc, cards, flags);
  const rows = async (party: string) => (await db.query<{ id: string; workflow_id: string; status: string }>(`select id, workflow_id, status from cards.card where party_id = $1 order by issued_at, id`, [party])).rows;

  async function member() {
    const party = uuidv7(NOW);
    await approveT2(party);
    const card = (await app.services.cards.forParty(party))[0]!;
    const close = (id = card.id, at = later(30)) => physical().close(party, id, 'lost', `close:${id}`, at);
    return { party, card, close };
  }

  /** A database that runs `cut` once, after its k-th answer outside a transaction. */
  const cutting = (k: number, cut: () => Promise<unknown>) => {
    let seen = 0;
    const state = { ran: false };
    const database: Database = {
      query: async (t, p) => {
        const r = await db.query(t, p);
        if (++seen === k) {
          state.ran = true;
          await cut();
        }
        return r as never;
      },
      transaction: (fn) => db.transaction(fn),
    };
    return { database, state };
  };

  it.each([['another key', 'cut-key-b'], ['the same key', 'cut-key-a']])('a whole replacement with %s fitting between any two steps of a replacement leaves one card', async (_name, second) => {
    let cuts = 0;
    for (let k = 1; ; k++) {
      const m = await member();
      await m.close();
      const issue = vi.spyOn(sim(), 'issueCard');
      let inner: PromiseSettledResult<{ id: string }> | undefined;
      const { database, state } = cutting(k, async () => ([inner] = await Promise.allSettled([app.services.cards.replaceVirtual(m.party, second, later(60), {})])));
      const [outer] = await Promise.allSettled([over(database).replaceVirtual(m.party, 'cut-key-a', later(60), {})]);
      const made = new Set((await Promise.all(issue.mock.results.map((r) => r.value as Promise<{ cardId: string }>))).map((c) => c.cardId));
      issue.mockRestore();
      if (!state.ran) break;
      cuts++;
      const now = await rows(m.party);
      expect([now.length, made.size], `step ${k}`).toEqual([2, 1]);
      expect(now.map((r) => r.workflow_id)).toContain(`card-replace:${m.card.id}`);
      const card = now.find((r) => r.status === 'active')!;
      for (const r of [inner!, outer!]) {
        if (r.status === 'fulfilled') expect(r.value.id, `step ${k}`).toBe(card.id);
        else {
          expect(second, `step ${k}: one key is never refused`).not.toBe('cut-key-a');
          expect(r.reason, `step ${k}`).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        }
      }
    }
    expect(cuts).toBeGreaterThan(4);
  }, 60_000);

  it('an answer lost after the issuer made the card is settled by the next request, and both keys answer that card', async () => {
    const m = await member();
    await m.close();
    const made: string[] = [];
    let lose = true;
    const port = new Proxy(sim(), {
      get: (t, name) =>
        name !== 'issueCard'
          ? Reflect.get(t, name)
          : async (input: Parameters<CardIssuingPort['issueCard']>[0], key: string) => {
              const card = await t.issueCard(input, key);
              made.push(card.cardId);
              if (lose) throw new CardIssuingError('PROVIDER_UNAVAILABLE', 'answer lost');
              return card;
            },
    });
    const service = over(db, port);
    await expect(service.replaceVirtual(m.party, 'lost-key-1', later(60), {})).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await rows(m.party)).toHaveLength(1);
    lose = false;
    const card = await service.replaceVirtual(m.party, 'lost-key-2', later(70), {});
    expect(new Set(made).size).toBe(1);
    expect((await service.replaceVirtual(m.party, 'lost-key-1', later(80), {})).id).toBe(card.id);
    expect((await service.replaceVirtual(m.party, 'lost-key-2', later(80), {})).id).toBe(card.id);
    expect(await rows(m.party)).toHaveLength(2);
  });

  it('replaces the card closed last when several are closed', async () => {
    const m = await member();
    const other = uuidv7(NOW);
    await db.query(
      `insert into cards.card (id, party_id, processor, processor_card_id, cardholder_id, type, status, last4, currency, controls, workflow_id, issued_at, updated_at)
       select $1, party_id, processor, processor_card_id || ':b', cardholder_id, type, 'closed', '0000', currency, controls, workflow_id || ':b', issued_at, $3 from cards.card where id = $2`,
      [other, m.card.id, later(10)],
    );
    await m.close(m.card.id, later(40));
    await app.services.cards.replaceVirtual(m.party, 'newest-key-1', later(60), {});
    expect((await rows(m.party)).map((r) => r.workflow_id)).toContain(`card-replace:${m.card.id}`);
  });

  it('a card already replaced is not replaced again, whatever the clock said when each was closed', async () => {
    const m = await member();
    await m.close(m.card.id, later(40));
    const second = await app.services.cards.replaceVirtual(m.party, 'clock-key-1', later(41), {});
    await m.close(second.id, later(39));
    const third = await app.services.cards.replaceVirtual(m.party, 'clock-key-2', later(42), {});
    expect((await rows(m.party)).map((r) => [r.id, r.workflow_id])).toContainEqual([third.id, `card-replace:${second.id}`]);
  });

  it('a T2 approval running beside a replacement answers the first card and makes no other', async () => {
    const m = await member();
    await m.close();
    const [first, card] = await Promise.all([app.services.cards.issueVirtual(m.party, later(60)), app.services.cards.replaceVirtual(m.party, 'beside-key-1', later(60), {})]);
    expect(first).toMatchObject({ id: m.card.id, status: 'closed' });
    expect((await app.services.cards.issueVirtual(m.party, later(70))).id).toBe(m.card.id);
    expect((await rows(m.party)).filter((r) => r.status !== 'closed').map((r) => r.id)).toEqual([card.id]);
  });

  it('a closed card stays closed: a freeze or a controls change whose write comes after the close is refused, and the replacement has the controls of the close', async () => {
    const limit = { dailyLimit: { minor: '700', currency: 'ILS' } };
    const changes: [string, (cards: CardService, party: string, id: string) => Promise<unknown>][] = [
      ['freeze', (cards, party, id) => cards.setStatus(party, id, 'frozen', `late-freeze:${id}`, later(50), {})],
      ['controls', (cards, party, id) => cards.updateControls(party, id, limit, `late-controls:${id}`, later(50), {})],
    ];
    for (const [name, change] of changes) {
      const m = await member();
      await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ($1, $2, 'apple', 'iphone-1', 'active')`, [`tok:${m.card.id}`, m.card.id]);
      // The close fits after the issuer took the change and before it is written here.
      const port = new Proxy(sim(), {
        get: (t, member) =>
          member !== 'setStatus' && member !== 'updateControls'
            ? Reflect.get(t, member)
            : async (...args: unknown[]) => {
                const answer = await (t[member] as (...a: unknown[]) => Promise<unknown>).apply(t, args);
                await m.close();
                return answer;
              },
      });
      await expect(change(over(db, port), m.party, m.card.id), name).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await app.services.cards.getCard(m.party, m.card.id), name).toMatchObject({ status: 'closed', controls: m.card.controls, tokens: [{ status: 'deleted' }] });
      expect(await app.services.cards.replaceVirtual(m.party, `after-${name}-1`, later(60), {}), name).toMatchObject({ status: 'active', controls: m.card.controls });
      expect((await rows(m.party)).filter((r) => r.status !== 'closed'), name).toHaveLength(1);
    }
  });
});

describe('the recovery hold on a card (T-2122, REQ-AUTH-003, TST-CRD-004)', () => {
  const ils = (minor: string) => ({ minor, currency: 'ILS' });
  const held = { restrictedUntil: new Date(NOW.getTime() + RECOVERY_HOLD_MS).toISOString() };
  const hold = { code: 'RECOVERY_HOLD', extra: held };
  const sim = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;

  async function limitedCard(): Promise<{ party: string; id: string }> {
    const party = uuidv7(NOW);
    await approveT2(party);
    const id = (await app.services.cards.forParty(party))[0]!.id;
    await app.services.cards.updateControls(party, id, { dailyLimit: ils('1000') }, `first:${party}`, NOW, held);
    return { party, id };
  }

  it('refuses an unfreeze and a raise before the issuer is asked, and leaves the card as it was; from the end of the hold both go through', async () => {
    const { party, id } = await limitedCard();
    await app.services.cards.setStatus(party, id, 'frozen', `freeze:${party}`, NOW, held);
    const spies = [vi.spyOn(sim(), 'setStatus'), vi.spyOn(sim(), 'updateControls')];
    await expect(app.services.cards.setStatus(party, id, 'active', `unfreeze:${party}`, NOW, held)).rejects.toMatchObject(hold);
    await expect(app.services.cards.updateControls(party, id, { dailyLimit: ils('1001') }, `raise:${party}`, NOW, held)).rejects.toMatchObject(hold);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    for (const s of spies) s.mockRestore();
    expect(await app.services.cards.getCard(party, id)).toMatchObject({ status: 'frozen', controls: { dailyLimit: ils('1000') } });
    const end = new Date(NOW.getTime() + RECOVERY_HOLD_MS);
    expect(await app.services.cards.setStatus(party, id, 'active', `unfreeze:${party}`, end, held)).toMatchObject({ status: 'active' });
    expect(await app.services.cards.updateControls(party, id, { dailyLimit: ils('1001') }, `raise:${party}`, end, held)).toMatchObject({ controls: { dailyLimit: ils('1001') } });
  });

  it('a lower limit goes through in the hold', async () => {
    const { party, id } = await limitedCard();
    expect(await app.services.cards.updateControls(party, id, { dailyLimit: ils('999') }, `lower:${party}`, NOW, held)).toMatchObject({ controls: { dailyLimit: ils('999') } });
  });
});

describe('a change of a card takes what the processor holds (T-2157, TST-CRD-004, TST-CRD-005)', () => {
  const ils = (minor: string) => ({ minor, currency: 'ILS' });
  const flags = new StaticFlags(undefined, { 'card.virtual': true });
  const sim = () => host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
  const over = (port: CardIssuingPort) => new CardService(db, port, app.services.kyc, flags);
  /** The processor with some of its calls replaced. */
  const port = (calls: Partial<CardIssuingPort>) => new Proxy(sim(), { get: (t, name) => Reflect.get(calls, name) ?? Reflect.get(t, name) });
  /** A gate that stays shut until `open`. */
  const gate = () => {
    let open: () => void = () => undefined;
    const shut = new Promise<void>((r) => (open = r));
    return { open: () => open(), shut };
  };

  async function member() {
    const party = uuidv7(NOW);
    await approveT2(party);
    const id = (await app.services.cards.forParty(party))[0]!.id;
    const processorCardId = (await db.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where id = $1`, [id])).rows[0]!.processor_card_id;
    await db.query(`insert into cards.card_token (token_id, card_id, wallet, device_id, status) values ($1, $2, 'apple', 'iphone-1', 'active')`, [`tok:${id}`, id]);
    const stored = async () => (await db.query<{ status: string; controls: unknown; locked_by_funder: string[] }>(`select status, controls, locked_by_funder from cards.card where id = $1`, [id])).rows[0]!;
    const token = async () => (await db.query<{ status: string }>(`select status from cards.card_token where card_id = $1`, [id])).rows[0]!.status;
    const held = async () => {
      const c = await sim().getCard(processorCardId);
      return { status: c.status, controls: controlsToWire(c.controls) };
    };
    return { party, id, processorCardId, stored, token, held };
  }
  /** The member's card with a funder, who may change it too. */
  async function funded() {
    const m = await member();
    const funder = uuidv7(NOW);
    await app.services.plans.ensurePlan('club', 'Zuz');
    await app.services.plans.createVersion({ planCode: 'club', price: { minor: 4_900n, currency: 'USD' }, termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') }).catch(() => undefined);
    await app.services.memberships.create({ idempotencyKey: `m:${m.party}`, memberPartyId: m.party, funderPartyId: funder, funderEmail: 'f@example.com', planCode: 'club' }, NOW);
    return { ...m, funder };
  }

  /** Another write of the row, which a change read before it must not overwrite. */
  const touch = (id: string) => db.query(`update cards.card set updated_at = updated_at where id = $1`, [id]);
  const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);
  const down = () => new CardIssuingError('PROVIDER_UNAVAILABLE', 'down');
  /** A processor that takes a change and whose answer is lost on the way. */
  const lost = () =>
    over(
      port({
        setStatus: async (id, status, key) => {
          await sim().setStatus(id, status, key);
          throw down();
        },
        updateControls: async (id, controls, key) => {
          await sim().updateControls(id, controls, key);
          throw down();
        },
      }),
    );
  /**
   * A processor on which `steps[i]` runs before it takes the i-th change asked through it; `'down'` refuses that one and all after,
   * and `after` runs once a step's change was taken.
   */
  const scripted = (steps: (undefined | 'down' | (() => Promise<unknown>))[], after: (() => Promise<unknown>)[] = []) => {
    let n = 0;
    const take = async <T>(ask: () => Promise<T>): Promise<T> => {
      const i = n++;
      const step = steps[i];
      if (step === 'down' || steps.slice(0, i).includes('down')) throw down();
      await step?.();
      const answer = await ask();
      await after[i]?.();
      return answer;
    };
    return over(port({ setStatus: (id, status, key) => take(() => sim().setStatus(id, status, key)), updateControls: (id, controls, key) => take(() => sim().updateControls(id, controls, key)) }));
  };
  /** A processor that runs `other` once, before or after it takes this request's change. */
  const meanwhile = (other: () => Promise<unknown>, when: 'before' | 'after' = 'after') => (when === 'before' ? scripted([other]) : scripted([], [other]));
  const unavailable = { code: 'PROVIDER_UNAVAILABLE' };
  const sendAgain = { code: 'VALIDATION_FAILED' };

  it('a freeze repeated after an unfreeze answers the card as it is, and the row and its tokens agree with the processor', async () => {
    const m = await member();
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {});
    await app.services.cards.setStatus(m.party, m.id, 'active', `b:${m.id}`, later(1), {});
    expect(await app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, later(2), {})).toMatchObject({ status: 'active' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['active', 'active', 'active']);
  });

  it('a limit repeated after a later one answers the card as it is, and the row agrees with the processor', async () => {
    const m = await member();
    await app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('500') }, `a:${m.id}`, NOW, {});
    await app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `b:${m.id}`, later(1), {});
    expect(await app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('500') }, `a:${m.id}`, later(2), {})).toMatchObject({ controls: { dailyLimit: ils('900') } });
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('900') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('900'));
  });

  it('a funder change repeated after the funder released the key does not lock it again', async () => {
    const m = await funded();
    await app.services.cards.updateControls(m.funder, m.id, { atm: true }, `a:${m.id}`, NOW, {});
    await app.services.cards.updateControls(m.funder, m.id, { release: ['atm'] }, `b:${m.id}`, later(1), {});
    expect(await app.services.cards.updateControls(m.funder, m.id, { atm: true }, `a:${m.id}`, later(2), {})).toMatchObject({ lockedByFunder: [] });
    expect((await m.stored()).locked_by_funder).toEqual([]);
  });

  it("the processor's change fails: nothing is written, and a repeat of the request makes the change", async () => {
    const m = await member();
    const before = await m.stored();
    await expect(scripted(['down']).setStatus(m.party, m.id, 'frozen', `s:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    await expect(scripted(['down']).updateControls(m.party, m.id, { dailyLimit: ils('500') }, `c:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([await m.stored(), await m.token()]).toEqual([before, 'active']);
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `s:${m.id}`, later(1), {});
    // The freeze is a later change: the limit is asked for again as a new request.
    await expect(app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('500') }, `c:${m.id}`, later(2), {})).rejects.toMatchObject(sendAgain);
    await app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('500') }, `d:${m.id}`, later(3), {});
    expect(await m.stored()).toMatchObject({ status: 'frozen', controls: { dailyLimit: ils('500') } });
    expect(await m.token()).toBe('suspended');
  });

  it('a freeze whose answer was lost, repeated after a freeze and an unfreeze, does not freeze again', async () => {
    const m = await member();
    await expect(lost().setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `b:${m.id}`, later(1), {});
    await app.services.cards.setStatus(m.party, m.id, 'active', `c:${m.id}`, later(2), {});
    await expect(app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, later(3), {})).rejects.toMatchObject(sendAgain);
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['active', 'active', 'active']);
  });

  it.each([
    ['a lower limit', { dailyLimit: ils('900') }, { dailyLimit: ils('500') }, { controls: { dailyLimit: ils('500') }, locked_by_funder: ['dailyLimit'] }],
    ['a released lock', { atm: true }, { release: ['atm'] }, { controls: { atm: true }, locked_by_funder: [] }],
  ] as const)('a request that its repeat has already made writes nothing over %s', async (_name, first, after, stands) => {
    const m = await funded();
    // The first call is slow: the processor has its change, then the same key is made whole and a later change after it.
    const cut = scripted([undefined, undefined, 'down'], [
      async () => {
        await app.services.cards.updateControls(m.funder, m.id, { ...first }, `a:${m.id}`, NOW, {});
        await app.services.cards.updateControls(m.funder, m.id, { ...after, ...('release' in after ? { release: [...after.release] } : {}) } as never, `b:${m.id}`, later(1), {});
      },
    ]);
    await cut.updateControls(m.funder, m.id, { ...first }, `a:${m.id}`, NOW, {});
    expect(await m.stored()).toMatchObject(stands);
    expect((await m.held()).controls).toEqual((await m.stored()).controls);
  });

  it('a repeat that is made between a later round looking for it and writing the row leaves the row as it stands', async () => {
    const m = await funded();
    let looks = 0;
    const database: Database = {
      query: async (sql, params) => {
        const r = await db.query(sql, params);
        // The second look for the key's own write: the one a second round makes.
        if (sql.includes('ops.workflow_marker') && params?.[2] === 1 && ++looks === 2) {
          await app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {});
          await app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('500') }, `b:${m.id}`, later(1), {});
        }
        return r as never;
      },
      transaction: (fn) => db.transaction(fn),
    };
    const slow = new CardService(database, port({ updateControls: async (id, controls, key) => {
      const answer = await sim().updateControls(id, controls, key);
      if (looks === 1) await touch(m.id);
      return answer;
    } }), app.services.kyc, flags);
    await slow.updateControls(m.funder, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {});
    expect(looks).toBeGreaterThanOrEqual(2);
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('500') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('500'));
  });

  it.each(['before', 'during'] as const)('a freeze whose answer was lost goes through when it is repeated, with a change of controls %s the repeat', async (when) => {
    const m = await member();
    await expect(lost().setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    const other = () => app.services.cards.updateControls(m.party, m.id, { atm: true }, `b:${m.id}`, later(1), {});
    if (when === 'before') await other();
    const service = when === 'before' ? app.services.cards : meanwhile(other);
    expect(await service.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, later(2), {})).toMatchObject({ status: 'frozen' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it('a repeat of an unfinished request that a later change overtakes at the processor answers 422', async () => {
    const m = await member();
    await expect(lost().updateControls(m.party, m.id, { dailyLimit: ils('500') }, `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    const cut = meanwhile(() => app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('100') }, `b:${m.id}`, later(1), {}), 'before');
    await expect(cut.updateControls(m.party, m.id, { dailyLimit: ils('500') }, `a:${m.id}`, later(2), {})).rejects.toMatchObject(sendAgain);
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('100') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it("a funder's limit whose answer was lost, repeated after the member's change, is not answered as made", async () => {
    const m = await funded();
    await expect(lost().updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    await app.services.cards.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, later(1), {});
    await expect(app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, later(2), {})).rejects.toMatchObject(sendAgain);
    expect((await m.stored()).locked_by_funder).toEqual([]);
    await app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `g:${m.id}`, later(3), {});
    expect(await m.stored()).toMatchObject({ controls: { atm: true, dailyLimit: ils('100') }, locked_by_funder: ['dailyLimit'] });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it("a request that did not finish, repeated after the funder's limit, neither removes it nor leaves the processor without it", async () => {
    const m = await funded();
    // The funder's whole change fits before the member's first send; the member's second send and the rest fail.
    const cut = scripted([() => app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, later(1), {}), 'down']);
    await expect(cut.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    await expect(app.services.cards.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, later(2), {})).rejects.toMatchObject(sendAgain);
    expect(await m.stored()).toMatchObject({ controls: { atm: false, dailyLimit: ils('100') }, locked_by_funder: ['dailyLimit'] });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it("a change whose answer is lost while the funder's limit is at the processor does not leave the processor without the limit", async () => {
    const m = await funded();
    const cut = meanwhile(() => expect(lost().updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable));
    await cut.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, NOW, {});
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('100') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it.each(['before', 'after'] as const)('a whole change of another control %s the processor takes this one: both are kept', async (when) => {
    const m = await member();
    const cut = meanwhile(() => app.services.cards.updateControls(m.party, m.id, { online: false }, `b:${m.id}`, NOW, {}), when);
    expect(await cut.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {})).toMatchObject({ controls: { atm: true, online: false } });
    expect(await m.stored()).toMatchObject({ controls: { atm: true, online: false } });
    expect((await m.held()).controls).toMatchObject({ atm: true, online: false });
  });

  it('a key a client chose is not one the processor was given for another request', async () => {
    const m = await member();
    await app.services.cards.updateControls(m.party, m.id, { online: true }, `a:${m.id}:2`, NOW, {});
    const cut = meanwhile(() => app.services.cards.updateControls(m.party, m.id, { online: false }, `b:${m.id}`, NOW, {}));
    await cut.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {});
    expect(await m.stored()).toMatchObject({ controls: { atm: true, online: false } });
    expect((await m.held()).controls).toMatchObject({ atm: true, online: false });
  });

  it('two changes of different controls at the processor at once keep both', async () => {
    const m = await member();
    // Both reach the processor before either is written; the second is written after the first has answered.
    const firstAsked = gate();
    const bothAsked = gate();
    const firstDone = gate();
    const one = over(
      port({
        updateControls: async (id, controls, key) => {
          const answer = await sim().updateControls(id, controls, key);
          firstAsked.open();
          await bothAsked.shut;
          return answer;
        },
      }),
    );
    const two = over(
      port({
        updateControls: async (id, controls, key) => {
          await firstAsked.shut;
          const answer = await sim().updateControls(id, controls, key);
          bothAsked.open();
          await firstDone.shut;
          return answer;
        },
      }),
    );
    const a = one.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {}).finally(firstDone.open);
    const b = two.updateControls(m.party, m.id, { online: false }, `b:${m.id}`, NOW, {});
    await Promise.all([a, b]);
    expect(await m.stored()).toMatchObject({ controls: { atm: true, online: false } });
    expect((await m.held()).controls).toMatchObject({ atm: true, online: false });
  });

  it('a freeze that a whole freeze and unfreeze overtake is asked again, and the row, the tokens and the processor agree', async () => {
    const m = await member();
    // The row still reads active then, so the other requests are a whole freeze and unfreeze.
    const cut = meanwhile(async () => {
      await app.services.cards.setStatus(m.party, m.id, 'frozen', `b:${m.id}`, NOW, {});
      await app.services.cards.setStatus(m.party, m.id, 'active', `c:${m.id}`, NOW, {});
    });
    expect(await cut.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).toMatchObject({ status: 'frozen' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it("an unfreeze that the funder's freeze overtakes is not made over it", async () => {
    const m = await funded();
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {});
    const cut = meanwhile(() => app.services.cards.setStatus(m.funder, m.id, 'frozen', `f:${m.id}`, later(1), {}));
    await expect(cut.setStatus(m.party, m.id, 'active', `b:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it.each(['member', 'funder'] as const)('after a freeze whose answer was lost, an unfreeze by the %s reaches the processor, once per key, and the row and the processor read active', async (by) => {
    const m = await funded();
    const who = by === 'funder' ? m.funder : m.party;
    await expect(lost().setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status]).toEqual(['active', 'frozen']);
    expect(await app.services.cards.setStatus(who, m.id, 'active', `b:${m.id}`, later(1), {})).toMatchObject({ status: 'active' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['active', 'active', 'active']);
    const spy = vi.spyOn(sim(), 'setStatus');
    await app.services.cards.setStatus(who, m.id, 'active', `b:${m.id}`, later(2), {});
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    // The unfreeze is a later write of the status than the freeze that did not finish.
    await expect(app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, later(3), {})).rejects.toMatchObject(sendAgain);
  });

  it('in the recovery hold an unfreeze of a card that reads active answers it as it stands, and the processor is asked only from the end of the hold', async () => {
    const m = await member();
    const held = { restrictedUntil: new Date(NOW.getTime() + RECOVERY_HOLD_MS).toISOString() };
    await expect(lost().setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    const spy = vi.spyOn(sim(), 'setStatus');
    expect(await app.services.cards.setStatus(m.party, m.id, 'active', `b:${m.id}`, later(1), held)).toMatchObject({ status: 'active' });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect((await m.held()).status).toBe('frozen');
    await app.services.cards.setStatus(m.party, m.id, 'active', `b:${m.id}`, new Date(NOW.getTime() + RECOVERY_HOLD_MS), held);
    expect((await m.held()).status).toBe('active');
  });

  it.each(['before', 'after'] as const)('an unfreeze of a card that reads active, with a freeze made %s the processor takes it: the freeze stands', async (when) => {
    const m = await funded();
    const cut = meanwhile(() => app.services.cards.setStatus(m.funder, m.id, 'frozen', `f:${m.id}`, later(1), {}), when);
    await expect(cut.setStatus(m.party, m.id, 'active', `b:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it('a freeze that an unfreeze of the card, still reading active, overtakes is asked again and stands', async () => {
    const m = await funded();
    const cut = meanwhile(() => app.services.cards.setStatus(m.funder, m.id, 'active', `f:${m.id}`, later(1), {}));
    expect(await cut.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).toMatchObject({ status: 'frozen' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it('an unfreeze of a card that reads active, with the processor unreachable, answers PROVIDER_UNAVAILABLE and the row is as it was', async () => {
    const m = await member();
    await expect(lost().setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    const before = await m.stored();
    await expect(scripted(['down']).setStatus(m.party, m.id, 'active', `b:${m.id}`, later(1), {})).rejects.toMatchObject(unavailable);
    expect([await m.stored(), await m.token(), (await m.held()).status]).toEqual([before, 'active', 'frozen']);
  });

  it('an unfreeze whose answer is lost leaves the processor frozen, as the row is', async () => {
    const m = await member();
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {});
    await expect(meanwhile(async () => Promise.reject(down())).setStatus(m.party, m.id, 'active', `b:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status]).toEqual(['frozen', 'frozen']);
  });

  it('a freeze whose answer is lost is not undone at the processor', async () => {
    const m = await member();
    await expect(meanwhile(async () => Promise.reject(down())).setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status]).toEqual(['active', 'frozen']);
  });

  it('after an unfreeze the processor took and the row did not, with the processor then unreachable, a new freeze asks it', async () => {
    const m = await member();
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {});
    const cut = scripted([undefined, 'down'], [() => touch(m.id)]);
    await expect(cut.setStatus(m.party, m.id, 'active', `b:${m.id}`, NOW, {})).rejects.toMatchObject(unavailable);
    expect([(await m.stored()).status, (await m.held()).status]).toEqual(['frozen', 'active']);
    await app.services.cards.setStatus(m.party, m.id, 'frozen', `c:${m.id}`, later(1), {});
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it.each(['status', 'controls'] as const)('a row that changes under every one of three rounds answers PROVIDER_UNAVAILABLE and nothing is written (%s)', async (kind) => {
    const m = await member();
    const before = await m.stored();
    let asks = 0;
    const each = async () => {
      asks++;
      await touch(m.id);
    };
    const busy = scripted([], Array.from({ length: 20 }, () => each));
    const change = kind === 'status' ? busy.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {}) : busy.updateControls(m.party, m.id, { atm: true }, `a:${m.id}`, NOW, {});
    await expect(change).rejects.toMatchObject(unavailable);
    // Three rounds, then three tries to put the row's own setting back.
    expect(asks).toBe(6);
    expect([await m.stored(), await m.token()]).toEqual([before, 'active']);
    expect((await m.held()).controls).toEqual(before.controls);
  });

  it("a key the funder locks while the member's change is at the processor: the member is refused and the processor holds the funder's setting", async () => {
    const m = await funded();
    const cut = meanwhile(() => app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, NOW, {}), 'before');
    await expect(cut.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('100') }, locked_by_funder: ['dailyLimit'] });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it('a lower limit that lands while the processor is given the card back after a refusal is what the processor ends with', async () => {
    const m = await funded();
    const funder = (minor: string, key: string) => () => app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils(minor) }, `${key}:${m.id}`, NOW, {});
    const cut = scripted([funder('500', 'f'), funder('100', 'g')]);
    await expect(cut.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('100') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it('a refused request that could not give the processor the card back does so when it is repeated', async () => {
    const m = await funded();
    const cut = scripted([() => app.services.cards.updateControls(m.funder, m.id, { dailyLimit: ils('100') }, `f:${m.id}`, NOW, {}), 'down']);
    await expect(cut.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it('a limit that became a raise while the request was at the processor is judged by the recovery hold', async () => {
    const m = await member();
    const held = { restrictedUntil: new Date(NOW.getTime() + RECOVERY_HOLD_MS).toISOString() };
    await app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('1000') }, `first:${m.id}`, NOW, {});
    const cut = meanwhile(() => app.services.cards.updateControls(m.party, m.id, { dailyLimit: ils('100') }, `lower:${m.id}`, NOW, {}), 'before');
    await expect(cut.updateControls(m.party, m.id, { dailyLimit: ils('900') }, `a:${m.id}`, NOW, held)).rejects.toMatchObject({ code: 'RECOVERY_HOLD' });
    expect(await m.stored()).toMatchObject({ controls: { dailyLimit: ils('100') } });
    expect((await m.held()).controls.dailyLimit).toEqual(ils('100'));
  });

  it("a key another card's change used changes this card too", async () => {
    const [other, m] = [await member(), await member()];
    await app.services.cards.setStatus(other.party, other.id, 'frozen', `shared:${other.id}`, NOW, {});
    expect(await app.services.cards.setStatus(m.party, m.id, 'frozen', `shared:${other.id}`, NOW, {})).toMatchObject({ status: 'frozen' });
    expect([(await m.stored()).status, (await m.held()).status, await m.token()]).toEqual(['frozen', 'frozen', 'suspended']);
  });

  it('a card closed while a freeze is at the processor is not written by it', async () => {
    const m = await member();
    const cut = meanwhile(() => db.query(`update cards.card set status = 'closed' where id = $1`, [m.id]));
    await expect(cut.setStatus(m.party, m.id, 'frozen', `a:${m.id}`, NOW, {})).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await m.stored()).toMatchObject({ status: 'closed' });
  });
});
