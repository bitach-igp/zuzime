// T-1777 on real Postgres (TST-CRD-001, TST-CRD-005): two connections as `club_app` replacing one closed virtual card at once leave one new
// row and one new card at the issuer, and the spend of the closed card counts toward the new one's limit. Both requests are held inside
// the issuer call until each has arrived, so both write after it together. CI's `postgres` job sets both URLs and fails on a skip.
// T-2157 (TST-CRD-005): two changes of one card at once, held the same way, leave the row with what the processor answers last.
import { money, uuidv7 } from '@zuz/domain';
import { CardIssuingSimulator, type Card } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { provisionPendingAccounts } from '../ledger/accounts.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { firstSpendLimitHit, replacedCards } from './jit.ts';
import { CardService, controlsToWire, DEFAULT_VIRTUAL_CONTROLS } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-11-01T09:00:00Z');
const template = { type: 'virtual', status: 'active', last4: '4242', currency: 'USD', controls: DEFAULT_VIRTUAL_CONTROLS } as const;

/** Once `meet` is called, holds each issue call until two have arrived, and each controls call likewise. */
class Meeting extends CardIssuingSimulator {
  readonly made = new Set<string>();
  private arrived = 0;
  private release: () => void = () => undefined;
  private both: Promise<void> | undefined;
  meet(): void {
    this.arrived = 0;
    this.made.clear();
    this.both = new Promise((r) => (this.release = r));
  }
  private changes = 0;
  private changesMet: (() => void) | undefined;
  private bothChanges: Promise<void> | undefined;
  meetChanges(): void {
    this.changes = 0;
    this.bothChanges = new Promise((r) => (this.changesMet = r));
  }
  override async updateControls(...args: Parameters<CardIssuingSimulator['updateControls']>): Promise<Card> {
    const card = await super.updateControls(...args);
    if (this.bothChanges) {
      if (++this.changes === 2) this.changesMet!();
      await this.bothChanges;
    }
    return card;
  }
  override async issueCard(input: Parameters<CardIssuingSimulator['issueCard']>[0], key: string): Promise<Card> {
    if (this.both) {
      if (++this.arrived === 2) this.release();
      await this.both;
    }
    const card = await super.issueCard(input, key);
    this.made.add(card.cardId);
    return card;
  }
}

