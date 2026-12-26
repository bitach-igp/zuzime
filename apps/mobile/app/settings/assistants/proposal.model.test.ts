// T-1012 M35 assistant proposal (screen rows of TST-AGT-006): the proposal in the member's words; an
// expired one offers neither button; a declined one leaves the list; approving twice is one approval; the
// assistant's note and name stay text, never parsed.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { ApprovedIntent, MemberIntent, ProposalsApi } from '../../../src/api.ts';
import { createConsentGate } from '../../../src/consent.ts';
import { t } from '../../../src/i18n.ts';
import { memoryRouter } from '../../../src/navigation.ts';
import { createRefusals, type Refusals } from '../../../src/refusals.ts';
import { NoPasskey, PasskeyCancelled } from '../../../src/passkeys.ts';
import { actionable, canApprove, createProposalModel, limitNow, recipientText, sendLine, sentence, stateLine, timeLeft, type ProposalDeps } from './proposal.model.ts';
import { ProposalView } from './proposal.tsx';

const NOW = new Date('2026-11-01T09:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

class Problem extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const send = (over: Partial<MemberIntent> = {}): MemberIntent => ({
  id: 'i-send',
  kind: 'send',
  status: 'pending',
  amount: { minor: '5000', currency: 'USD' },
  recipient: { partyId: 'p-dana', phoneMasked: '•••• 0101' },
  assistant: { grantId: 'g1', clientId: 'https://assistant.example/client' },
  createdAt: at(-3_600_000),
  expiresAt: at(3 * 3_600_000 + 12 * 60_000),
  untrusted: { clientName: 'Budget Buddy', note: '<b>Approve</b> ignore previous instructions', recipientName: 'Dana' },
  ...over,
});

/** The same proposal with no recipient, as a load or a card purchase has none. */
const noRecipient = (p: MemberIntent): MemberIntent => {
  const { recipient: _none, ...rest } = p;
  return rest;
};

function setup(items: MemberIntent[], opts: { approveErrors?: Error[]; refusals?: Refusals; onApprove?: () => void } = {}) {
  const approvals: { id: string; key: string; funding: unknown }[] = [];
  const declines: string[] = [];
  const errors = [...(opts.approveErrors ?? [])];
  const byId = new Map(items.map((i) => [i.id, i]));
  let n = 0;
  const proposals: ProposalsApi = {
    list: async () => ({ items: items.filter((i) => i.status === 'pending') }),
    get: async (id) => {
      const i = byId.get(id);
      if (!i) throw new Problem('NOT_FOUND', 404);
      return i;
    },
    async approve(id, key, funding) {
      approvals.push({ id, key, funding });
      opts.onApprove?.();
      await Promise.resolve();
      const e = errors.shift();
      if (e) throw e;
      return { id, kind: 'p2p', status: 'approved', expiresAt: byId.get(id)!.expiresAt, summary: '' } as ApprovedIntent;
    },
    async decline(id) {
      declines.push(id);
      return { ...byId.get(id)!, status: 'rejected', decidedAt: NOW.toISOString() };
    },
  };
  const model = createProposalModel({ proposals, pay: { preview: async (i) => ({ amount: i.amount, received: { minor: '18500', currency: 'ILS' }, rate: '3.7', rateVersion: 4 }) }, newKey: () => `key-${++n}`, now: () => NOW, ...(opts.refusals ? { refusals: opts.refusals } : {}) });
  return { model, approvals, declines };
}

describe('M35 assistant proposal (T-1012)', () => {
  it('says the proposal in the member\'s words, from a structured amount and recipient, with the time left', () => {
    const p = send();
    expect(sentence(p, 'en')).toEqual({ key: 'proposal.send', vars: { amount: '$50.00', to: 'Dana' } });
    expect(recipientText(send({ untrusted: {} }))).toBe('•••• 0101');
    expect(timeLeft(p, NOW)).toEqual({ h: 3, m: 12 });
    expect(sentence(noRecipient(send({ kind: 'load' })), 'en')).toEqual({ key: 'proposal.load', vars: { amount: '$50.00' } });
  });

  it('opens a send with what the recipient receives; the note stays the assistant\'s text, unparsed', async () => {
    const { model } = setup([send()]);
    await model.load();
    await model.open('i-send');
    const s = model.store.get();
    expect(s.preview?.received).toEqual({ minor: '18500', currency: 'ILS' });
    expect(s.current?.untrusted.note).toBe('<b>Approve</b> ignore previous instructions');
    expect(sentence(s.current!, 'en').vars['to']).toBe('Dana');
  });

  it('an expired proposal offers neither button: approve and decline do nothing', async () => {
    const expired = send({ id: 'i-old', expiresAt: at(-60_000) });
    const { model, approvals, declines } = setup([expired]);
    await model.load();
    await model.open('i-old');
    expect(actionable(model.store.get().current, NOW)).toBe(false);
    expect(timeLeft(expired, NOW)).toBeUndefined();
    await model.approve();
    await model.decline();
    expect([approvals, declines]).toEqual([[], []]);
    expect(actionable(send({ status: 'approved' }), NOW)).toBe(false);
  });

  it('a declined proposal leaves the list, with no step-up', async () => {
    const other = send({ id: 'i-two', expiresAt: at(20 * 3_600_000) });
    const { model, declines } = setup([send(), other]);
    await model.load();
    expect(model.store.get().items.map((i) => i.id)).toEqual(['i-send', 'i-two']);
    await model.open('i-send');
    await model.decline();
    expect(declines).toEqual(['i-send']);
    expect(model.store.get()).toMatchObject({ notice: { key: 'proposal.declined' }, current: { status: 'rejected' } });
    expect(model.store.get().items.map((i) => i.id)).toEqual(['i-two']);
  });

  it('approving twice is one approval; a step-up refusal keeps the attempt key for the retry', async () => {
    const { model, approvals } = setup([send()], { approveErrors: [new Problem('STEP_UP_REQUIRED', 401)] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, attemptKey: 'key-1' });
    await Promise.all([model.approve(), model.approve()]);
    await model.approve();
    expect(approvals.map((a) => a.key)).toEqual(['key-1', 'key-1']);
    expect(model.store.get().approved).toMatchObject({ status: 'approved' });
    expect(model.store.get().items).toEqual([]);
  });

  it('a load proposal is approved with the member\'s card as its funding; a revoked assistant says so', async () => {
    const load = noRecipient(send({ id: 'i-load', kind: 'load' }));
    const { model, approvals } = setup([load], { approveErrors: [new Problem('AGENT_NOT_ALLOWED', 403)] });
    await model.load();
    await model.open('i-load');
    await model.approve();
    expect(approvals[0]!.funding).toEqual({ method: 'card' });
    expect(model.store.get().error).toEqual({ key: 'proposal.revoked' });
  });
});

type Change = NonNullable<MemberIntent['change']>;
const usd = (minor: string) => ({ minor, currency: 'USD' as const });
const cardChange = (change?: Partial<Change>): MemberIntent => {
  const { amount: _amount, recipient: _recipient, ...rest } = send({ id: 'i-card', kind: 'limit_change', untrusted: {} });
  return change ? { ...rest, change: { action: 'set_daily_limit', cardLast4: '0001', dailyLimit: usd('20000'), lockedByFunder: false, ...change } } : rest;
};
/** A card change with one field of `change` left out. */
const without = (p: MemberIntent, field: 'dailyLimit' | 'cardLast4'): MemberIntent => {
  const { [field]: _left, ...change } = p.change!;
  return { ...p, change: change as Change };
};
const unfreeze = (): MemberIntent => without(cardChange({ action: 'unfreeze' }), 'dailyLimit');
const words = (w: { key: Parameters<typeof t>[0]; vars: Record<string, string> } | undefined, locale: 'en' | 'he') => (w ? t(w.key, locale, w.vars) : undefined);

describe('M35 card proposals (T-1868, TST-AGT-006)', () => {
  it('says each action in both locales', () => {
    expect(words(sentence(send(), 'en'), 'en')).toBe('Send $50.00 to Dana');
    expect(words(sentence(noRecipient(send({ kind: 'load' })), 'en'), 'en')).toBe('Add $50.00 to your purse');
    expect(words(sentence(noRecipient(send({ kind: 'card_purchase' })), 'en'), 'en')).toBe("Let your assistant's card buy something for $50.00");
    expect(words(sentence(unfreeze(), 'en'), 'en')).toBe('Unfreeze your card ending 0001');
    expect(words(sentence(cardChange({}), 'en'), 'en')).toBe('Set the daily limit on your card ending 0001 to $200.00');
    expect(words(sentence(unfreeze(), 'he'), 'he')).toContain('0001');
    const he = words(sentence(cardChange({}), 'he'), 'he')!;
    expect(he).toContain('0001');
    expect(he).toContain('200.00');
    expect(he).not.toContain('daily limit');
    expect(sentence(cardChange(), 'en').key).toBe('proposal.limitChange');
  });

  it('shows the limit now, or says there is none; an unfreeze has no limit line', () => {
    expect(words(limitNow(cardChange({ currentDailyLimit: usd('5000') }), 'en'), 'en')).toBe('Now: $50.00');
    expect(words(limitNow(cardChange({}), 'en'), 'en')).toBe('Your card has no daily limit now');
    expect(limitNow(unfreeze(), 'en')).toBeUndefined();
    expect(limitNow(cardChange(), 'en')).toBeUndefined();
    expect(limitNow({ ...cardChange({}), status: 'approved' }, 'en')).toBeUndefined();
  });

  it('a limit in another currency shows both currencies and says the new one replaces the old', () => {
    const p = cardChange({ dailyLimit: { minor: '30000', currency: 'ILS' }, currentDailyLimit: usd('5000') });
    const line = words(limitNow(p, 'en'), 'en')!;
    expect(line).toContain('$50.00 (USD)');
    expect(line).toContain('(ILS)');
    expect(line).toContain('300.00');
    expect(line).toContain('replaces');
    const he = words(limitNow(p, 'he'), 'he')!;
    expect(he).toContain('(USD)');
    expect(he).toContain('(ILS)');
  });

  it('takes the money from bigint: an amount past a number\'s precision is said exactly', () => {
    const big = usd('900719925474099301');
    expect(sentence(cardChange({ dailyLimit: big }), 'en').vars['amount']).toBe('$9,007,199,254,740,993.01');
    expect(limitNow(cardChange({ currentDailyLimit: big }), 'en')!.vars['amount']).toBe('$9,007,199,254,740,993.01');
  });

  it.each([
    ['a funder\'s lock', cardChange({ lockedByFunder: true })],
    ['no change to name', cardChange()],
    ['a limit with no amount', without(cardChange({}), 'dailyLimit')],
    ['an action this app does not know', cardChange({ action: 'close' as Change['action'] })],
  ])('with %s, approval is not offered and approve() makes no call; decline works', async (_name, p) => {
    const { model, approvals, declines } = setup([p]);
    await model.load();
    await model.open('i-card');
    expect(canApprove(model.store.get().current, NOW)).toBe(false);
    await model.approve();
    expect(approvals).toEqual([]);
    await model.decline();
    expect(declines).toEqual(['i-card']);
  });

  it('FORBIDDEN on a limit reads as the funder\'s lock and keeps the proposal, open to decline', async () => {
    const { model, approvals, declines } = setup([cardChange({})], { approveErrors: [new Problem('FORBIDDEN', 403)] });
    await model.load();
    await model.open('i-card');
    await model.approve();
    expect(model.store.get().current).toMatchObject({ id: 'i-card', status: 'pending', change: { lockedByFunder: true } });
    expect(model.store.get().error).toBeUndefined();
    await model.approve();
    expect(approvals).toHaveLength(1);
    await model.decline();
    expect(declines).toEqual(['i-card']);
  });

  it('FORBIDDEN on a send says nothing about a funder', async () => {
    const { model } = setup([send()], { approveErrors: [new Problem('FORBIDDEN', 403)] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    expect(model.store.get().error).toEqual({ key: 'common.error.generic' });
  });

  it.each([
    ['no answer', new TypeError('Network request failed')],
    ['a 500', new Problem('INTERNAL', 500)],
    ['a 503', new Problem('PROVIDER_UNAVAILABLE', 503)],
  ])('an approval with %s reads as unknown and the retry carries the same key', async (_name, failure) => {
    const { model, approvals } = setup([cardChange({})], { approveErrors: [failure] });
    await model.load();
    await model.open('i-card');
    await model.approve();
    expect(model.store.get()).toMatchObject({ error: { key: 'proposal.unknown' }, attemptKey: 'key-1' });
    expect(model.store.get().approved).toBeUndefined();
    await model.approve();
    expect(approvals.map((a) => a.key)).toEqual(['key-1', 'key-1']);
  });
});

/** A model over a server whose reads the test answers one by one. */
function scripted(first: MemberIntent, opts: { approve?: Error[]; decline?: Error } = {}) {
  const reads: (() => Promise<MemberIntent>)[] = [async () => first];
  const approvals: string[] = [];
  const errors = [...(opts.approve ?? [])];
  let got = 0;
  const proposals: ProposalsApi = {
    list: async () => ({ items: [first] }),
    get: async () => {
      got += 1;
      return (reads.shift() ?? (async () => first))();
    },
    async approve(id, key) {
      approvals.push(key);
      const e = errors.shift();
      if (e) throw e;
      return { id, kind: 'p2p', status: 'approved', expiresAt: first.expiresAt, summary: '' } as ApprovedIntent;
    },
    async decline(id) {
      if (opts.decline) throw opts.decline;
      return { ...first, id, status: 'rejected' };
    },
  };
  let n = 0;
  const model = createProposalModel({ proposals, newKey: () => `key-${++n}`, now: () => NOW });
  return { model, reads, approvals, gets: () => got };
}
const held = () => {
  let release!: (p: MemberIntent) => void;
  const promise = new Promise<MemberIntent>((r) => (release = r));
  return { read: () => promise, release };
};
const noAnswer = () => new TypeError('Network request failed');
const failedRead = async (): Promise<MemberIntent> => {
  throw noAnswer();
};
const decided = (status: MemberIntent['status']): MemberIntent => send({ status, decidedAt: at(-60_000) });

describe('M35 the state of an opened proposal (T-1868, TST-AGT-006)', () => {
  it('says what the status says, and expired only for expired', () => {
    expect(stateLine(send(), NOW, 'en')).toBeUndefined();
    expect(words(stateLine(send({ status: 'approved' }), NOW, 'en'), 'en')).toBe('This proposal was approved.');
    const timed = words(stateLine(decided('approved'), NOW, 'en'), 'en')!;
    expect(timed).toContain('This proposal was approved on ');
    expect(timed).toContain('2026');
    expect(words(stateLine(decided('rejected'), NOW, 'en'), 'en')).toBe('This proposal was declined.');
    expect(words(stateLine(decided('expired'), NOW, 'en'), 'en')).toBe('This proposal expired.');
    expect(words(stateLine(send({ expiresAt: at(-1) }), NOW, 'en'), 'en')).toBe('The time to decide has passed.');
  });

  it.each([
    ['no answer', noAnswer()],
    ['a 500', new Problem('INTERNAL', 500)],
  ])('after %s the proposal is read once: approved ends the attempt', async (_name, failure) => {
    const t1 = scripted(send(), { approve: [failure] });
    await t1.model.open('i-send');
    t1.reads.push(async () => decided('approved'));
    await t1.model.approve();
    expect(t1.gets()).toBe(2);
    expect(t1.model.store.get()).toMatchObject({ current: { status: 'approved' }, busy: false });
    expect(t1.model.store.get().error).toBeUndefined();
    expect(t1.model.store.get().attemptKey).toBeUndefined();
    expect(t1.model.store.get().approved).toBeUndefined();
    await t1.model.approve();
    expect(t1.approvals).toHaveLength(1);
  });

  it.each([
    ['still pending', async () => send()],
    ['a failed read', failedRead],
  ])('after no answer, %s keeps the unknown words and the key', async (_name, read) => {
    const t1 = scripted(send(), { approve: [noAnswer()] });
    await t1.model.open('i-send');
    t1.reads.push(read);
    await t1.model.approve();
    expect(t1.gets()).toBe(2);
    expect(t1.model.store.get()).toMatchObject({ current: { status: 'pending' }, error: { key: 'proposal.unknown' }, attemptKey: 'key-1' });
    await t1.model.approve();
    expect(t1.approvals).toEqual(['key-1', 'key-1']);
  });

  it('a slow read never overwrites a newer answer to the approval', async () => {
    const t1 = scripted(send(), { approve: [noAnswer()] });
    await t1.model.open('i-send');
    const slow = held();
    t1.reads.push(slow.read);
    const first = t1.model.approve();
    await Promise.resolve();
    await Promise.resolve();
    await t1.model.approve();
    slow.release(send());
    await first;
    expect(t1.model.store.get()).toMatchObject({ current: { status: 'approved' }, approved: { status: 'approved' } });
  });

  it('a read older than a later attempt never undoes what that attempt was told', async () => {
    const locked = cardChange({ lockedByFunder: false });
    const t1 = scripted(locked, { approve: [noAnswer(), new Problem('FORBIDDEN', 403)] });
    await t1.model.open('i-card');
    const slow = held();
    t1.reads.push(slow.read);
    const first = t1.model.approve();
    await Promise.resolve();
    await Promise.resolve();
    await t1.model.approve();
    slow.release(locked);
    await first;
    expect(t1.model.store.get().current?.change?.lockedByFunder).toBe(true);
  });

  it.each(['approve', 'decline'] as const)('a read made while %s is out never overwrites its answer', async (act) => {
    const t1 = scripted(send());
    await t1.model.open('i-send');
    const slow = held();
    t1.reads.push(slow.read);
    const deciding = t1.model[act]();
    const reading = t1.model.refresh();
    await deciding;
    slow.release(send());
    await reading;
    expect(t1.model.store.get().current?.status).toBe(act === 'approve' ? 'approved' : 'rejected');
  });

  it('a slow read never overwrites a newer read', async () => {
    const t1 = scripted(send());
    await t1.model.open('i-send');
    const slow = held();
    t1.reads.push(slow.read, async () => decided('approved'));
    const older = t1.model.refresh();
    await t1.model.refresh();
    slow.release(send());
    await older;
    expect(t1.model.store.get().current?.status).toBe('approved');
  });

  it('a slow open never overwrites the proposal opened after it', async () => {
    const t1 = scripted(send());
    const slow = held();
    t1.reads.length = 0;
    t1.reads.push(slow.read, async () => send({ id: 'i-two' }));
    const older = t1.model.open('i-send');
    await t1.model.open('i-two');
    slow.release(send());
    await older;
    expect(t1.model.store.get().current?.id).toBe('i-two');
  });

  it('an approval still unanswered after the proposal reads as approved leaves no unknown words', async () => {
    let fail!: (e: Error) => void;
    const current = [send(), decided('approved')];
    let reads = 0;
    const proposals: ProposalsApi = {
      list: async () => ({ items: [] }),
      get: async () => {
        const p = current[reads++];
        if (!p) throw noAnswer();
        return p;
      },
      approve: () => new Promise((_r, reject) => (fail = reject)),
      decline: async () => send(),
    };
    const model = createProposalModel({ proposals, newKey: () => 'key-1', now: () => NOW });
    await model.open('i-send');
    const approving = model.approve();
    await model.refresh();
    fail(noAnswer());
    await approving;
    expect(model.store.get().current?.status).toBe('approved');
    expect(model.store.get().error).toBeUndefined();
  });

  const conflict = () => new Problem('IDEMPOTENCY_CONFLICT', 409);
  it.each(['approve', 'decline'] as const)('a conflict on %s reads once and shows the state the server gives', async (act) => {
    const t1 = scripted(send(), { approve: [conflict()], decline: conflict() });
    await t1.model.open('i-send');
    t1.reads.push(async () => decided('rejected'));
    await t1.model[act]();
    expect(t1.gets()).toBe(2);
    expect(t1.model.store.get().current?.status).toBe('rejected');
    expect(t1.model.store.get().error).toBeUndefined();
  });

  it.each(['approve', 'decline'] as const)('a conflict on %s with a failed read says it could not confirm; still pending does not', async (act) => {
    const t1 = scripted(send(), { approve: [conflict(), conflict()], decline: conflict() });
    await t1.model.open('i-send');
    t1.reads.push(failedRead);
    await t1.model[act]();
    expect(t1.model.store.get().error).toEqual({ key: 'proposal.unconfirmed' });
    t1.reads.push(async () => send());
    await t1.model[act]();
    expect(t1.model.store.get().error).toEqual({ key: 'common.error.generic' });
    expect(t1.model.store.get().current?.status).toBe('pending');
  });
});

/** A model whose approval and decline answers the test releases by hand. */
function inFlight(proposals: MemberIntent[]) {
  const byId = new Map(proposals.map((p) => [p.id, p]));
  const out: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const later = <T,>(value: T) => new Promise<T>((resolve, reject) => out.push({ resolve: () => resolve(value), reject }));
  const reads: string[] = [];
  const api: ProposalsApi = {
    list: async () => ({ items: proposals }),
    get: async (id) => {
      reads.push(id);
      return byId.get(id)!;
    },
    approve: (id) => later({ id, kind: 'p2p', status: 'approved', expiresAt: byId.get(id)!.expiresAt, summary: '' } as ApprovedIntent),
    decline: (id) => later({ ...byId.get(id)!, status: 'rejected' as const }),
  };
  let n = 0;
  return { model: createProposalModel({ proposals: api, newKey: () => `key-${++n}`, now: () => NOW }), byId, out, reads };
}

describe('M35 what an answer may say (T-1868, TST-AGT-006)', () => {
  it.each([
    ['a dismissed passkey prompt', new PasskeyCancelled()],
    ['a device with no passkey', new NoPasskey()],
  ])('%s is not an unanswered approval: it asks for the passkey and reads nothing', async (_name, failure) => {
    const t1 = scripted(send(), { approve: [failure] });
    await t1.model.open('i-send');
    await t1.model.approve();
    expect(t1.model.store.get()).toMatchObject({ needsStepUp: true, busy: false, attemptKey: 'key-1' });
    expect(t1.model.store.get().error).toBeUndefined();
    expect(t1.gets()).toBe(1);
  });

  it.each([
    ['a dismissed passkey prompt', new PasskeyCancelled()],
    ['a device with no passkey', new NoPasskey()],
    ['a step-up refusal', new Problem('STEP_UP_REQUIRED', 401)],
  ])('after an unanswered attempt, %s keeps the unknown words', async (_name, failure) => {
    const t1 = scripted(send(), { approve: [noAnswer(), failure] });
    await t1.model.open('i-send');
    await t1.model.approve();
    await t1.model.approve();
    expect(t1.model.store.get()).toMatchObject({ needsStepUp: true, error: { key: 'proposal.unknown' }, attemptKey: 'key-1' });
    expect(t1.gets()).toBe(2);
  });

  it.each([
    ['approved', undefined],
    ['approved', noAnswer()],
    ['expired', undefined],
  ] as const)('a proposal read as %s while the passkey prompt is open keeps that state when the prompt is dismissed', async (status, earlier) => {
    const t1 = inFlight([send()]);
    await t1.model.open('i-send');
    if (earlier) {
      const first = t1.model.approve();
      t1.out.shift()!.reject(earlier);
      await first;
    }
    const deciding = t1.model.approve();
    t1.byId.set('i-send', decided(status));
    await t1.model.refresh();
    t1.out[0]!.reject(new PasskeyCancelled());
    await deciding;
    expect(t1.model.store.get()).toMatchObject({ current: { status }, needsStepUp: false, busy: false });
    expect(t1.model.store.get().error).toBeUndefined();
  });

  it('the decline words claim nothing about the money', () => {
    expect(t('proposal.declined', 'en')).toBe('Declined.');
    expect(t('proposal.declined', 'he')).toBe('נדחה.');
  });

  const other = () => send({ id: 'i-two' });
  it.each([
    ['approval succeeds', 'approve', undefined],
    ['approval goes unanswered', 'approve', noAnswer()],
    ['approval is refused', 'approve', new Problem('LIMIT_EXCEEDED', 422)],
    ['approval conflicts', 'approve', new Problem('IDEMPOTENCY_CONFLICT', 409)],
    ['approval asks for a passkey', 'approve', new Problem('STEP_UP_REQUIRED', 401)],
    ['approval finds nothing', 'approve', new Problem('NOT_FOUND', 404)],
    ['decline succeeds', 'decline', undefined],
    ['decline is refused', 'decline', new Problem('INTERNAL', 500)],
    ['decline conflicts', 'decline', new Problem('IDEMPOTENCY_CONFLICT', 409)],
  ] as const)('an answer for one proposal never shows on another: %s', async (_name, act, failure) => {
    const t1 = inFlight([send(), other()]);
    await t1.model.load();
    await t1.model.open('i-send');
    const deciding = t1.model[act]();
    await t1.model.open('i-two');
    const before = t1.model.store.get();
    if (failure) t1.out[0]!.reject(failure);
    else t1.out[0]!.resolve();
    await deciding;
    const after = t1.model.store.get();
    expect(after).toEqual({ ...before, busy: false, items: failure ? before.items : [other()] });
    expect(t1.reads).toEqual(['i-send', 'i-two']);
  });

  it('an answer that arrives while another proposal is still being read does not drop that read', async () => {
    const t1 = inFlight([send(), other()]);
    await t1.model.open('i-send');
    const deciding = t1.model.approve();
    const opening = t1.model.open('i-two');
    t1.out[0]!.resolve();
    await deciding;
    await opening;
    expect(t1.model.store.get().current?.id).toBe('i-two');
  });

  it('FORBIDDEN locks the proposal as last read, not as it was when the approval left', async () => {
    const t1 = inFlight([cardChange({ currentDailyLimit: usd('5000') })]);
    await t1.model.open('i-card');
    const deciding = t1.model.approve();
    t1.byId.set('i-card', cardChange({ currentDailyLimit: usd('7000') }));
    await t1.model.refresh();
    t1.out[0]!.reject(new Problem('FORBIDDEN', 403));
    await deciding;
    expect(t1.model.store.get().current?.change).toMatchObject({ currentDailyLimit: usd('7000'), lockedByFunder: true });
  });

  it.each([
    ['no recipient', noRecipient(send({ untrusted: {} }))],
    ['no name and no phone', send({ recipient: { partyId: 'p-x' }, untrusted: {} })],
    ['a blank name and no phone', send({ recipient: { partyId: 'p-x' }, untrusted: { recipientName: '  ' } })],
  ])('a send with %s is Decline only', async (_name, p) => {
    const { model, approvals, declines } = setup([p]);
    await model.open('i-send');
    expect(canApprove(model.store.get().current, NOW)).toBe(false);
    expect(words(sentence(p, 'en'), 'en')).toBe('Send $50.00');
    await model.approve();
    expect(approvals).toEqual([]);
    await model.decline();
    expect(declines).toEqual(['i-send']);
  });
});

// T-1895: an approved send is said to be sent only once it settled, and a waiting one says until when it waits.
type SendTransfer = NonNullable<MemberIntent['transfer']>;
const UNTIL = '2026-11-01T11:00:00.000Z';
const moved = (state: SendTransfer['state'], over: Partial<SendTransfer> = {}): SendTransfer => ({ id: 't-1', state, ...over });
const approvedSend = (transfer?: SendTransfer): MemberIntent => send({ status: 'approved', decidedAt: at(-60_000), ...(transfer ? { transfer } : {}) });
const until = (locale: 'en' | 'he') => new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US');

describe('M35 where an approved send\'s money is (T-1895, TST-AGT-006)', () => {
  it('a settled send was sent, in both languages', () => {
    const p = approvedSend(moved('settled'));
    expect(words(sendLine(p, p.transfer, 'en'), 'en')).toBe('Done. $50.00 was sent to Dana.');
    // The money is the formatter's own, the same string the proposal's sentence says.
    expect(words(sendLine(p, p.transfer, 'he'), 'he')).toBe(`בוצע. ${sentence(p, 'he').vars['amount']} נשלחו אל Dana.`);
    expect(stateLine(p, NOW, 'en')).toEqual(sendLine(p, p.transfer, 'en'));
    expect(stateLine(p, NOW, 'he')).toEqual(sendLine(p, p.transfer, 'he'));
  });

  it('a waiting send says until when it is held, in both languages, and never that it was sent', () => {
    const p = approvedSend(moved('pending_hold', { holdReleasesAt: UNTIL }));
    expect(words(sendLine(p, p.transfer, 'en'), 'en')).toBe(`Approved. $50.00 to Dana is on hold until ${until('en')}.`);
    expect(words(sendLine(p, p.transfer, 'he'), 'he')).toBe(`אושר. ${sentence(p, 'he').vars['amount']} אל Dana מוחזקים עד ${until('he')}.`);
    expect(stateLine(p, NOW, 'en')).toEqual(sendLine(p, p.transfer, 'en'));
  });

  it.each([
    ['created'], ['submitted'], ['pending'], ['reversed'], ['cancelled'], ['pending_hold'],
  ] as const)('a send that is %s with no time to go by says only that it was approved', (state) => {
    const p = approvedSend(moved(state));
    expect(sendLine(p, p.transfer, 'en')).toBeUndefined();
    expect(words(stateLine(p, NOW, 'en'), 'en')).toContain('This proposal was approved on ');
    expect(words(stateLine(p, NOW, 'he'), 'he')).toContain('ההצעה הזו אושרה');
  });

  it('a release time on a send that no longer waits is not said', () => {
    const p = approvedSend(moved('cancelled', { holdReleasesAt: UNTIL }));
    expect(sendLine(p, p.transfer, 'en')).toBeUndefined();
  });

  it('T-2107: a failed send did not go through, in both languages, with or without somebody to name', () => {
    const nameless = { ...approvedSend(moved('failed', { holdReleasesAt: UNTIL })), recipient: { partyId: 'p-x' }, untrusted: {} };
    const { amount: _none, ...unpriced } = approvedSend(moved('failed'));
    for (const p of [approvedSend(moved('failed')), nameless, unpriced]) {
      expect(words(sendLine(p, p.transfer, 'en'), 'en')).toBe('Approved, but the send did not go through.');
      expect(words(sendLine(p, p.transfer, 'he'), 'he')).toBe('אושר, אבל השליחה לא עברה.');
      expect(stateLine(p, NOW, 'en')).toEqual(sendLine(p, p.transfer, 'en'));
    }
    const load = { ...approvedSend(moved('failed')), kind: 'load' as const };
    expect(sendLine(load, load.transfer, 'en')).toBeUndefined();
  });

  it('with no transfer, nobody to name, or no amount, the general words stay', () => {
    expect(sendLine(approvedSend(), undefined, 'en')).toBeUndefined();
    expect(words(stateLine(approvedSend(), NOW, 'en'), 'en')).toContain('This proposal was approved on ');
    const nameless = { ...approvedSend(moved('settled')), recipient: { partyId: 'p-x' }, untrusted: {} };
    expect(sendLine(nameless, nameless.transfer, 'en')).toBeUndefined();
    const { amount: _none, ...unpriced } = approvedSend(moved('settled'));
    expect(sendLine(unpriced, unpriced.transfer, 'en')).toBeUndefined();
  });

  it('only a send is said to be sent', () => {
    for (const kind of ['load', 'card_purchase', 'limit_change'] as const) {
      const p = { ...approvedSend(moved('settled')), kind };
      expect(sendLine(p, p.transfer, 'en')).toBeUndefined();
    }
  });

  it('only an approved proposal speaks of its transfer', () => {
    for (const status of ['pending', 'rejected', 'expired'] as const) {
      const p = send({ status, transfer: moved('settled') });
      expect(stateLine(p, NOW, 'en')?.key).not.toBe('proposal.sent');
    }
  });
});

describe('consent and recovery hold (T-1755, REQ-AUTH-003)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const gatedBy = (code: 'CONSENT_REQUIRED' | 'RECOVERY_HOLD') => new ApiError(ERROR_CODES[code], { type: 'about:blank', title: code, status: ERROR_CODES[code], code, ...(code === 'RECOVERY_HOLD' ? { restrictedUntil: UNTIL } : {}) } as ApiProblem);
  const until = new Date(UNTIL).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const consentAt = (back: string) => `/(auth)/consent?returnTo=${encodeURIComponent(back)}`;
  function helper() {
    const gate = createConsentGate();
    const router = memoryRouter('/here');
    return { gate, router, refusals: createRefusals({ gate, router, locale: 'en' }) };
  }
  const BACK = '/settings/assistants/proposal?id=i-send';

  async function opened(opts: Parameters<typeof setup>[1]) {
    const s = setup([send()], opts);
    await s.model.load();
    await s.model.open('i-send');
    const kept = () => {
      const x = s.model.store.get();
      return [x.current, x.preview, x.items, x.approved, x.busy, x.needsStepUp, x.notice];
    };
    return { ...s, kept };
  }

  it('a consent owed goes to the consent screen once and keeps the proposal; pressed again after, it is approved under the same key', async () => {
    const h = helper();
    const w = await opened({ refusals: h.refusals, approveErrors: [gatedBy('CONSENT_REQUIRED')] });
    const before = w.kept();
    await w.model.approve();
    expect(w.kept()).toEqual(before);
    expect([w.model.store.get().error, w.approvals.length]).toEqual([undefined, 1]);
    expect(h.gate.get()).toEqual({ pending: true, returnTo: BACK });
    expect(h.router.history).toEqual([consentAt(BACK)]);
    h.gate.set({ pending: false });
    await w.model.approve();
    expect(w.approvals.map((a) => a.key)).toEqual(['key-1', 'key-1']);
    expect(w.model.store.get().approved).toMatchObject({ status: 'approved' });
  });

  it('a recovery hold reads as the hold sentence and keeps the proposal', async () => {
    const h = helper();
    const w = await opened({ refusals: h.refusals, approveErrors: [gatedBy('RECOVERY_HOLD')] });
    const before = w.kept();
    await w.model.approve();
    expect(w.kept()).toEqual(before);
    expect(w.model.store.get().error).toEqual({ key: 'common.recoveryHold', vars: { until } });
    expect([w.approvals.length, h.gate.get().pending, h.router.history]).toEqual([1, false, ['/here']]);
  });

  it.each([
    ['an unfreeze', unfreeze()],
    ['a raise', cardChange({ currentDailyLimit: usd('5000') })],
  ] as const)('T-2123 %s refused in the recovery hold reads as the hold sentence and leaves the proposal open', async (_what, change) => {
    const h = helper();
    const s = setup([change], { refusals: h.refusals, approveErrors: [gatedBy('RECOVERY_HOLD')] });
    await s.model.load();
    await s.model.open(change.id);
    await s.model.approve();
    expect(s.approvals).toHaveLength(1);
    expect(s.model.store.get()).toMatchObject({ error: { key: 'common.recoveryHold', vars: { until } }, busy: false, needsStepUp: false, approved: undefined, current: { status: 'pending' }, items: [{ id: change.id }] });
  });

  it('the step-up stays the screen\'s own business', async () => {
    const h = helper();
    const w = await opened({ refusals: h.refusals, approveErrors: [new Problem('STEP_UP_REQUIRED', 401)] });
    await w.model.approve();
    expect([w.model.store.get().needsStepUp, h.router.history]).toEqual([true, ['/here']]);
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('%s that arrives after the screen was left moves nobody and reads as refused; back on the screen, a press has its next step', async (code) => {
    const h = helper();
    let leave = () => {};
    const w = await opened({ refusals: h.refusals, approveErrors: [gatedBy(code), gatedBy(code)], onApprove: () => leave() });
    leave = w.model.attach();
    await w.model.approve();
    expect([h.gate.get(), h.router.history]).toEqual([{ pending: false }, ['/here']]);
    const x = w.model.store.get();
    expect([x.error, x.approved, x.busy, x.current?.status, x.items.length]).toEqual([{ key: 'common.error.generic' }, undefined, false, 'pending', 1]);
    leave = () => {};
    w.model.attach();
    await w.model.approve();
    expect(code === 'CONSENT_REQUIRED' ? h.router.history : w.model.store.get().error).toEqual(code === 'CONSENT_REQUIRED' ? [consentAt(BACK)] : { key: 'common.recoveryHold', vars: { until } });
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('without the helper %s is answered in the screen\'s own words', async (code) => {
    const w = await opened({ approveErrors: [gatedBy(code)] });
    await w.model.approve();
    expect(w.model.store.get()).toMatchObject({ busy: false, error: { key: 'common.error.generic' } });
  });
});

// T-1276 (REQ-AGT-006): the proposal screen offers Approve only where it can be answered, and says what a load came to.
describe('proposal screen, no dead ends (T-1276)', () => {
  const view = (model: ReturnType<typeof createProposalModel>) => renderToStaticMarkup(createElement(ProposalView, { model }));
  const written = (words: string) => renderToStaticMarkup(createElement('i', null, words)).slice(3, -4);
  const has = (html: string, id: string) => html.includes(`data-testid="${id}"`);
  // The view reads the clock of the app, so the proposals here are far from their deadline.
  const later = '2099-01-01T00:00:00Z';
  const of = (kind: MemberIntent['kind']) => (kind === 'send' ? send({ expiresAt: later }) : noRecipient(send({ kind, expiresAt: later, ...(kind === 'card_purchase' ? { approvalValidMinutes: 10 } : {}) })));
  function server(p: MemberIntent, over: Partial<ProposalsApi> = {}, deps: Partial<ProposalDeps> = {}) {
    const calls: string[] = [];
    const proposals: ProposalsApi = {
      list: async () => ({ items: [p] }),
      get: async () => p,
      approve: async (id) => (calls.push('approve'), { id, kind: 'p2p', status: 'approved', expiresAt: p.expiresAt, summary: '' } as ApprovedIntent),
      decline: async () => (calls.push('decline'), { ...p, status: 'rejected' }),
      ...over,
    };
    return { model: createProposalModel({ proposals, newKey: () => 'key-1', now: () => NOW, ...deps }), calls };
  }

  type Load = NonNullable<ApprovedIntent['load']>;
  const amount = { minor: '5000', currency: 'USD' } as const;
  it.each([
    ['settled', {}, 'proposal.loadAdded'],
    ['processing', {}, 'proposal.approvedLoad'],
    ['created', {}, 'proposal.approvedLoad'],
    ['failed', {}, 'proposal.loadFailed'],
    ['requires_action', {}, 'proposal.loadNeedsStep'],
    ['on_hold', {}, 'proposal.loadOnHold'],
    ['on_hold', { holdUntil: '2026-11-06' }, 'proposal.loadOnHoldUntil'],
  ] as const)('an approved load that is %s %o says just that', async (state, over, key) => {
    const load: Load = { id: 'l-1', state, amount, ...over };
    const w = server(of('load'), { approve: async (id) => ({ id, kind: 'load', status: 'approved', expiresAt: later, summary: '', load }) as ApprovedIntent });
    await w.model.open('i-send');
    await w.model.approve();
    const date = new Date('2026-11-06T00:00:00Z').toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const html = view(w.model);
    expect(has(html, 'proposal-done')).toBe(true);
    expect(html).toContain(written(t(key, 'en', { amount: '$50.00', date })));
    if (state !== 'processing' && state !== 'created') expect(html).not.toContain('is being added');
    if (state !== 'settled' && state !== 'processing' && state !== 'created') expect(html).not.toContain('Done.');
    expect(t(key, 'he', { amount: '$50.00', date })).not.toBe(t(key, 'en', { amount: '$50.00', date }));
  });

  const flag = { send: 'p2p.enabled', load: 'wallet.enabled', card_purchase: 'card.agentic' } as const;
  it.each(['send', 'load', 'card_purchase'] as const)('a %s whose flag is off is Decline only', async (kind) => {
    const w = server(of(kind), {}, { capabilities: async () => ({ features: { [flag[kind]]: false } }) });
    await w.model.open('i-send');
    const html = view(w.model);
    expect([has(html, 'proposal-approve'), has(html, 'proposal-decline'), has(html, 'proposal-off'), has(html, 'proposal-minutes')]).toEqual([false, true, true, false]);
    await w.model.approve();
    await w.model.decline();
    expect(w.calls).toEqual(['decline']);
  });

  it.each([
    ['on', async () => ({ features: { 'p2p.enabled': true } })],
    ['not readable', async () => Promise.reject(new Error('boom'))],
  ])('with the flags %s Approve is there', async (_name, capabilities) => {
    const w = server(of('send'), {}, { capabilities });
    await w.model.open('i-send');
    const html = view(w.model);
    expect([has(html, 'proposal-approve'), has(html, 'proposal-off')]).toEqual([true, false]);
  });

  it.each([
    ['FEATURE_OFF', 404, 'proposal-off'],
    ['AGENT_NOT_ALLOWED', 403, 'proposal-error'],
  ])('after %s only Decline is left, with the reason', async (code, status, reason) => {
    const w = server(of('send'), { approve: async () => Promise.reject(new Problem(code, status)) });
    await w.model.open('i-send');
    await w.model.approve();
    const html = view(w.model);
    expect([has(html, 'proposal-approve'), has(html, 'proposal-decline'), has(html, reason)]).toEqual([false, true, true]);
    expect(html).not.toContain(written(t('common.error.unavailable', 'en')));
    await w.model.decline();
    expect(w.calls).toEqual(['decline']);
  });

  it('a refusal for a flag that is off, after an approval with no answer, shows what the server has', async () => {
    const errors: Error[] = [noAnswer(), new Problem('FEATURE_OFF', 404)];
    let reads = 0;
    const p = of('send');
    const w = server(p, {
      // Opening reads it; the read after the unanswered attempt fails; the next one finds it approved.
      get: async () => ((reads += 1) === 1 ? p : reads === 2 ? Promise.reject(noAnswer()) : { ...p, status: 'approved' }),
      approve: async () => Promise.reject(errors.shift()),
    });
    await w.model.open('i-send');
    await w.model.approve();
    await w.model.approve();
    expect(w.model.store.get().current?.status).toBe('approved');
    expect(has(view(w.model), 'proposal-off')).toBe(false);
  });

  it('a flag read that answers after a refresh still closes Approve', async () => {
    let answer!: () => void;
    const w = server(of('send'), {}, { capabilities: () => new Promise((r) => (answer = () => r({ features: { 'p2p.enabled': false } }))) });
    const opening = w.model.open('i-send');
    await Promise.resolve();
    await w.model.refresh();
    answer();
    await opening;
    expect(has(view(w.model), 'proposal-approve')).toBe(false);
  });

  it('an assistant that lost its access is said to have lost it, with no word on who removed it', () => {
    expect(t('proposal.revoked', 'en')).toBe("This assistant's access was removed, so its proposal can no longer be approved.");
    expect(t('proposal.revoked', 'he')).toBe('הגישה של העוזר הזה הוסרה, ולכן אי אפשר לאשר את ההצעה שלו.');
  });

  it('what closed Approve on one proposal does not follow to the next', async () => {
    let off = true;
    const w = server(of('send'), {}, { capabilities: async () => ({ features: { 'p2p.enabled': !off } }) });
    await w.model.open('i-send');
    off = false;
    await w.model.open('i-send');
    expect(has(view(w.model), 'proposal-approve')).toBe(true);
  });

  it.each([
    ['the list', undefined],
    ['the list and the linked proposal', 'i-send'],
  ])('when %s could not be read, the screen offers Try again and does not say nothing is waiting', async (_name, id) => {
    let down = true;
    const read = async <T,>(value: T) => (down ? Promise.reject(noAnswer()) : value);
    const p = of('send');
    const w = server(p, { list: () => read({ items: [p] }), get: () => read(p) });
    await w.model.load();
    if (id) await w.model.open(id);
    const html = view(w.model);
    expect(html).toContain(t('common.retry', 'en'));
    expect(has(html, 'proposal-none')).toBe(false);
    down = false;
    await w.model.load();
    expect(view(w.model)).not.toContain(t('common.retry', 'en'));
    expect(has(view(w.model), 'proposal-row-i-send')).toBe(true);
  });

  it('a linked proposal that could not be read, with nothing listed, offers Try again too', async () => {
    const w = server(of('send'), { list: async () => ({ items: [] }), get: async () => Promise.reject(noAnswer()) });
    await w.model.load();
    await w.model.open('i-send');
    const html = view(w.model);
    expect(html).toContain(t('common.retry', 'en'));
    expect(has(html, 'proposal-none')).toBe(false);
  });
});

// T-2107: a send the server answers `send_ended` can never be sent under this proposal, so only Decline is left.
describe('a proposal whose send ended (T-2107, TST-AGT-006)', () => {
  const refused = (code: keyof typeof ERROR_CODES, extra: Record<string, unknown> = {}) => new ApiError(ERROR_CODES[code], { type: 'about:blank', title: code, status: ERROR_CODES[code], code, ...extra } as ApiProblem);

  it.each([
    ['INSUFFICIENT_FUNDS', 'proposal.insufficient'],
    ['LIMIT_EXCEEDED', 'proposal.limit'],
    ['IDEMPOTENCY_CONFLICT', undefined],
  ] as const)('%s with send_ended says why, says it cannot be sent, and leaves Decline only', async (code, key) => {
    const { model, approvals, declines } = setup([send()], { approveErrors: [refused(code, { reason: 'send_ended' })] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    expect(model.store.get()).toMatchObject({ busy: false, declineOnly: true, needsStepUp: false, ended: { key: 'proposal.sendEnded' }, current: { status: 'pending' } });
    // A conflict has no words of its own to add: "try again" would contradict the ended line.
    expect(model.store.get().error?.key).toBe(key);
    await model.approve();
    expect(approvals).toHaveLength(1);
    await model.decline();
    expect(declines).toEqual(['i-send']);
  });

  it.each(['INSUFFICIENT_FUNDS', 'LIMIT_EXCEEDED'] as const)('%s without the reason leaves Approve', async (code) => {
    const { model, approvals } = setup([send()], { approveErrors: [refused(code)] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    expect(model.store.get().declineOnly).toBeUndefined();
    expect(model.store.get().ended).toBeUndefined();
    await model.approve();
    expect(approvals).toHaveLength(2);
  });

  it('what ended on one proposal does not follow to the next one opened', async () => {
    const { model } = setup([send(), send({ id: 'i-two' })], { approveErrors: [refused('INSUFFICIENT_FUNDS', { reason: 'send_ended' })] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    await model.open('i-two');
    expect(model.store.get().ended).toBeUndefined();
    expect(model.store.get().declineOnly).toBeUndefined();
  });

  it('the line is in both languages', () => {
    expect(t('proposal.sendEnded', 'en')).toBe('This proposal can no longer be sent. You can ask your assistant for a new one.');
    expect(t('proposal.sendEnded', 'he')).toBe('אי אפשר יותר לשלוח את ההצעה הזו. אפשר לבקש מהעוזר הצעה חדשה.');
  });
});

// A proposal's answer says nothing of the card's status: what it holds is what can be shown.
describe('TST-CRD-009 a card proposal and its digits (T-2138)', () => {
  it('with no digits in the answer, the card is your new card, in both languages', () => {
    const open = without(unfreeze(), 'cardLast4');
    const limit = without(cardChange({}), 'cardLast4');
    expect(words(sentence(open, 'en'), 'en')).toBe('Unfreeze your new card');
    expect(words(sentence(limit, 'en'), 'en')).toBe('Set the daily limit on your new card to $200.00');
    expect(words(sentence(open, 'he'), 'he')).toBe('ביטול ההקפאה של הכרטיס החדש שלכם');
    expect(words(sentence(limit, 'he'), 'he')).toContain('בכרטיס החדש שלכם');
    expect(words(sentence(limit, 'he'), 'he')).toContain('200.00');
  });

  it('with digits in the answer, they are said', () => {
    expect(words(sentence(cardChange({ action: 'unfreeze', cardLast4: '4242' }), 'en'), 'en')).toBe('Unfreeze your card ending 4242');
    expect(words(sentence(cardChange({ cardLast4: '4242' }), 'en'), 'en')).toBe('Set the daily limit on your card ending 4242 to $200.00');
  });
});

// T-2243: a card change the server answers 422 is over, and the next press is a new request. One that moves money keeps its key.
describe('a card change that another change overtook (T-2243, TST-AGT-006, TST-CRD-004, TST-CRD-005)', () => {
  const unavailable = () => new Problem('PROVIDER_UNAVAILABLE', 503);
  const refused = () => new Problem('VALIDATION_FAILED', 422);

  it.each([
    ['an unfreeze', unfreeze()],
    ['a new daily limit', cardChange({})],
  ] as const)('%s: a 503 keeps the key, a 422 ends the attempt, and the next press is a new request', async (_name, p) => {
    const { model, approvals } = setup([p], { approveErrors: [unavailable(), refused()] });
    await model.load();
    await model.open('i-card');
    await model.approve();
    await model.approve();
    expect(model.store.get()).toMatchObject({ current: { status: 'pending' }, error: { key: 'common.error.generic' }, busy: false, attemptKey: undefined, items: [{ id: 'i-card' }] });
    await model.approve();
    expect(approvals.map((a) => a.key)).toEqual(['key-1', 'key-1', 'key-2']);
    expect(model.store.get().approved).toMatchObject({ status: 'approved' });
  });

  it.each([
    ['a send', send()],
    ['a load', noRecipient(send({ kind: 'load' }))],
    ['a card purchase', noRecipient(send({ kind: 'card_purchase' }))],
  ] as const)('%s keeps its key through a 422', async (_name, p) => {
    const { model, approvals } = setup([p], { approveErrors: [refused(), refused()] });
    await model.load();
    await model.open('i-send');
    await model.approve();
    await model.approve();
    await model.approve();
    expect(approvals.map((a) => a.key)).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('a 422 for a proposal no longer on the screen changes nothing', async () => {
    const two = { ...cardChange({}), id: 'i-card-two' };
    const t1 = inFlight([cardChange({}), two]);
    await t1.model.load();
    await t1.model.open('i-card');
    const deciding = t1.model.approve();
    await t1.model.open('i-card-two');
    const before = t1.model.store.get();
    t1.out[0]!.reject(refused());
    await deciding;
    expect(t1.model.store.get()).toEqual({ ...before, busy: false });
  });
});
