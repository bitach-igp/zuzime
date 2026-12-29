// T-1854 (REQ-NOT-001): a notice to a member goes through `NoticeGate`. This reads the sources of the API, the worker and the adapters with the TypeScript
// parser (`copy-scan.ts`) and fails on a message given to the port or to `NotifyService` by a file and template that are not listed here with their reason.
// A message is known by its data beside its template or language, whatever holds the port. It counts as the gate's only when every use of it is a call of
// `noticeGate.send(`, or of a constant that is `noticeGate`, and it names no address and no language. Any other message counts as sent without the gate, so a
// sender the scan cannot follow has to be listed. A message in two parts, its data in one and its template and language in the other, is known only when
// `notify` or `noticeGate` sends it; so each file of the API and the worker that names a type of the port or of `NotifyService` has to be known as well.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ROOT, sends, sendsOf, sourceFiles, type Send } from './copy-scan.ts';

const REASONS = {
  contact: 'an invitation to the contact it names, whose choices are not known: the contact may or may not be a member',
  staff: 'the staff mailbox or the help desk',
  plan: "keeps its own stored plan and sweep, and asks the member's preferences itself",
  once: 'sent at once: a security alert, an emergency message or a sign-in code',
} as const;
type Entry = { file: string; templates: readonly string[]; why: keyof typeof REASONS };

const DIRECT: readonly Entry[] = [
  { file: 'apps/api/src/billing/funder-invites.ts', templates: ['funder.invite'], why: 'contact' },
  { file: 'apps/api/src/billing/funding-link-invites.ts', templates: ['funder.link_invite'], why: 'contact' },
  { file: 'apps/api/src/institutions/funder-link.ts', templates: ['funder.link_signup'], why: 'contact' },
  { file: 'apps/api/src/institutions/invites.ts', templates: ['institution.invite', 'institution.invite_reminder'], why: 'contact' },
  { file: 'apps/api/src/institutions/team.ts', templates: ['institution.staff_invite'], why: 'contact' },
  { file: 'apps/api/src/p2p/recipient-invite.ts', templates: ['p2p.invite'], why: 'contact' },
  { file: 'apps/api/src/admin/staff-auth.ts', templates: ['zuz_staff.sign_in_failures'], why: 'staff' },
  { file: 'apps/api/src/admin/team.ts', templates: ['zuz_staff.suspended'], why: 'staff' },
  { file: 'apps/api/src/institutions/staff-deprovision.ts', templates: ['institution.admin_none'], why: 'staff' },
  { file: 'apps/worker/src/staff/founding-alert.ts', templates: ['zuz_staff.founding_issued'], why: 'staff' },
  { file: 'packages/adapters/src/concierge/concierge.ts', templates: ['concierge.case', 'concierge.emergency', 'concierge.message'], why: 'staff' },
  { file: 'apps/api/src/intents/notices.ts', templates: ['agent.intent'], why: 'plan' },
  { file: 'apps/api/src/wallet/load-notices.ts', templates: ['wallet.load.failed', 'wallet.load.released', 'wallet.load.returned'], why: 'plan' },
  { file: 'apps/api/src/wallet/per-diem-notices.ts', templates: ['wallet.perdiem.credit', 'wallet.perdiem.debit'], why: 'plan' },
  { file: 'apps/api/src/auth/auth-events.ts', templates: ['security.new_device_sign_in', 'security.passkey_added', 'security.passkey_removed', 'security.sign_in_method_added', 'security.sign_in_method_removed'], why: 'once' },
  { file: 'apps/api/src/auth/member-passkeys.ts', templates: ['security.passkey_removed'], why: 'once' },
  { file: 'apps/api/src/auth/recovery.ts', templates: ['security.account_recovered'], why: 'once' },
  { file: 'apps/api/src/cards/per-diem-card.ts', templates: ['card.perdiem.frozen', 'card.perdiem.unfrozen'], why: 'once' },
  { file: 'packages/adapters/src/auth-otp/sms-otp.ts', templates: ['auth.otp'], why: 'once' },
];

/** What holds the port or the service and sends nothing itself: the gate, and what builds the senders. */
const HOLDERS = ['apps/api/src/app.ts', 'apps/api/src/notify/gate.ts', 'apps/api/src/registry.ts', 'apps/worker/src/jobs.ts', 'apps/worker/src/wallet/load-notices.ts'];

