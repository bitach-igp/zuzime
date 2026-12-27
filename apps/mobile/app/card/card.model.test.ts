// Card view model (T-0408): not yet issued, the frozen banner, locked-by-funder reasons, a shipped
// physical card with tracking, activation, and freeze-and-replace for a lost card. KYC paths live in
// (auth)/kyc.model.test.ts.
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import type { Card, CardsApi, ShipTo } from '../../src/api.ts';
import { LocaleProvider, t, type CopyKey } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { createUnansweredAsks } from '../../src/unanswered-asks.ts';
import { createConsentGate } from '../../src/consent.ts';
import { createRefusals, type Refusals } from '../../src/refusals.ts';
import { settled } from '../../src/model.ts';
import { EMPTY_ADDRESS, activationCard, addressProblem, cardArt, cardDigits, cardName, controlRows, createCardModel, forgetUnsettledOrder, lockedReasons, newCardOffered, orderRowShown, primaryCard, shippingView, statusBanner, unsettledOrder, walletOffered, type CardModel } from './card.model.ts';
import { ActivateCardView } from './activate.tsx';
import { CardControlsView } from './controls.tsx';
import { CardHomeView } from './index.tsx';
import { LostCardView } from './lost.tsx';
import { PhysicalCardView } from './physical.tsx';

const problem = (code: string, status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, status, ...extra });
const controls = (over: Partial<Card['controls']> = {}): Card['controls'] => ({ blockedMccs: [], atm: false, online: true, agentPurchases: { mode: 'off' }, ...over });
const virtual = (over: Partial<Card> = {}): Card => ({ id: 'v1', type: 'virtual', status: 'active', last4: '0001', controls: controls(), lockedByFunder: [], tokens: [], ...over });
const physical = (over: Partial<Card> = {}): Card => ({ id: 'p1', type: 'physical', status: 'inactive', last4: '0002', controls: controls(), lockedByFunder: [], tokens: [], shipping: { trackingUrl: 'https://track.example/p1', pinSet: false }, ...over });

function fakeCards(initial: Card[], opts: { stepUpFor?: Set<string>; wrongLast4?: boolean } = {}) {
  const cards = new Map(initial.map((c) => [c.id, c]));
  const calls: string[] = [];
  const stepUpNeeded = (op: string) => {
    if (opts.stepUpFor?.has(op)) throw problem('STEP_UP_REQUIRED', 401);
  };
  const api: CardsApi = {
    async listCards() {
      calls.push('list');
      return { items: [...cards.values()] };
    },
    async getCard(id) {
      return cards.get(id)!;
    },
    async setStatus(id, status, _key, reason) {
      calls.push(`status:${id}:${status}:${reason ?? ''}`);
      if (status !== 'frozen') stepUpNeeded('status');
      const c = { ...cards.get(id)!, status, tokens: cards.get(id)!.tokens.map((t) => ({ ...t, status: status === 'frozen' ? ('suspended' as const) : status === 'closed' ? ('deleted' as const) : ('active' as const) })) };
      cards.set(id, c);
      return c;
    },
    async updateControls(id, patch) {
      calls.push(`controls:${id}`);
      const c = cards.get(id)!;
      const locked = Object.keys(patch).filter((k) => c.lockedByFunder.includes(k));
      if (locked.length) throw problem('FORBIDDEN', 403, { lockedByFunder: locked });
      const next = { ...c, controls: { ...c.controls, ...(patch as Partial<Card['controls']>) } };
      cards.set(id, next);
      return next;
    },
    async orderPhysical(shipTo: ShipTo) {
      calls.push(`order:${shipTo.country}`);
      if ([...cards.values()].some((c) => c.type === 'physical' && c.status !== 'closed')) throw problem('IDEMPOTENCY_CONFLICT', 409);
      const c = physical({ id: `p${cards.size + 1}` });
      cards.set(c.id, c);
      return c;
    },
    async replaceVirtual() {
      calls.push('replace');
      const c = virtual({ id: `v${cards.size + 1}`, last4: '0009' });
      cards.set(c.id, c);
      return c;
    },
    async activate(id, last4) {
      calls.push(`activate:${id}:${last4}`);
      stepUpNeeded('activate');
      if (opts.wrongLast4 || last4 !== cards.get(id)!.last4) throw problem('VALIDATION_FAILED', 422);
      const c = { ...cards.get(id)!, status: 'active' as const, shipping: { ...cards.get(id)!.shipping, pinSet: true, activatedAt: '2026-11-05T10:00:00Z' } };
      cards.set(id, c);
      return c;
    },
    async detailsToken() {
      stepUpNeeded('details');
      return { token: 'sdt_x', expiresAt: '2026-11-01T09:01:00Z' };
    },
    async startProvisioning(_id, wallet, deviceId) {
      calls.push(`provision:${wallet}:${deviceId}`);
      stepUpNeeded('provision');
      if (deviceId === 'dup') throw problem('IDEMPOTENCY_CONFLICT', 409, { reason: 'ALREADY_PROVISIONED' });
      return { encryptedPassData: 'e', activationData: 'a', ephemeralPublicKey: 'k' };
    },
  };
  return { api, calls, cards };
}
// Keys never repeat, across screens too.
let minted = 0;
beforeEach(() => forgetUnsettledOrder());
const flagOn = async () => ({ features: { 'card.physical': true } });
const make = (initial: Card[], opts: Parameters<typeof fakeCards>[1] = {}, deviceId = 'iphone-1', capabilities: () => Promise<{ features: Record<string, boolean> }> = flagOn) => {
  const f = { ...fakeCards(initial, opts), asks: createUnansweredAsks() };
  const router = memoryRouter('/card');
  const screen = () => createCardModel({ cards: f.api, router, me: 'm1', asks: f.asks, newKey: () => `k${++minted}`, deviceId: () => deviceId, capabilities });
  return { ...f, router, screen, model: screen() };
};

describe('card home (M20)', () => {
  it('with no card yet it shows the not-issued state and sends the member to verify', async () => {
    const { model, router } = make([]);
    await model.load();
    expect(model.store.get().mode).toBe('none');
    model.goVerify();
    expect(router.current()).toBe('/kyc');
  });

  it('picks the live card first and shows the frozen banner; freezing needs no step-up and pauses the tokens', async () => {
    const { model, calls } = make([virtual({ tokens: [{ wallet: 'apple', status: 'active', deviceId: 'iphone-1' }] }), physical({ id: 'p0', status: 'closed' })]);
    await model.load();
    expect(model.selected()?.id).toBe('v1');
    expect(statusBanner(model.selected()!)).toBeUndefined();
    await model.freeze();
    expect(model.selected()).toMatchObject({ status: 'frozen', tokens: [{ status: 'suspended' }] });
    expect(statusBanner(model.selected()!)).toEqual({ key: 'card.banner.frozen', tone: 'danger' });
    expect(calls).toContain('status:v1:frozen:');
    expect(primaryCard([virtual({ status: 'frozen' }), physical({ status: 'active' })])?.id).toBe('p1');
  });

  it('unfreezing, details and wallet provisioning surface the passkey step-up instead of an error, then succeed', async () => {
    const { model } = make([virtual({ status: 'frozen' })], { stepUpFor: new Set(['status', 'details']) });
    await model.load();
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false, error: undefined });
    expect(model.selected()?.status).toBe('frozen');
    model.stepUpDone();
    expect(await model.showDetails()).toBeUndefined();
    expect(model.store.get().needsStepUp).toBe(true);
    const ok = make([virtual()]);
    await ok.model.load();
    expect(await ok.model.showDetails()).toEqual({ token: 'sdt_x', expiresAt: '2026-11-01T09:01:00Z' });
    await ok.model.addToWallet('apple');
    expect(ok.model.store.get()).toMatchObject({ notice: 'card.wallet.added', payload: { encryptedPassData: 'e' } });
    expect(ok.calls).toContain('provision:apple:iphone-1');
    const dup = make([virtual()], {}, 'dup');
    await dup.model.load();
    await dup.model.addToWallet('google');
    expect(dup.model.store.get()).toMatchObject({ notice: 'card.wallet.already', payload: undefined });
  });
});

describe('unfreeze and close with a passkey prompt (T-1771)', () => {
  it.each([new PasskeyCancelled(), new NoPasskey()])('$name on unfreeze keeps the card frozen, shows the step-up line and retries nothing', async (refused) => {
    const { model, api, calls } = make([virtual({ status: 'frozen' })]);
    await model.load();
    const real = api.setStatus;
    let tries = 0;
    api.setStatus = async () => {
      tries += 1;
      throw refused;
    };
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false, error: undefined });
    expect(model.selected()?.status).toBe('frozen');
    expect(tries).toBe(1);
    api.setStatus = real;
    await model.unfreeze();
    expect(model.store.get().needsStepUp).toBe(false);
    expect(model.selected()?.status).toBe('active');
    expect(calls.filter((c) => c.startsWith('status'))).toEqual(['status:v1:active:']);
  });
});

describe('activation and wallet after a dismissed prompt (T-1771)', () => {
  it('the step-up line goes away on the next attempt that succeeds', async () => {
    const { model, api } = make([physical()]);
    await model.load();
    const { activate, startProvisioning } = api;
    api.activate = api.startProvisioning = async () => {
      throw new PasskeyCancelled();
    };
    model.setLast4('0002');
    await model.activate();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, error: undefined });
    api.activate = activate;
    await model.activate();
    expect(model.store.get()).toMatchObject({ needsStepUp: false, notice: 'card.activate.done' });
    await model.addToWallet('apple');
    expect(model.store.get().needsStepUp).toBe(true);
    api.startProvisioning = startProvisioning;
    await model.addToWallet('apple');
    expect(model.store.get()).toMatchObject({ needsStepUp: false, notice: 'card.wallet.added' });
  });
});

describe('after a card is closed on the lost screen (T-1771)', () => {
  const two = () => [virtual(), physical({ status: 'frozen' })];
  const statusCalls = (calls: string[]) => calls.filter((c) => c.startsWith('status'));

  it.each([
    ['nothing more', undefined],
    ['a failed reload', async () => Promise.reject(new Error('down'))],
    ['a reload without the closed card', async () => ({ items: [physical({ status: 'frozen' })] })],
  ] as [string, CardsApi['listCards'] | undefined][])('after %s the closed card stays the one shown and no other card is acted on', async (_name, reload) => {
    const { model, api, calls } = make(two());
    await model.load();
    await model.reportLost('lost');
    if (reload) {
      api.listCards = reload;
      await model.load();
    }
    expect(model.selected()).toMatchObject({ id: 'v1', status: 'closed' });
    await model.reportLost('lost');
    expect(statusCalls(calls)).toEqual(['status:v1:closed:lost']);
  });

  it('picking the closed card again keeps the success line; picking another card moves to it', async () => {
    const { model, calls } = make(two());
    await model.load();
    await model.reportLost('lost');
    model.select('v1');
    expect(model.store.get().notice).toBe('card.lost.done');
    model.select('p1');
    expect(model.selected()?.id).toBe('p1');
    await model.reportLost('stolen');
    expect(statusCalls(calls)).toEqual(['status:v1:closed:lost', 'status:p1:closed:stolen']);
  });

  it('a second press while the close is in flight sends nothing', async () => {
    const { model, calls } = make(two());
    await model.load();
    await Promise.all([model.reportLost('lost'), model.reportLost('lost')]);
    expect(statusCalls(calls)).toEqual(['status:v1:closed:lost']);
  });

  it('a cancelled step-up on close leaves the card open, shows the step-up line and retries nothing', async () => {
    const { model, api } = make(two());
    await model.load();
    let tries = 0;
    api.setStatus = async () => {
      tries += 1;
      throw new PasskeyCancelled();
    };
    await model.reportLost('lost');
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false, error: undefined, notice: undefined });
    expect(model.selected()).toMatchObject({ id: 'v1', status: 'active' });
    expect(tries).toBe(1);
  });
});

