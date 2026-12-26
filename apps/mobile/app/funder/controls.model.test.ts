// T-0412 P09 the funder sets a member's card controls (TST-CRD-005 at the screen): a funder patch names only the keys
// it sets, which the API then locks for the member; a category is all its codes, and the member's own refusals stay;
// "Hand back" releases a key; a retry of the same change keeps its key and a new change takes a new one; freezing
// needs no passkey and unfreezing does; refusals read as sentences.
import { describe, expect, it } from 'vitest';
import type { Card, CardControlsPatch, CardsApi, FunderCardsApi } from '../../src/api.ts';
import { ERROR_CODES } from '@zuz/domain';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { COPY } from '../../src/i18n.ts';
import { NoPasskey, PasskeyCancelled } from '../../src/passkeys.ts';
import { BLOCKABLE, createControlsModel, isBlocked, refusal, withCategory, withCountry } from './controls.model.ts';

class Problem extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const CARD: Card = {
  id: 'c1',
  type: 'virtual',
  status: 'active',
  last4: '4242',
  controls: { atm: true, online: true, blockedMccs: ['5411'], agentPurchases: { mode: 'off' } },
  lockedByFunder: [],
  tokens: [],
} as unknown as Card;

type Call = { op: 'controls'; patch: CardControlsPatch; key: string } | { op: 'status'; status: string; key: string };

/** A fake card API: applies patches the way the server does, locking the keys a funder names. */
function setup(script: { fail?: Error[]; status?: Card['status']; locale?: 'en' | 'he' } = {}) {
  let card: Card = { ...structuredClone(CARD), ...(script.status ? { status: script.status } : {}) };
  const calls: Call[] = [];
  const fail = [...(script.fail ?? [])];
  let n = 0;
  let reading: (() => Promise<void>) | undefined;
  const cards: Pick<CardsApi, 'updateControls' | 'setStatus'> & FunderCardsApi = {
    async funderControls(id) {
      expect(id).toBe('c1');
      await reading?.();
      return card;
    },
    async updateControls(_id, patch, key) {
      calls.push({ op: 'controls', patch, key });
      const f = fail.shift();
      if (f) throw f;
      const { release = [], ...set } = patch;
      const keys = Object.keys(set);
      card = { ...card, controls: { ...card.controls, ...set } as Card['controls'], lockedByFunder: [...new Set([...card.lockedByFunder.filter((k) => !release.includes(k)), ...keys])] };
      return card;
    },
    async setStatus(_id, status, key) {
      calls.push({ op: 'status', status, key });
      const f = fail.shift();
      if (f) throw f;
      card = { ...card, status };
      return card;
    },
  };
  const model = createControlsModel({ cards, newKey: () => `key-${++n}-0000`, ...(script.locale ? { locale: script.locale } : {}) }, 'c1');
  return {
    model,
    calls,
    card: () => card,
    /** Another change has been made to the card. */
    moved: (status: Card['status']) => (card = { ...card, status }),
    /** Every read from now on runs this first. */
    onRead: (run: () => Promise<void>) => (reading = run),
  };
}

