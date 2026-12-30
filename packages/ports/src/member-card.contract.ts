// MemberCardPort contract (TST-CRD-003 at the port layer, T-1165): freeze, unfreeze, close, report lost and report stolen on a per-diem
// card, and a status read. Run against the simulator here and the Crowded adapter on the fake in T-1169. Cards are seeded and
// changed through `controls` (the vendor's side), never through the port, and the table of legal moves is written out here on its
// own, not read back from `cardTransition`, so a wrong table fails here.
import { describe, expect, it, vi } from 'vitest';
import { isIsoInstant, isMemberCardDetailsPort, MemberCardError, type MemberCardAction, type MemberCardAuthorization, type MemberCardPort, type MemberCardResult, type MemberCardStatus } from './member-card.ts';

export interface MemberCardContractOptions {
  controls: {
    /** A per-diem card (default `active`) in the chapter the refs name. Returns its ref, `k:<chapter>:<id>`. */
    addCard: (port: MemberCardPort, status?: MemberCardStatus) => string;
    /** The vendor's side: moves the card to a status with no key and no port call (a status set outside this port). Not counted by `applied`. */
    setStatus: (port: MemberCardPort, cardRef: string, status: MemberCardStatus) => void;
    /** The NEXT action on this card that would change its status fails PROVIDER_UNAVAILABLE and changes nothing. */
    outage: (port: MemberCardPort, cardRef: string) => void;
    /** The NEXT action on this card that would change its status IS applied, and the call still fails PROVIDER_UNAVAILABLE (the answer was lost). */
    loseAnswer: (port: MemberCardPort, cardRef: string) => void;
    /** How many status changes the vendor applied to this card on this port's behalf: a no-op, a refusal and a replay apply none. */
    applied: (port: MemberCardPort, cardRef: string) => number;
  };
  /** The vendor's side of card authorizations (T-1445, TST-CRD-005). Omitted: the authorization cases are skipped. Amounts are USD minor units. */
  authorizations?: {
    /** An authorization on the card at `at` (ISO). Returns its `authorizationRef`. `declined` is a refused one. */
    authorize: (port: MemberCardPort, cardRef: string, minor: bigint, o: { at: string; mcc?: string; status?: 'authorized' | 'declined'; recurring?: boolean }) => string;
    /** The held amount grows by `by`. */
    increase: (port: MemberCardPort, authorizationRef: string, by: bigint) => void;
    cancel: (port: MemberCardPort, authorizationRef: string) => void;
    complete: (port: MemberCardPort, authorizationRef: string) => void;
  };
}

const ACTIONS: readonly MemberCardAction[] = ['freeze', 'unfreeze', 'close', 'lost', 'stolen'];
const STATUSES: readonly MemberCardStatus[] = ['active', 'frozen', 'closed', 'lost', 'stolen'];
const X = 'illegal';
// The legal moves, by hand: [status][action] is the status the action leaves, or `illegal`.
const TABLE: Record<MemberCardStatus, Record<MemberCardAction, MemberCardStatus | typeof X>> = {
  active: { freeze: 'frozen', unfreeze: 'active', close: 'closed', lost: 'lost', stolen: 'stolen' },
  frozen: { freeze: 'frozen', unfreeze: 'active', close: 'closed', lost: 'lost', stolen: 'stolen' },
  closed: { freeze: X, unfreeze: X, close: 'closed', lost: X, stolen: X },
  lost: { freeze: X, unfreeze: X, close: X, lost: 'lost', stolen: X },
  stolen: { freeze: X, unfreeze: X, close: X, lost: X, stolen: 'stolen' },
};

