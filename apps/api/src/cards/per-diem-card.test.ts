// TST-CRD-004 / TST-CRD-005 PerDiemCardService (T-1221, REQ-CRD-004, REQ-CRD-005): a member reads, freezes and unfreezes their own per-diem
// card, with a security notice, behind `wallet.perDiem`. Over the MemberCardSimulator, a NotifySimulator spy and PGlite.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, uuidv7, type Metrics } from '@zuz/domain';
import { MemberCardSimulator, NotifyError, NotifySimulator, type Delivery, type MemberCardPort, type MemberCardStatus, type Notification } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_CARD_REF, PerDiemCardService, perDiemCardReader, portKeyOf } from './per-diem-card.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'crowded';
const PHONE = '+14155550188';
const KEY = 'client-key-0001';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberCardSimulator {
  calls: string[] = [];
  override async freezeCard(ref: string, key: string) {
    this.calls.push('freeze');
    return super.freezeCard(ref, key);
  }
  override async unfreezeCard(ref: string, key: string) {
    this.calls.push('unfreeze');
    return super.unfreezeCard(ref, key);
  }
  override async cardStatus(ref: string) {
    this.calls.push('status');
    return super.cardStatus(ref);
  }
}

class SpyNotify extends NotifySimulator {
  attempts: { n: Notification; key: string }[] = [];
  failWith: Error | undefined;
  override async send(n: Notification, key: string): Promise<Delivery> {
    this.attempts.push({ n, key });
    if (this.failWith) throw this.failWith;
    return super.send(n, key);
  }
}

const identity = new InMemoryIdentityRepository();
const sim = new SpySim();
let institutionId: string;
beforeAll(async () => {
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
});

interface World {
  party: string;
  enrolment: string;
  ref: string | undefined;
}
async function world(o: { status?: string; card?: boolean; cardStatus?: MemberCardStatus; phone?: string | null } = {}): Promise<World> {
  const party = uuidv7(NOW);
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, institutionId, party, o.status ?? 'active']);
  if (o.phone !== null) await identity.createUser({ partyId: party, phone: o.phone ?? PHONE, status: 'active', roles: ['member'], createdAt: NOW.toISOString() });
  let ref: string | undefined;
  if (o.card !== false) {
    ref = sim.addCard('chapA', o.cardStatus ?? 'active');
    await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: enrolment, provider: PROVIDER, externalId: ref });
  }
  return { party, enrolment, ref };
}

function build(o: { flag?: boolean; port?: unknown; db?: Database } = {}) {
  sim.calls = [];
  const notify = new SpyNotify();
  const failures: string[] = [];
  const metrics = { providerError: (p: string) => failures.push(p) } as unknown as Metrics;
  const service = new PerDiemCardService({
    db: o.db ?? db,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true }),
    port: ('port' in o ? o.port : sim) as MemberCardPort | undefined,
    provider: PROVIDER,
    cardOf: perDiemCardReader(db, PROVIDER),
    identity,
    notify,
    audit: new AuditService(db),
    metrics,
  });
  return { service, notify, failures };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const auditOf = (enrolment: string) => db.query<{ actor_role: string; action: string; subject: string; payload: unknown }>(`select actor_role, action, subject, payload from audit.entry where subject = $1 order by seq`, [enrolment]);

