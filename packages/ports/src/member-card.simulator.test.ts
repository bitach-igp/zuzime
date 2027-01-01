import { describe, expect, it } from 'vitest';
import { ERROR_CODES, money } from '@zuz/domain';
import { CardIssuingSimulator } from './card-issuing.simulator.ts';
import { fixedClock, type AdvanceableClock } from './base.ts';
import { FundingAccountSimulator } from './funding-account.simulator.ts';
import { isFundingAccountPort } from './funding-account.ts';
import { isMemberSubAccountPort } from './member-sub-account.ts';
import { isMirrorPort } from './mirror.ts';
import { MemberAccountSimulator } from './member-account.simulator.ts';
import { isMemberAccountPort } from './member-account.ts';
import { cardTransition, isMemberCardDetailsPort, isMemberCardPort, MemberCardError, MEMBER_CARD_DOMAIN_CODE, type MemberCardErrorCode } from './member-card.ts';
import { memberCardContract, memberCardDetailsContract } from './member-card.contract.ts';
import { MemberCardSimulator } from './member-card.simulator.ts';

const sim = (p: unknown) => p as MemberCardSimulator;

memberCardContract('simulator', () => new MemberCardSimulator(), {
  controls: {
    addCard: (p, status) => sim(p).addCard('chapter-one', status),
    setStatus: (p, ref, status) => sim(p).setStatus(ref, status),
    outage: (p, ref) => sim(p).outage(ref),
    loseAnswer: (p, ref) => sim(p).loseAnswer(ref),
    applied: (p, ref) => sim(p).applied(ref),
  },
  authorizations: {
    authorize: (p, card, minor, o) => sim(p).authorize(card, money(minor, 'USD'), o),
    increase: (p, ref, by) => sim(p).increase(ref, money(by, 'USD')),
    cancel: (p, ref) => sim(p).cancel(ref),
    complete: (p, ref) => sim(p).complete(ref),
  },
});

memberCardDetailsContract('simulator', () => new MemberCardSimulator(), {
  addCard: (p, status) => sim(p).addCard('chapter-one', status),
  setStatus: (p, ref, status) => sim(p).setStatus(ref, status),
  applied: (p, ref) => sim(p).applied(ref),
  ownerOf: (p, ref) => sim(p).ownerOf(ref),
});