describe('T-0412 P09 funder card controls', () => {
  it('T-1973 reads the card with the funder’s read, never the owner’s', async () => {
    const asked: string[] = [];
    const never = () => Promise.reject(new Error('not called'));
    const cards = { funderControls: async (id: string) => (asked.push(id), CARD), getCard: () => Promise.reject(new Problem('NOT_FOUND', 404)), updateControls: never, setStatus: never };
    const model = createControlsModel({ cards, newKey: () => 'k-00000000' }, 'c1');
    await model.load();
    expect(asked).toEqual(['c1']);
    expect(model.store.get()).toMatchObject({ mode: 'ready', card: { last4: '4242' } });
  });

  it('a funder patch names only the keys it sets, and the API locks those for the member', async () => {
    const { model, calls } = setup();
    await model.load();
    await model.setToggle('atm', false);
    await model.setCategory('gambling', true);
    await model.setCountry('IL', true);
    expect(calls.map((c) => c.op === 'controls' && Object.keys(c.patch))).toEqual([['atm'], ['blockedMccs'], ['allowedCountries']]);
    // The member's own refusal of 5411 stays; the category is all four of its codes.
    expect(calls[1]).toMatchObject({ patch: { blockedMccs: ['5411', ...BLOCKABLE.gambling] } });
    const s = model.store.get();
    expect(s.card?.lockedByFunder).toEqual(['atm', 'blockedMccs', 'allowedCountries']);
    expect(isBlocked(s.card!, 'gambling')).toBe(true);
    expect(s.notice).toBe('card.controls.saved');
  });

  it('a category lets through once any code is missing; unblocking keeps the codes the member refused', () => {
    const half = { ...CARD, controls: { ...CARD.controls, blockedMccs: ['7995'] } } as Card;
    expect(isBlocked(half, 'gambling')).toBe(false);
    expect(withCategory(['5411', ...BLOCKABLE.alcohol], 'alcohol', false)).toEqual(['5411']);
  });

  it('a country list never goes empty; Anywhere clears it', async () => {
    expect(withCountry(undefined, 'US', true)).toEqual(['US']);
    expect(withCountry(['IL', 'US'], 'IL', false)).toEqual(['US']);
    expect(withCountry(['IL'], 'IL', false)).toBe('empty');
    const { model, calls } = setup();
    await model.load();
    await model.setCountry('IL', true);
    await model.setCountry('IL', false);
    expect(model.store.get().error).toBe('controls.countries.empty');
    expect(calls).toHaveLength(1);
    await model.anywhere();
    expect(calls[1]).toMatchObject({ patch: { allowedCountries: null } });
  });

  it('Hand back releases a key to the member, and says so', async () => {
    const { model, calls } = setup();
    await model.load();
    await model.setToggle('online', false);
    await model.release('online');
    expect(calls[1]).toMatchObject({ op: 'controls', patch: { release: ['online'] } });
    expect(model.store.get().card?.lockedByFunder).toEqual([]);
    expect(model.store.get().card?.controls.online).toBe(false);
    expect(model.store.get().notice).toBe('controls.released');
  });

  it('a retry of the same change keeps its key; the next change takes a new one', async () => {
    const { model, calls } = setup({ fail: [new Problem('PROVIDER_UNAVAILABLE', 503)] });
    await model.load();
    await model.setToggle('online', false);
    expect(model.store.get().error).toBe('common.error.unavailable');
    await model.setToggle('online', false);
    await model.setToggle('online', true);
    expect(calls.map((c) => c.key)).toEqual(['key-1-0000', 'key-1-0000', 'key-2-0000']);
  });

  it('freezing needs no passkey; unfreezing asks for it, then retries with the same key', async () => {
    const freeze = setup();
    await freeze.model.load();
    await freeze.model.freeze();
    expect(freeze.model.store.get()).toMatchObject({ needsStepUp: false, notice: 'controls.frozen', card: { status: 'frozen' } });

    const { model, calls } = setup({ fail: [new Problem('STEP_UP_REQUIRED', 401)] });
    await model.load();
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false });
    model.stepUpDone();
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: false, notice: 'controls.unfrozen', card: { status: 'active' } });
    expect(calls).toEqual([
      { op: 'status', status: 'active', key: 'key-1-0000' },
      { op: 'status', status: 'active', key: 'key-1-0000' },
    ]);
  });

  it('refusals read as sentences', async () => {
    expect(refusal(new Problem('NOT_FOUND', 404))).toBe('controls.error.notFound');
    expect(refusal(new Problem('FORBIDDEN', 403))).toBe('controls.error.forbidden');
    expect(refusal(new Problem('VALIDATION_FAILED', 422))).toBe('controls.error.closed');
    expect(refusal(new Problem('FEATURE_OFF', 404))).toBe('common.error.unavailable');
    expect(refusal(new Error('boom'))).toBe('common.error.generic');
    for (const k of ['controls.error.notFound', 'controls.error.forbidden', 'controls.error.closed', 'controls.countries.empty'] as const) for (const locale of ['en', 'he'] as const) expect(COPY[locale][k]).toMatch(/\.$/);
    const never = () => Promise.reject(new Error('not called'));
    const gone = createControlsModel({ cards: { funderControls: () => Promise.reject(new Problem('NOT_FOUND', 404)), updateControls: never, setStatus: never }, newKey: () => 'k-00000000' }, 'c1');
    await gone.load();
    expect(gone.store.get()).toMatchObject({ mode: 'error', error: 'controls.error.notFound' });
  });

  it.each([new PasskeyCancelled(), new NoPasskey(), new Problem('STEP_UP_REQUIRED', 401)])('$code on unfreeze shows the step-up line, keeps the card frozen and retries nothing; the next run clears the line', async (refused) => {
    const { model, calls } = setup({ fail: [refused], status: 'frozen' });
    await model.load();
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: true, busy: false, error: undefined, card: { status: 'frozen' } });
    expect(calls).toHaveLength(1);
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ needsStepUp: false, notice: 'controls.unfrozen', card: { status: 'active' } });
    expect(calls.map((c) => c.key)).toEqual([calls[0]!.key, calls[0]!.key]);
  });
});