describe('PerDiemCardService (T-1221)', () => {
  it('is FEATURE_OFF with the flag off, no port, or a port that fails isMemberCardPort, and calls nothing', async () => {
    const w = await world();
    for (const o of [{ flag: false }, { port: undefined }, { port: { freezeCard: () => 1 } }] as const) {
      const { service, notify } = build(o);
      for (const f of [() => service.card(w.party, w.enrolment), () => service.freeze(w.party, w.enrolment, KEY, NOW), () => service.unfreeze(w.party, w.enrolment, KEY, NOW)]) expect((await code(f())).code).toBe('FEATURE_OFF');
      expect(sim.calls).toEqual([]);
      expect(notify.attempts).toEqual([]);
    }
    expect((await auditOf(w.enrolment)).rows).toHaveLength(0);
  });

  it('answers one NOT_FOUND, with no port call, for another member, an unknown enrolment, removed, declined and no card', async () => {
    const mine = await world();
    const removed = await world({ status: 'removed' });
    const declined = await world({ status: 'declined' });
    const none = await world({ card: false });
    const { service, notify } = build();
    const cases: [string, string][] = [
      [uuidv7(NOW), mine.enrolment],
      [mine.party, uuidv7(NOW)],
      [removed.party, removed.enrolment],
      [declined.party, declined.enrolment],
      [none.party, none.enrolment],
    ];
    const seen = new Set<string>();
    for (const [p, e] of cases) {
      for (const f of [() => service.card(p, e), () => service.freeze(p, e, KEY, NOW), () => service.unfreeze(p, e, KEY, NOW)]) {
        const err = await code(f());
        expect(err.code).toBe('NOT_FOUND');
        seen.add(err.message);
      }
    }
    expect([...seen]).toEqual(['Card not found']);
    expect(sim.calls).toEqual([]);
    expect(notify.attempts).toEqual([]);
  });

  it('reads the status, freezes, and agrees with the port', async () => {
    const w = await world();
    const { service } = build();
    expect(await service.card(w.party, w.enrolment)).toEqual({ status: 'active' });
    expect(await service.freeze(w.party, w.enrolment, KEY, NOW)).toEqual({ status: 'frozen' });
    expect(await sim.cardStatus(w.ref!)).toEqual({ status: 'frozen' });
    expect(await service.card(w.party, w.enrolment)).toEqual({ status: 'frozen' });
  });

  it('freeze again with the same client key makes no second vendor action and no second notice', async () => {
    const w = await world();
    const { service, notify } = build();
    await service.freeze(w.party, w.enrolment, KEY, NOW);
    expect(await service.freeze(w.party, w.enrolment, KEY, NOW)).toEqual({ status: 'frozen' });
    expect(sim.applied(w.ref!)).toBe(1);
    expect(notify.sent).toHaveLength(1);
    expect(notify.attempts[0]!.key).toBe(`${portKeyOf(w.enrolment, KEY)}:notify`);
  });

  it('freeze on a frozen card under a new key answers frozen; unfreeze answers active', async () => {
    const w = await world({ cardStatus: 'frozen' });
    const { service } = build();
    expect(await service.freeze(w.party, w.enrolment, 'client-key-0002', NOW)).toEqual({ status: 'frozen' });
    expect(await service.unfreeze(w.party, w.enrolment, 'client-key-0003', NOW)).toEqual({ status: 'active' });
    expect(await sim.cardStatus(w.ref!)).toEqual({ status: 'active' });
  });

  it('the port key is pdc: plus 64 hex (68 characters)', () => {
    expect(portKeyOf('e', KEY)).toMatch(/^pdc:[0-9a-f]{64}$/);
    expect(portKeyOf('e', KEY)).toHaveLength(68);
  });

  it('the same client key for freeze then unfreeze is 409 IDEMPOTENCY_CONFLICT and the card stays frozen', async () => {
    const w = await world();
    const { service } = build();
    await service.freeze(w.party, w.enrolment, KEY, NOW);
    const e = await code(service.unfreeze(w.party, w.enrolment, KEY, NOW));
    expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await sim.cardStatus(w.ref!)).toEqual({ status: 'frozen' });
  });

  it.each(['closed', 'lost', 'stolen'] as const)('a %s card is 409 on both actions and is never changed', async (status) => {
    const w = await world({ cardStatus: status });
    const { service, notify } = build();
    for (const f of [() => service.freeze(w.party, w.enrolment, KEY, NOW), () => service.unfreeze(w.party, w.enrolment, 'client-key-0002', NOW)]) {
      const e = await code(f());
      expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(e.message).toBe('A closed, lost or stolen card cannot be frozen or unfrozen');
    }
    expect(await sim.cardStatus(w.ref!)).toEqual({ status });
    expect(sim.applied(w.ref!)).toBe(0);
    expect(notify.attempts).toEqual([]);
    expect((await auditOf(w.enrolment)).rows).toHaveLength(0);
  });

  it('a client key of 7 or 129 characters is 422 before the port; 8 and 128 pass', async () => {
    const w = await world();
    const { service } = build();
    for (const k of ['x'.repeat(7), 'x'.repeat(129), '']) expect((await code(service.freeze(w.party, w.enrolment, k, NOW))).code).toBe('VALIDATION_FAILED');
    expect(sim.calls).toEqual([]);
    await service.freeze(w.party, w.enrolment, 'x'.repeat(8), NOW);
    await service.unfreeze(w.party, w.enrolment, 'y'.repeat(128), NOW);
  });

  it('PROVIDER_UNAVAILABLE is 503 and sends no notice or audit row', async () => {
    const w = await world();
    const { service, notify } = build();
    sim.outage(w.ref!);
    expect((await code(service.freeze(w.party, w.enrolment, KEY, NOW))).code).toBe('PROVIDER_UNAVAILABLE');
    expect(notify.attempts).toEqual([]);
    expect((await auditOf(w.enrolment)).rows).toHaveLength(0);
  });

  it('sends ONE security sms to the member phone, and a failed notice still answers frozen (counted)', async () => {
    const w = await world();
    const { service, notify, failures } = build();
    await service.freeze(w.party, w.enrolment, KEY, NOW);
    await service.unfreeze(w.party, w.enrolment, 'client-key-0002', NOW);
    expect(notify.sent.map((s) => ({ ...s, messageId: undefined }))).toEqual([
      { channel: 'sms', to: PHONE, template: 'card.perdiem.frozen', locale: 'en', data: {}, category: 'security', messageId: undefined },
      { channel: 'sms', to: PHONE, template: 'card.perdiem.unfrozen', locale: 'en', data: {}, category: 'security', messageId: undefined },
    ]);
    expect(failures).toEqual([]);

    const w2 = await world();
    notify.failWith = new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    expect(await service.freeze(w2.party, w2.enrolment, KEY, NOW)).toEqual({ status: 'frozen' });
    expect(await sim.cardStatus(w2.ref!)).toEqual({ status: 'frozen' });
    expect(failures).toEqual(['notify']);

    const w3 = await world({ phone: null });
    expect(await service.freeze(w3.party, w3.enrolment, KEY, NOW)).toEqual({ status: 'frozen' });
    expect(failures).toEqual(['notify', 'notify']);
  });

  it('writes one audit row per answered action with only the enrolment id and status', async () => {
    const w = await world();
    const { service } = build();
    await service.freeze(w.party, w.enrolment, KEY, NOW);
    await service.unfreeze(w.party, w.enrolment, 'client-key-0002', NOW);
    await service.card(w.party, w.enrolment);
    const rows = (await auditOf(w.enrolment)).rows;
    expect(rows.map((r) => [r.action, r.actor_role, r.subject, r.payload])).toEqual([
      ['card.perdiem.freeze', 'member', w.enrolment, { enrolmentId: w.enrolment, status: 'frozen' }],
      ['card.perdiem.unfreeze', 'member', w.enrolment, { enrolmentId: w.enrolment, status: 'active' }],
    ]);
  });

  it('no response, error, audit payload or notice holds the card ref, a phone, a name or an email', async () => {
    const w = await world();
    const { service, notify } = build();
    const out: unknown[] = [];
    out.push(await service.card(w.party, w.enrolment), await service.freeze(w.party, w.enrolment, KEY, NOW));
    out.push((await code(service.unfreeze(w.party, w.enrolment, KEY, NOW))).message);
    sim.setStatus(w.ref!, 'lost');
    out.push((await code(service.freeze(w.party, w.enrolment, 'client-key-0002', NOW))).message);
    out.push((await auditOf(w.enrolment)).rows);
    const notices = notify.sent.map(({ to: _to, messageId: _m, ...rest }) => rest);
    out.push(notices);
    const blob = JSON.stringify(out);
    for (const secret of [w.ref!, PHONE, 'Noa', 'Example', '@', w.party]) expect(blob).not.toContain(secret);
    // The phone is only the notice's recipient.
    expect(notify.sent.every((s) => s.to === PHONE)).toBe(true);
  });

  it('TST-CRD-005: the surface is exactly card, detailsToken, freeze and unfreeze (no limit, merchant or category block)', () => {
    const names = Object.getOwnPropertyNames(PerDiemCardService.prototype).filter((n) => n !== 'constructor');
    expect([...names].sort()).toEqual(['card', 'detailsToken', 'freeze', 'unfreeze']);
    expect(names.some((n) => /limit|merchant|categor|block/i.test(n))).toBe(false);
  });
});