describe('details token after a dismissed prompt (T-1771)', () => {
  it('the step-up line goes away on the retry that succeeds', async () => {
    const { model, api } = make([virtual()]);
    await model.load();
    const real = api.detailsToken;
    api.detailsToken = async () => {
      throw new PasskeyCancelled();
    };
    await model.showDetails();
    expect(model.store.get().needsStepUp).toBe(true);
    api.detailsToken = real;
    expect(await model.showDetails()).toBeDefined();
    expect(model.store.get().needsStepUp).toBe(false);
  });
});

describe('controls (M21)', () => {
  it('lists every control with the funder lock and a reason; a member change on a locked key is refused with the reason, others save', async () => {
    const card = virtual({ controls: controls({ dailyLimit: { minor: '50000', currency: 'ILS' }, blockedMccs: ['7995'] }), lockedByFunder: ['dailyLimit', 'blockedMccs'] });
    const rows = controlRows(card, 'en');
    expect(rows.map((r) => [r.key, r.value, r.locked])).toEqual([
      ['atm', false, false],
      ['online', true, false],
      ['dailyLimit', '₪500.00', true],
      ['monthlyLimit', '', false],
      ['blockedMccs', '7995', true],
      ['allowedCountries', '', false],
      ['agentPurchases', 'off', true],
    ]);
    expect(lockedReasons(card)).toEqual([{ key: 'dailyLimit', reason: 'card.locked.hint' }, { key: 'blockedMccs', reason: 'card.locked.hint' }]);
    const { model } = make([card]);
    await model.load();
    await model.setLimit('dailyLimit', { minor: '1', currency: 'ILS' });
    expect(model.store.get().error).toBe('card.locked.refused');
    expect(model.selected()?.controls.dailyLimit).toEqual({ minor: '50000', currency: 'ILS' });
    await model.setToggle('atm', true);
    expect(model.store.get()).toMatchObject({ notice: 'card.controls.saved', error: undefined });
    expect(model.selected()?.controls.atm).toBe(true);
  });
});

describe('physical card: order, shipping and activation (M22, M24)', () => {
  it('validates the address in form order (a US address needs a state), orders once, and shows tracking until activation', async () => {
    const { model, calls } = make([virtual()]);
    await model.load();
    expect(addressProblem(EMPTY_ADDRESS)).toEqual({ field: 'name', key: 'card.physical.required' });
    expect(addressProblem({ ...EMPTY_ADDRESS, name: 'Dana', line1: '1 Main', city: 'Brooklyn', postalCode: '11201', country: 'US' })).toEqual({ field: 'region', key: 'card.physical.required' });
    await model.orderPhysical();
    expect(model.store.get().fieldError).toEqual({ field: 'name', key: 'card.physical.required' });
    expect(calls.filter((c) => c.startsWith('order'))).toEqual([]);
    model.setAddress({ name: 'Noa', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' });
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ notice: 'card.physical.ordered', address: EMPTY_ADDRESS });
    const p = model.selected()!;
    expect(p.type).toBe('physical');
    expect(shippingView(p)).toEqual({ shipped: true, trackingUrl: 'https://track.example/p1', activated: false, pinSet: false });
    expect(statusBanner(p)).toEqual({ key: 'card.banner.inactive', tone: 'info' });
    model.setAddress({ name: 'Noa', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' });
    await model.orderPhysical();
    expect(model.store.get().error).toBe('card.physical.exists');
  });

  it('activation takes exactly four digits, refuses the wrong ones, and records the PIN as set without ever holding it', async () => {
    const { model, calls } = make([physical()]);
    await model.load();
    model.setLast4('12ab3');
    expect(model.store.get().last4).toBe('123');
    await model.activate();
    expect(model.store.get().error).toBe('card.activate.wrong');
    expect(calls.filter((c) => c.startsWith('activate'))).toEqual([]);
    model.setLast4('0009');
    await model.activate();
    expect(model.store.get().error).toBe('card.activate.wrong');
    model.setLast4('0002');
    await model.activate();
    expect(model.store.get()).toMatchObject({ notice: 'card.activate.done', last4: '', error: undefined });
    expect(shippingView(model.selected()!)).toEqual({ shipped: true, trackingUrl: 'https://track.example/p1', activated: true, pinSet: true });
    expect(JSON.stringify(model.store.get())).not.toMatch(/"pin"|\d{13,19}/);
  });
});

describe('lost or stolen (M23)', () => {
  it('closes the card, removes its tokens, and takes the member straight to the replacement order for a physical card', async () => {
    const { model, router, calls } = make([physical({ status: 'active', tokens: [{ wallet: 'google', status: 'active', deviceId: 'pixel-1' }] }), virtual()]);
    await model.load();
    expect(model.selected()?.id).toBe('p1');
    await model.reportLost('stolen');
    expect(calls).toContain('status:p1:closed:stolen');
    expect(model.store.get().cards.find((c) => c.id === 'p1')).toMatchObject({ status: 'closed', tokens: [{ status: 'deleted' }] });
    expect(model.store.get()).toMatchObject({ notice: 'card.lost.done', mode: 'ready', selectedId: 'v1' });
    expect(router.current()).toBe('/card/physical');
    // The replacement goes through now that the old card is closed.
    model.setAddress({ name: 'Noa', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' });
    await model.orderPhysical();
    expect(model.store.get().notice).toBe('card.physical.ordered');
  });

  it('a lost virtual card is closed in place; with nothing left the screen returns to not-issued', async () => {
    const { model, router } = make([virtual()]);
    await model.load();
    await model.reportLost('lost');
    expect(model.store.get()).toMatchObject({ mode: 'none', notice: 'card.lost.done' });
    expect(router.current()).toBe('/card');
  });
});

describe('card art and its frozen overlay (T-0674)', () => {
  it('an active card shows its type and last four only; a frozen one is dimmed with the frozen label over it; both differ', () => {
    const active = cardArt(virtual());
    const frozen = cardArt(virtual({ status: 'frozen' }));
    expect(active).toEqual({ brand: 'Zuz', state: 'active', typeKey: 'card.type.virtual', masked: '•••• 0001', dimmed: false });
    expect(frozen).toEqual({ brand: 'Zuz', state: 'frozen', typeKey: 'card.type.virtual', masked: '•••• 0001', dimmed: true, overlayKey: 'card.art.frozen' });
    expect(frozen).not.toEqual(active);
  });

  it('a card not yet activated or closed says so on the art; a physical card names its type', () => {
    expect(cardArt(virtual({ status: 'inactive' }))).toMatchObject({ state: 'inactive', dimmed: true, overlayKey: 'card.status.inactive' });
    expect(cardArt(virtual({ status: 'closed' }))).toMatchObject({ state: 'closed', dimmed: true, overlayKey: 'card.status.closed' });
    expect(cardArt(virtual({ type: 'physical' })).typeKey).toBe('card.type.physical');
  });

  it('the art carries nothing but the last four digits (never a number, expiry or code)', () => {
    const art = JSON.stringify(cardArt(virtual({ last4: '4242' })));
    expect(art).toContain('4242');
    expect(art).not.toMatch(/\d{5,}|cvv|expiry|pan/i);
  });

  it('freezing is immediate and the art follows; unfreezing still needs the passkey step-up and leaves the art frozen until it is given; the copy exists in en and he', async () => {
    const { model } = make([virtual()], { stepUpFor: new Set(['status']) });
    await model.load();
    await model.freeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: false, busy: false });
    expect(cardArt(model.selected()!).state).toBe('frozen');
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false });
    expect(cardArt(model.selected()!)).toMatchObject({ state: 'frozen', dimmed: true });
    for (const locale of ['en', 'he'] as const) expect(t('card.art.frozen', locale)).toBeTruthy();
    expect(t('card.art.frozen', 'en')).not.toBe(t('card.art.frozen', 'he'));
  });
});

describe('card branding (T-1191)', () => {
  it('every card face shows the Zuz brand, and the model has no field that carries the issuer name', () => {
    for (const card of [virtual(), physical(), virtual({ status: 'frozen' }), virtual({ status: 'closed' })]) {
      const art = cardArt(card);
      expect(art.brand).toBe('Zuz');
      expect(JSON.stringify(art)).not.toMatch(/crowded|issuer|provider|bank/i);
    }
  });
});

