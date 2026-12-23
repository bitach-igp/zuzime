// T-1365 TST-CRD-005 the funder's controls drop every pending idempotency key on any success: a key that timed out but
// landed is never replayed after a later change, so a stale freeze key cannot answer `frozen` over a live card.
import { describe, expect, it } from 'vitest';
import type { Card, CardControlsPatch, CardsApi, FunderCardsApi } from '../../src/api.ts';
import { createControlsModel } from './controls.model.ts';

const CARD = {
  id: 'c1',
  type: 'virtual',
  status: 'active',
  last4: '4242',
  controls: { atm: true, online: true, blockedMccs: [], agentPurchases: { mode: 'off' } },
  lockedByFunder: [],
  tokens: [],
} as unknown as Card;

/** A card API that, like the issuer, answers a key it has seen with its first answer and applies nothing again. */
function setup() {
  let card: Card = structuredClone(CARD);
  const answers = new Map<string, Card>();
  const keys: string[] = [];
  let fault: { applies: boolean; err: Error } | null = null;
  const once = (key: string, apply: () => Card): Card => {
    keys.push(key);
    if (fault && !fault.applies) throw fault.err;
    const seen = answers.get(key);
    const answer = seen ?? apply();
    answers.set(key, answer);
    if (fault) throw fault.err;
    return answer;
  };
  const cards: Pick<CardsApi, 'updateControls' | 'setStatus'> & FunderCardsApi = {
    funderControls: async () => card,
    async setStatus(_id, status, key) {
      return once(key, () => (card = { ...card, status } as Card));
    },
    async updateControls(_id, patch: CardControlsPatch, key) {
      return once(key, () => {
        const { release: _release, ...set } = patch;
        return (card = { ...card, controls: { ...card.controls, ...set } as Card['controls'] });
      });
    },
  };
  let n = 0;
  const model = createControlsModel({ cards, newKey: () => `key-${++n}-0000` }, 'c1');
  return { model, keys, status: () => card.status, online: () => card.controls.online, setDown: (v: boolean) => (fault = v ? { applies: true, err: new Error('network') } : null),
    /** The next calls fail with `err`: `applies` is whether the request reached the issuer before the answer was lost. */
    fail: (err: Error, applies: boolean) => (fault = { applies, err }),
    ok: () => (fault = null),
  };
}

describe('TST-CRD-005 pending keys (T-1365)', () => {
  it('a freeze that timed out but landed does not replay over a later freeze once an unfreeze succeeded', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.freeze();
    t.setDown(false);
    expect(t.status()).toBe('frozen');
    await t.model.unfreeze();
    expect(t.status()).toBe('active');
    await t.model.freeze();
    const [k1, k2, k3] = t.keys;
    expect(k3).not.toBe(k1);
    expect(k3).not.toBe(k2);
    expect(t.status()).toBe('frozen');
    expect(t.model.store.get().card?.status).toBe('frozen');
  });

  it('a retry of a failed change sends the same key; after success the opposite toggle and a repeat of the first take new keys', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.setToggle('online', false);
    t.setDown(false);
    await t.model.setToggle('online', false);
    expect(t.keys[1]).toBe(t.keys[0]);
    await t.model.setToggle('online', true);
    expect(t.keys[2]).not.toBe(t.keys[0]);
    await t.model.setToggle('online', false);
    expect(t.keys[3]).not.toBe(t.keys[0]);
    expect(t.keys[3]).not.toBe(t.keys[2]);
    expect(t.online()).toBe(false);
  });

  it('two failures in a row that both landed: the third call is a new request, not a replay of the first', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.freeze();
    await t.model.unfreeze();
    t.setDown(false);
    expect(t.status()).toBe('active');
    await t.model.freeze();
    expect(t.keys[2]).not.toBe(t.keys[0]);
    expect(t.keys[2]).not.toBe(t.keys[1]);
    expect(t.status()).toBe('frozen');
    expect(t.model.store.get().card?.status).toBe('frozen');
  });

  it('the same with a toggle: off, on (both landed, both lost), then off again is a new request', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.setToggle('online', false);
    await t.model.setToggle('online', true);
    t.setDown(false);
    expect(t.online()).toBe(true);
    await t.model.setToggle('online', false);
    expect(t.keys[2]).not.toBe(t.keys[0]);
    expect(t.keys[2]).not.toBe(t.keys[1]);
    expect(t.online()).toBe(false);
    expect(t.model.store.get().card?.controls.online).toBe(false);
  });

  it('a request that never landed is retried under the same key', async () => {
    const t = setup();
    await t.model.load();
    t.fail(new Error('network'), false);
    await t.model.freeze();
    await t.model.freeze();
    t.ok();
    await t.model.freeze();
    expect(new Set(t.keys).size).toBe(1);
    expect(t.status()).toBe('frozen');
  });

  it.each(['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'])('a definite %s refusal drops its key: the next attempt is new', async (code) => {
    const t = setup();
    await t.model.load();
    t.fail(Object.assign(new Error(code), { code, status: 404 }), false);
    await t.model.freeze();
    t.ok();
    await t.model.freeze();
    expect(t.keys).toHaveLength(2);
    expect(t.keys[1]).not.toBe(t.keys[0]);
  });

  it('STEP_UP_REQUIRED keeps the key: after stepUpDone the second tap sends the same one', async () => {
    const t = setup();
    await t.model.load();
    t.fail(Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED', status: 401 }), false);
    await t.model.unfreeze();
    expect(t.model.store.get().needsStepUp).toBe(true);
    t.ok();
    t.model.stepUpDone();
    await t.model.unfreeze();
    expect(t.keys).toHaveLength(2);
    expect(t.keys[1]).toBe(t.keys[0]);
  });
});
