// T-1848 (REQ-NOT-001): a notice turns money into text in one place, `noticeAmount`, in the notice's language. This reads the sources of the API and the
// worker and judges the `data` of every notice: each object literal that has `data` beside a `template` or a `locale`, and each message given to `notify.send(` or
// `noticeGate.send(`. A notice for the gate gives its amount as `Money` beside the data; the gate makes the text (T-1853).
// The data is refused when it holds a `currency` key; an amount key that is not a `noticeAmount(` call in the notice's own `locale`; or, under any other key,
// a value that names minor units, an amount or a currency, or that calls the money format. How the data is read, and what cannot be seen: `copy-scan.ts`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { notices, ROOT, sourceFiles } from './copy-scan.ts';

const refused = (source: string): string[] => notices('x.ts', source).flatMap((n) => n.problems);

/** Each file with an amount in a notice, and the templates it sends one in. */
const SENDERS: Record<string, readonly string[]> = {
  'apps/api/src/notify/member-mails.ts': ['wallet.load.receipt'],
  'apps/api/src/p2p/request-notices.ts': ['p2p.request_received', 'p2p.request_declined'],
  'apps/api/src/p2p/send.ts': ['money.p2p_received'],
  'apps/api/src/payouts/service.ts': ['money.payout_checking', 'money.payout_failed'],
  'apps/api/src/wallet/load-notices.ts': ['wallet.load.failed', 'wallet.load.released', 'wallet.load.returned'],
  'apps/api/src/wallet/per-diem-notices.ts': ['wallet.perdiem.credit', 'wallet.perdiem.debit'],
  'apps/api/src/wallet/per-diem-send-notices.ts': ['money.per_diem_send_cancelled', 'money.per_diem_send_failed', 'money.per_diem_send_returned'],
};

