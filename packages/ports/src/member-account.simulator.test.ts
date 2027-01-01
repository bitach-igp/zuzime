import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { FundingAccountSimulator } from './funding-account.simulator.ts';
import { fixedClock } from './base.ts';
import { MemberAccountError, isMemberAccountPort } from './member-account.ts';
import { memberAccountContract } from './member-account.contract.ts';
import { MemberAccountSimulator } from './member-account.simulator.ts';

const sim = (p: unknown) => p as MemberAccountSimulator;

memberAccountContract('simulator', () => new MemberAccountSimulator(), {
  ownerFailEmail: 'ownerfail@example.test',
  frozenEmail: 'frozen@example.test',
  outageEmail: 'outage@example.test',
  homes: ['h:chapter-one', 'h:chapter-two'],
  listCards: (p, ref, cards) => sim(p).listCards(ref, cards),
  controls: {
    fundHome: (p, home, amount) => sim(p).fundHome(home, amount),
    credit: (p, ref, amount) => sim(p).credit(ref, amount),
    setStatus: (p, ref, status) => sim(p).setStatus(ref, status),
    losePaymentAnswer: (p, key) => sim(p).losePaymentAnswer(key),
    pendingPayment: (p, key) => sim(p).pendingPayment(key),
    homeBalance: (p, home) => sim(p).homeBalance(home),
    homeRows: (p, home) => sim(p).homeRows(home),
    advance: (p, ms) => sim(p).advance(ms),
  },
});

describe('MemberAccountSimulator refs, guard and controls (T-1159, TST-WAL-002)', () => {
  const owner = { firstName: 'Dovid', lastName: 'Levi', email: 'dovid@example.test', mobile: '+14155550123' };
  const usd = (n: bigint) => money(n, 'USD');

  it('makes self-describing refs: o:<chapter>:<contact>, d:<chapter>:<account>, p:<chapter>:<payment>, all in the home chapter', async () => {
    const s = new MemberAccountSimulator();
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'ref-key-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    expect(r.ownerRef).toMatch(/^o:ch-1:[\w-]+$/);
    expect(r.accountRef).toMatch(/^d:ch-1:[\w-]+$/);
    s.fundHome('h:ch-1', usd(100n));
    const m = await s.move({ fromRef: 'h:ch-1', toRef: r.accountRef, amount: usd(100n), memo: '' }, 'ref-key-0002');
    expect('paymentRef' in m && m.paymentRef).toMatch(/^p:ch-1:[\w-]+$/);
  });

  it('homes exist on first use: an unseen home reads zero and no rows', () => {
    const s = new MemberAccountSimulator();
    expect(s.homeBalance('h:never-used')).toEqual(usd(0n));
    expect(s.homeRows('h:never-used')).toEqual([]);
  });

  it('refuses a misuse of the controls: a bad home ref, a non-positive or non-USD amount, an unknown account', async () => {
    const s = new MemberAccountSimulator();
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'ctl-key-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    expect(() => s.fundHome('x:ch-1', usd(5n))).toThrow(MemberAccountError);
    expect(() => s.homeBalance('d:ch-1:ac')).toThrow(MemberAccountError);
    expect(() => s.fundHome('h:ch-1', usd(0n))).toThrow(MemberAccountError);
    expect(() => s.fundHome('h:ch-1', money(5n, 'ILS'))).toThrow(MemberAccountError);
    expect(() => s.credit(r.accountRef, usd(-1n))).toThrow(MemberAccountError);
    expect(() => s.credit('d:ch-1:nope', usd(1n))).toThrow(MemberAccountError);
    expect(() => s.setStatus('h:ch-1', 'frozen')).toThrow(MemberAccountError);
  });

  it('returns defensive copies: changing a returned row or view does not change the account', async () => {
    const s = new MemberAccountSimulator();
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'cpy-key-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    s.fundHome('h:ch-1', usd(50n));
    s.homeRows('h:ch-1')[0]!.memo = 'tampered';
    expect(s.homeRows('h:ch-1')[0]!.memo).not.toBe('tampered');
  });

  it('creditListedLater moves the balance now and lists the row only after the lag (the 2026-12-06 probe)', async () => {
    const s = new MemberAccountSimulator(fixedClock('2026-12-14T12:00:00Z'));
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'lag-key-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    const list = async () => {
      const out = [];
      for await (const t of s.transactions({ accountRef: r.accountRef, from: '2026-12-01T00:00:00Z', to: '2027-01-01T00:00:00Z' })) out.push(t);
      return out;
    };
    s.creditListedLater(r.accountRef, usd(400n), 60_000);
    expect((await s.account(r.accountRef)).balance).toEqual(usd(400n));
    expect(await list()).toEqual([]);
    s.advance(59_999);
    expect(await list()).toEqual([]);
    s.advance(1);
    const rows = await list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'credit', amount: usd(400n), postedAt: '2026-12-14T12:00:00.000Z' });
    expect(() => s.creditListedLater(r.accountRef, usd(1n), -1)).toThrow(MemberAccountError);
    expect(() => s.creditListedLater('d:ch-1:nope', usd(1n), 1)).toThrow(MemberAccountError);
  });

  it('adjustUnlisted changes the balance with no transaction row (a bank movement the listing never shows)', async () => {
    const s = new MemberAccountSimulator(fixedClock('2026-12-14T12:00:00Z'));
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'adj-key-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    s.credit(r.accountRef, usd(500n));
    s.adjustUnlisted(r.accountRef, usd(-120n));
    s.adjustUnlisted(r.accountRef, usd(20n));
    expect((await s.account(r.accountRef)).balance).toEqual(usd(400n));
    s.advance(60_000);
    const rows = [];
    for await (const t of s.transactions({ accountRef: r.accountRef, from: '2026-12-01T00:00:00Z', to: '2027-01-01T00:00:00Z' })) rows.push(t);
    expect(rows).toHaveLength(1);
    expect(() => s.adjustUnlisted(r.accountRef, usd(0n))).toThrow(MemberAccountError);
    expect(() => s.adjustUnlisted(r.accountRef, money(5n, 'ILS'))).toThrow(MemberAccountError);
    expect(() => s.adjustUnlisted('d:ch-1:nope', usd(1n))).toThrow(MemberAccountError);
  });

  it('is found by the method-exists guard; a funding or partial port is not one', () => {
    expect(isMemberAccountPort(new MemberAccountSimulator())).toBe(true);
    expect(isMemberAccountPort(new FundingAccountSimulator())).toBe(false);
    expect(isMemberAccountPort({ openAccount: () => undefined, account: () => undefined })).toBe(false);
    expect(isMemberAccountPort(null)).toBe(false);
  });
});