/** The details token (T-2280, TST-CRD-002). Its own suite: `MemberCardDetailsPort` is a sibling of `MemberCardPort`, held by the same object. */
export function memberCardDetailsContract(name: string, make: () => MemberCardPort, controls: Pick<MemberCardContractOptions['controls'], 'addCard' | 'setStatus' | 'applied'> & { /** The owner ref of the contact that holds the card, `o:<chapter>:<contact>`. */ ownerOf: (port: MemberCardPort, cardRef: string) => string }): void {
  describe(`MemberCardDetailsPort contract: ${name}`, () => {
    const c = controls;
    const both = () => {
      const port = make();
      if (!isMemberCardDetailsPort(port)) throw new Error('the port has no detailsToken');
      return { port, details: port };
    };
    const attempt = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);

    it('gives an active and a frozen card a token and the instant it expires, and nothing else; the card is not changed', async () => {
      const { port, details } = both();
      for (const status of ['active', 'frozen'] as const) {
        const card = c.addCard(port, status);
        const t = await details.detailsToken(card, c.ownerOf(port, card));
        expect(Object.keys(t).sort(), status).toEqual(['expiresAt', 'token']);
        expect(t.token.length, status).toBeGreaterThan(0);
        expect(t.token, status).not.toContain(card);
        expect(isIsoInstant(t.expiresAt), status).toBe(true);
        expect(await port.cardStatus(card), status).toEqual({ status });
        expect(c.applied(port, card), status).toBe(0);
      }
    });

    it('gives a new token each time, never the last one again', async () => {
      const { port, details } = both();
      const card = c.addCard(port);
      expect((await details.detailsToken(card, c.ownerOf(port, card))).token).not.toBe((await details.detailsToken(card, c.ownerOf(port, card))).token);
    });

    it('gives none for a card that has ended, wherever it was ended: ILLEGAL_TRANSITION', async () => {
      const { port, details } = both();
      for (const status of ['closed', 'lost', 'stolen'] as const) {
        const card = c.addCard(port);
        await details.detailsToken(card, c.ownerOf(port, card));
        c.setStatus(port, card, status);
        const e = await attempt(details.detailsToken(card, c.ownerOf(port, card)));
        expect(e, status).toBeInstanceOf(MemberCardError);
        expect(e, status).toMatchObject({ code: 'ILLEGAL_TRANSITION' });
        expect((e as Error).message, status).not.toContain(card);
      }
    });

    it('answers UNKNOWN_CARD for a malformed, cross-chapter or unknown ref', async () => {
      const { port, details } = both();
      const card = c.addCard(port);
      const [, chapter, id] = card.split(':');
      for (const ref of ['', 'k:', `${card}:x`, ` ${card}`, `k:no-such-chapter:${id}`, `k:${chapter}:no-such-id`, `k:${chapter}:../x`, `d:${chapter}:${id}`, undefined, null, 7] as unknown as string[]) {
        const e = await attempt(details.detailsToken(ref, c.ownerOf(port, card)));
        expect(e, String(ref)).toBeInstanceOf(MemberCardError);
        expect(e, String(ref)).toMatchObject({ code: 'UNKNOWN_CARD' });
      }
    });

    it('gives none to anyone but the contact that holds the card: UNKNOWN_CARD for another card\'s owner, another chapter or a malformed owner', async () => {
      const { port, details } = both();
      const card = c.addCard(port);
      const other = c.addCard(port);
      const own = c.ownerOf(port, card);
      expect(c.ownerOf(port, other)).not.toBe(own);
      const [, chapter, contact] = own.split(':');
      for (const owner of [c.ownerOf(port, other), `o:no-such-chapter:${contact}`, `o:${chapter}:no-such-contact`, `d:${chapter}:${contact}`, card, '', `${own}:x`, undefined, null, 7] as unknown as string[]) {
        const e = await attempt(details.detailsToken(card, owner));
        expect(e, String(owner)).toBeInstanceOf(MemberCardError);
        expect(e, String(owner)).toMatchObject({ code: 'UNKNOWN_CARD' });
      }
      expect((await details.detailsToken(card, own)).token.length).toBeGreaterThan(0);
    });
  });
}