describe('REQ-NOT-001: no notice carries raw money', () => {
  const read = () => sourceFiles(['apps/api/src', 'apps/worker/src']).flatMap((f) => notices(f, readFileSync(join(ROOT, f), 'utf8')));

  it('every notice of the API and the worker is read, and none holds minor units, a currency or an amount made elsewhere', () => {
    const found = read();
    expect(found.flatMap((n) => n.problems.map((p) => `${n.file}:${n.line} ${p}`))).toEqual([]);
    // The staff mailbox, a message built before its call, one spread into it, and data given through a parameter are all seen.
    for (const f of ['admin/staff-auth', 'auth/auth-events', 'wallet/load-notices']) expect(found.some((n) => n.file === `apps/api/src/${f}.ts`)).toBe(true);
    expect(found.find((n) => n.file === 'apps/worker/src/billing/dunning.ts')!.keys).toEqual(expect.arrayContaining(['membershipId', 'reason', 'retryDays', 'termEnd']));
  }, 60_000);

  it('the placeholder table states the data keys of every template with an amount', () => {
    const doc = readFileSync(join(ROOT, 'docs/setup/notify-aws.md'), 'utf8');
    const table = new Map([...doc.matchAll(/^\| `([\w.]+)` \| [^|]+ \| ([^|]+) \|/gm)].map((m) => [m[1]!, [...m[2]!.matchAll(/`(\w+)`/g)].map((k) => k[1]!)]));
    const withAmount = read().filter((n) => n.keys.includes('amount'));
    expect([...new Set(withAmount.map((n) => n.file))].sort()).toEqual(Object.keys(SENDERS));
    expect([...table.keys()].sort()).toEqual(Object.values(SENDERS).flat().sort());
    for (const n of withAmount) for (const template of SENDERS[n.file]!) {
      const always = n.keys.filter((k) => !k.endsWith('?'));
      const keys = table.get(template)!;
      expect(keys, template).toEqual(expect.arrayContaining(always));
      expect([...always, ...n.keys.map((k) => k.replace('?', ''))], template).toEqual(expect.arrayContaining(keys));
    }
    expect(table.get('money.payout_failed')).toContain('reason');
    expect(table.get('money.payout_checking')).not.toContain('reason');
  }, 60_000);

  const IMPORTS = "import { noticeAmount } from '../notify/amount.ts';\n";
  const send = (data: string) => `this.d.notify.send({ channel: 'sms', to, template: 'a.b', locale, data: ${data}, category: 'money' }, key);`;

  it('a planted raw amount and a planted `currency` key fail', () => {
    expect(refused(IMPORTS + send('{ amount: t.amount.minor.toString() }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount: format(m, "he-IL") }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + send('{ amount: noticeAmount(m, locale), currency: m.currency }'))).toEqual(['a currency key']);
    expect(refused(IMPORTS + send('{ total: t.received.minor.toString() }'))).toEqual(['money under the key total']);
    expect(refused(IMPORTS + send('{ amount: noticeAmount(m, locale), id: t.id }'))).toEqual([]);
  });

  it('an amount in another language than the notice fails, and so does a function that only has the name', () => {
    expect(refused(IMPORTS + send("{ amount: noticeAmount(m, 'en') }"))).toEqual(["amount is not in the notice's locale"]);
    expect(refused(send('{ amount: noticeAmount(m, locale) }'))).toEqual(['amount is not a noticeAmount( call']);
    // The staff mailbox: in English, by the same helper.
    const staff = (language: string) => `${IMPORTS}notify.send({ channel: 'email', to: alertTo, template: 'zuz_staff.x', locale: 'en', data: { amount: noticeAmount(m, ${language}) } }, key);`;
    expect(refused(staff("'en'"))).toEqual([]);
    expect(refused(staff("'he'"))).toHaveLength(1);
  });

  it('raw money that reaches the data through a variable, a parameter, a spread, a condition or a helper fails', () => {
    const planted = [
      `const data = { amount: t.amount.minor.toString() };\n${send('data')}`,
      `const total = t.amount.minor.toString();\n${send('{ total }')}`,
      `const { minor: units } = t.sum;\n${send('{ units }')}`,
      `const extra = { currency: 'USD' };\n${send('{ id, ...extra }')}`,
      send("{ id, ...(t.held ? { amount: t.sum } : {}) }"),
      `function dataOf(t) { return { amount: String(t.sum) }; }\n${send('dataOf(t)')}`,
      `const text = (t) => toDecimal(t.sum);\n${send('{ total: text(t) }')}`,
      `function label(t) { return String(t.sum.minor); }\n${send('{ total: label(t) }')}`,
      `class S { label(t) { return String(t.sum.minor); }\n run(t) { ${send('{ total: this.label(t) }')} } }`,
      `const notice = { template: 'a.b', locale, data: { amount } };\nthis.d.notify.send(partyId, { channel: 'sms', to, ...notice }, key);`,
      `class S { run(m) { return this.tell(m, 'a.b', { amount: m.sum }); }\n private tell(m, template: string, data: Record<string, string>) { ${send('{ id: m.id, ...data }')} } }`,
      `class S { run(m) { return this.tell(m, String(m.sum.minor)); }\n private tell(m, text: string) { ${send('{ text }')} } }`,
    ];
    for (const source of planted) expect(refused(IMPORTS + source), source).toHaveLength(1);
  });

  it('the amount a sender gives the notice gate beside the data is read as the key the gate makes of it (T-1853)', () => {
    const gate = (rest: string) => `this.d.noticeGate.send(partyId, { channel: 'sms', template: 'a.b', category: 'money', ${rest} }, key, now);`;
    const read = (source: string) => notices('x.ts', source).map(({ keys, problems, sends }) => ({ keys, problems, sent: sends.map((s) => s.keys) }));
    expect(read(gate('data: { id }, amount: t.amount'))).toEqual([{ keys: ['id', 'amount'], problems: [], sent: [['id', 'amount']] }]);
    expect(read(gate('data: { id }'))).toEqual([{ keys: ['id'], problems: [], sent: [['id']] }]);
    // In the data it is money as anywhere else, and a text made there has no language of the notice's.
    expect(refused(gate('data: { id, amount: t.amount }'))).toEqual(['amount is not a noticeAmount( call']);
    expect(refused(IMPORTS + gate('data: { amount: noticeAmount(m, locale) }'))).toEqual(["amount is not in the notice's locale"]);
    expect(refused(gate('data: { id, total: t.amount.minor.toString() }, amount: t.amount'))).toEqual(['money under the key total']);
    // A message for the port has a language, and nothing makes a text of an amount beside its data.
    expect(read(gate("locale, data: { id }, amount: t.amount")).map((n) => n.keys)).toEqual([['id']]);
    expect(refused('this.d.noticeGate.send(partyId, noticeFor(t), key, now);')).toHaveLength(1);
  });

  it('data the scan cannot read fails', () => {
    const planted = [
      send('dataFor(t)'),
      `export function tell(data: Record<string, string>) { ${send('data')} }\ntell({ id });`,
      `class S { run() { this.tell({ id }); }\n tell(data: Record<string, string>) { ${send('data')} } }`,
      `const data = {};\ndata.total = units;\n${send('data')}`,
      `let data = {};\n${send('data')}`,
      send('{ [key]: units }'),
      'this.d.notify.send(messageFor(t), key);',
    ];
    for (const source of planted) expect(refused(IMPORTS + source), source).toHaveLength(1);
  });
});
