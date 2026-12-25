// T-2177 (TST-INS-022, TST-INS-011, REQ-INS-022, REQ-INS-011) on real Postgres, as `club_app` over separate connections: while the bank is
// asked to link a US account, a KYB decision of the same institution ends at once, and two links at once make one account.
// Runs only when TEST_PG_URL (owner: seeds and reads) and TEST_PG_URL_APP (`club_app`: the services under test) name a migrated Postgres 16.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { InstitutionBankingSimulator, type InstitutionBankingPort, type ProviderRegistry } from '@zuz/ports';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPgDatabase, type PooledPgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { KybGate } from './kyb-gate.ts';
import { InstitutionKyb } from './kyb.ts';
import { InstitutionUsBanking } from './us-banking.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;
const NOW = new Date();
const IP = '198.51.100.4';
const BANK_MS = 5_000;

run('T-2177 linking a US account on real Postgres', { timeout: 60_000 }, () => {
  let admin: PooledPgDatabase;
  const open: PooledPgDatabase[] = [];

  /** A bank that takes its time over an entity and a sub-account, and counts what it is asked for. */
  class Slow extends InstitutionBankingSimulator {
    entitiesAsked = 0;
    subAccountsAsked = 0;
    ms = 0;
    entered: () => void = () => undefined;
    private async wait(): Promise<void> {
      this.entered();
      await new Promise((r) => setTimeout(r, this.ms));
    }
    override async createEntity(input: Parameters<InstitutionBankingPort['createEntity']>[0]) {
      this.entitiesAsked += 1;
      await this.wait();
      return super.createEntity(input);
    }
    override async createSubAccount(input: Parameters<InstitutionBankingPort['createSubAccount']>[0]) {
      this.subAccountsAsked += 1;
      await this.wait();
      return super.createSubAccount(input);
    }
  }
  const sim = new Slow();
  freshSimulatorIds([sim]);
  let platformRef = '';

  /** One "process": its own connections. */
  function processOf() {
    const db = createPgDatabase(appUrl!, { max: 3 });
    open.push(db);
    const audit = new AuditService(db);
    const kyb = new InstitutionKyb(db, new ApprovalService(db), audit);
    const banking = new InstitutionUsBanking({
      db,
      flags: new StaticFlags(undefined, { 'institutions.usBanking': true }),
      audit,
      kyb: new KybGate(kyb),
      registry: { resolve: () => sim, bindingFor: () => undefined } as unknown as ProviderRegistry,
      platformEntityRef: () => platformRef,
    });
    return { banking, kyb };
  }
  async function school(): Promise<string> {
    const id = uuidv7();
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'T-2177 School', 'IL')`, [id]);
    return id;
  }
  /** Resolves when the bank has been asked, answering slowly from now on. */
  const slowBank = (ms: number) => {
    sim.ms = ms;
    return new Promise<void>((r) => (sim.entered = r));
  };
  const rows = async (inst: string) => (await admin.query<{ status: string; holder: string }>('select status, holder from org.institution_us_banking_event where institution_id = $1 order by seq', [inst])).rows;
  const refs = async (inst: string) => (await admin.query('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2', ['institution_us_banking', inst])).rows.length;

  beforeAll(async () => {
    admin = createPgDatabase(url!, { max: 2 });
    platformRef = (await sim.createEntity({ holder: 'platform', institutionId: uuidv7(), legalName: 'holder_platform_subaccounts T-2177 Platform', ein: '98-7654321', idempotencyKey: `platform-${uuidv7()}` })).entityRef;
    sim.decide(platformRef);
  });
  afterAll(async () => {
    await Promise.all(open.map((d) => d.close()));
    await admin.close();
  });

  it('a KYB decision during a bank call of 5 seconds ends at once; the link ends as a new link does, with money closed', async () => {
    const inst = await school();
    const linking = processOf();
    const compliance = processOf();
    const body = { holder: 'institution', usEntity: { legalName: `Friends ${inst}`, ein: '12-3456789' } };
    const asked = slowBank(BANK_MS);
    let ended = false;
    const link = linking.banking.link(inst, uuidv7(), body, 'kyb-during-0001', IP, NOW).finally(() => (ended = true));
    await asked;
    const from = Date.now();
    await compliance.kyb.decide(inst, { status: 'rejected', reasons: ['T-2177'] }, `t2177-${uuidv7()}`, { partyId: uuidv7(), role: 'compliance' }, NOW);
    expect(Date.now() - from).toBeLessThan(BANK_MS / 2);
    expect(ended).toBe(false);
    expect(await link).toMatchObject({ status: 'pending', holder: 'institution' });
    expect(await rows(inst)).toEqual([{ status: 'pending', holder: 'institution' }]);
    expect(await linking.banking.read(inst, NOW)).toMatchObject({ status: 'pending', moneyOpen: false });
  });

  it('a second link while the first is under way is told so without waiting, and the same key then answers the first result: one account', async () => {
    const inst = await school();
    const [one, two] = [processOf(), processOf()];
    sim.subAccountsAsked = 0;
    const asked = slowBank(1_000);
    let ended = false;
    const first = one.banking.link(inst, uuidv7(), { holder: 'platform' }, 'two-links-0001', IP, NOW).finally(() => (ended = true));
    await asked;
    await expect(two.banking.link(inst, uuidv7(), { holder: 'platform' }, 'two-links-0001', IP, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(ended).toBe(false);
    const done = await first;
    expect(await two.banking.link(inst, uuidv7(), { holder: 'platform' }, 'two-links-0001', IP, NOW)).toEqual(done);
    expect([sim.subAccountsAsked, await refs(inst), (await rows(inst)).length]).toEqual([1, 1, 1]);
  });

  it('two links sent at the same moment make one account', async () => {
    const [one, two] = [processOf(), processOf()];
    for (let round = 0; round < 5; round++) {
      const inst = await school();
      sim.entitiesAsked = 0;
      sim.ms = 200;
      const body = { holder: 'institution', usEntity: { legalName: `Friends ${inst}`, ein: '12-3456789' } };
      const both = await Promise.allSettled([one, two].map((p, i) => p.banking.link(inst, uuidv7(), body, `same-moment-000${i}`, IP, NOW)));
      expect(both.map((r) => (r.status === 'fulfilled' ? 'linked' : (r.reason as { code?: string }).code)).sort()).toEqual(['IDEMPOTENCY_CONFLICT', 'linked']);
      expect([sim.entitiesAsked, await refs(inst), (await rows(inst)).length]).toEqual([1, 1, 1]);
    }
  });
});