export function memberCardContract(name: string, make: () => MemberCardPort, opts: MemberCardContractOptions): void {
  describe(`MemberCardPort contract: ${name}`, () => {
    const c = opts.controls;
    const attempt = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
    const key = (n: number) => `card-key-${String(n).padStart(4, '0')}`;
    const call = (port: MemberCardPort, action: MemberCardAction, ref: string, k: string): Promise<MemberCardResult> =>
      action === 'freeze' ? port.freezeCard(ref, k) : action === 'unfreeze' ? port.unfreezeCard(ref, k) : action === 'close' ? port.closeCard(ref, k) : action === 'lost' ? port.reportLost(ref, k) : port.reportStolen(ref, k);
    const chapterOf = (ref: string) => /^k:([^:]+)/.exec(ref)![1]!;
    const swapChapter = (ref: string, chapter: string) => ref.replace(/^k:[^:]+/, `k:${chapter}`);
    const fixed = (e: unknown, ref: string, k: string) => {
      const err = e as Error;
      const text = `${err.message} ${err.stack ?? ''} ${JSON.stringify(e)} ${String(e)}`;
      expect(text).not.toContain(ref);
      expect(text).not.toContain(k);
      expect(err.message.length).toBeLessThan(120);
    };

    it('answers { status } and nothing else for each action from an active card, and cardStatus agrees', async () => {
      const port = make();
      const a = c.addCard(port);
      expect(await port.freezeCard(a, key(1))).toEqual({ status: 'frozen' });
      expect(await port.cardStatus(a)).toEqual({ status: 'frozen' });
      expect(await port.unfreezeCard(a, key(2))).toEqual({ status: 'active' });
      expect(await port.cardStatus(a)).toEqual({ status: 'active' });
      for (const [i, [action, status]] of ([['close', 'closed'], ['lost', 'lost'], ['stolen', 'stolen']] as const).entries()) {
        const card = c.addCard(port);
        const r = await call(port, action, card, key(3 + i));
        expect(r).toEqual({ status });
        expect(Object.keys(r)).toEqual(['status']);
        expect(await port.cardStatus(card)).toEqual({ status });
      }
    });

    it('applies the table of legal moves from every status; a repeat of the card\'s own end is a no-op and an end never changes into another', async () => {
      const port = make();
      for (const from of STATUSES) {
        for (const action of ACTIONS) {
          const card = c.addCard(port, from);
          const want = TABLE[from][action];
          const k = `${from}-${action}-0001`;
          if (want === X) {
            const e = await attempt(call(port, action, card, k));
            expect(e, `${from} ${action}`).toBeInstanceOf(MemberCardError);
            expect(e, `${from} ${action}`).toMatchObject({ code: 'ILLEGAL_TRANSITION' });
            fixed(e, card, k);
            expect(await port.cardStatus(card), `${from} ${action}`).toEqual({ status: from });
            expect(c.applied(port, card), `${from} ${action}`).toBe(0);
          } else {
            expect(await call(port, action, card, k), `${from} ${action}`).toEqual({ status: want });
            expect(await port.cardStatus(card)).toEqual({ status: want });
            expect(c.applied(port, card), `${from} ${action}`).toBe(want === from ? 0 : 1);
          }
        }
      }
    });

    it('replays the same key and input with ONE vendor change, and answers what the key answered even after a later change', async () => {
      const port = make();
      for (const [i, action] of ACTIONS.entries()) {
        const card = c.addCard(port, action === 'unfreeze' ? 'frozen' : 'active');
        const a = await call(port, action, card, key(i + 1));
        expect(await call(port, action, card, key(i + 1))).toEqual(a);
        expect(c.applied(port, card), action).toBe(1);
      }
      const card = c.addCard(port);
      await port.freezeCard(card, key(11));
      await port.unfreezeCard(card, key(12));
      expect(await port.freezeCard(card, key(11))).toEqual({ status: 'frozen' });
      expect(await port.cardStatus(card)).toEqual({ status: 'active' });
      expect(c.applied(port, card)).toBe(2);
    });

    it('refuses a reused key with a different action or card as IDEMPOTENCY_CONFLICT and sends nothing', async () => {
      const port = make();
      const a = c.addCard(port);
      const b = c.addCard(port);
      await port.freezeCard(a, key(1));
      for (const [what, p] of [['unfreeze', port.unfreezeCard(a, key(1))], ['close', port.closeCard(a, key(1))], ['other card', port.freezeCard(b, key(1))]] as const) {
        const e = await attempt(p);
        expect(e, what).toBeInstanceOf(MemberCardError);
        expect(e, what).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        fixed(e, a, key(1));
      }
      expect(await port.cardStatus(a)).toEqual({ status: 'frozen' });
      expect(await port.cardStatus(b)).toEqual({ status: 'active' });
      expect([c.applied(port, a), c.applied(port, b)]).toEqual([1, 0]);
      // an irreversible action cannot be turned into another by reusing its key
      const d = c.addCard(port);
      await port.closeCard(d, key(2));
      await expect(port.reportLost(d, key(2))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await expect(port.reportStolen(d, key(2))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await port.cardStatus(d)).toEqual({ status: 'closed' });
      expect(c.applied(port, d)).toBe(1);
    });

    it('never undoes an end: after close, lost or stolen every other action is ILLEGAL_TRANSITION, whatever the key, and nothing changes', async () => {
      const port = make();
      for (const [n, [end, own]] of ([['closed', 'close'], ['lost', 'lost'], ['stolen', 'stolen']] as const).entries()) {
        const card = c.addCard(port);
        await call(port, own, card, key(n * 100 + 1));
        for (const [i, action] of ACTIONS.filter((x) => x !== own).entries()) {
          await expect(call(port, action, card, key(n * 100 + 10 + i)), `${end} ${action}`).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
          await expect(call(port, action, card, key(n * 100 + 10 + i)), `${end} ${action} again`).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
        }
        expect(await call(port, own, card, key(n * 100 + 30))).toEqual({ status: end });
        expect(await port.cardStatus(card)).toEqual({ status: end });
        expect(c.applied(port, card)).toBe(1);
      }
    });

    it('reads the vendor\'s truth before acting: a card that ended outside this port refuses the action', async () => {
      const port = make();
      const card = c.addCard(port);
      c.setStatus(port, card, 'stolen');
      expect(await port.cardStatus(card)).toEqual({ status: 'stolen' });
      await expect(port.freezeCard(card, key(1))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      await expect(port.closeCard(card, key(2))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      expect(await port.reportStolen(card, key(3))).toEqual({ status: 'stolen' });
      expect(c.applied(port, card)).toBe(0);
      // and a freeze set outside is seen too
      const other = c.addCard(port);
      c.setStatus(port, other, 'frozen');
      expect(await port.freezeCard(other, key(4))).toEqual({ status: 'frozen' });
      expect(await port.unfreezeCard(other, key(5))).toEqual({ status: 'active' });
      expect(c.applied(port, other)).toBe(1);
    });

    it('answers UNKNOWN_CARD for a malformed, cross-chapter, unknown or other-kind ref, from every method, binding no key and changing nothing', async () => {
      const port = make();
      const card = c.addCard(port);
      const ch = chapterOf(card);
      const id = card.slice(`k:${ch}:`.length);
      const bad = [
        '', 'no-such-card', 'k:', 'k:../x', 'k::', 'k:a:', `k:${ch}`, `${card}:extra`, `${card}/`, ` ${card}`, `${card} `, `${card}\n`, `${card}:`, card.toUpperCase(),
        `k:${'x'.repeat(10_240)}`, `k:${ch}:${'x'.repeat(65)}`, `k:${'x'.repeat(65)}:${id}`, swapChapter(card, 'no-such-chapter'), `k:${ch}:no-such-id`, `k:${ch}:%2e%2e`,
        `k:${ch}:${id}\u0000`, `k:${ch}:é`, `k:${ch}:a b`, `k:${ch}:a?b`, `d:${ch}:${id}`, `h:${ch}`, `p:${ch}:${id}`, `K:${ch}:${id}`,
      ];
      const odd = [undefined, null, 7, {}, [card]] as unknown as string[];
      for (const ref of [...bad, ...odd]) {
        const label = String(ref).slice(0, 24);
        const results = [
          ...ACTIONS.map((a) => attempt(call(port, a, ref, key(1)))),
          attempt(port.cardStatus(ref)),
        ];
        for (const e of await Promise.all(results)) {
          expect(e, label).toBeInstanceOf(MemberCardError);
          expect(e, label).toMatchObject({ code: 'UNKNOWN_CARD' });
          expect((e as Error).message, label).not.toContain('no-such');
          expect((e as Error).message.length, label).toBeLessThan(120);
        }
      }
      expect(await port.cardStatus(card)).toEqual({ status: 'active' });
      expect(c.applied(port, card)).toBe(0);
      // none of those bound key(1)
      expect(await port.freezeCard(card, key(1))).toEqual({ status: 'frozen' });
    });

    it('checks the key\'s length first (VALIDATION_FAILED, before the ref and before any binding); 8 and 128 characters are valid', async () => {
      const port = make();
      const card = c.addCard(port);
      for (const k of ['', 'short', 'x'.repeat(7), 'x'.repeat(129), undefined, 12345678] as unknown as string[]) {
        for (const ref of [card, 'not-a-ref']) {
          for (const action of ACTIONS) await expect(call(port, action, ref, k), `${action} key ${String(k).length}`).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
        }
      }
      expect(c.applied(port, card)).toBe(0);
      expect(await port.freezeCard(card, 'x'.repeat(8))).toEqual({ status: 'frozen' });
      expect(await port.closeCard(card, 'y'.repeat(128))).toEqual({ status: 'closed' });
    });

    it('answers PROVIDER_UNAVAILABLE for an outage, changes nothing, binds no key, and the same key then works', async () => {
      const port = make();
      const card = c.addCard(port);
      c.outage(port, card);
      const e = await attempt(port.freezeCard(card, key(1)));
      expect(e).toBeInstanceOf(MemberCardError);
      expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      fixed(e, card, key(1));
      expect(await port.cardStatus(card)).toEqual({ status: 'active' });
      expect(c.applied(port, card)).toBe(0);
      expect(await port.freezeCard(card, key(1))).toEqual({ status: 'frozen' });
      expect(c.applied(port, card)).toBe(1);
    });

    it('survives a lost answer: the action landed, the call is PROVIDER_UNAVAILABLE, and a retry answers the result with no second change', async () => {
      const port = make();
      const card = c.addCard(port);
      c.loseAnswer(port, card);
      await expect(port.closeCard(card, key(1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await port.cardStatus(card)).toEqual({ status: 'closed' });
      expect(await port.closeCard(card, key(1))).toEqual({ status: 'closed' });
      expect(c.applied(port, card)).toBe(1);
      // another intent on that card is refused, never sent
      await expect(port.reportLost(card, key(2))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
      expect(await port.closeCard(card, key(3))).toEqual({ status: 'closed' });
      expect(c.applied(port, card)).toBe(1);
      const f = c.addCard(port);
      c.loseAnswer(port, f);
      await expect(port.freezeCard(f, key(4))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await port.freezeCard(f, key(4))).toEqual({ status: 'frozen' });
      expect(c.applied(port, f)).toBe(1);
    });

    it('is safe under concurrency: one key makes one change; a key with two intents has one winner; two intents on one card cannot both end it', async () => {
      const port = make();
      const a = c.addCard(port);
      const [x, y] = await Promise.all([port.freezeCard(a, key(1)), port.freezeCard(a, key(1))]);
      expect(y).toEqual(x);
      expect(c.applied(port, a)).toBe(1);
      const b = c.addCard(port);
      const rs = await Promise.all([port.freezeCard(b, key(2)), port.closeCard(b, key(2))].map(attempt));
      expect(rs.filter((r) => r instanceof MemberCardError && r.code === 'IDEMPOTENCY_CONFLICT')).toHaveLength(1);
      const won = rs.filter((r): r is MemberCardResult => !(r instanceof Error));
      expect(won).toHaveLength(1);
      expect(await port.cardStatus(b)).toEqual(won[0]);
      const d = c.addCard(port);
      const ends = await Promise.all([port.closeCard(d, key(3)), port.reportLost(d, key(4)), port.reportStolen(d, key(5)), port.closeCard(d, key(6))].map(attempt));
      const okEnds = ends.filter((r): r is MemberCardResult => !(r instanceof Error));
      const refused = ends.filter((r) => r instanceof MemberCardError && r.code === 'ILLEGAL_TRANSITION');
      expect(okEnds.length + refused.length).toBe(4);
      expect(new Set(okEnds.map((r) => r.status)).size).toBe(1);
      expect(await port.cardStatus(d)).toEqual(okEnds[0]);
      expect(c.applied(port, d)).toBe(1);
    });

    const az = opts.authorizations;
    if (az) {
      const T = (h: number) => new Date(Date.UTC(2026, 11, 1, h)).toISOString();
      const read = async (port: MemberCardPort, cardRef: string, from: string, to: string): Promise<MemberCardAuthorization[]> => {
        const out: MemberCardAuthorization[] = [];
        for await (const a of port.authorizations({ cardRef, from, to })) out.push(a);
        return out;
      };
      const ALLOWED = ['amount', 'authorizationRef', 'createdAt', 'mcc', 'recurring', 'status'];

      it('lists authorizations in the window [from, to), oldest first, though they were made out of order; another card\'s are not listed (A1)', async () => {
        const port = make();
        const card = c.addCard(port);
        const other = c.addCard(port);
        const refs = new Map<number, string>();
        for (const h of [3, 1, 4, 0, 2]) refs.set(h, az.authorize(port, card, BigInt(100 + h), { at: T(h) }));
        az.authorize(port, other, 999n, { at: T(2) });
        const got = await read(port, card, T(1), T(3));
        expect(got.map((a) => a.authorizationRef)).toEqual([refs.get(1), refs.get(2)]);
        expect(got.map((a) => a.createdAt)).toEqual([T(1), T(2)]);
        expect(got.map((a) => a.amount)).toEqual([{ minor: 101n, currency: 'USD' }, { minor: 102n, currency: 'USD' }]);
        expect((await read(port, card, T(0), T(5))).map((a) => a.createdAt)).toEqual([T(0), T(1), T(2), T(3), T(4)]);
        expect(await read(port, card, T(2), T(2))).toEqual([]);
        expect(await read(port, card, T(5), T(9))).toEqual([]);
        expect(await read(port, other, T(0), T(1))).toEqual([]);
      });

      it('reads a long window once each across pages, and a repeat read answers the same list (A2)', async () => {
        const port = make();
        const card = c.addCard(port);
        for (let h = 0; h < 5; h++) az.authorize(port, card, BigInt(h), { at: T(h) });
        const first = await read(port, card, T(0), T(9));
        expect(first).toHaveLength(5);
        expect(new Set(first.map((a) => a.authorizationRef)).size).toBe(5);
        expect(first.map((a) => a.amount.minor)).toEqual([0n, 1n, 2n, 3n, 4n]);
        expect(await read(port, card, T(0), T(9))).toEqual(first);
      });

      it('shows an increased, completed, canceled and declined authorization as one row each, a $0 one included, with its mcc and recurring flag (A3)', async () => {
        const port = make();
        const card = c.addCard(port);
        const a = az.authorize(port, card, 1000n, { at: T(1), mcc: '5411' });
        const b = az.authorize(port, card, 500n, { at: T(2), recurring: true });
        const d = az.authorize(port, card, 700n, { at: T(3) });
        const e = az.authorize(port, card, 300n, { at: T(4), status: 'declined' });
        const z = az.authorize(port, card, 0n, { at: T(5) });
        az.increase(port, a, 250n);
        az.complete(port, b);
        az.cancel(port, d);
        const got = await read(port, card, T(0), T(9));
        expect(got.map((x) => [x.authorizationRef, x.status, x.amount.minor])).toEqual([[a, 'authorized', 1250n], [b, 'completed', 500n], [d, 'canceled', 700n], [e, 'declined', 300n], [z, 'authorized', 0n]]);
        expect(got.map((x) => x.recurring)).toEqual([false, true, false, false, false]);
        expect(got[0]!.mcc).toBe('5411');
        for (const x of got) expect(x.amount.currency).toBe('USD');
        az.increase(port, a, 1n);
        expect((await read(port, card, T(0), T(2))).map((x) => x.amount.minor)).toEqual([1251n]);
      });

      it('answers UNKNOWN_CARD for a malformed, cross-chapter or unknown ref, and VALIDATION_FAILED for a window that is not two ordered instants', async () => {
        const port = make();
        const card = c.addCard(port);
        az.authorize(port, card, 1n, { at: T(1) });
        for (const ref of ['', 'no-such-card', 'k:', `${card}:extra`, ` ${card}`, swapChapter(card, 'no-such-chapter'), `k:${chapterOf(card)}:no-such-id`, `d:${chapterOf(card)}:x`, undefined, null, 7] as unknown as string[]) {
          const e = await attempt(read(port, ref, T(0), T(2)));
          expect(e, String(ref)).toBeInstanceOf(MemberCardError);
          expect(e, String(ref)).toMatchObject({ code: 'UNKNOWN_CARD' });
          expect((e as Error).message.length).toBeLessThan(120);
        }
        for (const [from, to] of [['yesterday', T(2)], [T(0), 'tomorrow'], [T(2), T(0)], ['', ''], ['2026-12-01', T(2)], [undefined, T(2)], [T(0), 7]] as unknown as [string, string][]) {
          const e = await attempt(read(port, card, from, to));
          expect(e, `${String(from)} ${String(to)}`).toBeInstanceOf(MemberCardError);
          expect(e, `${String(from)} ${String(to)}`).toMatchObject({ code: 'VALIDATION_FAILED' });
        }
        expect(await read(port, card, T(0), T(2))).toHaveLength(1);
      });

      it('returns no merchant name, location or decline reason: a row holds only its own fields', async () => {
        const port = make();
        const card = c.addCard(port);
        az.authorize(port, card, 10n, { at: T(1), mcc: '5812' });
        az.authorize(port, card, 20n, { at: T(2), status: 'declined' });
        const got = await read(port, card, T(0), T(9));
        expect(got).toHaveLength(2);
        for (const x of got) {
          expect(Object.keys(x).sort().filter((k) => !ALLOWED.includes(k))).toEqual([]);
          expect(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/merchant|location|declineReason|example/i);
          if (x.mcc !== undefined) expect(x.mcc).toMatch(/^\d{4}$/);
        }
      });
    }

    it('keeps cards apart, and never returns or logs a card number, expiry, CVC or last four digits', async () => {
      const port = make();
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
      try {
        const a = c.addCard(port);
        const b = c.addCard(port);
        const out: unknown[] = [await port.freezeCard(a, key(1)), await port.cardStatus(a), await port.cardStatus(b), await port.closeCard(b, key(2))];
        out.push(await attempt(port.freezeCard(b, key(3))), await attempt(port.freezeCard(a, key(2))), await attempt(port.freezeCard('no-such-card', key(4))));
        expect(await port.cardStatus(a)).toEqual({ status: 'frozen' });
        expect(await port.cardStatus(b)).toEqual({ status: 'closed' });
        for (const o of out) {
          const text = o instanceof Error ? `${o.message} ${JSON.stringify(o)} ${String(o)}` : JSON.stringify(o);
          expect(text).not.toMatch(/\bpan\b|cvc|cvv|expir|last4|digits|\bnumber\b|\d{4}-\d{2}|\d{12,19}/i);
          if (!(o instanceof Error)) expect(Object.keys(o as object)).toEqual(['status']);
        }
        for (const s of spies) expect(s).not.toHaveBeenCalled();
      } finally {
        for (const s of spies) s.mockRestore();
      }
    });
  });
}