const AT_ONCE: readonly (string | undefined)[] = ['security', 'emergency'];
const MEMBER: readonly (string | undefined)[] = ['money', 'service', 'marketing'];

function judge(all: { sent: readonly Send[]; unread: readonly string[] }, listed: readonly Entry[]) {
  const entryOf = (s: Send) => listed.find((e) => e.file === s.file && e.templates.includes(s.template));
  const refused = all.sent.flatMap((s) => {
    const at = `${s.file}:${s.line} ${s.template} (${s.category ?? 'category not read'})`;
    if (s.gate) return MEMBER.includes(s.category) ? [] : [`${at}: a notice through the gate is money, service or marketing`];
    const entry = entryOf(s);
    if (!entry) return [`${at}: send it through noticeGate, or list it with its reason`];
    return entry.why === 'once' && !AT_ONCE.includes(s.category) ? [`${at}: listed as ${REASONS[entry.why]}`] : [];
  });
  const stale = listed.flatMap((e) => e.templates.filter((t) => !all.sent.some((s) => !s.gate && s.file === e.file && s.template === t)).map((t) => `${e.file} ${t}`));
  return { refused: [...new Set([...refused, ...all.unread])], stale };
}

/** The files that name a type of the port or of the service: what can send without the gate. */
function holders(sources: ReadonlyMap<string, string>): string[] {
  const names = (n: ts.Node): boolean => (ts.isIdentifier(n) && /^Notify(Port|Service)$/.test(n.text)) || (ts.forEachChild(n, (c) => names(c) || undefined) ?? false);
  return [...sources].filter(([f, source]) => /Notify(Port|Service)/.test(source) && names(ts.createSourceFile(f, source, ts.ScriptTarget.Latest, true))).map(([f]) => f);
}