describe('first physical card (T-1772, TST-CRD-009)', () => {
  const address = { name: 'Noa', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' as const };
  const off = async () => ({ features: { 'card.physical': false } });
  const lostAnswer = () => new TypeError('Network request failed');

  /** A member with a virtual card on the order screen; `answer` decides what each order call comes to, `land` issues the card. */
  async function ordering(answer: (n: number, land: () => Card) => Promise<Card>) {
    const f = make([virtual()]);
    const sent: { key: string; shipTo: ShipTo }[] = [];
    const land = () => {
      const c = physical();
      f.cards.set(c.id, c);
      return c;
    };
    f.api.orderPhysical = (shipTo, key) => {
      sent.push({ key, shipTo });
      return answer(sent.length, land);
    };
    await f.model.load();
    f.calls.length = 0;
    f.model.setAddress(address);
    return { ...f, sent, land };
  }

  it.each([
    [true, true, undefined, true],
    [true, true, 'closed', true],
    [true, true, 'inactive', false],
    [true, true, 'active', false],
    [true, true, 'frozen', false],
    [true, false, undefined, false],
    [true, false, 'closed', true],
    [false, true, undefined, false],
    [false, true, 'closed', false],
  ] as const)('flag %s, card held %s, physical card %s: row shown %s', async (flag, held, status, shown) => {
    const cards = [...(held ? [virtual()] : []), ...(status ? [physical({ status })] : [])];
    const { model } = make(cards, {}, 'iphone-1', flag ? flagOn : off);
    await model.load();
    expect(orderRowShown(model.store.get())).toBe(shown);
  });

  const closedVirtual = virtual({ status: 'closed' });
  const closedPhysical = physical({ status: 'closed' });
  it.each<[string, Card[], boolean, boolean]>([
    ['no card', [], true, false],
    ['no card', [], false, false],
    ['a closed virtual card', [closedVirtual], true, false],
    ['closed virtual and physical cards', [closedVirtual, closedPhysical], true, true],
    ['closed virtual and physical cards', [closedVirtual, closedPhysical], false, false],
    ['a closed physical card', [closedPhysical], false, false],
    ['a closed virtual and an open physical card', [closedVirtual, physical({ status: 'active' })], true, false],
    ['an open virtual and a closed physical card', [virtual(), closedPhysical], true, true],
  ])('TST-CRD-009 %s %j, ordering on %s: order offered %s (T-2244)', async (_name, cards, on, offered) => {
    const { model } = make(cards, {}, 'iphone-1', on ? flagOn : off);
    await model.load();
    expect(orderRowShown(model.store.get())).toBe(offered);
  });

  it('a capabilities read that fails counts as off, and the cards still show', async () => {
    const { model } = make([virtual()], {}, 'iphone-1', async () => Promise.reject(new Error('down')));
    await model.load();
    expect(model.store.get()).toMatchObject({ mode: 'ready', physicalOn: false });
    expect(orderRowShown(model.store.get())).toBe(false);
  });

  it('a card list that could not be read shows no row', async () => {
    const { model, api } = make([virtual()]);
    api.listCards = async () => Promise.reject(new Error('down'));
    await model.load();
    expect(orderRowShown(model.store.get())).toBe(false);
  });

  it('with the flag off a lost physical card is closed without going to the order screen', async () => {
    const { model, router } = make([physical({ status: 'active' }), virtual()], {}, 'iphone-1', off);
    await model.load();
    await model.reportLost('lost');
    expect(model.store.get().notice).toBe('card.lost.done');
    expect(router.current()).toBe('/card');
  });

  it('after a successful order the address is empty and the row is gone', async () => {
    const { model } = await ordering(async (_n, land) => land());
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ address: EMPTY_ADDRESS, notice: 'card.physical.ordered', orderKey: undefined, busy: false });
    expect(orderRowShown(model.store.get())).toBe(false);
  });

  it('a second press while the order is in flight sends nothing', async () => {
    const { model, sent } = await ordering(async (_n, land) => land());
    await Promise.all([model.orderPhysical(), model.orderPhysical()]);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['no answer', lostAnswer()],
    ['a 500', problem('INTERNAL', 500)],
    ['a 503', problem('PROVIDER_UNAVAILABLE', 503)],
    ['a 408', problem('TIMEOUT', 408)],
  ])('after %s for an order that landed, the cards are read and the card is on its way', async (_name, error) => {
    const { model, sent, calls } = await ordering(async (_n, land) => {
      land();
      throw error;
    });
    await model.orderPhysical();
    expect(calls).toEqual(['list']);
    expect(model.store.get()).toMatchObject({ notice: 'card.physical.ordered', error: undefined, address: EMPTY_ADDRESS, orderKey: undefined, busy: false });
    expect(sent).toHaveLength(1);
  });

  it('an unconfirmed order is not told as failed, keeps its details, and the next press sends the same order with the same key', async () => {
    const { model, sent, calls } = await ordering(async (n, land) => {
      if (n < 3) throw lostAnswer();
      return land();
    });
    await model.orderPhysical();
    expect(calls).toEqual(['list']);
    expect(model.store.get()).toMatchObject({ error: 'card.physical.unconfirmed', notice: undefined, busy: false });
    model.setAddress({ line1: 'Another 1', country: 'US' });
    expect(model.store.get().address).toMatchObject(address);
    expect(model.store.get().error).toBe('card.physical.unconfirmed');
    await model.orderPhysical();
    await model.orderPhysical();
    expect(sent.map((s) => s.key)).toEqual([sent[0]!.key, sent[0]!.key, sent[0]!.key]);
    expect(sent[1]!.shipTo).toEqual(sent[0]!.shipTo);
    expect(sent[2]!.shipTo).toEqual(sent[0]!.shipTo);
    expect(model.store.get()).toMatchObject({ notice: 'card.physical.ordered', address: EMPTY_ADDRESS, orderKey: undefined });
  });

  it('when the cards cannot be read either, the order stays unconfirmed with its key', async () => {
    const { model, api, sent } = await ordering(async () => Promise.reject(lostAnswer()));
    api.listCards = async () => Promise.reject(lostAnswer());
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.unconfirmed', busy: false, orderKey: sent[0]!.key });
  });

  it.each([401, 408, 429])('a %s on the repeat leaves the earlier order unconfirmed, with its key', async (status) => {
    const { model, sent } = await ordering(async (n) => Promise.reject(n === 1 ? lostAnswer() : problem('REFUSED', status)));
    await model.orderPhysical();
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.unconfirmed', orderKey: sent[0]!.key });
  });

  it('a refusal of the repeat unlocks the form and the next order takes a new key', async () => {
    const { model, sent, calls } = await ordering(async (n) => Promise.reject(n === 1 ? lostAnswer() : problem('VALIDATION_FAILED', 422)));
    await model.orderPhysical();
    await model.orderPhysical();
    expect(calls).toEqual(['list', 'list']);
    expect(model.store.get()).toMatchObject({ error: 'common.error.generic', orderKey: undefined });
    model.setAddress({ line1: 'Another 1' });
    await model.orderPhysical();
    expect(sent[2]!.key).not.toBe(sent[0]!.key);
    expect(sent[2]!.shipTo.line1).toBe('Another 1');
  });

  it('a refused repeat for a card that is there by then shows it on its way', async () => {
    const { model, land } = await ordering(async (n) => Promise.reject(n === 1 ? lostAnswer() : problem('FEATURE_OFF', 404)));
    await model.orderPhysical();
    land();
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ notice: 'card.physical.ordered', error: undefined, address: EMPTY_ADDRESS });
  });

  it('a conflict on the repeat is told as a card already held, not as this order', async () => {
    const { model, land } = await ordering(async (n) => Promise.reject(n === 1 ? lostAnswer() : problem('IDEMPOTENCY_CONFLICT', 409)));
    await model.orderPhysical();
    land();
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.exists', notice: undefined, orderKey: undefined });
  });

  it('an order refused because a physical card exists reads the cards again', async () => {
    const { model, calls, land } = await ordering(async () => Promise.reject(problem('IDEMPOTENCY_CONFLICT', 409)));
    land();
    await model.orderPhysical();
    expect(calls).toEqual(['list']);
    expect(model.store.get()).toMatchObject({ error: 'card.physical.exists', notice: undefined, orderKey: undefined });
    expect(orderRowShown(model.store.get())).toBe(false);
  });

  it('an order refused because physical cards are off says so through the flag', async () => {
    const { model } = await ordering(async () => Promise.reject(problem('FEATURE_OFF', 404)));
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ physicalOn: false, orderKey: undefined });
  });

  it.each([
    ['a card', undefined],
    ['no answer', lostAnswer()],
    ['a KYC refusal', problem('FORBIDDEN', 403)],
  ])('%s arriving after the screen closed writes nothing and moves nowhere', async (_name, error) => {
    let finish!: () => void;
    const { model, router, calls } = await ordering(
      (_n, land) =>
        new Promise((resolve, reject) => {
          finish = () => (error ? reject(error) : resolve(land()));
        }),
    );
    const pending = model.orderPhysical();
    model.close();
    const closed = model.store.get();
    expect(closed).toMatchObject({ address: EMPTY_ADDRESS, busy: false, orderKey: undefined });
    finish();
    await pending;
    expect(model.store.get()).toBe(closed);
    expect(router.current()).toBe('/card');
    expect(calls).toEqual([]);
  });

  it('a cards read that arrives after the screen closed writes nothing', async () => {
    const { model, api } = await ordering(async () => Promise.reject(lostAnswer()));
    let arrive!: (v: { items: Card[] }) => void;
    api.listCards = () => new Promise((resolve) => (arrive = resolve));
    const pending = model.orderPhysical();
    await new Promise((r) => setTimeout(r, 0));
    model.close();
    const closed = model.store.get();
    arrive({ items: [physical()] });
    await pending;
    expect(model.store.get()).toBe(closed);
  });

  it('a first load that arrives after the screen closed writes nothing', async () => {
    const { model } = make([virtual()]);
    const pending = model.load();
    model.close();
    const closed = model.store.get();
    await pending;
    expect(model.store.get()).toBe(closed);
  });
});

