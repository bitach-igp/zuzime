// TST-WAL-002 the worker hosts `linkPerDiemCards` (T-2319): a `market` job every 5 minutes, over the institutions of each market the worker covers, each
// through its own market's binding; nothing is resolved with `wallet.perDiem` off; a run that arrives while one is going is skipped. The body is the api's.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { linkRef, refOf } from '@zuz/api/ops/external-ref';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OWNER_REF } from '@zuz/api/wallet/member-accounts';
import { uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, type Market } from '@zuz/ports';
import { buildJobs, loadCatalogueConfig } from '../jobs.ts';
import { PER_DIEM_CARD_LINK_CYCLE_MS, PerDiemCardLinkJob } from './per-diem-card-link-job.ts';

const NOW = new Date('2026-12-30T09:00:00Z');
const ZERO = { looked: 0, linked: 0, notListed: 0, notStored: 0, unavailable: 0, errors: 0, errorClasses: [] };

describe('the per-diem-card-link job (T-2319)', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase()), 60_000);
  afterAll(() => db.close());

  /** The job of the composed app of an IL worker that covers `markets`. */
  async function hosted(markets: readonly Market[], perDiem = true) {
    const { registry } = createRegistry('sim');
    const banks = { IL: new MemberAccountSimulator(), US: new MemberAccountSimulator() };
    for (const market of ['IL', 'US'] as const) {
      registry.register('member-account', `bank-${market}`, () => banks[market]);
      registry.bind({ capability: 'member-account', market, provider: `bank-${market}`, mode: 'sim' });
    }
    const app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.perDiem': perDiem }) });
    const jobs = buildJobs({ app, db, registry, market: 'IL', institutionMarkets: markets, clock: () => NOW, runs: { ranOn: async () => false, record: async () => undefined }, catalogue: loadCatalogueConfig() });
    return { banks, registry, job: jobs.find((j) => j.name === 'per-diem-card-link')! };
  }

  it('is a market job every 5 minutes that stores a US card through the US binding, for a worker that covers the US and no other', async () => {
    const [institution, enrolment] = [uuidv7(), uuidv7()];
    const both = await hosted(['IL', 'US']);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'US Example School', 'US')`, [institution]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, uuidv7()]);
    const r = await both.banks.US.openAccount({ subjectId: enrolment, homeRef: 'h:t2319', owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155552319' } }, `open-${enrolment}`);
    if (!('accountRef' in r)) throw new Error('expected an account');
    await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: enrolment, provider: 'bank-US', externalId: r.ownerRef });
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'bank-US', externalId: r.accountRef });

    expect([both.job.scope, both.job.everyMs, PER_DIEM_CARD_LINK_CYCLE_MS]).toEqual(['market', 300_000, 300_000]);
    const off = await hosted(['IL', 'US'], false);
    const resolved = vi.spyOn(off.registry, 'resolve');
    expect(await off.job.run()).toEqual(ZERO);
    expect(resolved).not.toHaveBeenCalled();
    expect(await (await hosted(['IL'])).job.run()).toEqual(ZERO);
    expect(await both.job.run()).toEqual({ ...ZERO, looked: 1, linked: 1 });
    expect(await refOf(db, PERDIEM_CARD_REF, enrolment, 'bank-US')).toBe(r.cardRef);
    expect(await both.job.run()).toEqual(ZERO);
  });

  it('skips a call that arrives while a run is going, and runs again after one that threw', async () => {
    let release!: (on: boolean) => void;
    const isOn = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const job = new PerDiemCardLinkJob({ db, flags: { isOn }, markets: ['US'], bindingFor: () => undefined, clock: () => NOW });
    const first = job.run();
    expect(await job.run()).toEqual({ skipped: 'running' });
    release(true);
    expect(await first).toEqual(ZERO);
    isOn.mockRejectedValueOnce(new Error('no database'));
    await expect(job.run()).rejects.toThrow('no database');
    const again = job.run();
    release(false);
    expect(await again).toEqual(ZERO);
  });
});
