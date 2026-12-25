// TST-NOT-001, TST-WAL-002 the waits between the sends of a money notice that got no answer (T-2152, REQ-NOT-001, REQ-WAL-002): 5 minutes, 15, 60, then every 4 hours,
// counted from the newest try marker. The SQL form of the rule, which keeps a waiting row out of a page, answers as `stillWaits` does.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { lastTry, recordTry, retryWaitMs, stillWaits, waitingSql } from './retry-wait.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date('2026-12-07T09:30:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('TST-NOT-001 the wait between tries', () => {
  it.each([[0, 0], [1, 5 * MIN], [2, 15 * MIN], [3, HOUR], [4, 4 * HOUR], [30, 4 * HOUR]])('after %i tries it is %i ms', (tries, wait) => {
    expect(retryWaitMs(tries)).toBe(wait);
  });

  it('a row waits from its newest try until the wait is over', () => {
    expect(stillWaits(0, NOW, NOW)).toBe(false);
    expect(stillWaits(1, NOW, NOW)).toBe(true);
    expect(stillWaits(1, NOW, at(5 * MIN - 1))).toBe(true);
    expect(stillWaits(1, NOW, at(5 * MIN))).toBe(false);
    expect(stillWaits(4, NOW, at(4 * HOUR - 1))).toBe(true);
    expect(stillWaits(4, NOW, at(4 * HOUR))).toBe(false);
  });

  it('a try marker from a clock ahead of ours holds the row while it is less than the wait ahead, and no longer', () => {
    expect(stillWaits(1, at(MIN), NOW)).toBe(true);
    expect(stillWaits(1, at(5 * MIN - 1), NOW)).toBe(true);
    expect(stillWaits(1, at(5 * MIN), NOW)).toBe(false);
    expect(stillWaits(1, at(24 * HOUR), NOW)).toBe(false);
  });
});

describe('TST-WAL-002 the try markers', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(() => db.close());

  it('the insert keeps the first write, and the newest try is the one with the highest number', async () => {
    const id = uuidv7(NOW);
    expect(await lastTry(db, 'load_notice_try', id)).toBeUndefined();
    await recordTry(db, 'load_notice_try', id, 0, 'failed', NOW);
    await recordTry(db, 'load_notice_try', id, 0, 'failed', at(HOUR));
    expect(await lastTry(db, 'load_notice_try', id)).toEqual({ tries: 1, at: NOW });
    await recordTry(db, 'load_notice_try', id, 1, 'failed', at(5 * MIN));
    expect(await lastTry(db, 'load_notice_try', id)).toEqual({ tries: 2, at: at(5 * MIN) });
  });

  it('the SQL form answers as `stillWaits` does, on the newest try of its own kind', async () => {
    const waits = async (id: string, now: Date) => (await db.query<{ w: boolean }>(`select ${waitingSql('$1::uuid', '$2', '$3')} as w`, [id, 'load_notice_try', now])).rows[0]!.w;
    expect(await waits(uuidv7(NOW), NOW)).toBe(false);
    for (const tries of [1, 2, 3, 4, 5]) {
      const id = uuidv7(NOW);
      // The earlier tries are from long ago; only the newest one counts.
      for (let seq = 0; seq < tries; seq += 1) await recordTry(db, 'load_notice_try', id, seq, 'failed', seq === tries - 1 ? NOW : at(-30 * 24 * HOUR));
      await recordTry(db, 'another_try', id, 9, 'failed', at(10 * HOUR));
      const wait = retryWaitMs(tries);
      for (const offset of [-24 * HOUR, -wait, -wait + 1, -1, 0, wait - 1, wait, 24 * HOUR]) {
        expect([tries, offset, await waits(id, at(offset))]).toEqual([tries, offset, stillWaits(tries, NOW, at(offset))]);
      }
    }
  });
});