describe('an order left unconfirmed (T-1772, TST-CRD-009)', () => {
  const address = { name: 'Noa', line1: 'Herzl 12', city: 'Jerusalem', postalCode: '9100000', country: 'IL' as const };
  const lostAnswer = () => new TypeError('Network request failed');
  type Answer = (land: () => Card) => Promise<Card>;
  const lose: Answer = async () => Promise.reject(lostAnswer());
  const landed: Answer = async (land) => land();
  const refuse = (code: string, status: number): Answer => async () => Promise.reject(problem(code, status));

  /** One member, and as many visits to the order screen as a test needs; each order call takes the next answer. */
  function visits(...answers: Answer[]) {
    const f = make([virtual()]);
    const sent: { key: string; line1: string }[] = [];
    const land = () => {
      const c = physical();
      f.cards.set(c.id, c);
      return c;
    };
    f.api.orderPhysical = (shipTo, key) => {
      sent.push({ key, line1: shipTo.line1 });
      return answers[sent.length - 1]!(land);
    };
    const open = async (over: Partial<typeof address> = {}) => {
      const model = f.screen();
      await model.load();
      model.setAddress({ ...address, ...over });
      return model;
    };
    return { ...f, sent, land, open };
  }

  it('is repeated under its key after the member leaves and returns, and the screen says an earlier one was not confirmed', async () => {
    const { open, sent } = visits(lose, landed);
    const first = await open();
    expect(first.store.get().earlier).toBe(false);
    await first.orderPhysical();
    first.close();
    expect(unsettledOrder.get()).toEqual({ key: sent[0]!.key });
    const second = await open({ line1: 'Another 1' });
    expect(second.store.get().earlier).toBe(true);
    expect(second.store.get().orderKey).toBeUndefined();
    await second.orderPhysical();
    expect(sent[1]).toEqual({ key: sent[0]!.key, line1: 'Another 1' });
    expect(second.store.get()).toMatchObject({ notice: 'card.physical.ordered', earlier: true });
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it.each([
    ['a card', landed],
    ['a KYC refusal', refuse('FORBIDDEN', 403)],
    ['a first refusal for consent', refuse('CONSENT_REQUIRED', 422)],
    ['a first refusal for the flag', refuse('FEATURE_OFF', 404)],
    ['a first refusal of the address', refuse('VALIDATION_FAILED', 422)],
    ['a first conflict', refuse('IDEMPOTENCY_CONFLICT', 409)],
  ] as [string, Answer][])('%s settles the order and leaves nothing', async (_name, answer) => {
    const { open } = visits(answer);
    await (await open()).orderPhysical();
    expect(unsettledOrder.get()).toEqual({ key: undefined });
  });

  it.each([
    ['CONSENT_REQUIRED', 422],
    ['FEATURE_OFF', 404],
  ])('%s on a repeat keeps the key, on this screen and on the next', async (code, status) => {
    const { open, sent } = visits(lose, refuse(code, status), refuse(code, status), landed);
    const first = await open();
    await first.orderPhysical();
    await first.orderPhysical();
    expect(first.store.get()).toMatchObject({ orderKey: undefined, earlier: true });
    expect(unsettledOrder.get().key).toBe(sent[0]!.key);
    first.close();
    const second = await open();
    await second.orderPhysical();
    const third = await open();
    await third.orderPhysical();
    expect(new Set(sent.map((s) => s.key))).toEqual(new Set([sent[0]!.key]));
    expect(sent).toHaveLength(4);
  });

  it('a consent refusal is told in the consent words', async () => {
    const { open } = visits(refuse('CONSENT_REQUIRED', 422));
    const model = await open();
    await model.orderPhysical();
    expect(model.store.get().error).toBe('payout.error.consent');
  });

  it('an address refused on a later visit keeps the key and lets the member correct it', async () => {
    const { open, sent } = visits(lose, refuse('VALIDATION_FAILED', 422), landed);
    await (await open()).orderPhysical();
    const model = await open({ line1: 'Too long' });
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'common.error.generic', orderKey: undefined });
    model.setAddress({ line1: 'Another 1' });
    await model.orderPhysical();
    expect(sent[2]).toEqual({ key: sent[0]!.key, line1: 'Another 1' });
  });

  it('a card that is there on return ends the unconfirmed order', async () => {
    const { open, land } = visits(lose);
    await (await open()).orderPhysical();
    land();
    const model = await open();
    expect(model.store.get().earlier).toBe(false);
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it('a conflict with no card to show says an earlier order is being settled, and keeps the key', async () => {
    const { open, sent } = visits(lose, refuse('IDEMPOTENCY_CONFLICT', 409), refuse('IDEMPOTENCY_CONFLICT', 409));
    await (await open()).orderPhysical();
    const model = await open({ line1: 'Another 1' });
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.settling', notice: undefined, orderKey: undefined });
    await model.orderPhysical();
    expect(sent[2]!.key).toBe(sent[0]!.key);
  });

  it('a first conflict with no card to show says the same', async () => {
    const { open } = visits(refuse('IDEMPOTENCY_CONFLICT', 409));
    const model = await open();
    await model.orderPhysical();
    expect(model.store.get().error).toBe('card.physical.settling');
  });

  it('a key that answers with a closed card is not told as an order, and the next order takes a new key', async () => {
    const { open, sent } = visits(lose, async () => physical({ status: 'closed' }), landed);
    await (await open()).orderPhysical();
    const model = await open();
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.closed', notice: undefined, orderKey: undefined, earlier: false, busy: false });
    await model.orderPhysical();
    expect(sent[2]!.key).not.toBe(sent[0]!.key);
  });

  it.each([
    ['a card', landed, true],
    ['a KYC refusal', refuse('FORBIDDEN', 403), true],
    ['no answer', lose, false],
  ] as [string, Answer, boolean][])('%s arriving after the screen closed: the key is dropped only if that settles it', async (_name, answer, dropped) => {
    let finish!: () => void;
    const { open, sent } = visits((land) => new Promise((resolve, reject) => (finish = () => void answer(land).then(resolve, reject))));
    const model = await open();
    const pending = model.orderPhysical();
    model.close();
    expect(unsettledOrder.get().key).toBe(sent[0]!.key);
    finish();
    await pending;
    expect(unsettledOrder.get().key).toBe(dropped ? undefined : sent[0]!.key);
  });

  it('a lost answer arriving after sign-out keeps nothing', async () => {
    let finish!: () => void;
    const { open } = visits(() => new Promise((_resolve, reject) => (finish = () => reject(lostAnswer()))));
    const model = await open();
    const pending = model.orderPhysical();
    model.close();
    forgetUnsettledOrder();
    finish();
    await pending;
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it.each([
    ['no answer', lose],
    ['a consent refusal', refuse('CONSENT_REQUIRED', 422)],
  ] as [string, Answer][])('a late refusal of the first request while a repeat is in flight: after %s for the repeat the key is still kept', async (_name, repeat) => {
    const finish: (() => void)[] = [];
    const later = (answer: Answer): Answer => (land) => new Promise((resolve, reject) => finish.push(() => void answer(land).then(resolve, reject)));
    const { open, sent } = visits(later(refuse('FORBIDDEN', 403)), later(repeat));
    const first = await open();
    const one = first.orderPhysical();
    first.close();
    const second = await open();
    const two = second.orderPhysical();
    finish[0]!();
    await one;
    finish[1]!();
    await two;
    expect(unsettledOrder.get().key).toBe(sent[0]!.key);
  });

  it('a late answer for one member leaves the next member\'s key alone', async () => {
    let finish!: () => void;
    const { open, sent } = visits((land) => new Promise((resolve) => (finish = () => resolve(land()))), lose);
    const first = await open();
    const pending = first.orderPhysical();
    first.close();
    forgetUnsettledOrder();
    await (await open()).orderPhysical();
    expect(sent[1]!.key).not.toBe(sent[0]!.key);
    finish();
    await pending;
    expect(unsettledOrder.get().key).toBe(sent[1]!.key);
  });

  it('an answer lost after a sign-out keeps no key, also while the screen is still open', async () => {
    let finish!: () => void;
    const { open } = visits((land) => new Promise((resolve, reject) => (finish = () => void lose(land).then(resolve, reject))));
    const pending = (await open()).orderPhysical();
    forgetUnsettledOrder();
    finish();
    await pending;
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it('reading the cards again after a lost answer, and finding the card, clears the key', async () => {
    const { open } = visits(async (land) => {
      land();
      throw lostAnswer();
    });
    await (await open()).orderPhysical();
    expect(unsettledOrder.get().key).toBeUndefined();
  });

  it.each([
    ['a first', [refuse('IDEMPOTENCY_CONFLICT', 409)], false],
    ['a repeated', [lose, refuse('IDEMPOTENCY_CONFLICT', 409)], true],
  ] as [string, Answer[], boolean][])('%s conflict with cards that cannot be read says so, and trying again reads them', async (_name, answers, repeated) => {
    const { open, api, sent, land } = visits(...answers);
    if (repeated) await (await open()).orderPhysical();
    const model = await open();
    const read = api.listCards;
    api.listCards = async () => Promise.reject(lostAnswer());
    await model.orderPhysical();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.unread', busy: false });
    expect(unsettledOrder.get().key).toBe(repeated ? sent[0]!.key : undefined);
    await model.checkCards();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.unread', busy: false });
    api.listCards = read;
    await model.checkCards();
    expect(model.store.get()).toMatchObject({ error: 'card.physical.settling', busy: false });
    land();
    await model.checkCards();
    expect(orderRowShown(model.store.get())).toBe(false);
    expect(model.store.get()).toMatchObject({ error: 'card.physical.exists', earlier: false });
    expect(unsettledOrder.get().key).toBeUndefined();
    expect(sent).toHaveLength(answers.length);
  });

  it('a read tried again that arrives after the screen closed writes nothing', async () => {
    const { open, api } = visits();
    const model = await open();
    let arrive!: (v: { items: Card[] }) => void;
    api.listCards = () => new Promise((resolve) => (arrive = resolve));
    const pending = model.checkCards();
    model.close();
    const closed = model.store.get();
    arrive({ items: [physical()] });
    await pending;
    expect(model.store.get()).toBe(closed);
  });
});

describe('after a report, the order screen takes the report\'s place (T-1958)', () => {
  const reported = async (card: Card, capabilities = flagOn) => {
    const s = make([card], {}, 'iphone-1', capabilities);
    await s.model.load();
    s.router.push('/card/lost');
    await s.model.reportLost('lost');
    return s.router.history;
  };

  it('a physical card: the history is the card screen and the order screen', async () => {
    expect(await reported(physical({ status: 'active' }))).toEqual(['/card', '/card/physical']);
  });

  it('a virtual card, or physical cards off: the history does not move', async () => {
    expect(await reported(virtual())).toEqual(['/card', '/card/lost']);
    expect(await reported(physical({ status: 'active' }), async () => ({ features: { 'card.physical': false } }))).toEqual(['/card', '/card/lost']);
  });

  it('a report that asks for the passkey does not move', async () => {
    const s = make([physical({ status: 'active' })], { stepUpFor: new Set(['status']) });
    await s.model.load();
    s.router.push('/card/lost');
    await s.model.reportLost('lost');
    expect(s.router.history).toEqual(['/card', '/card/lost']);
  });
});

describe('TST-CRD-001 get a new card (T-1778)', () => {
  const on = async () => ({ features: { 'card.virtual': true, 'card.physical': true } });
  const closed = (over: Partial<Card> = {}) => virtual({ status: 'closed', ...over });
  const fresh = (over: Partial<Card> = {}) => virtual({ id: 'v2', last4: '0009', ...over });
  const refusal = (status: number, code: ApiProblem['code']) => new ApiError(status, { type: 'about:blank', title: code, status, code });
  const lost = () => new TypeError('Network request failed');
  type Answer = (land: (c?: Card) => Card) => Promise<Card>;
  const lands: Answer = async (land) => land();
  const refuses = (e: unknown): Answer => async () => Promise.reject(e);

  /** A member with these cards on a card screen; each call takes the next answer, and `land` puts the new card in the list. */
  async function member(cards: Card[], ...answers: Answer[]) {
    const f = make(cards, {}, 'iphone-1', on);
    const keys: string[] = [];
    const land = (c = fresh()) => {
      f.cards.set(c.id, c);
      return c;
    };
    f.api.replaceVirtual = (key) => {
      keys.push(key);
      return answers[keys.length - 1]!(land);
    };
    await f.model.load();
    f.calls.length = 0;
    return { ...f, keys, land };
  }

  it.each([
    [true, [], false],
    [true, ['closed'], true],
    [true, ['closed', 'closed'], true],
    [true, ['inactive'], false],
    [true, ['active'], false],
    [true, ['frozen'], false],
    [true, ['closed', 'inactive'], false],
    [true, ['closed', 'active'], false],
    [true, ['closed', 'frozen'], false],
    [false, ['closed'], false],
  ] as [boolean, Card['status'][], boolean][])('flag %s, virtual cards %j: button shown %s, whatever physical card is held', async (flag, statuses, shown) => {
    for (const status of [undefined, 'active', 'closed'] as const) {
      const cards = [...statuses.map((x, i) => virtual({ id: `v${i}`, status: x })), ...(status ? [physical({ status })] : [])];
      const { model } = make(cards, {}, 'iphone-1', async () => ({ features: { 'card.virtual': flag } }));
      await model.load();
      expect(newCardOffered(model.store.get()), status).toBe(shown);
    }
  });

  it('a flag or a card list that could not be read shows no button', async () => {
    const flags = make([closed()], {}, 'iphone-1', async () => Promise.reject(new Error('down')));
    await flags.model.load();
    expect(newCardOffered(flags.model.store.get())).toBe(false);
    const { model, api } = await member([closed()]);
    api.listCards = async () => Promise.reject(new Error('down'));
    await model.load();
    expect(newCardOffered(model.store.get())).toBe(false);
  });

  it('without an offer a press sends nothing', async () => {
    for (const cards of [[], [virtual()], [closed(), virtual({ id: 'v3', status: 'frozen' })]]) {
      const { model, keys } = await member(cards, lands);
      await model.getNewCard();
      expect(keys).toEqual([]);
    }
  });

  it('the new card is the one shown, with a notice, and the closed one stays in the list', async () => {
    const { model, asks } = await member([closed(), physical({ status: 'active' })], lands);
    await model.getNewCard();
    expect(model.selected()).toMatchObject({ id: 'v2', status: 'active' });
    expect(model.store.get()).toMatchObject({ mode: 'ready', busy: false, notice: 'card.new.done', error: undefined });
    expect(model.store.get().cards.map((c) => c.id).sort()).toEqual(['p1', 'v1', 'v2']);
    expect(newCardOffered(model.store.get())).toBe(false);
    expect(asks.open('m1', 'new-card')).toBe(false);
  });

  it('after a report the new card takes the place of the closed one', async () => {
    const { model } = await member([virtual()], lands);
    await model.reportLost('lost');
    expect(newCardOffered(model.store.get())).toBe(true);
    await model.getNewCard();
    expect(model.selected()?.id).toBe('v2');
    expect(model.store.get()).toMatchObject({ notice: 'card.new.done', closed: undefined });
  });

  it.each([
    ['no answer', lost()],
    ['a 503', refusal(503, 'PROVIDER_UNAVAILABLE')],
    ['a 429', refusal(429, 'RATE_LIMITED')],
  ])('after %s it says so, and a second press sends the same key', async (_name, error) => {
    const { model, keys } = await member([closed()], refuses(error), lands);
    await model.getNewCard();
    expect(model.store.get()).toMatchObject({ busy: false, error: 'card.new.unconfirmed', notice: undefined });
    expect(newCardOffered(model.store.get())).toBe(true);
    await model.getNewCard();
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(model.store.get()).toMatchObject({ error: undefined, notice: 'card.new.done' });
  });

  it('an answer that is no card keeps the key', async () => {
    const { model, keys } = await member([closed()], async () => ({}) as Card, lands);
    await model.getNewCard();
    expect(model.store.get().error).toBe('card.new.unconfirmed');
    await model.getNewCard();
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it('the key outlives the screen; a card closed after it has its own, whatever became of the first', async () => {
    const by = await member([closed()], refuses(lost()), refuses(lost()), lands);
    const visit = async () => {
      const model = by.screen();
      await model.load();
      await model.getNewCard();
      model.close();
    };
    await visit();
    await visit();
    expect(by.keys).toEqual([by.keys[0], by.keys[0]]);
    by.api.listCards = async () => ({ items: [fresh({ status: 'closed' }), closed()] });
    await visit();
    expect(by.keys[2]).not.toBe(by.keys[0]);
  });

  it('a double press sends one request', async () => {
    const { model, keys } = await member([closed()], lands);
    const first = model.getNewCard();
    expect(model.store.get().busy).toBe(true);
    await Promise.all([first, model.getNewCard()]);
    expect(keys).toHaveLength(1);
  });

  it.each([
    ['PasskeyCancelled', new PasskeyCancelled()],
    ['NoPasskey', new NoPasskey()],
    ['STEP_UP_REQUIRED', refusal(401, 'STEP_UP_REQUIRED')],
  ])('%s changes nothing but the step-up line, and the button stays', async (_name, error) => {
    const { model, asks, calls } = await member([closed()], refuses(error), lands);
    const before = model.store.get();
    await model.getNewCard();
    expect(model.store.get()).toEqual({ ...before, needsStepUp: true });
    expect(newCardOffered(model.store.get())).toBe(true);
    expect(asks.open('m1', 'new-card')).toBe(false);
    expect(calls).toEqual([]);
    await model.getNewCard();
    expect(model.store.get()).toMatchObject({ needsStepUp: false, notice: 'card.new.done' });
  });

  describe('a conflict reads the cards again', () => {
    const conflict = refusal(409, 'IDEMPOTENCY_CONFLICT');

    it('and shows the virtual card that is there, also before a physical one', async () => {
      const { model, calls } = await member([virtual(), physical({ status: 'active' })], async (land) => {
        land();
        throw conflict;
      });
      model.select('v1');
      await model.reportLost('lost');
      calls.length = 0;
      await model.getNewCard();
      expect(calls).toEqual(['list']);
      expect(model.selected()?.id).toBe('v2');
      expect(model.store.get()).toMatchObject({ mode: 'ready', busy: false, notice: 'card.new.exists', error: undefined });
    });

    it('and with none there says that a request is still being settled; the next press has its own key', async () => {
      const { model, keys } = await member([closed()], refuses(conflict), lands);
      await model.getNewCard();
      expect(model.store.get()).toMatchObject({ busy: false, error: 'card.new.settling' });
      expect(newCardOffered(model.store.get())).toBe(true);
      await model.getNewCard();
      expect(keys[1]).not.toBe(keys[0]);
    });

    it('and says so when they cannot be read', async () => {
      const { model, api } = await member([closed()], refuses(conflict));
      api.listCards = async () => Promise.reject(lost());
      await model.getNewCard();
      expect(model.store.get()).toMatchObject({ busy: false, error: 'card.physical.unread' });
      expect(newCardOffered(model.store.get())).toBe(true);
    });
  });

  it('an answer with a card closed since is not told as a new card', async () => {
    const { model } = await member([closed()], async (land) => land(fresh({ status: 'closed' })));
    await model.getNewCard();
    expect(model.store.get()).toMatchObject({ mode: 'none', busy: false, notice: undefined, error: 'card.physical.closed' });
    expect(newCardOffered(model.store.get())).toBe(true);
  });

  it('owed documents are said, for the way to the consent screen; missing verification leads to it', async () => {
    const owed = await member([closed()], refuses(refusal(422, 'CONSENT_REQUIRED')));
    await owed.model.getNewCard();
    expect(owed.model.store.get()).toMatchObject({ busy: false, error: 'payout.error.consent' });
    expect(newCardOffered(owed.model.store.get())).toBe(true);
    const unverified = await member([closed()], refuses(refusal(403, 'FORBIDDEN')));
    await unverified.model.getNewCard();
    expect(unverified.router.current()).toBe('/kyc');
    expect(unverified.model.store.get().busy).toBe(false);
  });

  it('switched off since the cards were read: it says so and the button goes', async () => {
    const { model } = await member([closed()], refuses(refusal(404, 'FEATURE_OFF')));
    await model.getNewCard();
    expect(model.store.get()).toMatchObject({ busy: false, error: 'common.error.unavailable', virtualOn: false });
    expect(newCardOffered(model.store.get())).toBe(false);
  });

  it.each([
    ['a card', undefined, true],
    ['no answer', lost(), false],
    ['a conflict', refusal(409, 'IDEMPOTENCY_CONFLICT'), false],
    ['a verification refusal', refusal(403, 'FORBIDDEN'), false],
  ] as const)('%s after the screen was left writes nothing there; word is left only of a card', async (_name, error, landed) => {
    let finish!: () => void;
    const { model, router, calls } = await member([closed()], (land) => new Promise((resolve, reject) => (finish = () => (error ? reject(error) : resolve(land())))));
    const pending = model.getNewCard();
    model.close();
    const left = model.store.get();
    finish();
    await pending;
    expect(model.store.get()).toBe(left);
    expect(router.current()).toBe('/card');
    expect(calls).toEqual([]);
    expect(model.newCardLanded()).toBe(landed);
    model.newCardSeen();
    expect(model.newCardLanded()).toBe(false);
  });
});

describe('a change answered without the shipment (T-1976)', () => {
  it('keeps the shipment the screen already had', async () => {
    const f = make([physical({ status: 'active' })]);
    f.api.setStatus = async () => {
      const { shipping: _absent, ...card } = physical({ status: 'frozen' });
      return card;
    };
    await f.model.load();
    await f.model.freeze();
    expect(f.model.selected()).toMatchObject({ status: 'frozen', shipping: { trackingUrl: 'https://track.example/p1', pinSet: false } });
  });
});

describe('no dead ends on the card screens (T-1277)', () => {
  type Platform = 'ios' | 'android' | 'web';
  function at(initial: Card[], flags: string[] = [], platform?: Platform) {
    const f = fakeCards(initial);
    const capabilities = async () => ({ features: Object.fromEntries(flags.map((flag) => [flag, true])) });
    const model = createCardModel({ cards: f.api, router: memoryRouter('/card'), me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'd', capabilities, ...(platform ? { platform } : {}) });
    return { ...f, model };
  }
  async function loaded(initial: Card[], flags: string[] = [], platform?: Platform) {
    const f = at(initial, flags, platform);
    await f.model.load();
    return f;
  }
  async function unread(initial: Card[] = []) {
    const f = at(initial);
    f.api.listCards = async () => Promise.reject(new Error('down'));
    await f.model.load();
    return f;
  }
  const html = (View: FunctionComponent<{ model: CardModel }>, model: CardModel) => renderToStaticMarkup(createElement(RouterProvider, { value: memoryRouter('/card') }, createElement(View, { model })));
  const has = (markup: string, id: string) => markup.includes(`data-testid="${id}"`);
  const says = (markup: string, key: CopyKey) => markup.includes(`>${t(key, 'en')}<`);
  const PUSH = ['card.pushProvisioning'];

  it.each([
    [PUSH, 'ios', 'active', 'apple'],
    [PUSH, 'android', 'active', 'google'],
    [PUSH, 'web', 'active', undefined],
    [PUSH, undefined, 'active', undefined],
    [PUSH, 'ios', 'frozen', undefined],
    [PUSH, 'android', 'closed', undefined],
    [[], 'ios', 'active', undefined],
    [[], 'android', 'active', undefined],
  ] as const)('with flags %j on %s, a %s card offers the wallet %s and no other', async (flags, platform, status, wallet) => {
    const { model } = await loaded([virtual({ status })], [...flags], platform);
    expect(walletOffered(model.store.get(), model.selected()!)).toBe(wallet);
    const home = html(CardHomeView, model);
    expect(has(home, 'card-wallet-apple')).toBe(wallet === 'apple');
    expect(has(home, 'card-wallet-google')).toBe(wallet === 'google');
    expect(says(home, 'card.tokens.title')).toBe(wallet !== undefined);
    expect(says(home, 'card.tokens.none')).toBe(wallet !== undefined);
  });

  it('a wallet the server says is off stops being offered', async () => {
    const { model, api } = await loaded([virtual()], PUSH, 'ios');
    api.startProvisioning = async () => Promise.reject(problem('FEATURE_OFF', 404));
    await model.addToWallet('apple');
    expect(walletOffered(model.store.get(), model.selected()!)).toBeUndefined();
    expect(model.store.get().error).toBe('common.error.unavailable');
  });

  it('a wallet that holds the card is listed by its name, never by a device id, also with the flag off', async () => {
    const { model } = await loaded([virtual({ tokens: [{ wallet: 'apple', status: 'active', deviceId: 'ios:17.4-a1' }, { wallet: 'google', status: 'suspended', deviceId: 'android:15-b2' }] })]);
    const home = html(CardHomeView, model);
    expect(says(home, 'card.tokens.title')).toBe(true);
    expect(says(home, 'card.tokens.apple')).toBe(true);
    expect(says(home, 'card.tokens.google')).toBe(true);
    expect(home).not.toContain('ios:17.4-a1');
    expect(home).not.toContain('android:15-b2');
  });

  it('card home has no row for card details, which nothing on the screen can show', async () => {
    const { model } = await loaded([virtual()]);
    expect(says(html(CardHomeView, model), 'card.details')).toBe(false);
  });

  it.each([
    ['active', true],
    ['inactive', true],
    ['frozen', true],
    ['closed', false],
  ] as const)('a %s card on card home has the controls and lost rows: %s', async (status, shown) => {
    // Beside an open card, so that a closed one can be the card shown.
    const { model } = await loaded([virtual(), physical({ status })]);
    model.select('p1');
    const home = html(CardHomeView, model);
    expect(says(home, 'card.controls')).toBe(shown);
    expect(says(home, 'card.lost')).toBe(shown);
  });

  it('an unread card list on card home offers to read again and says nothing about having no card', async () => {
    const { model } = await unread();
    const home = html(CardHomeView, model);
    expect(says(home, 'common.error.generic')).toBe(true);
    expect(says(home, 'common.retry')).toBe(true);
    expect(says(home, 'card.none.title')).toBe(false);
    expect(has(home, 'card-verify')).toBe(false);
  });

  it('the assistant purchases row shows only while assistant purchases are on', async () => {
    const off = await loaded([virtual()]);
    expect(has(html(CardControlsView, off.model), 'control-agentPurchases')).toBe(false);
    const on = await loaded([virtual()], ['card.agentic']);
    expect(has(html(CardControlsView, on.model), 'control-agentPurchases')).toBe(true);
  });

  it.each([
    [{ mode: 'off' }, 'card.controls.agent.off', {}],
    [{ mode: 'with_approval' }, 'card.controls.agent.with_approval', {}],
    [{ mode: 'under_amount', underAmount: { minor: '5000', currency: 'ILS' } }, 'card.controls.agent.under_amount', { amount: '₪50.00' }],
  ] as const)('assistant purchases %j read as words in both languages, never as the stored value', async (agentPurchases, key, params) => {
    const card = virtual({ controls: controls({ agentPurchases: agentPurchases as Card['controls']['agentPurchases'] }) });
    for (const locale of ['en', 'he'] as const) {
      const row = controlRows(card, locale).find((r) => r.key === 'agentPurchases')!;
      expect(row.text?.key).toBe(key);
    }
    const { model } = await loaded([card], ['card.agentic']);
    const screen = html(CardControlsView, model);
    expect(screen).toContain(`>${t(key, 'en', params)}<`);
    expect(screen).not.toMatch(/>(off|with_approval|under_amount[^<]*)</);
  });

  it('a toggle the funder locked is disabled; the others are not', async () => {
    const { model } = await loaded([virtual({ lockedByFunder: ['atm'] })]);
    const screen = html(CardControlsView, model);
    const tag = (id: string) => screen.match(new RegExp(`<[^>]*data-testid="${id}"[^>]*>`))![0];
    expect(tag('control-atm')).toContain('aria-disabled="true"');
    expect(tag('control-online')).not.toContain('aria-disabled="true"');
  });

  it.each([
    ['active', true],
    ['inactive', false],
    ['frozen', false],
  ] as const)('the lost screen of a %s card offers to freeze it: %s', async (status, offered) => {
    const { model } = await loaded([physical({ status })]);
    expect(has(html(LostCardView, model), 'lost-freeze')).toBe(offered);
  });

  it('a virtual card beside an open physical card is told of no replacement order', async () => {
    const { model } = await loaded([virtual(), physical({ status: 'active' })], ['card.physical']);
    model.select('v1');
    const screen = html(LostCardView, model);
    expect(says(screen, 'card.lost.body.noReplacement')).toBe(true);
    expect(says(screen, 'card.lost.body')).toBe(false);
    model.select('p1');
    expect(says(html(LostCardView, model), 'card.lost.body')).toBe(true);
  });

  it('the lost screen offers to read again after a failed read, and says so when there is no card', async () => {
    const failed = html(LostCardView, (await unread()).model);
    expect(says(failed, 'common.retry')).toBe(true);
    const none = html(LostCardView, (await loaded([])).model);
    expect(says(none, 'card.none.title')).toBe(true);
    expect(has(none, 'lost-lost')).toBe(false);
  });

  it('the activation screen has no field without a card to activate', async () => {
    const failed = html(ActivateCardView, (await unread()).model);
    expect(says(failed, 'common.error.generic')).toBe(true);
    expect(says(failed, 'common.retry')).toBe(true);
    const none = html(ActivateCardView, (await loaded([])).model);
    expect(says(none, 'card.none.title')).toBe(true);
    const closedCard = await loaded([virtual(), physical({ status: 'closed' })]);
    closedCard.model.select('p1');
    const closed = html(ActivateCardView, closedCard.model);
    expect(says(closed, 'card.banner.closed')).toBe(true);
    expect(has(closed, 'flow-done')).toBe(true);
    for (const screen of [failed, none, closed]) {
      expect(has(screen, 'activate-last4')).toBe(false);
      expect(has(screen, 'activate-submit')).toBe(false);
    }
    const waiting = html(ActivateCardView, (await loaded([physical()])).model);
    expect(has(waiting, 'activate-last4')).toBe(true);
    expect(has(waiting, 'activate-submit')).toBe(true);
  });

  it('the activation copy promises no later step and claims no PIN', () => {
    for (const key of ['card.activate.body', 'card.activate.done'] as const) {
      expect(t(key, 'en')).not.toMatch(/PIN|next step|partner/i);
      expect(t(key, 'he')).not.toMatch(/קוד סודי|בשלב הבא|שותף/);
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
  const BACK = { order: '/card/physical', wallet: '/card' } as const;
  type Action = keyof typeof BACK;
  const SHIP = { name: 'Dana Levi', line1: 'Herzl 1', city: 'Haifa', postalCode: '33100' };

  /** A card screen over the two actions; `answers` are taken by each order or wallet call in turn, after them it lands. */
  async function screen(refusals: Refusals | undefined, answers: (unknown | undefined)[], onCall: () => void = () => {}) {
    const f = fakeCards([virtual()]);
    const calls: { action: Action; key: string }[] = [];
    const answer = (action: Action, key: string) => {
      calls.push({ action, key });
      onCall();
      const e = answers.shift();
      if (e) throw e;
    };
    const api: CardsApi = {
      ...f.api,
      orderPhysical: async (shipTo, key) => {
        answer('order', key);
        return f.api.orderPhysical(shipTo, key);
      },
      startProvisioning: async (id, wallet, deviceId, input, key) => {
        answer('wallet', key);
        return f.api.startProvisioning(id, wallet, deviceId, input, key);
      },
    };
    const router = memoryRouter('/card');
    const model = createCardModel({ cards: api, router, me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'iphone-1', platform: 'ios', capabilities: async () => ({ features: { 'card.physical': true, 'card.pushProvisioning': true } }), ...(refusals ? { refusals } : {}) });
    await model.load();
    model.setAddress(SHIP);
    const run = (action: Action) => (action === 'order' ? model.orderPhysical() : model.addToWallet('apple'));
    const kept = () => {
      const s = model.store.get();
      return [s.mode, s.cards, s.address, s.wallet, s.physicalOn, s.busy, s.needsStepUp, s.notice, s.orderKey, s.earlier];
    };
    return { model, router, calls, run, kept };
  }

  it.each(['order', 'wallet'] as const)('%s: a consent owed goes to the consent screen once, and keeps the form', async (action) => {
    const h = helper();
    const w = await screen(h.refusals, [gatedBy('CONSENT_REQUIRED')]);
    const before = w.kept();
    await w.run(action);
    expect(w.kept()).toEqual(before);
    expect([w.model.store.get().error, w.calls.length]).toEqual([undefined, 1]);
    expect(h.gate.get()).toEqual({ pending: true, returnTo: BACK[action] });
    expect(h.router.history).toEqual([consentAt(BACK[action])]);
    expect(w.router.current()).toBe('/card');
  });

  it.each(['order', 'wallet'] as const)('%s: a recovery hold reads as the hold sentence, on the screen too', async (action) => {
    const h = helper();
    const w = await screen(h.refusals, [gatedBy('RECOVERY_HOLD')]);
    const before = w.kept();
    await w.run(action);
    expect(w.kept()).toEqual(before);
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until } });
    expect([w.calls.length, h.gate.get().pending, h.router.history]).toEqual([1, false, ['/here']]);
    const view = createElement((action === 'order' ? PhysicalCardView : CardHomeView) as FunctionComponent<{ model: CardModel }>, { model: w.model });
    const html = renderToStaticMarkup(createElement(RouterProvider, { value: w.router }, view));
    expect(html).toContain(t('common.recoveryHold', 'en', { until }));
  });

  it.each(['CONSENT_REQUIRED', 'RECOVERY_HOLD'] as const)('%s on a repeat of an unanswered order keeps its key', async (code) => {
    const h = helper();
    const w = await screen(h.refusals, [new TypeError('offline'), gatedBy(code)]);
    await w.run('order');
    await w.run('order');
    await w.run('order');
    expect(new Set(w.calls.map((c) => c.key)).size).toBe(1);
    expect(w.calls).toHaveLength(3);
  });

  it.each(['order', 'wallet'] as const)('%s: an answer that arrives after the screen closed moves nobody', async (action) => {
    const h = helper();
    let leave = () => {};
    const w = await screen(h.refusals, [gatedBy('CONSENT_REQUIRED')], () => leave());
    leave = () => w.model.close();
    await w.run(action);
    expect([h.gate.get(), h.router.history]).toEqual([{ pending: false }, ['/here']]);
  });

  it('with the helper a refused order still opens verification, and a card in the hold can be frozen', async () => {
    const h = helper();
    const w = await screen(h.refusals, [gatedBy('RECOVERY_HOLD'), problem('FORBIDDEN', 403)]);
    await w.run('wallet');
    await w.model.freeze();
    expect(w.model.selected()?.status).toBe('frozen');
    expect(w.model.store.get().error).toBeUndefined();
    await w.run('order');
    expect([w.router.current(), h.router.history]).toEqual(['/kyc', ['/here']]);
  });

  it.each([
    ['order', 'CONSENT_REQUIRED', 'payout.error.consent'],
    ['order', 'RECOVERY_HOLD', 'common.error.generic'],
    ['wallet', 'CONSENT_REQUIRED', 'common.error.generic'],
    ['wallet', 'RECOVERY_HOLD', 'common.error.generic'],
  ] as const)('%s without the helper answers %s in the screen\'s own words', async (action, code, error) => {
    const w = await screen(undefined, [gatedBy(code)]);
    await w.run(action);
    expect(w.model.store.get()).toMatchObject({ busy: false, error });
  });
});

describe('TST-CRD-009 the digits shown for a card (T-2138)', () => {
  it.each([
    ['inactive', undefined],
    ['active', '4242'],
    ['frozen', '4242'],
    ['closed', '4242'],
  ] as const)('a %s card', (status, shown) => {
    expect(cardDigits(physical({ status, last4: '4242' }))).toBe(shown);
  });

  it('an answer with no digits gives none, whatever the status', () => {
    for (const status of ['inactive', 'active', 'frozen', 'closed'] as const) {
      expect(cardDigits({ status })).toBeUndefined();
      expect(cardDigits({ status, last4: '' })).toBeUndefined();
    }
  });

  it('a card with no digits to show is named your new card, in both languages', () => {
    expect(cardName(physical({ last4: '4242' }), 'en')).toBe('Your new card');
    expect(cardName(physical({ last4: '4242' }), 'he')).toBe('הכרטיס החדש שלכם');
    expect(cardName({ status: 'active' }, 'en')).toBe('Your new card');
    expect(cardName(physical({ status: 'active', last4: '4242' }), 'en')).toBe('Ending 4242');
    expect(cardName(physical({ status: 'active', last4: '4242' }), 'en', 'member.card')).toBe('Card ending 4242');
  });

  it('the art of an inactive card holds no digits; an activated one shows them', () => {
    const waiting = cardArt(physical({ last4: '4242' }));
    expect(waiting.masked).toBeUndefined();
    expect(JSON.stringify(waiting)).not.toContain('4242');
    expect(cardArt(physical({ status: 'active', last4: '4242' })).masked).toBe('•••• 4242');
  });

  it('the activation copy says where the digits are', () => {
    expect(t('card.activate.body', 'en')).toBe('Enter the last four digits of the card number printed on your new card, on the front or the back.');
    expect(t('card.activate.body', 'he')).toBe('הזינו את ארבע הספרות האחרונות של מספר הכרטיס שמודפס על הכרטיס החדש שלכם, מלפנים או מאחור.');
  });
});

// T-2123: unfreezing a card and raising a limit wait out the recovery hold.
describe('T-2123 the recovery hold on unfreeze and on a limit (TST-AUTH-003, TST-CRD-004)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const held = () => new ApiError(ERROR_CODES.RECOVERY_HOLD, { type: 'about:blank', title: 'RECOVERY_HOLD', status: ERROR_CODES.RECOVERY_HOLD, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
  const endIn = (locale: 'en' | 'he') => new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const limit = { minor: '9000', currency: 'USD' as const };

  async function screen(locale: 'en' | 'he', card: Card, answers: { status?: unknown[]; controls?: unknown[] }) {
    const f = fakeCards([card]);
    const keys: string[] = [];
    const api: CardsApi = {
      ...f.api,
      async setStatus(id, status, key, reason) {
        if (status === 'active') {
          keys.push(key);
          const e = answers.status?.shift();
          if (e) throw e;
        }
        return f.api.setStatus(id, status, key, reason);
      },
      async updateControls(id, patch, key) {
        keys.push(key);
        const e = answers.controls?.shift();
        if (e) throw e;
        return f.api.updateControls(id, patch, key);
      },
    };
    const router = memoryRouter('/card');
    const refusals = createRefusals({ gate: createConsentGate(), router, locale });
    const model = createCardModel({ cards: api, router, me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'd', capabilities: async () => ({ features: {} }), refusals });
    await model.load();
    const html = (View: FunctionComponent<{ model: CardModel }>) => renderToStaticMarkup(createElement(RouterProvider, { value: router }, createElement(LocaleProvider, { value: locale, children: createElement(View, { model }) })));
    return { model, router, keys, calls: f.calls, html };
  }

  it.each(['en', 'he'] as const)('a refused unfreeze says until when and leaves the card as it is (%s)', async (locale) => {
    const w = await screen(locale, virtual({ status: 'frozen' }), { status: [held(), held()] });
    const before = w.model.store.get().cards;
    await w.model.unfreeze();
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until: endIn(locale) }, busy: false, needsStepUp: false });
    expect(w.model.store.get().cards).toEqual(before);
    expect(w.router.history).toEqual(['/card']);
    const home = w.html(CardHomeView);
    expect(home).toContain(t('common.recoveryHold', locale, { until: endIn(locale) }));
    expect(home).not.toContain('aria-busy="true"');
    await w.model.unfreeze();
    expect(new Set(w.keys).size).toBe(2);
    // The hold is over: the next try is a request of its own, and it lands.
    await w.model.unfreeze();
    expect(new Set(w.keys).size).toBe(3);
    expect(w.model.selected()?.status).toBe('active');
    expect(w.model.store.get().error).toBeUndefined();
  });

  it.each(['en', 'he'] as const)('a refused raise says until when and keeps the limit, and a freeze right after works (%s)', async (locale) => {
    const w = await screen(locale, virtual({ controls: controls({ dailyLimit: { minor: '5000', currency: 'USD' } }) }), { controls: [held()] });
    const before = w.model.store.get().cards;
    await w.model.setLimit('dailyLimit', limit);
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until: endIn(locale) }, busy: false, needsStepUp: false });
    expect(w.model.store.get().cards).toEqual(before);
    expect(w.html(CardControlsView)).toContain(t('common.recoveryHold', locale, { until: endIn(locale) }));
    await w.model.freeze();
    expect(w.model.selected()?.status).toBe('frozen');
    expect(w.model.store.get().error).toBeUndefined();
    await w.model.setLimit('dailyLimit', limit);
    expect(new Set(w.keys).size).toBe(2);
    expect(w.model.selected()?.controls.dailyLimit).toEqual(limit);
  });

  it('a hold that follows a passkey prompt asks for no passkey', async () => {
    const w = await screen('en', virtual(), { controls: [problem('STEP_UP_REQUIRED', 401), held()] });
    await w.model.setLimit('dailyLimit', limit);
    expect(w.model.store.get().needsStepUp).toBe(true);
    await w.model.setLimit('dailyLimit', limit);
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', needsStepUp: false });
  });
});

describe('T-2141 the recovery hold on a new card (TST-CRD-001, TST-AUTH-003)', () => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const held = () => new ApiError(ERROR_CODES.RECOVERY_HOLD, { type: 'about:blank', title: 'RECOVERY_HOLD', status: ERROR_CODES.RECOVERY_HOLD, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);

  it.each([
    ['en', 'card home', CardHomeView],
    ['en', 'lost screen', LostCardView],
    ['he', 'card home', CardHomeView],
    ['he', 'lost screen', LostCardView],
  ] as const)('a refused new card says until when, and the button stays (%s, %s)', async (locale, _name, View) => {
    const f = fakeCards([virtual({ status: 'closed' })]);
    const keys: string[] = [];
    const api: CardsApi = {
      ...f.api,
      async replaceVirtual(key) {
        keys.push(key);
        if (keys.length === 1) throw held();
        return f.api.replaceVirtual(key);
      },
    };
    const router = memoryRouter('/card');
    const refusals = createRefusals({ gate: createConsentGate(), router, locale });
    const model = createCardModel({ cards: api, router, me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'd', capabilities: async () => ({ features: { 'card.virtual': true } }), refusals });
    await model.load();
    const before = model.store.get().cards;
    await model.getNewCard();
    const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until }, busy: false, needsStepUp: false });
    expect(model.store.get().cards).toEqual(before);
    expect(newCardOffered(model.store.get())).toBe(true);
    expect(router.history).toEqual(['/card']);
    const screen = renderToStaticMarkup(createElement(RouterProvider, { value: router }, createElement(LocaleProvider, { value: locale, children: createElement(View as FunctionComponent<{ model: CardModel }>, { model }) })));
    expect(screen).toContain(t('common.recoveryHold', locale, { until }));
    // The hold is over: the next press is a request of its own, and it lands.
    await model.getNewCard();
    expect(new Set(keys).size).toBe(2);
    expect(model.store.get()).toMatchObject({ error: undefined, notice: 'card.new.done' });
  });
});

