// T-0648 mapping tests (REQ-INS-022, REQ-INS-024): integer cents <-> Money without a float, one table for enum casing,
// ids as strings, the account number cut to four digits, a funder's name split, and a stable UUID for our keys.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { achStatus, applicationStatus, collectedStatus, E164, EMAIL, fromCents, last4, macOf, parseRef, ref, rowText, splitName, str, toCents, uuidFromKey, validDate } from './map.ts';

describe('cents <-> Money', () => {
  it('round-trips 0 and 1, and reads 2^53 + 1 exactly from a string', () => {
    for (const cents of [0, 1, 100, 12_345]) expect(toCents(fromCents(cents))).toBe(cents);
    expect(fromCents('9007199254740993')).toEqual(money(9_007_199_254_740_993n, 'USD'));
    expect(fromCents(9_007_199_254_740_993n).minor).toBe(9_007_199_254_740_993n);
  });

  it('refuses what JSON cannot carry exactly, a fraction, and any other currency', () => {
    expect(() => toCents(money(9_007_199_254_740_993n, 'USD'))).toThrow(/too large/);
    expect(toCents(money(BigInt(Number.MAX_SAFE_INTEGER), 'USD'))).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => fromCents(1.5)).toThrow(/whole cents/);
    expect(() => fromCents(Number.MAX_SAFE_INTEGER + 2)).toThrow(/whole cents/);
    expect(() => fromCents('1.50')).toThrow(/whole cents/);
    expect(() => fromCents(100, 'ILS')).toThrow(/USD only/);
    expect(() => toCents(money(100n, 'ILS'))).toThrow(/USD/);
  });
});

describe('ids, names and refs', () => {
  it('every id is a string; an object without one is refused', () => {
    expect([str('a1'), str(42), str('007')]).toEqual(['a1', '42', '007']);
    expect(() => str(undefined)).toThrow(/without an id/);
    expect(() => str('')).toThrow();
  });

  it('keeps four digits of an account number and nothing else', () => {
    expect(last4('0001234567890')).toBe('7890');
    expect(last4(1234567)).toBe('4567');
    expect(() => last4('12')).toThrow();
    expect(() => last4(undefined)).toThrow();
  });

  it('splits a name at its last space', () => {
    expect(splitName('Dana Levi')).toEqual({ firstName: 'Dana', lastName: 'Levi' });
    expect(splitName('  Dana   Ben David  Levi ')).toEqual({ firstName: 'Dana Ben David', lastName: 'Levi' });
    expect(splitName('Madonna')).toEqual({ firstName: 'Madonna', lastName: 'Madonna' });
  });

  it('refs carry the chapter; a malformed ref is NOT_FOUND', () => {
    expect(ref('ch1', 'col2')).toBe('ch1:col2');
    expect(parseRef('ch1:col2', 2)).toEqual(['ch1', 'col2']);
    for (const bad of ['ch1', 'ch1:', 'ch1:a/b', 'ch1:a b', 'a:b:c', 'ch1:..', '..:x', 'ch1:a%2Fb', 'ch1:a?x=1', 'ch1:a#b']) expect(() => parseRef(bad, 2)).toThrow(/Unknown reference/);
  });

  it('our key becomes a stable, valid version-4 UUID (the live API refuses any other version)', () => {
    const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const u = uuidFromKey('us-fund:inst:key-0001');
    expect(u).toMatch(V4);
    expect(uuidFromKey('us-fund:inst:key-0001')).toBe(u);
    expect(uuidFromKey('us-fund:inst:key-0002')).not.toBe(u);
    const many = new Set(Array.from({ length: 200 }, (_, i) => uuidFromKey(`ach:key-${i}`)));
    expect(many.size).toBe(200);
    for (const x of many) expect(x).toMatch(V4);
  });
});

describe('status tables', () => {
  it('application: only Approved opens money; an unknown status reads as pending', () => {
    expect(['Approved', 'Denied', 'Canceled', 'AwaitingDocuments', 'Pending', 'PendingReview', 'FormInProgress', 'Brand New'].map(applicationStatus)).toEqual(['approved', 'rejected', 'rejected', 'needs_info', 'pending', 'pending', 'pending', 'pending']);
  });

  it('ACH: Crowded\'s six statuses; sent is as far as it goes; an unknown status is refused', () => {
    expect(['pending', 'processing', 'sent', 'returned', 'canceled', 'failed', 'Cancelled'].map(achStatus)).toEqual(['pending', 'pending', 'sent', 'returned', 'cancelled', 'rejected', 'cancelled']);
    expect(() => achStatus('settled')).toThrow(/do not know/);
  });

  it('collected payments: only an outcome counts; pending and processing are not yet one', () => {
    expect(['Succeeded', 'Failed', 'Cancelled', 'Returned', 'Refunded', 'Pending', 'Processing', 'Mystery'].map(collectedStatus)).toEqual(['paid', 'declined', 'declined', 'declined', 'refunded', undefined, undefined, undefined]);
  });
});