// T-2123: unfreezing the card waits out the recovery hold.
describe('T-2123 the recovery hold on unfreeze (TST-AUTH-003, TST-CRD-004)', () => {
  const UNTIL = '2026-12-10T09:00:00Z';
  const held = () => new ApiError(ERROR_CODES.RECOVERY_HOLD, { type: 'about:blank', title: 'RECOVERY_HOLD', status: ERROR_CODES.RECOVERY_HOLD, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
  const endIn = (locale: 'en' | 'he') => new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const keys = (calls: Call[]) => calls.map((c) => c.key);

  it.each(['en', 'he'] as const)('says until when, leaves the card frozen, and the next try takes a new key (%s)', async (locale) => {
    const { model, calls } = setup({ status: 'frozen', locale, fail: [held(), held()] });
    await model.load();
    const before = model.store.get().card;
    await model.unfreeze();
    expect(model.store.get()).toMatchObject({ error: 'common.recoveryHold', errorVars: { until: endIn(locale) }, busy: false, needsStepUp: false });
    expect(model.store.get().card).toEqual(before);
    await model.unfreeze();
    await model.unfreeze();
    expect(new Set(keys(calls)).size).toBe(3);
    expect(model.store.get()).toMatchObject({ card: { status: 'active' }, error: undefined, errorVars: undefined, notice: 'controls.unfrozen' });
  });

  it('a freeze right after works', async () => {
    const { model } = setup({ status: 'frozen', fail: [held()] });
    await model.load();
    await model.unfreeze();
    await model.freeze();
    expect(model.store.get()).toMatchObject({ card: { status: 'frozen' }, error: undefined, notice: 'controls.frozen' });
  });
});

// T-2243: after a 422 the card is read again, and the words are about the card as it is.
describe('T-2243 a funder’s change that another change overtook (TST-CRD-004, TST-CRD-005)', () => {
  const refused = () => new Problem('VALIDATION_FAILED', 422);
  const presses = [
    ['a freeze', (m: ReturnType<typeof createControlsModel>) => m.freeze()],
    ['an unfreeze', (m: ReturnType<typeof createControlsModel>) => m.unfreeze()],
    ['a control', (m: ReturnType<typeof createControlsModel>) => m.setToggle('online', false)],
  ] as const;
  const found = [
    ['active', 'controls.error.notMade'],
    ['frozen', 'controls.error.notMade'],
    ['closed', 'controls.error.closed'],
    ['inactive', 'controls.error.closed'],
  ] as const;

  describe.each(presses)('%s', (_name, press) => {
    it.each(found)('a card read again as %s is shown, with its words, and the next press is a new request', async (status, words) => {
      const t = setup({ fail: [refused()] });
      await t.model.load();
      t.moved(status);
      await press(t.model);
      expect(t.model.store.get()).toMatchObject({ mode: 'ready', card: { status }, error: words, busy: false, needsStepUp: false, notice: undefined });
      expect(t.calls).toHaveLength(1);
      await press(t.model);
      expect(t.calls[1]!.key).not.toBe(t.calls[0]!.key);
    });

    it('a failed read says the general words, keeps the card shown, and the next press is a new request', async () => {
      const t = setup({ fail: [refused()] });
      await t.model.load();
      const shown = t.model.store.get().card;
      t.moved('frozen');
      t.onRead(() => Promise.reject(new TypeError('Network request failed')));
      await press(t.model);
      expect(t.model.store.get()).toMatchObject({ mode: 'ready', error: 'common.error.generic', busy: false });
      expect(t.model.store.get().card).toEqual(shown);
      await press(t.model);
      expect(t.calls[1]!.key).not.toBe(t.calls[0]!.key);
    });
  });

  it('a press while the card is read again sends nothing', async () => {
    const t = setup({ fail: [refused()] });
    await t.model.load();
    let release!: () => void;
    let asked!: () => void;
    const reading = new Promise<void>((r) => (asked = r));
    t.onRead(() => (asked(), new Promise<void>((r) => (release = r))));
    const first = t.model.freeze();
    await reading;
    await t.model.unfreeze();
    expect(t.calls).toHaveLength(1);
    release();
    await first;
    expect(t.model.store.get()).toMatchObject({ busy: false, error: 'controls.error.notMade' });
  });

  it('the words are in both languages', () => {
    expect(COPY.en['controls.error.notMade']).toBe('The change was not made. Check the card and try again.');
    expect(COPY.he['controls.error.notMade']).toBe('השינוי לא בוצע. בדקו את הכרטיס ונסו שוב.');
  });
});
