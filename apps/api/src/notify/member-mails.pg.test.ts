// TST-NOT-003 (T-2098) on real Postgres 16, two connections as `club_app`: two runs of the member mails at once send one mail of each kind for each row.
// CI's `postgres` job sets both URLs. The rows stand in 2036, so neither this sweep nor another suite's meets rows that are not its own.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import type { NotifyPort } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OPEN_ATTEMPT } from '../wallet/member-accounts.ts';
import { NoticeGate } from './gate.ts';
import { MEMBER_MAIL_FLAG, MemberMails } from './member-mails.ts';

const [ownerUrl, appUrl] = [process.env['TEST_PG_URL'], process.env['TEST_PG_URL_APP']];
const NOW = new Date('2036-11-04T10:00:00Z'); // 12:00 in Israel
const PROVIDER = 'crowded';
const ROWS = 12;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

(ownerUrl && appUrl ? describe : describe.skip)('two runs of the member mails at once on real Postgres (T-2098)', { timeout: 60_000 }, () => {
  let [owner, one, two] = [] as unknown as [PgDatabase, PgDatabase, PgDatabase];
  const parties: string[] = [];
  beforeAll(() => void ([owner, one, two] = [createPgDatabase(ownerUrl!, { max: 2 }), createPgDatabase(appUrl!, { max: 3 }), createPgDatabase(appUrl!, { max: 3 })]));
  afterAll(async () => {
    await owner.query('delete from notify.queued_notice where party_id = any($1::uuid[])', [parties]);
    await Promise.all([owner.close(), one.close(), two.close()]);
  });

  it('send one mail of each kind for each row, and mark each row once', async () => {
    /** The key of each request, whichever run made it: the provider remembers none. */
    const asked: string[] = [];
    const port: NotifyPort = {
      send: async (n, key) => {
        asked.push(key);
        await sleep(5);
        return { messageId: `m-${asked.length}`, channel: n.channel, status: 'sent' };
      },
      getDelivery: () => Promise.reject(new Error('not used')),
    };
    const run = (db: Database) => {
      const identity = { findUser: async (partyId: string) => ({ partyId, phone: '+972501234567', status: 'active' as const, roles: [], createdAt: NOW.toISOString() }), listDevices: async () => [] };
      const noticeGate = new NoticeGate({ db, identity, port, optOuts: { isOptedOut: async () => false }, emails: { emailOf: async () => 'member@example.test' }, clock: () => new Date(0) });
      return new MemberMails({ db, flags: new StaticFlags(undefined, { [MEMBER_MAIL_FLAG]: true }), market: 'US', provider: () => PROVIDER, noticeGate }).sweep(NOW);
    };

    const institution = uuidv7(NOW);
    await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institution]);
    const transfers = new TransferService(one, 'US');
    const keys: string[] = [];
    for (let i = 0; i < ROWS; i += 1) {
      const [party, enrolment] = [uuidv7(NOW), uuidv7(NOW)];
      parties.push(party);
      await owner.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
      await owner.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, 1, 'attempt', $3)`, [PERDIEM_OPEN_ATTEMPT, enrolment, NOW]);
      await linkRef(one, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: `t2098-${randomBytes(8).toString('hex')}` });
      const { id } = await transfers.create({ idempotencyKey: `t2098-${uuidv7()}`, kind: 'load', fromPartyId: party, toPartyId: party, amount: money(2_500n, 'USD') }, NOW);
      await putMarker(one, { kind: 'load_method_family', subjectId: id, value: 'hosted' });
      for (const e of ['submit', 'settle'] as const) await transfers.apply(id, e, NOW);
      keys.push(`member-mail:opened:${enrolment}`, `member-mail:receipt:${id}`);
    }

    const reports = await Promise.all([run(one), run(two)]);
    expect([...asked].sort()).toEqual([...keys].sort());
    expect(reports.reduce((n, r) => n + r.sent + r.queued, 0)).toBe(2 * ROWS);
    expect(reports.map((r) => [r.failed, r.dropped, r.suppressed])).toEqual([[0, 0, 0], [0, 0, 0]]);
    expect(await run(one)).toMatchObject({ opened: 0, receipts: 0 });
    expect(asked).toHaveLength(2 * ROWS);
  });
});