describe('macOf', () => {
  // Pinned from `createHmac('sha256', key).update(JSON.stringify([scope, ...parts])).digest('hex')` computed outside the code: the
  // keyed hashes the adapters store as idempotency bodies must not drift, or every stored key would answer a conflict.
  const KEY = 'test-only-mac-key-0123456789abcdef';
  it('is the HMAC-SHA256 of the JSON of [scope, ...parts], hex', () => {
    expect(macOf(KEY, 'load', ['cust-1', '2500', '', ''])).toBe('cea6c99d23c6671889c0a60ced7fb53e8f130234b273ea6624637519760e5850');
    expect(macOf(KEY, 'input', ['party-1', 'abc'])).toBe('4db8a4211b9ac91d080d1e83b0263ab83bd95b03c4f529a2b35f20210c7fe2b7');
  });
  it('separates scopes and keys', () => {
    expect(macOf(KEY, 'a', ['x'])).not.toBe(macOf(KEY, 'b', ['x']));
    expect(macOf(KEY, 'a', ['x'])).not.toBe(macOf(`${KEY}!`, 'a', ['x']));
  });
});

// The wire validators: a loosened `{7,14}` or domain class would let a value Crowded refuses reach its API.
describe('Crowded input validators', () => {
  it('E164 is a plus, a non-zero first digit and 8 to 15 digits in all', () => {
    const accept = ['+12345678', '+123456789012345', '+972501234567', '+12125550100'];
    const reject = ['+1234567', '+1234567890123456', '+02345678', '+0', '12345678', '+1234 5678', '+12345678a', '+12345678\n', ' +12345678', '++12345678', '+', ''];
    for (const v of accept) expect(E164.test(v), v).toBe(true);
    for (const v of reject) expect(E164.test(v), JSON.stringify(v)).toBe(false);
  });

  it('EMAIL needs one @, no spaces, and a dotted domain of non-empty labels', () => {
    const accept = ['a@b.co', 'a.b+c@d.e.f', 'first.last@sub.example.org', 'x@y.z'];
    const reject = ['', 'a', 'a@b', 'a@b.', 'a@.b', 'a@b..c', 'a b@c.d', 'a@b c.d', 'a@@b.c', 'a@b@c.d', '@b.c', 'a@b.c d', 'a@b.c\n', ' a@b.c'];
    for (const v of accept) expect(EMAIL.test(v), v).toBe(true);
    for (const v of reject) expect(EMAIL.test(v), JSON.stringify(v)).toBe(false);
  });

  it('validDate is a real calendar day from 1900 up to and including today', () => {
    const now = new Date('2026-11-19T12:00:00Z');
    for (const v of ['1900-01-01', '1999-12-31', '2024-02-29', '2026-11-18', '2026-11-19']) expect(validDate(v, now), v).toBe(true);
    for (const v of ['1899-12-31', '0001-01-01', '2026-11-20', '2027-01-01', '2023-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-1', '20261119', '2026-11-19T00:00:00Z', '', ' 2026-11-19']) expect(validDate(v, now), v).toBe(false);
    // `<= now` compares the instant: midnight UTC of today is in, and the day before the clock's date is too.
    expect(validDate('2026-11-19', new Date('2026-11-19T00:00:00Z'))).toBe(true);
    expect(validDate('2026-11-19', new Date('2026-11-18T23:59:59Z'))).toBe(false);
  });
});

// T-1672: the text of a transaction LIST row. Observed on the sandbox 2026-12-17: our memo is in `summary`, and `title` is the bank's own label.
describe('rowText (T-1672)', () => {
  it('reads the summary first, the title when the summary is missing, empty or not text, and an empty string for neither', () => {
    expect(rowText({ title: 'Book payment', summary: 'ZUZ-memo' })).toBe('ZUZ-memo');
    expect(rowText({ title: 'Wire in' })).toBe('Wire in');
    for (const summary of ['', '   ', null, 7, {}, ['x']]) expect(rowText({ title: 'Wire in', summary })).toBe('Wire in');
    expect(rowText({ summary: 'only a summary' })).toBe('only a summary');
    expect(rowText({})).toBe('');
    expect(rowText({ title: 4, summary: null })).toBe('');
  });
});