describe('REQ-NOT-001: a notice to a member goes through the gate', () => {
  const planted = (source: string, listed: readonly Entry[] = []) => judge(sendsOf('x.ts', source), listed);
  const MONEY = "template: 'a.b', category: 'money', data: { id }";

  it('every notice of the source goes through it or is listed with its reason, and every entry is still needed', () => {
    const all = sends();
    expect(judge(all, DIRECT)).toEqual({ refused: [], stale: [] });
    expect([...new Set(all.sent.filter((s) => s.gate).map((s) => s.template))].sort()).toEqual([
      'account.per_diem_opened', 'billing.paused', 'billing.payment_failed', 'billing.resumed', 'billing.term_complete', 'esim.expiring', 'esim.low_data', 'money.p2p_received',
      'money.payout_checking', 'money.payout_failed', 'money.per_diem_send_cancelled', 'money.per_diem_send_failed', 'money.per_diem_send_returned', 'p2p.invite_claimable', 'p2p.request_declined', 'p2p.request_received',
      'wallet.load.receipt',
    ]);
  }, 60_000);

  it('what can reach the port is a listed sender, the gate, or what builds the senders', () => {
    const read = new Map(sourceFiles(['apps/api/src', 'apps/worker/src']).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));
    const listed = DIRECT.map((e) => e.file).filter((f) => f.startsWith('apps/'));
    expect(holders(read).sort()).toEqual([...listed, ...HOLDERS].sort());
    // The senders with a plan of their own go by the service, which judges each notice by the member's preferences.
    for (const e of DIRECT) if (e.why === 'plan') expect(read.get(e.file), e.file).toMatch(/Pick<NotifyService, 'send'>|new NotifyService\(/);
    expect(holders(new Map([['a.ts', "import type { NotifyPort as P } from '@zuz/ports';"], ['b.ts', '// NotifyPort\nconst x = 1;']]))).toEqual(['a.ts']);
  }, 60_000);

  it('a planted direct money send fails', () => {
    const direct = [
      `this.d.notify.send({ channel: 'sms', to, locale, ${MONEY} }, key);`,
      `const p = this.d.notify;\np.send({ channel: 'sms', to, locale, ${MONEY} }, key);`,
      `const { notify: q } = this.d;\nconst message = { channel: 'sms', to, locale, ${MONEY} };\nq.send(message, key);`,
      `const base = { channel: 'push', locale, ${MONEY} };\nout.send({ to, ...base }, key);`,
      `function build(t) { return { channel: 'sms', to: t.phone, locale, ${MONEY} }; }\nout.send(build(t), key);`,
      `class S { run(m) { return this.tell(m, 'a.b'); }\n private tell(m, template) { return this.out.send({ channel: 'sms', to, locale, template, category: 'money', data: {} }, key); } }`,
      // Under the gate's name, and with an address: it is not the gate's.
      `const noticeGate = this.d.notify;\nnoticeGate.send(partyId, { channel: 'sms', to, locale, ${MONEY} }, key);`,
      // One of its two uses is not the gate's.
      `const n = { channel: 'sms', ${MONEY} };\nnoticeGate.send(partyId, n, key, now);\nout.send(n, key);`,
      // One part of it, spread into two messages, goes both ways.
      `const base = { ${MONEY} };\nnoticeGate.send(partyId, { channel: 'sms', ...base }, key, now);\nout.send({ channel: 'sms', to, locale, ...base }, key);`,
      // What holds it cannot be read.
      `this.d.out.send(partyId, { channel: 'sms', ${MONEY} }, key, now);`,
    ];
    for (const source of direct) expect(planted(source), source).toEqual({ refused: [expect.stringMatching(/^x\.ts:\d a\.b \(money\): send it through noticeGate/)], stale: [] });
    // One the scan cannot read to its end fails too.
    for (const source of ['this.d.notify.send(messageFor(t), key);', `const base = { locale, ${MONEY} };\nout.send({ channel: 'push', to, ...base }, key);`]) expect(planted(source).refused, source).not.toEqual([]);
  });

  it('a notice through the gate passes, under a name of its own too', () => {
    const through = [
      `await this.d.noticeGate.send(partyId, { channel: 'sms', ${MONEY} }, key, now);`,
      `const g = this.d.noticeGate;\ng.send(partyId, { channel: 'sms', ${MONEY} }, key, now);`,
      `const n = { channel: 'sms', ${MONEY} } as const;\nnoticeGate.send(partyId, n, key, now);`,
      `const base = { ${MONEY} };\nnoticeGate.send(partyId, { channel: 'sms', ...base }, key, now);`,
    ];
    for (const source of through) {
      expect(sendsOf('x.ts', source).sent.map((s) => s.gate), source).toEqual([true]);
      expect(planted(source), source).toEqual({ refused: [], stale: [] });
    }
  });

  it('a planted security send through the gate fails', () => {
    const security = (category: string) => `const g = this.d.noticeGate;\ng.send(partyId, { channel: 'push', template: 'a.b', category: ${category}, data: { id } }, key, now);`;
    for (const category of ["'security'", "'emergency'", "urgent ? 'security' : 'service'"]) expect(planted(security(category)).refused, category).toEqual([expect.stringContaining('is money, service or marketing')]);
  });

  it('a money send of a file that is listed as sent at once fails', () => {
    const listed: Entry[] = [{ file: 'x.ts', templates: ['a.b'], why: 'once' }];
    const source = (category: string) => `notify.send({ channel: 'push', to, template: 'a.b', locale, data: {}, category: '${category}' }, key);`;
    expect(planted(source('security'), listed)).toEqual({ refused: [], stale: [] });
    expect(planted(source('money'), listed).refused).toEqual([expect.stringMatching(/^x\.ts:1 a\.b \(money\): listed as sent at once/)]);
  });

  it('a stale allow-list entry fails', () => {
    const listed: Entry[] = [{ file: 'x.ts', templates: ['a.b', 'a.gone'], why: 'contact' }, { file: 'gone.ts', templates: ['a.b'], why: 'staff' }];
    const direct = `notify.send({ channel: 'sms', to, locale, ${MONEY} }, key);`;
    expect(planted(direct, listed)).toEqual({ refused: [], stale: ['x.ts a.gone', 'gone.ts a.b'] });
    // The same template through the gate no longer needs its entry.
    expect(planted(`noticeGate.send(partyId, { channel: 'sms', ${MONEY} }, key, now);`, listed.slice(0, 1)).stale).toEqual(['x.ts a.b', 'x.ts a.gone']);
  });
});