describe.each(['en', 'he'] as const)('T-2256 the recovery hold on a physical card, %s (TST-CRD-009, TST-AUTH-003)', (locale) => {
  const UNTIL = '2026-11-02T09:00:00Z';
  const held = () => new ApiError(ERROR_CODES.RECOVERY_HOLD, { type: 'about:blank', title: 'RECOVERY_HOLD', status: ERROR_CODES.RECOVERY_HOLD, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
  const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const SHIP = { name: 'Dana Levi', line1: 'Herzl 1', city: 'Haifa', postalCode: '33100' };

  async function screen(cards: Card[], refused: { order?: unknown[]; activate?: unknown[] }) {
    const f = fakeCards(cards);
    const api: CardsApi = {
      ...f.api,
      async orderPhysical(shipTo, key) {
        const e = refused.order?.shift();
        if (e) throw e;
        return f.api.orderPhysical(shipTo, key);
      },
      async activate(id, last4, key) {
        const e = refused.activate?.shift();
        if (e) throw e;
        return f.api.activate(id, last4, key);
      },
    };
    const router = memoryRouter('/card');
    const refusals = createRefusals({ gate: createConsentGate(), router, locale });
    const model = createCardModel({ cards: api, router, me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'd', capabilities: flagOn, refusals });
    await model.load();
    const html = (View: FunctionComponent<{ model: CardModel }>) => renderToStaticMarkup(createElement(RouterProvider, { value: router }, createElement(LocaleProvider, { value: locale, children: createElement(View, { model }) })));
    return { model, router, html };
  }

  it('a refused order says until when and keeps the address, and the next press after the hold orders', async () => {
    const w = await screen([virtual()], { order: [held()] });
    w.model.setAddress(SHIP);
    const address = w.model.store.get().address;
    await w.model.orderPhysical();
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until }, address, busy: false, orderKey: undefined });
    expect(w.html(PhysicalCardView)).toContain(t('common.recoveryHold', locale, { until }));
    await w.model.orderPhysical();
    expect(w.model.store.get()).toMatchObject({ error: undefined, notice: 'card.physical.ordered' });
  });

  it('a refused activation says until when, after a passkey prompt too, and leaves the card and the digits', async () => {
    const w = await screen([virtual(), physical()], { activate: [problem('STEP_UP_REQUIRED', 401), held()] });
    w.model.setLast4('0002');
    const before = w.model.store.get().cards;
    await w.model.activate();
    expect(w.model.store.get().needsStepUp).toBe(true);
    await w.model.activate();
    expect(w.model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until }, busy: false, needsStepUp: false, last4: '0002' });
    expect(w.model.store.get().cards).toEqual(before);
    expect(w.router.history).toEqual(['/card']);
    expect(w.html(ActivateCardView)).toContain(t('common.recoveryHold', locale, { until }));
    await w.model.activate();
    expect(w.model.store.get()).toMatchObject({ error: undefined, notice: 'card.activate.done' });
  });
});

