// The invites a member sent (T-1757): each state is listed newest first; "Send now" is offered for a claimable one only, claims it
// once and opens the ordinary send at its next step with the recipient and the amount hint; nothing here sends.
import { describe, expect, it, vi } from 'vitest';
import type { PayApi, RecipientInvite, RecipientInviteClaim } from '../../src/api.ts';
import { createConsentGate } from '../../src/consent.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createInvitesModel, hasInvites } from './invites.model.ts';
import { createPayModel, seedFromAddress } from './pay.model.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const BOB = '22222222-2222-7222-8222-222222222222';
const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, status, ...extra });

const invite = (id: string, status: RecipientInvite['status'], over: Partial<RecipientInvite> = {}): RecipientInvite => ({ id, status, createdAt: '2026-12-01T09:00:00Z', expiresAt: '2026-12-15T09:00:00Z', ...over });
const claimable = invite('inv-ready', 'claimable', { amountHint: { minor: '12000', currency: 'USD' }, category: 'soldier' });

interface Fake {
  items?: RecipientInvite[];
  /** What a claim answers for the recipient. */
  recipient?: Partial<RecipientInviteClaim['recipient']>;
  claim?: (id: string) => Promise<RecipientInviteClaim>;
  claimFails?: unknown;
  listFails?: unknown;
  features?: Record<string, boolean>;
}

function setup(opts: Fake = {}) {
  let items = opts.items ?? [claimable];
  let listFails = opts.listFails;
  let claimFails = opts.claimFails;
  const claims: string[] = [];
  const lists: number[] = [];
  const list = async () => {
    lists.push(1);
    if (listFails) throw listFails;
    return { items };
  };
  const claim = async (id: string): Promise<RecipientInviteClaim> => {
    claims.push(id);
    if (claimFails) throw claimFails;
    if (opts.claim) return opts.claim(id);
    const recipient = { partyId: BOB, canReceive: true, ...opts.recipient };
    const found = items.find((i) => i.id === id)!;
    return { invite: { ...found, status: recipient.canReceive ? 'claimed' : found.status }, recipient };
  };
  const send = vi.fn();
  const router = memoryRouter('/pay/invites');
  const gate = createConsentGate();
  const pay = createPayModel({ pay: { send } as unknown as PayApi, router, newKey: () => 'key-12345678', now: () => new Date('2026-12-02T09:00:00Z'), me: ME, capabilities: async () => ({ features: opts.features ?? {} }) });
  const model = createInvitesModel({ invites: { list, claim }, pay, router, gate });
  return {
    model,
    pay,
    router,
    gate,
    claims,
    lists,
    send,
    serve: (next: RecipientInvite[]) => void (items = next),
    failList: (e: unknown) => void (listFails = e),
    failClaim: (e: unknown) => void (claimFails = e),
  };
}

const amountAt = (router: ReturnType<typeof memoryRouter>) => {
  const url = new URL(router.current(), 'https://app.example.test');
  return { path: url.pathname, seed: seedFromAddress(Object.fromEntries(url.searchParams)) };
};
const rows = (f: ReturnType<typeof setup>) => f.model.store.get().items.map((i) => [i.id, i.status]);

