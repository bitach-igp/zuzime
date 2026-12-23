// T-1957 (REQ-PAY-005): which passes through the pay flow have left the phone, kept over the store the app already has.
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createSpentFlows } from './spent-flows.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const OTHER = '33333333-3333-7333-8333-333333333333';
const HOUR = 3_600_000;
const T0 = Date.parse('2026-11-10T09:00:00Z');

function memoryStore() {
  const items = new Map<string, string>();
  const reads: string[] = [];
  const writes: string[] = [];
  return { items, reads, writes, getItem: (k: string) => (reads.push(k), items.get(k) ?? null), setItem: (k: string, v: string) => (writes.push(k), void items.set(k, v)) };
}
function clock() {
  let at = T0;
  return { now: () => new Date(at), tick: (ms: number) => void (at += ms), id: () => uuidv7(new Date(at)) };
}

describe('spent flows', () => {
  it('a new id is free; marked it is unanswered, answered it is answered, released it is free again', () => {
    const c = clock();
    const s = createSpentFlows(memoryStore(), c.now);
    const id = c.id();
    expect(s.check(ME, id)).toBe('free');
    s.mark(ME, id);
    expect(s.check(ME, id)).toBe('unanswered');
    s.answered(ME, id);
    expect(s.check(ME, id)).toBe('answered');
    s.release(ME, id);
    expect(s.check(ME, id)).toBe('free');
  });

  it('a new instance over the same store finds the id; another member does not, and their record is not touched', () => {
    const c = clock();
    const store = memoryStore();
    const id = c.id();
    createSpentFlows(store, c.now).mark(ME, id);
    const again = createSpentFlows(store, c.now);
    store.reads.length = 0;
    store.writes.length = 0;
    expect(again.check(ME, id)).toBe('unanswered');
    expect([...new Set(store.reads)]).toEqual([`zuz.spentFlows.${ME}`]);
    expect(again.check(OTHER, id)).toBe('free');
    again.mark(OTHER, c.id());
    expect(store.writes).toEqual([`zuz.spentFlows.${OTHER}`]);
    expect(again.check(ME, id)).toBe('unanswered');
  });

  it('holds ids, times and flags only', () => {
    const c = clock();
    const store = memoryStore();
    const s = createSpentFlows(store, c.now);
    const id = c.id();
    s.mark(ME, id);
    expect(store.items.get(`zuz.spentFlows.${ME}`)).toBe(JSON.stringify({ line: 0, items: [[id, T0, 0]] }));
    s.answered(ME, id);
    expect(store.items.get(`zuz.spentFlows.${ME}`)).toBe(JSON.stringify({ line: 0, items: [[id, T0, 1]] }));
  });

  it('after 24 hours and a second the id is no longer good, and it leaves the record at the next write', () => {
    const c = clock();
    const store = memoryStore();
    const s = createSpentFlows(store, c.now);
    const id = c.id();
    const unused = c.id();
    s.mark(ME, id);
    c.tick(24 * HOUR);
    expect([s.check(ME, id), s.check(ME, unused)]).toEqual(['unanswered', 'free']);
    c.tick(1000);
    expect([s.check(ME, id), s.check(ME, unused)]).toEqual(['stale', 'stale']);
    s.mark(ME, c.id());
    expect(store.items.get(`zuz.spentFlows.${ME}`)).not.toContain(id);
  });

  it('keeps 20 ids; the oldest dropped for room stays spent, as does an id made before it was marked', () => {
    const c = clock();
    const store = memoryStore();
    const s = createSpentFlows(store, c.now);
    const before = c.id();
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      c.tick(1000);
      ids.push(c.id());
      s.mark(ME, ids[i]!);
    }
    expect((JSON.parse(store.items.get(`zuz.spentFlows.${ME}`)!) as { items: unknown[] }).items).toHaveLength(20);
    expect(s.check(ME, ids[0]!)).toBe('stale');
    expect(s.check(ME, before)).toBe('stale');
    expect(s.check(ME, ids[1]!)).toBe('unanswered');
    c.tick(1000);
    expect(s.check(ME, c.id())).toBe('free');
  });

  it('a missing or malformed id is not good', () => {
    const c = clock();
    const s = createSpentFlows(memoryStore(), c.now);
    for (const id of [undefined, '', 'x', '22222222-2222-4222-8222-222222222222']) expect(s.check(ME, id), String(id)).toBe('stale');
  });

  it('a store that throws on read, or no store, or no member: nothing is good', () => {
    const c = clock();
    const throwing = createSpentFlows({ getItem: () => { throw new Error('locked'); }, setItem: () => undefined }, c.now);
    expect(throwing.check(ME, c.id())).toBe('stale');
    expect(createSpentFlows(undefined, c.now).check(ME, c.id())).toBe('stale');
    expect(createSpentFlows(memoryStore(), c.now).check('', c.id())).toBe('stale');
  });

  it('a damaged record is not good, and is replaced: earlier ids stay spent, a later pass works', () => {
    for (const damaged of ['{', '[]', '{"line":0,"items":[["x"]]}', 'null', '{"line":"0","items":[]}']) {
      const c = clock();
      const store = memoryStore();
      store.items.set(`zuz.spentFlows.${ME}`, damaged);
      const s = createSpentFlows(store, c.now);
      const old = c.id();
      expect(s.check(ME, old), damaged).toBe('stale');
      c.tick(1000);
      expect(s.check(ME, old), damaged).toBe('stale');
      expect(s.check(ME, c.id()), damaged).toBe('free');
    }
  });

  it('a mark over a damaged record keeps the line', () => {
    const c = clock();
    const store = memoryStore();
    store.items.set(`zuz.spentFlows.${ME}`, '{');
    const s = createSpentFlows(store, c.now);
    const old = c.id();
    c.tick(1000);
    s.mark(ME, c.id());
    expect(s.check(ME, old)).toBe('stale');
  });

  it('a write the store refuses, or loses, is kept in memory for the run', () => {
    const c = clock();
    for (const setItem of [() => { throw new Error('full'); }, () => undefined]) {
      const s = createSpentFlows({ getItem: () => null, setItem }, c.now);
      const id = c.id();
      expect(() => s.mark(ME, id)).not.toThrow();
      expect(s.check(ME, id)).toBe('unanswered');
      s.release(ME, id);
      expect(s.check(ME, id)).toBe('free');
    }
  });
});