describe('TST-CRD-001 a read made again beside the member\'s actions (T-2209)', () => {
  const two = () => [physical({ status: 'active' }), virtual()];
  /** `hold` keeps the next list reads back; each `answer()` gives one of them what was there when it was asked. */
  async function reading(initial: Card[], capabilities = flagOn) {
    const f = make(initial, {}, 'iphone-1', capabilities);
    const real = f.api.listCards;
    const waiting: (() => void)[] = [];
    const reads = { hold: false, fail: false };
    f.api.listCards = async () => {
      if (reads.fail) throw new Error('down');
      const answered = await real();
      if (!reads.hold) return answered;
      return new Promise((resolve) => waiting.push(() => resolve(answered)));
    };
    const answer = async (n = 0) => {
      await settled();
      waiting.splice(n, 1)[0]!();
      await settled();
    };
    await f.model.load();
    return { ...f, reads, answer };
  }

  /** A full read of card home that is still out while `act` is answered. `reads` counts the lists asked for after it began. */
  async function overtaken(initial: Card[]) {
    const f = await reading(initial);
    const list = f.api.listCards;
    const count = { reads: 0 };
    f.api.listCards = () => {
      count.reads += 1;
      return list();
    };
    f.reads.hold = true;
    const full = f.model.load();
    await settled();
    f.reads.hold = false;
    return { ...f, full, count };
  }
  const actions: [string, Card, (m: CardModel) => Promise<void>, Partial<Card>][] = [
    ['freeze', virtual(), (m) => m.freeze(), { status: 'frozen' }],
    ['unfreeze', virtual({ status: 'frozen' }), (m) => m.unfreeze(), { status: 'active' }],
    ['control', virtual(), (m) => m.setToggle('atm', true), { controls: controls({ atm: true }) }],
    ['report', virtual(), (m) => m.reportLost('lost'), { status: 'closed' }],
  ];

  it.each(actions)('a %s answered while a full read is out stands, and the cards are read once more (T-2244)', async (_name, card, run, after) => {
    const { model, answer, full, count } = await overtaken([card]);
    await run(model);
    await answer();
    await full;
    expect(model.selected()).toMatchObject(after);
    expect(model.store.get().mode).toBe(after.status === 'closed' ? 'none' : 'ready');
    expect(count.reads).toBe(2);
  });

  it('when the second read fails, the frozen card stays and nothing is loading (T-2244)', async () => {
    const { model, reads, answer, full } = await overtaken([virtual()]);
    await model.freeze();
    reads.fail = true;
    await answer();
    await full;
    expect(model.store.get()).toMatchObject({ mode: 'ready', error: undefined });
    expect(model.selected()?.status).toBe('frozen');
  });

  it('the card acted on stays the one shown after the second read (T-2244)', async () => {
    const { model, answer, full } = await overtaken(two());
    model.select('v1');
    await model.freeze();
    await answer();
    await full;
    expect(model.selected()).toMatchObject({ id: 'v1', status: 'frozen' });
  });

  it('a full read that fails after a freeze was answered is made once more (T-2244)', async () => {
    const f = await reading([virtual()]);
    const real = f.api.listCards;
    let fail!: () => void;
    f.api.listCards = () => new Promise((_resolve, reject) => (fail = () => reject(new Error('down'))));
    const full = f.model.load();
    await f.model.freeze();
    f.api.listCards = real;
    fail();
    await full;
    expect(f.model.store.get()).toMatchObject({ mode: 'ready', error: undefined });
    expect(f.model.selected()?.status).toBe('frozen');
  });

  it.each([
    ['answers', false, { mode: 'ready', error: 'common.error.generic' }],
    ['fails', true, { mode: 'error', error: 'common.error.generic' }],
  ] as const)('after a refused freeze the second read %s, and the loading ends (T-2244)', async (_name, fail, state) => {
    const { model, api, reads, answer, full } = await overtaken([virtual()]);
    api.setStatus = async () => Promise.reject(problem('INTERNAL', 500));
    await model.freeze();
    reads.fail = fail;
    await answer();
    await full;
    expect(model.store.get()).toMatchObject(state);
  });

  it('what is shown stays while the read is out, and the card picked stays picked', async () => {
    const { model, cards, reads, answer } = await reading(two());
    model.select('v1');
    cards.set('v1', virtual({ status: 'closed' }));
    reads.hold = true;
    const again = model.refresh();
    expect(model.store.get()).toMatchObject({ mode: 'ready', selectedId: 'v1' });
    expect(model.selected()?.status).toBe('active');
    await answer();
    await again;
    expect(model.selected()).toMatchObject({ id: 'v1', status: 'closed' });
  });

  it('a read that fails changes nothing', async () => {
    const { model, reads } = await reading(two());
    await model.freeze();
    const before = model.store.get();
    reads.fail = true;
    await model.refresh();
    expect(model.store.get()).toEqual(before);
  });

  it('a read after a failed one shows the cards and drops the error', async () => {
    const f = await reading([]);
    f.reads.fail = true;
    await f.model.load();
    expect(f.model.store.get()).toMatchObject({ mode: 'error', error: 'common.error.generic' });
    f.reads.fail = false;
    f.cards.set('v1', virtual());
    await f.model.refresh();
    expect(f.model.store.get()).toMatchObject({ mode: 'ready', error: undefined, selectedId: 'v1' });
  });

  it('an action answered before the read stands', async () => {
    const { model, reads, answer } = await reading([virtual()]);
    reads.hold = true;
    const again = model.refresh();
    await settled();
    await model.freeze();
    await answer();
    // The read asked for before the freeze is dropped, and the cards are read once more.
    await answer();
    await again;
    expect(model.selected()?.status).toBe('frozen');
  });

  it('an action answered after the read stands too', async () => {
    const { model, api, reads, answer } = await reading([virtual()]);
    let give!: () => void;
    api.setStatus = () => new Promise((resolve) => (give = () => resolve(virtual({ status: 'frozen' }))));
    reads.hold = true;
    const again = model.refresh();
    const freezing = model.freeze();
    await answer();
    await again;
    give();
    await freezing;
    expect(model.selected()?.status).toBe('frozen');
  });

  it('what a refusal answered stands: a wallet said to be off stays off', async () => {
    const f = fakeCards([virtual()]);
    let give!: () => void;
    let hold = false;
    let off = false;
    const api: CardsApi = {
      ...f.api,
      listCards: async () => (hold ? new Promise((resolve) => (give = () => resolve({ items: [virtual()] }))) : f.api.listCards()),
      startProvisioning: async () => {
        off = true;
        throw problem('FEATURE_OFF', 404);
      },
    };
    const model = createCardModel({ cards: api, router: memoryRouter('/card'), me: 'm1', asks: createUnansweredAsks(), newKey: () => `k${++minted}`, deviceId: () => 'd', platform: 'ios', capabilities: async () => ({ features: { 'card.pushProvisioning': !off } }) });
    await model.load();
    hold = true;
    const again = model.refresh();
    await settled();
    await model.addToWallet('apple');
    give();
    await settled();
    give();
    await again;
    expect(model.store.get().wallet).toBeUndefined();
  });

  it('of two reads only the newer one is shown', async () => {
    const { model, cards, reads, answer } = await reading([virtual()]);
    reads.hold = true;
    const older = model.refresh();
    await settled();
    cards.set('v1', virtual({ status: 'frozen' }));
    const newer = model.refresh();
    await answer(1);
    await answer(0);
    await Promise.all([older, newer]);
    expect(model.selected()?.status).toBe('frozen');
  });

  it('a read made while the first one is out leaves no skeleton behind, whichever answers first', async () => {
    const f = make([virtual()]);
    const model = f.screen();
    await Promise.all([model.load(), model.refresh()]);
    expect(model.store.get()).toMatchObject({ mode: 'ready', selectedId: 'v1' });
    f.api.listCards = async () => Promise.reject(new Error('down'));
    const other = f.screen();
    await Promise.all([other.load(), other.refresh()]);
    expect(other.store.get()).toMatchObject({ mode: 'error', error: 'common.error.generic' });
  });

  it('a read answered after the screen closed writes nothing', async () => {
    const { model, cards, reads, answer } = await reading([virtual()]);
    reads.hold = true;
    const again = model.refresh();
    cards.set('v1', virtual({ status: 'closed' }));
    model.close();
    await answer();
    await again;
    expect(model.selected()?.status).toBe('active');
  });

  it('the next action on a card ends the word that a new card is ready', async () => {
    const acts: ((m: CardModel) => Promise<unknown>)[] = [(m) => m.freeze(), (m) => m.setToggle('atm', true), (m) => m.addToWallet('apple'), (m) => m.reportLost('lost')];
    for (const next of acts) {
      const f = make([virtual()]);
      await f.model.load();
      f.asks.send({ member: 'm1', kind: 'new-card', intent: ['v0'] }, () => 'key-00000001', async () => virtual(), () => true, { gone: () => true });
      await settled();
      expect(f.model.newCardLanded()).toBe(true);
      f.model.select('v1');
      expect(f.model.newCardLanded()).toBe(true);
      await next(f.model);
      expect(f.model.newCardLanded()).toBe(false);
    }
  });
});