describe('MemberAccountSimulator in a linked bank (T-2336, TST-WAL-002)', () => {
  const owner = { firstName: 'Dovid', lastName: 'Levi', email: 'dovid@example.test', mobile: '+14155550123' };
  const usd = (n: bigint) => money(n, 'USD');

  /** A bank that holds the homes: one balance, and every posting it took. */
  function bank(opening: bigint) {
    const posted: [string, 'credit' | 'debit', bigint, string][] = [];
    let balance = opening;
    return {
      posted,
      balance: () => balance,
      postHome: (chapter: string, kind: 'credit' | 'debit', minor: bigint, memo: string) => {
        if (kind === 'debit' && balance < minor) return false;
        posted.push([chapter, kind, minor, memo]);
        balance += kind === 'credit' ? minor : -minor;
        return true;
      },
    };
  }

  async function opened(s: MemberAccountSimulator) {
    const r = await s.openAccount({ subjectId: 'e-1', homeRef: 'h:ch-1', owner }, 'link-open-0001');
    if (!('accountRef' in r)) throw new Error('expected an account');
    return r;
  }

  it('posts each move to the home the bank holds, once, whatever the replays', async () => {
    const b = bank(5_000n);
    const s = new MemberAccountSimulator(fixedClock(), { postHome: b.postHome });
    const { accountRef } = await opened(s);
    const out = { fromRef: 'h:ch-1', toRef: accountRef, amount: usd(3_000n), memo: 'stipend' };
    const first = await s.move(out, 'link-move-0001');
    expect(await s.move(out, 'link-move-0001')).toEqual(first);
    await s.move({ fromRef: accountRef, toRef: 'h:ch-1', amount: usd(1_000n), memo: 'back' }, 'link-move-0002');
    expect(b.posted).toEqual([['ch-1', 'debit', 3_000n, 'stipend'], ['ch-1', 'credit', 1_000n, 'back']]);
    expect(b.balance()).toBe(3_000n);
    expect((await s.account(accountRef)).balance).toEqual(usd(2_000n));
  });

  it('a debit the bank refuses answers INSUFFICIENT_FUNDS and moves nothing', async () => {
    const b = bank(100n);
    const s = new MemberAccountSimulator(fixedClock(), { postHome: b.postHome });
    const { accountRef } = await opened(s);
    expect(await s.move({ fromRef: 'h:ch-1', toRef: accountRef, amount: usd(101n), memo: '' }, 'link-move-0003')).toEqual({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    expect(b.posted).toEqual([]);
    expect((await s.account(accountRef)).balance).toEqual(usd(0n));
  });

  it('funding a home puts the money on the bank account, and the home is read there and not here', () => {
    const b = bank(0n);
    const s = new MemberAccountSimulator(fixedClock(), { postHome: b.postHome });
    s.fundHome('h:ch-1', usd(700n));
    expect(b.posted).toEqual([['ch-1', 'credit', 700n, 'Funding']]);
    expect(() => s.homeBalance('h:ch-1')).toThrow(MemberAccountError);
    expect(() => s.homeRows('h:ch-1')).toThrow(MemberAccountError);
  });

  it('tells of the card each new account has, with the owner the open answers, once', async () => {
    const made: [string, string][] = [];
    const s = new MemberAccountSimulator(fixedClock(), { cardMade: (cardRef, ownerRef) => made.push([cardRef, ownerRef]) });
    const r = await opened(s);
    await opened(s);
    expect(made).toEqual([[r.cardRef, r.ownerRef]]);
  });
});
