// The record of a payment still being made (T-1769, TST-WAL-002): one entry, this device only, one party.
import { describe, expect, it } from 'vitest';
import { createPendingLoadStore, PENDING_LOAD_KEY, type PendingLoad } from './pending-load.ts';
import type { SecureKeyStore } from './secure-session.ts';

const RECORD: PendingLoad = { partyId: 'p1', key: 'key-0001', body: { memberPartyId: 'p1', amount: { minor: '10000', currency: 'USD' }, method: 'hosted', purseCurrency: 'USD', consent: true } };

function fakeSecure() {
  const items = new Map<string, string>();
  const options: unknown[] = [];
  const store: SecureKeyStore = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v, o) => (options.push(o), void items.set(k, v)),
    deleteItemAsync: async (k) => void items.delete(k),
  };
  return { store, items, options };
}
/** A store over `secure` as a new launch of the app would see it. */
const launch = (secure?: SecureKeyStore, errors: string[] = []) => {
  const s = createPendingLoadStore();
  s.bind(secure, (e) => errors.push(e.message));
  return s;
};

describe('TST-WAL-002 the pending load record (T-1769)', () => {
  it('is read back by the next launch, written for this device only, under one key', () => {
    const phone = fakeSecure();
    launch(phone.store).write('p1', RECORD);
    expect([...phone.items.keys()]).toEqual([PENDING_LOAD_KEY]);
    expect(PENDING_LOAD_KEY).toBe('zuz.pendingLoad');
    expect(phone.options).toEqual([{ keychainAccessible: 6 }]);
    expect(launch(phone.store).read('p1')).toEqual(RECORD);
  });

  it('keeps the quote the load was sent with, so that a repeat is the same request (T-2062)', () => {
    const phone = fakeSecure();
    const quoted = { ...RECORD, body: { ...RECORD.body, quoteId: 'quote-1' } };
    launch(phone.store).write('p1', quoted);
    expect(launch(phone.store).read('p1')).toStrictEqual(quoted);
  });

  it('with no native store it stays in memory for the life of the app', () => {
    const web = launch();
    web.write('p1', RECORD);
    expect(web.read('p1')).toEqual(RECORD);
  });

  it('another party reads nothing and the record is gone', () => {
    const phone = fakeSecure();
    launch(phone.store).write('p1', RECORD);
    expect(launch(phone.store).read('p2')).toBeUndefined();
    expect(launch(phone.store).read('p1')).toBeUndefined();
  });

  it.each([
    ['not JSON', '{'],
    ['no key', JSON.stringify({ ...RECORD, key: undefined })],
    ['a numeric amount', JSON.stringify(RECORD).replace('"10000"', '10000')],
    ['an unknown method', JSON.stringify({ ...RECORD, body: { ...RECORD.body, method: 'cash' } })],
    ['a numeric institution', JSON.stringify({ ...RECORD, body: { ...RECORD.body, enrolmentId: 7 } })],
    ['an empty institution', JSON.stringify({ ...RECORD, body: { ...RECORD.body, enrolmentId: '' } })],
    ['a numeric quote', JSON.stringify({ ...RECORD, body: { ...RECORD.body, quoteId: 7 } })],
    ['an empty quote', JSON.stringify({ ...RECORD, body: { ...RECORD.body, quoteId: '' } })],
    ['no body', JSON.stringify({ partyId: 'p1', key: 'key-0001' })],
  ])('%s reads nothing and is deleted', (_name, raw) => {
    const phone = fakeSecure();
    phone.items.set(PENDING_LOAD_KEY, raw);
    expect(launch(phone.store).read('p1')).toBeUndefined();
    expect(phone.items.get(PENDING_LOAD_KEY)).not.toBe(raw);
  });

  it('keeps the institution a payment goes to across a launch, and no such field for a payment that names none (T-1781)', () => {
    const phone = fakeSecure();
    const named: PendingLoad = { ...RECORD, body: { ...RECORD.body, enrolmentId: 'enrolment-1' } };
    launch(phone.store).write('p1', named);
    expect(launch(phone.store).read('p1')).toEqual(named);
    launch(phone.store).write('p1', RECORD);
    expect('enrolmentId' in launch(phone.store).read('p1')!.body).toBe(false);
  });

  it('holds no page address', () => {
    const phone = fakeSecure();
    const extra = { ...RECORD, url: 'https://pay.example/l1', body: { ...RECORD.body, url: 'https://pay.example/l1' } } as PendingLoad;
    launch(phone.store).write('p1', extra);
    expect(phone.items.get(PENDING_LOAD_KEY)).not.toContain('pay.example');
  });

  it('a store that throws reads as empty, keeps the record in memory and reports fixed words only', () => {
    const phone = fakeSecure();
    const broken: SecureKeyStore = { ...phone.store, getItem: () => { throw new Error('key-0001 10000'); }, setItem: () => { throw new Error('key-0001 10000'); } };
    const errors: string[] = [];
    const s = launch(broken, errors);
    expect(s.read('p1')).toBeUndefined();
    s.write('p1', RECORD);
    expect(s.read('p1')).toEqual(RECORD);
    s.clear();
    expect(s.read('p1')).toBeUndefined();
    expect(new Set(errors)).toEqual(new Set(['Secure store read failed', 'Secure store write failed']));
  });

  it('keeps whether the server has answered with a load across a launch', () => {
    const phone = fakeSecure();
    launch(phone.store).write('p1', { ...RECORD, answered: true });
    expect(launch(phone.store).read('p1')).toEqual({ ...RECORD, answered: true });
  });

  it('counts a clear as a sign-out, and not a done or a deleted record', () => {
    const s = launch();
    s.write('p1', RECORD);
    s.done('key-0001');
    s.write('p1', RECORD);
    s.read('p2');
    expect(s.signOuts()).toBe(0);
    s.clear();
    expect(s.signOuts()).toBe(1);
  });

  it('peek answers the record without deleting anything', () => {
    const s = launch();
    s.write('p1', RECORD);
    expect(s.peek()).toEqual(RECORD);
    expect(s.read('p1')).toEqual(RECORD);
  });

  it('clear removes it for the next launch; done() removes only the record of that key', () => {
    const phone = fakeSecure();
    const s = launch(phone.store);
    s.write('p1', RECORD);
    s.done('key-0002');
    expect(launch(phone.store).read('p1')).toEqual(RECORD);
    s.done('key-0001');
    expect(launch(phone.store).read('p1')).toBeUndefined();
    s.write('p1', RECORD);
    s.clear();
    expect(launch(phone.store).read('p1')).toBeUndefined();
  });

  it('reads an old record that carries extra fields, and writes it without them (T-2207)', () => {
    const phone = fakeSecure();
    phone.items.set(PENDING_LOAD_KEY, JSON.stringify({ ...RECORD, posts: 2, posting: 'key-0001', body: { ...RECORD.body, posts: 2 } }));
    const s = launch(phone.store);
    const read = s.read('p1');
    expect(read).toStrictEqual(RECORD);
    s.write('p1', read!);
    expect(JSON.parse(phone.items.get(PENDING_LOAD_KEY)!)).toStrictEqual(RECORD);
  });

  it('offers only what is read: no count of the requests made (T-2207)', () => {
    expect(Object.keys(createPendingLoadStore()).sort()).toEqual(['bind', 'clear', 'done', 'peek', 'read', 'signOuts', 'write']);
  });
});
