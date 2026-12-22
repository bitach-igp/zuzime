// T-1900 (REQ-PAY-005): the one thing kept about a per-diem send whose answer is not known, its Idempotency-Key.
import { describe, expect, it, vi } from 'vitest';
import { createOpenSends } from './open-send.ts';
import { secureInstallIdStore, type SecureKeyStore } from './secure-session.ts';
import type { InstallIdStore } from './session.ts';

const MEMBER = '01890000-0000-7000-8000-00000000000a';
const OTHER = '01890000-0000-7000-8000-00000000000b';
const KEY = '01890000-0000-7000-8000-0000000000k1';
const NEWER = '01890000-0000-7000-8000-0000000000k2';

/** A device's store, which records every write. */
function device() {
  const items = new Map<string, string>();
  const writes: [string, string][] = [];
  const store: InstallIdStore = {
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => (writes.push([k, v]), void items.set(k, v)),
  };
  return { items, writes, store };
}
const boom = (): never => {
  throw new Error('store failed');
};
const NONE = { state: 'none' };
const open = (key: string) => ({ state: 'open', key });
const ABSENT = { state: 'absent' };
/** Something is stored that is not a key: the member may clear it. */
const GARBLED = { state: 'unreadable', clearable: true };
/** The store itself cannot say. */
const DOWN = { state: 'unreadable', clearable: false };