describe('T-1846: the card notices are in the member\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string) => new PostgresPreferenceStore(db).set(partyId, { language: 'he' }, NOW);
  const languageRead = (answer: () => Promise<never>): Database => ({
    transaction: (fn) => db.transaction(fn),
    query: <R>(text: string, params?: readonly unknown[]) => (text.includes('legal.consent') ? answer() : db.query<R>(text, params)),
  });

  it('Hebrew for a member who chose it', async () => {
    const w = await world();
    await chose(w.party);
    const { service, notify } = build();
    await service.freeze(w.party, w.enrolment, KEY, NOW);
    await service.unfreeze(w.party, w.enrolment, 'client-key-0002', NOW);
    expect(notify.sent.map((n) => [n.template, n.locale])).toEqual([['card.perdiem.frozen', 'he'], ['card.perdiem.unfrozen', 'he']]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('connection lost'))],
    ['does not answer', () => new Promise<never>(() => undefined)],
  ] as const)('English when the read fails, and the alert still goes out in the same run (the read %s)', async (_name, answer) => {
    const w = await world();
    await chose(w.party);
    const { service, notify, failures } = build({ db: languageRead(answer) });
    expect(await service.freeze(w.party, w.enrolment, KEY, NOW)).toEqual({ status: 'frozen' });
    expect(notify.sent.map((n) => [n.template, n.locale])).toEqual([['card.perdiem.frozen', 'en']]);
    expect(notify.attempts.map((a) => a.key)).toEqual([`${portKeyOf(w.enrolment, KEY)}:notify`]);
    expect(failures).toEqual([]);
  });
});