describe('invites I sent (T-1757)', () => {
  it('lists each state, newest first', async () => {
    const at = (d: number) => ({ createdAt: `2026-12-0${d}T09:00:00Z` });
    const f = setup({ items: [invite('a', 'open', at(1)), invite('b', 'claimable', at(4)), invite('c', 'claimed', at(3)), invite('d', 'expired', at(2))] });
    expect(f.model.store.get().mode).toBe('loading');
    await f.model.load();
    expect(f.model.store.get().mode).toBe('ready');
    expect(rows(f)).toEqual([
      ['b', 'claimable'],
      ['c', 'claimed'],
      ['d', 'expired'],
      ['a', 'open'],
    ]);
  });

  it('sends now only for a claimable invite', async () => {
    const f = setup({ items: [invite('a', 'open'), invite('c', 'claimed'), invite('d', 'expired')] });
    await f.model.load();
    for (const id of ['a', 'c', 'd', 'not-listed']) await f.model.sendNow(id);
    expect(f.claims).toEqual([]);
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('claims once and opens the amount step with the recipient and the hint, sending nothing', async () => {
    const f = setup();
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(amountAt(f.router)).toEqual({ path: '/pay/amount', seed: { recipient: BOB, amountText: '120.00', currency: 'USD' } });
    expect(rows(f)).toEqual([['inv-ready', 'claimed']]);
    await f.model.sendNow('inv-ready');
    expect(f.claims).toEqual(['inv-ready']);
    expect(f.router.history).toHaveLength(2);
    expect(f.model.store.get().busy).toBe(false);
    expect(f.pay.store.get().confirmKey).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('an invite with no amount hint opens with none, whatever the one before it carried', async () => {
    const f = setup({ items: [claimable, invite('bare', 'claimable')] });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    await f.model.sendNow('bare');
    expect(amountAt(f.router)).toEqual({ path: '/pay/amount', seed: { recipient: BOB } });
    expect(f.router.current()).not.toContain('120');
  });

  it('with the send wizard on it opens that step first', async () => {
    const f = setup({ features: { 'phase1.recipientContext': true, 'phase1.sendWizard': true } });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(amountAt(f.router)).toEqual({ path: '/pay/who', seed: { recipient: BOB, amountText: '120.00', currency: 'USD' } });
    expect(f.send).not.toHaveBeenCalled();
  });

  it('a second tap while one is out does nothing', async () => {
    let answer: (v: RecipientInviteClaim) => void = () => undefined;
    const f = setup({ items: [claimable, invite('other', 'claimable')], claim: () => new Promise((resolve) => (answer = resolve)) });
    await f.model.load();
    const first = f.model.sendNow('inv-ready');
    expect(f.model.store.get().busy).toBe(true);
    await f.model.sendNow('inv-ready');
    await f.model.sendNow('other');
    expect(f.claims).toEqual(['inv-ready']);
    answer({ invite: { ...claimable, status: 'claimed' }, recipient: { partyId: BOB, canReceive: true } });
    await first;
    expect(f.router.history).toHaveLength(2);
  });

  it('opens nothing when the member left the screen before the claim answered', async () => {
    let answer: (v: RecipientInviteClaim) => void = () => undefined;
    const f = setup({ claim: () => new Promise((resolve) => (answer = resolve)) });
    await f.model.load();
    const out = f.model.sendNow('inv-ready');
    f.model.leave();
    answer({ invite: { ...claimable, status: 'claimed' }, recipient: { partyId: BOB, canReceive: true } });
    await out;
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('a refusal answered after the screen is gone moves the member nowhere', async () => {
    let refuse = (): void => undefined;
    const f = setup({ claim: () => new Promise((_, reject) => (refuse = () => reject(problem('CONSENT_REQUIRED', 403)))) });
    await f.model.load();
    const out = f.model.sendNow('inv-ready');
    f.model.leave();
    refuse();
    await out;
    expect(f.router.history).toEqual(['/pay/invites']);
    expect(f.gate.get().pending).toBe(false);
  });

  it('a recipient who cannot receive is said so, the send stays closed and the invite can be opened again', async () => {
    const f = setup({ recipient: { canReceive: false, displayName: 'Bob\u202e\nE.' } });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(f.model.store.get().error).toEqual({ key: 'pay.invites.cannotReceiveNamed', vars: { name: '\u2068Bob E.\u2069' } });
    expect(rows(f)).toEqual([['inv-ready', 'claimable']]);
    await f.model.sendNow('inv-ready');
    expect(f.claims).toEqual(['inv-ready', 'inv-ready']);
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('a 404 reads the same way', async () => {
    const f = setup({ claimFails: problem('NOT_FOUND', 404) });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(f.model.store.get()).toMatchObject({ off: false, busy: false, error: { key: 'pay.invites.cannotReceive' } });
    expect(rows(f)).toEqual([['inv-ready', 'claimable']]);
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('a 409 loads the list again', async () => {
    const f = setup({ claimFails: problem('IDEMPOTENCY_CONFLICT', 409) });
    await f.model.load();
    f.serve([{ ...claimable, status: 'expired' }]);
    await f.model.sendNow('inv-ready');
    expect(f.lists).toHaveLength(2);
    expect(rows(f)).toEqual([['inv-ready', 'expired']]);
    expect(f.model.store.get().error).toBeUndefined();
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('a 409 whose reload fails is a plain error, and nothing opens', async () => {
    const f = setup({ claimFails: problem('IDEMPOTENCY_CONFLICT', 409) });
    await f.model.load();
    f.failList(new Error('offline'));
    await f.model.sendNow('inv-ready');
    expect(f.model.store.get()).toMatchObject({ busy: false, error: { key: 'common.error.generic' } });
    expect(f.router.history).toEqual(['/pay/invites']);
  });

  it('a consent owed goes to the consent screen with the way back here', async () => {
    const f = setup({ claimFails: problem('CONSENT_REQUIRED', 403) });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(f.gate.get()).toEqual({ pending: true, returnTo: '/pay/invites' });
    expect(f.router.current()).toContain('consent');
    expect(f.model.store.get()).toMatchObject({ busy: false, error: undefined });
  });

  it('a recovery hold is said, and the invite stays to press again', async () => {
    const f = setup({ claimFails: problem('RECOVERY_HOLD', 403) });
    await f.model.load();
    await f.model.sendNow('inv-ready');
    expect(f.model.store.get()).toMatchObject({ busy: false, error: { key: 'common.recoveryHold.noTime' } });
    expect(rows(f)).toEqual([['inv-ready', 'claimable']]);
    expect(f.router.history).toEqual(['/pay/invites']);
    f.failClaim(undefined);
    await f.model.sendNow('inv-ready');
    expect(f.router.history).toHaveLength(2);
  });

  it('reads off when the API says the feature is off, on the list or on a claim', async () => {
    const listOff = setup({ listFails: problem('FEATURE_OFF', 404) });
    await listOff.model.load();
    expect(listOff.model.store.get()).toMatchObject({ off: true, items: [], error: undefined });
    const claimOff = setup({ claimFails: problem('FEATURE_OFF', 404) });
    await claimOff.model.load();
    await claimOff.model.sendNow('inv-ready');
    expect(claimOff.model.store.get()).toMatchObject({ off: true, items: [], busy: false, error: undefined });
    expect(claimOff.router.history).toEqual(['/pay/invites']);
  });

  it('a list that cannot be read is an error, never an empty list', async () => {
    const f = setup({ listFails: new Error('offline') });
    await f.model.load();
    expect(f.model.store.get()).toMatchObject({ mode: 'error', error: { key: 'common.error.generic' } });
  });

  it('pay home has its row only with an answer that has items', async () => {
    expect(await hasInvites({ list: async () => ({ items: [claimable] }) })).toBe(true);
    expect(await hasInvites({ list: async () => ({ items: [] }) })).toBe(false);
    expect(await hasInvites({ list: async () => Promise.reject(problem('FEATURE_OFF', 404)) })).toBe(false);
  });
});