describe('TST-PAY-005 the key of an unanswered per-diem send (T-1900)', () => {
  it('is found by a new instance over the same store, until it is settled', () => {
    const d = device();
    expect(createOpenSends(d.store).open(MEMBER)).toEqual(ABSENT);
    expect(createOpenSends(d.store).remember(MEMBER, KEY)).toBe(true);
    expect(createOpenSends(d.store).open(MEMBER)).toEqual(open(KEY));
    createOpenSends(d.store).settle(MEMBER, KEY);
    expect(createOpenSends(d.store).open(MEMBER)).toEqual(NONE);
    expect(createOpenSends(d.store).remember(MEMBER, NEWER)).toBe(true);
  });

  it('writes exactly the key, under a name the secure store allows', () => {
    const d = device();
    createOpenSends(d.store).remember(MEMBER, KEY);
    expect(d.writes).toEqual([[`zuz.openSend.${MEMBER}`, KEY]]);
    expect([...d.items.keys()].every((k) => /^[A-Za-z0-9._-]+$/.test(k))).toBe(true);
  });

  it('is on the device before remember answers', () => {
    const d = device();
    const sends = createOpenSends(d.store);
    const stored = sends.remember(MEMBER, KEY) && d.items.get(`zuz.openSend.${MEMBER}`);
    expect(stored).toBe(KEY);
  });

  it('refuses a different key while one is open and writes nothing; the same key is true', () => {
    const d = device();
    const screenA = createOpenSends(d.store);
    const screenB = createOpenSends(d.store);
    expect(screenA.remember(MEMBER, KEY)).toBe(true);
    expect(screenB.remember(MEMBER, NEWER)).toBe(false);
    expect(screenA.remember(MEMBER, NEWER)).toBe(false);
    expect(d.writes).toHaveLength(1);
    expect(screenB.open(MEMBER)).toEqual(open(KEY));
    expect(screenB.remember(MEMBER, KEY)).toBe(true);
    expect(screenB.open(MEMBER)).toEqual(open(KEY));
  });

  it('settling an older key leaves a newer one', () => {
    const d = device();
    const sends = createOpenSends(d.store);
    sends.remember(MEMBER, KEY);
    sends.settle(MEMBER, KEY);
    sends.remember(MEMBER, NEWER);
    sends.settle(MEMBER, KEY);
    expect(sends.open(MEMBER)).toEqual(open(NEWER));
  });

  it('empties by writing: the store is never asked to delete', () => {
    const d = device();
    const deleteItemAsync = vi.fn(async () => undefined);
    const sends = createOpenSends({ ...d.store, deleteItemAsync } as InstallIdStore);
    sends.remember(MEMBER, KEY);
    sends.settle(MEMBER, KEY);
    expect(d.writes).toHaveLength(2);
    expect(d.items.has(`zuz.openSend.${MEMBER}`)).toBe(true);
    expect(deleteItemAsync).not.toHaveBeenCalled();
  });

  it('keeps two members on one device apart, and two devices apart', () => {
    const d = device();
    const sends = createOpenSends(d.store);
    sends.remember(MEMBER, KEY);
    expect(sends.open(OTHER)).toEqual(ABSENT);
    expect(sends.remember(OTHER, NEWER)).toBe(true);
    sends.settle(OTHER, KEY);
    expect([sends.open(MEMBER), sends.open(OTHER)]).toEqual([open(KEY), open(NEWER)]);
    expect(createOpenSends(device().store).open(MEMBER)).toEqual(ABSENT);
  });

  it('on a phone is written for this device only', () => {
    const options: unknown[] = [];
    const items = new Map<string, string>();
    const secure: SecureKeyStore = {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v, o) => (options.push(o), void items.set(k, v)),
      deleteItemAsync: async (k) => void items.delete(k),
    };
    const sends = createOpenSends(secureInstallIdStore(secure));
    sends.remember(MEMBER, KEY);
    sends.settle(MEMBER, KEY);
    expect(options).toEqual([{ keychainAccessible: 6 }, { keychainAccessible: 6 }]);
  });

  it.each([
    ['throws on write', (s: InstallIdStore): InstallIdStore => ({ ...s, setItem: boom })],
    ['drops the write', (s: InstallIdStore): InstallIdStore => ({ ...s, setItem: () => undefined })],
    ['keeps something else than what was written', (s: InstallIdStore): InstallIdStore => ({ ...s, setItem: (k, v) => s.setItem(k, v.slice(0, -1)) })],
  ])('a store that %s: remember is false', (_name, broken) => {
    expect(createOpenSends(broken(device().store)).remember(MEMBER, KEY)).toBe(false);
  });

  it('a write that cannot be read back is false', () => {
    const d = device();
    let written = false;
    const sends = createOpenSends({ getItem: (k) => (written ? boom() : d.store.getItem(k)), setItem: (k, v) => ((written = true), d.store.setItem(k, v)) });
    expect(sends.remember(MEMBER, KEY)).toBe(false);
  });

  it('a store that throws on read is unreadable, is not written over, and works again once the store does', () => {
    const d = device();
    createOpenSends(d.store).remember(MEMBER, KEY);
    let down = true;
    const sends = createOpenSends({ getItem: (k) => (down ? boom() : d.store.getItem(k)), setItem: d.store.setItem });
    expect(sends.open(MEMBER)).toEqual(DOWN);
    expect(sends.remember(MEMBER, NEWER)).toBe(false);
    expect(() => sends.settle(MEMBER, KEY)).not.toThrow();
    expect(d.writes).toHaveLength(1);
    down = false;
    expect(sends.open(MEMBER)).toEqual(open(KEY));
  });

  it('a settle that cannot be written leaves the key open and does not throw', () => {
    const d = device();
    createOpenSends(d.store).remember(MEMBER, KEY);
    const sends = createOpenSends({ ...d.store, setItem: boom });
    expect(() => sends.settle(MEMBER, KEY)).not.toThrow();
    expect(sends.open(MEMBER)).toEqual(open(KEY));
  });

  it('with no store at all nothing can be remembered', () => {
    const sends = createOpenSends(undefined);
    expect(sends.open(MEMBER)).toEqual(DOWN);
    expect(sends.remember(MEMBER, KEY)).toBe(false);
    expect(() => sends.settle(MEMBER, KEY)).not.toThrow();
  });

  it('tells a record that was emptied from one that is not there: the second may have been lost', () => {
    const d = device();
    const sends = createOpenSends(d.store);
    expect(sends.open(MEMBER)).toEqual(ABSENT);
    sends.remember(MEMBER, KEY);
    sends.settle(MEMBER, KEY);
    expect(sends.open(MEMBER)).toEqual(NONE);
    // Android's secure store deletes a value it cannot decrypt and answers null from then on.
    d.items.delete(`zuz.openSend.${MEMBER}`);
    expect(sends.open(MEMBER)).toEqual(ABSENT);
    expect(sends.remember(MEMBER, NEWER)).toBe(true);
  });

  it.each([null, undefined, ''])('a store that answers %j has no record: absent', (held) => {
    const sends = createOpenSends({ getItem: () => held as unknown as string | null, setItem: () => undefined });
    expect(sends.open(MEMBER)).toEqual(ABSENT);
  });

  it.each([
    'abc',
    'k'.repeat(7),
    'k'.repeat(129),
    'key with a space',
    'key-0001\n',
    'key\u0000-0001',
    'key-0001\u007f',
    'אבגדהוזחט',
    'NONE',
  ])('a stored text %j is unreadable, never nothing open, and is not written over', (text) => {
    const d = device();
    d.items.set(`zuz.openSend.${MEMBER}`, text);
    const sends = createOpenSends(d.store);
    expect(sends.open(MEMBER)).toEqual(GARBLED);
    expect(sends.remember(MEMBER, KEY)).toBe(false);
    sends.settle(MEMBER, text);
    expect(d.writes).toEqual([]);
  });

  it.each(['k'.repeat(8), 'k'.repeat(128), '{"broken":', '!~!~!~!~'])('a stored text in the shape of a key, %j, stays open until it is settled', (text) => {
    const d = device();
    d.items.set(`zuz.openSend.${MEMBER}`, text);
    const sends = createOpenSends(d.store);
    expect(sends.open(MEMBER)).toEqual(open(text));
    expect(sends.remember(MEMBER, KEY)).toBe(false);
  });

  it('clears a stored text that is not a key, when asked', () => {
    const d = device();
    d.items.set(`zuz.openSend.${MEMBER}`, 'abc');
    const sends = createOpenSends(d.store);
    sends.clearUnreadable(MEMBER);
    expect(sends.open(MEMBER)).toEqual(NONE);
    expect(d.writes).toEqual([[`zuz.openSend.${MEMBER}`, 'none']]);
  });

  it('clearing never removes a key, and writes nothing where there is nothing to clear', () => {
    const d = device();
    const sends = createOpenSends(d.store);
    sends.clearUnreadable(MEMBER);
    sends.remember(MEMBER, KEY);
    sends.clearUnreadable(MEMBER);
    expect(sends.open(MEMBER)).toEqual(open(KEY));
    sends.settle(MEMBER, KEY);
    sends.clearUnreadable(MEMBER);
    expect(d.writes).toHaveLength(2);
    const down = createOpenSends({ getItem: boom, setItem: d.store.setItem });
    expect(() => down.clearUnreadable(MEMBER)).not.toThrow();
    expect(() => createOpenSends(undefined).clearUnreadable(MEMBER)).not.toThrow();
    expect(d.writes).toHaveLength(2);
  });

  it.each(['k'.repeat(7), 'k'.repeat(129), '', 'key with space', 'key-0001\n', 'אבגדהוזחט'])('%j cannot be remembered and nothing is written', (key) => {
    const d = device();
    expect(createOpenSends(d.store).remember(MEMBER, key)).toBe(false);
    expect(d.writes).toEqual([]);
  });

  it.each(['', 'a:b', 'a b'])('a party id %j names no record: nothing is read or written', (party) => {
    const d = device();
    const sends = createOpenSends(d.store);
    expect(sends.open(party)).toEqual(DOWN);
    expect(sends.remember(party, KEY)).toBe(false);
    sends.settle(party, KEY);
    expect(d.writes).toEqual([]);
  });

  it('logs nothing, whatever the store does', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    for (const store of [{ getItem: boom, setItem: boom }, { getItem: () => null, setItem: boom }]) {
      const sends = createOpenSends(store);
      sends.open(MEMBER);
      sends.remember(MEMBER, KEY);
      sends.settle(MEMBER, KEY);
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });
});