describe('TST-CRD-009 the card activation is for (T-2209)', () => {
  const waiting = physical();
  it.each([
    ['the waiting card picked', [virtual(), waiting], waiting, 'p1'],
    ['a virtual card picked', [virtual(), waiting], virtual(), 'p1'],
    ['nothing picked', [virtual(), waiting], undefined, 'p1'],
    ['an active physical card picked', [virtual(), physical({ status: 'active' })], physical({ status: 'active' }), 'p1'],
    ['a virtual card picked and nothing waiting', [virtual(), physical({ status: 'active' })], virtual(), undefined],
    ['no card', [], undefined, undefined],
  ] as [string, Card[], Card | undefined, string | undefined][])('with %s', (_name, cards, picked, id) => {
    expect(activationCard(cards, picked)?.id).toBe(id);
  });

  it('activating with a virtual card picked sends the card that waits', async () => {
    const { model, calls } = make([virtual(), waiting]);
    await model.load();
    model.select('v1');
    model.setLast4('0002');
    await model.activate();
    expect(calls).toContain('activate:p1:0002');
    expect(model.store.get().notice).toBe('card.activate.done');
  });
});

describe('TST-CRD-008 the words of the setting that lets an assistant buy without approval (T-2209)', () => {
  it.each([
    ['en', 'Up to ₪50.00'],
    ['he', 'עד ₪50.00'],
  ] as const)('the exact amount is included (%s)', (locale, words) => {
    const card = virtual({ controls: controls({ agentPurchases: { mode: 'under_amount', underAmount: { minor: '5000', currency: 'ILS' } } as Card['controls']['agentPurchases'] }) });
    const row = controlRows(card, 'en').find((r) => r.key === 'agentPurchases')!;
    expect(t(row.text!.key, locale, row.text!.params)).toBe(words);
  });
});
