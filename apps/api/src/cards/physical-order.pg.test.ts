// T-1927 on real Postgres (REQ-CRD-009): two connections as `club_app` ordering a physical card at once leave one row and one card at the
// issuer. Both orders are held inside the issuer call until each has arrived, so both write after it together. CI's `postgres` job sets both
// URLs and fails on a skip.
import { uuidv7 } from '@zuz/domain';
import { CardIssuingSimulator, type Card } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { parseShipTo, PhysicalCardService } from './physical.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const NOW = new Date('2026-11-01T09:00:00Z');
const SHIP = parseShipTo({ name: 'Noa Example', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' });

/** Holds each issue call until two have arrived. */
class Meeting extends CardIssuingSimulator {
  readonly made = new Set<string>();
  private arrived = 0;
  private release: () => void = () => undefined;
  private both: Promise<void> = Promise.resolve();
  reset(): void {
    this.arrived = 0;
    this.made.clear();
    this.both = new Promise((r) => (this.release = r));
  }
  override async issueCard(input: Parameters<CardIssuingSimulator['issueCard']>[0], key: string): Promise<Card> {
    if (++this.arrived === 2) this.release();
    await this.both;
    const card = await super.issueCard(input, key);
    this.made.add(card.cardId);
    return card;
  }
}

run('one physical card order at a time on real Postgres', () => {
  let owner: PgDatabase;
  let sides: PgDatabase[] = [];
  let app: App;
  const sim = new Meeting();
  const flags = new StaticFlags(undefined, { 'card.physical': true });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    sides = [createPgDatabase(appUrl!, { max: 1 }), createPgDatabase(appUrl!, { max: 1 })];
    for (const side of sides) expect((await side.query<{ u: string }>(`select current_user as u`)).rows[0]!.u).toBe('club_app');
    const host = new SimulatorHost();
    freshSimulatorIds([host, sim]);
    app = createApp({ db: owner, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  }, 90_000);
  afterAll(async () => {
    for (const db of [owner, ...sides]) await db.close();
  });

  const approved = async (): Promise<string> => {
    const member = uuidv7(NOW);
    const kyc = await app.services.kyc.start(member, 'T2', `kyc-${member}`, NOW);
    await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${member}`, sessionId: kyc.sessionId, status: 'approved' }), now: NOW });
    return member;
  };
  const service = (side: PgDatabase) => new PhysicalCardService(side, sim, app.services.kyc, app.services.cards, flags);

  it.each([['two keys', 'pg-order-b'], ['one key', 'pg-order-a']])('two connections ordering at once with %s leave one row', async (_name, second) => {
    const member = await approved();
    sim.reset();
    const order = (side: PgDatabase, key: string) => service(side).order(member, SHIP, key, NOW, {});
    const [a, b] = await Promise.all([order(sides[0]!, 'pg-order-a'), order(sides[1]!, second)]);
    const rows = (await owner.query<{ id: string; workflow_id: string }>(`select id, workflow_id from cards.card where party_id = $1`, [member])).rows;
    expect(rows).toEqual([{ id: a.id, workflow_id: `card-physical:${member}:1` }]);
    expect(b.id).toBe(a.id);
    expect(sim.made.size).toBe(1);
  }, 60_000);

  it('two orders at once after a close leave one card, with the closed card\'s controls and locks (TST-CRD-005, TST-CRD-009)', async () => {
    const member = await approved();
    // One call alone is not held: no meeting is open.
    const first = await service(owner).order(member, SHIP, 'pg-first-order', NOW, {});
    const controls = { dailyLimit: { minor: '20000', currency: 'ILS' }, blockedMccs: ['7995'], atm: true, online: false, agentPurchases: { mode: 'off' } };
    await owner.query(`update cards.card set controls = $2, locked_by_funder = $3 where id = $1`, [first.id, JSON.stringify(controls), ['dailyLimit', 'online']]);
    await service(owner).close(member, first.id, 'lost', 'pg-close-first', NOW);
    sim.reset();
    const order = (side: PgDatabase, key: string) => service(side).order(member, SHIP, key, NOW, {});
    const [a, b] = await Promise.all([order(sides[0]!, 'pg-after-a'), order(sides[1]!, 'pg-after-b')]);
    expect(b.id).toBe(a.id);
    expect(a.id).not.toBe(first.id);
    const rows = (await owner.query<{ id: string; status: string; controls: unknown; locked_by_funder: string[] }>(`select id, status, controls, locked_by_funder from cards.card where party_id = $1 and status <> 'closed'`, [member])).rows;
    expect(rows).toEqual([{ id: a.id, status: 'inactive', controls, locked_by_funder: ['dailyLimit', 'online'] }]);
    expect(sim.made.size).toBe(1);
  }, 60_000);
});