describe('MemberCardSimulator details token (T-2280, TST-CRD-002)', () => {
  it('a new token ends the one before it, a token expires on the clock, and an outage gives none', async () => {
    const clock = fixedClock('2026-12-30T09:00:00Z') as AdvanceableClock;
    const s = new MemberCardSimulator({ clock });
    const ask = (ref: string) => s.detailsToken(ref, s.ownerOf(ref));
    const card = s.addCard('ch-1');
    const other = await ask(s.addCard('ch-1'));
    const first = await ask(card);
    expect(s.detailsTokenLive(first.token)).toBe(true);
    const second = await ask(card);
    expect([first, second, other].map((t) => s.detailsTokenLive(t.token))).toEqual([false, true, true]);
    clock.advance(Date.parse(second.expiresAt) - clock.now().getTime());
    expect(s.detailsTokenLive(second.token)).toBe(false);
    s.outage(card);
    await expect(ask(card)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(s.detailsTokenLive((await ask(card)).token)).toBe(true);
  });

  it('is found by its own guard, and a card port without the method is not', () => {
    expect(isMemberCardDetailsPort(new MemberCardSimulator())).toBe(true);
    for (const p of [{ freezeCard: () => undefined }, new CardIssuingSimulator(), null, undefined]) expect(isMemberCardDetailsPort(p)).toBe(false);
  });
});

describe('MemberCardSimulator authorization hooks (T-1445, TST-CRD-005)', () => {
  const read = async (s: MemberCardSimulator, cardRef: string) => {
    const out = [];
    for await (const a of s.authorizations({ cardRef, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' })) out.push(a);
    return out;
  };

  it('stamps the clock by default, keeps ties in the order made and refuses misuse of the hooks', async () => {
    const s = new MemberCardSimulator();
    const card = s.addCard('ch-1');
    const a = s.authorize(card, money(5n, 'USD'));
    const b = s.authorize(card, money(6n, 'USD'));
    expect((await read(s, card)).map((x) => [x.authorizationRef, x.createdAt])).toEqual([[a, '2026-11-01T09:00:00.000Z'], [b, '2026-11-01T09:00:00.000Z']]);
    expect(() => s.authorize('k:ch-1:nope', money(1n, 'USD'))).toThrow(MemberCardError);
    expect(() => s.authorize(card, money(-1n, 'USD'))).toThrow(MemberCardError);
    expect(() => s.authorize(card, money(1n, 'ILS'))).toThrow(MemberCardError);
    expect(() => s.authorize(card, money(1n, 'USD'), { mcc: '54' })).toThrow(MemberCardError);
    expect(() => s.increase(a, money(0n, 'USD'))).toThrow(MemberCardError);
    s.cancel(a);
    for (const f of [() => s.increase(a, money(1n, 'USD')), () => s.complete(a), () => s.cancel(a), () => s.cancel('a:nope')]) expect(f).toThrow(MemberCardError);
  });

  it('B3: takes the window from each read, so an authorization made later with `at` is seen by a later read and one outside is not listed', async () => {
    const s = new MemberCardSimulator();
    const card = s.addCard('ch-1');
    const window = { cardRef: card, from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
    const list = async () => {
      const out = [];
      for await (const a of s.authorizations(window)) out.push(a.authorizationRef);
      return out;
    };
    expect(await list()).toEqual([]);
    const lower = s.authorize(card, money(4n, 'USD'), { at: window.from });
    const inside = s.authorize(card, money(5n, 'USD'), { at: '2026-12-01T12:00:00.000Z' });
    s.authorize(card, money(6n, 'USD'), { at: '2026-11-30T23:59:59.999Z' });
    s.authorize(card, money(7n, 'USD'), { at: '2026-12-02T00:00:00.000Z' });
    expect(await list()).toEqual([lower, inside]);
  });
});

describe('MemberCardSimulator refs, guard, mapping and controls (T-1165, TST-CRD-003)', () => {
  it('makes self-describing refs k:<chapter>:<card>, unique across chapters', () => {
    const s = new MemberCardSimulator();
    const a = s.addCard('ch-1');
    const b = s.addCard('ch-2');
    expect(a).toMatch(/^k:ch-1:[\w-]+$/);
    expect(b).toMatch(/^k:ch-2:[\w-]+$/);
    expect(a.split(':')[2]).not.toBe(b.split(':')[2]);
  });

  it('refuses a misuse of the controls: a bad chapter, an unknown or malformed card', () => {
    const s = new MemberCardSimulator();
    expect(() => s.addCard('')).toThrow(MemberCardError);
    expect(() => s.addCard('a:b')).toThrow(MemberCardError);
    for (const ref of ['k:ch-1:nope', 'x', 'h:ch-1']) {
      expect(() => s.setStatus(ref, 'frozen')).toThrow(MemberCardError);
      expect(() => s.outage(ref)).toThrow(MemberCardError);
      expect(() => s.loseAnswer(ref)).toThrow(MemberCardError);
      expect(() => s.applied(ref)).toThrow(MemberCardError);
    }
  });

  it('fires an outage or a lost answer once, and only for an action that would change the card', async () => {
    const s = new MemberCardSimulator();
    const card = s.addCard('ch-1', 'frozen');
    s.outage(card);
    // a no-op never reaches the vendor, so the fixture stays armed
    expect(await s.freezeCard(card, 'noop-key-0001')).toEqual({ status: 'frozen' });
    await expect(s.unfreezeCard(card, 'noop-key-0002')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await s.unfreezeCard(card, 'noop-key-0002')).toEqual({ status: 'active' });
    expect(s.applied(card)).toBe(1);
  });

  it('is found by the method-exists guard; no other port and no retired guard matches it', () => {
    const s = new MemberCardSimulator();
    expect(isMemberCardPort(s)).toBe(true);
    for (const other of [new MemberAccountSimulator(), new FundingAccountSimulator(), new CardIssuingSimulator()]) expect(isMemberCardPort(other)).toBe(false);
    expect(isMemberCardPort({ freezeCard: () => undefined, unfreezeCard: () => undefined })).toBe(false);
    expect(isMemberCardPort(null)).toBe(false);
    // ADR-019's retired guards (T-1149) must not match it, and it matches none of them by accident
    expect([isFundingAccountPort(s), isMemberSubAccountPort(s), isMirrorPort(s), isMemberAccountPort(s)]).toEqual([false, false, false, false]);
  });

  it('records the domain mapping with NO new code: every value is already in the closed set, with the statuses the card names', () => {
    const codes: MemberCardErrorCode[] = ['VALIDATION_FAILED', 'UNKNOWN_CARD', 'ILLEGAL_TRANSITION', 'IDEMPOTENCY_CONFLICT', 'PROVIDER_UNAVAILABLE'];
    expect(Object.keys(MEMBER_CARD_DOMAIN_CODE).sort()).toEqual([...codes].sort());
    for (const code of codes) expect(ERROR_CODES).toHaveProperty(MEMBER_CARD_DOMAIN_CODE[code]);
    expect(MEMBER_CARD_DOMAIN_CODE.UNKNOWN_CARD).toBe('NOT_FOUND');
    expect(MEMBER_CARD_DOMAIN_CODE.ILLEGAL_TRANSITION).toBe('IDEMPOTENCY_CONFLICT');
    expect(MEMBER_CARD_DOMAIN_CODE.IDEMPOTENCY_CONFLICT).toBe('IDEMPOTENCY_CONFLICT');
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.ILLEGAL_TRANSITION]).toBe(409);
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.UNKNOWN_CARD]).toBe(404);
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.PROVIDER_UNAVAILABLE]).toBe(503);
  });

  it('keeps the shared transition table: an end is only ever repeated, never changed into another', () => {
    expect(cardTransition('closed', 'unfreeze')).toBeUndefined();
    expect(cardTransition('lost', 'close')).toBeUndefined();
    expect(cardTransition('stolen', 'lost')).toBeUndefined();
    expect(cardTransition('closed', 'close')).toBe('closed');
    expect(cardTransition('frozen', 'stolen')).toBe('stolen');
  });
});

describe('MemberCardSimulator, a card another simulator of the same bank made (T-2336, TST-WAL-002)', () => {
  it('is read, frozen and unfrozen, and gives its details to its own owner alone', async () => {
    const s = new MemberCardSimulator();
    const [card, owner] = ['k:ch-1:cd_000001', 'o:ch-1:ct_000001'];
    s.adoptCard(card, owner);
    expect(await s.cardStatus(card)).toEqual({ status: 'active' });
    expect(await s.freezeCard(card, 'adopt-freeze-0001')).toEqual({ status: 'frozen' });
    expect(await s.unfreezeCard(card, 'adopt-unfreeze-0001')).toEqual({ status: 'active' });
    expect(s.ownerOf(card)).toBe(owner);
    await expect(s.detailsToken(card, owner)).resolves.toHaveProperty('token');
    await expect(s.detailsToken(card, 'o:ch-1:ct_000002')).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
  });
});