run('replacing a closed virtual card on real Postgres', () => {
  let owner: PgDatabase;
  let sides: PgDatabase[] = [];
  let app: App;
  const sim = new Meeting();
  const flags = new StaticFlags(undefined, { 'card.virtual': true });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    sides = [createPgDatabase(appUrl!, { max: 1 }), createPgDatabase(appUrl!, { max: 1 })];
    for (const side of sides) expect((await side.query<{ u: string }>(`select current_user as u`)).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host, sim]);
    host.registry.register('card-issuing', 'meeting', () => sim);
    host.registry.bind({ capability: 'card-issuing', market: 'IL', provider: 'meeting', mode: 'sim' });
    app = createApp({ db: owner, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  }, 90_000);
  afterAll(async () => {
    for (const db of [owner, ...sides]) await db.close();
  });

  it.each([['two keys', 'pg-replace-b'], ['one key', 'pg-replace-a']])('two connections at once with %s leave one card, which counts the spend of the closed one', async (_name, second) => {
    const member = uuidv7(NOW);
    const s = app.services;
    const kyc = await s.kyc.start(member, 'T2', `kyc-${member}`, NOW);
    await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${member}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    const first = (await s.cards.forParty(member))[0]!;
    const wallet = await s.accounts.memberAccount(member, 'wallet', 'ILS');
    const pending = await s.accounts.memberAccount(member, 'pending', 'ILS');
    await s.ledger.post({ idempotencyKey: `hold:${member}`, kind: 'auth_hold', effectiveAt: NOW, metadata: { cardId: first.id }, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 900n }, { accountId: pending, currency: 'ILS', amountMinor: -900n }] });
    await s.physical.close(member, first.id, 'lost', `close-${member}`, NOW);

    sim.meet();
    const later = new Date(NOW.getTime() + 60_000);
    const replace = (side: PgDatabase, key: string) => new CardService(side, sim, s.kyc, flags).replaceVirtual(member, key, later, {});
    const [a, b] = await Promise.all([replace(sides[0]!, 'pg-replace-a'), replace(sides[1]!, second)]);
    const rows = (await owner.query<{ id: string; workflow_id: string; status: string }>(`select id, workflow_id, status from cards.card where party_id = $1 order by issued_at`, [member])).rows;
    expect(rows).toEqual([
      { id: first.id, workflow_id: `card-issue:${member}`, status: 'closed' },
      { id: a.id, workflow_id: `card-replace:${first.id}`, status: 'active' },
    ]);
    expect(b.id).toBe(a.id);
    expect(sim.made.size).toBe(1);

    const before = await replacedCards(sides[0]!, rows[1]!.workflow_id, later);
    expect(before).toEqual([first.id]);
    const hit = (minor: bigint) => firstSpendLimitHit(sides[0]!, { cardId: a.id, replaced: before, pendingAccount: pending, now: later, amount: money(minor, 'ILS'), dailyLimit: money(1_000n, 'ILS') });
    expect([await hit(100n), await hit(101n)]).toEqual([undefined, 'daily']);
  }, 60_000);

  it('two connections changing one card at once leave both changes, the row equal to what the processor holds', async () => {
    const member = uuidv7(NOW);
    const s = app.services;
    const kyc = await s.kyc.start(member, 'T2', `kyc-${member}`, NOW);
    await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${member}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    const { id } = (await s.cards.forParty(member))[0]!;

    sim.meetChanges();
    const [a, b] = sides.map((side) => new CardService(side, sim, s.kyc, flags));
    await Promise.all([
      a!.updateControls(member, id, { atm: true }, `pg-atm-${member}`, NOW, {}),
      b!.updateControls(member, id, { online: false }, `pg-online-${member}`, NOW, {}),
    ]);
    const row = (await owner.query<{ processor_card_id: string; controls: unknown }>(`select processor_card_id, controls from cards.card where id = $1`, [id])).rows[0]!;
    expect(row.controls).toEqual(controlsToWire((await sim.getCard(row.processor_card_id)).controls));
    expect(row.controls).toMatchObject({ atm: true, online: false });
    // A change of status writes its row and markers under the same role.
    expect(await a!.setStatus(member, id, 'frozen', `pg-freeze-${member}`, NOW, {})).toMatchObject({ status: 'frozen' });
    expect(await b!.setStatus(member, id, 'active', `pg-unfreeze-${member}`, NOW, {})).toMatchObject({ status: 'active' });
    expect((await sim.getCard(row.processor_card_id)).status).toBe('active');
  }, 60_000);

  // T-2021: one card of the issuer and one workflow meet two unique constraints, and either can be the one that sees the other row first.
  it('300 cards, each recorded by two connections at once: every pair answers one row', async () => {
    const services = sides.map((side) => new CardService(side, sim, app.services.kyc, flags));
    const members = await Promise.all(Array.from({ length: 300 }, async () => {
      const member = uuidv7(NOW);
      await provisionPendingAccounts(owner, member);
      return { member, card: { ...template, cardId: `card_race_${member}`, cardholderId: `holder_${member}` } };
    }));
    for (const { member, card } of members) {
      const [a, b] = await Promise.all(services.map((s) => s.recordCard(member, card, `card-issue:${member}`, NOW)));
      expect(b).toEqual(a);
    }
    const stored = await owner.query<{ n: number }>(`select count(*)::int as n from cards.card where party_id = any($1::uuid[])`, [members.map((m) => m.member)]);
    expect(stored.rows[0]!.n).toBe(300);
  }, 60_000);

  it("a card of the issuer that is already another workflow's is refused, and its row is unchanged", async () => {
    const [service] = sides.map((side) => new CardService(side, sim, app.services.kyc, flags));
    const [one, two] = [uuidv7(NOW), uuidv7(NOW)];
    const card = { ...template, cardId: `card_taken_${one}`, cardholderId: `holder_${one}` };
    const row = async () => (await owner.query<Record<string, unknown>>(`select * from cards.card where processor_card_id = $1`, [card.cardId])).rows;
    await service!.recordCard(one, card, `card-issue:${one}`, NOW);
    const before = await row();
    await expect(service!.recordCard(two, card, `card-issue:${two}`, new Date(NOW.getTime() + 60_000))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(before).toMatchObject([{ party_id: one }]);
    expect(await row()).toEqual(before);
  }, 60_000);
});
