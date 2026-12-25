// T-1758 (REQ-WAL-015): the "seen" flags of the one-time prompts live in the secure store on a phone and in localStorage on the web,
// and only the flag value is written, and a sign-out leaves it (TST-WAL-015). A "launch" here is a fresh copy of the gate module, so nothing held in memory carries over.
import { describe, expect, it, vi } from 'vitest';
import type * as IntentModel from '../app/intent.model.ts';
import { createSeenStore } from './seen-store.ts';
import { secureSession, SESSION_KEY, type SecureKeyStore } from './secure-session.ts';
import { createSignOut } from './sign-out.ts';

const A = '0190aaaa-0000-7000-8000-00000000000a';
const B = '0190aaaa-0000-7000-8000-00000000000b';
/** The character rule of expo-secure-store's keys. */
const KEY_RULE = /^[\w.-]+$/;

function phone() {
  const items = new Map<string, string>();
  const check = (k: string) => {
    if (!KEY_RULE.test(k)) throw new Error('Invalid key');
  };
  const secure: SecureKeyStore = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    getItem: (k) => (check(k), items.get(k) ?? null),
    setItem: (k, v) => (check(k), void items.set(k, v)),
    deleteItemAsync: async (k) => void items.delete(k),
  };
  return { items, secure };
}

async function launch(): Promise<typeof IntentModel> {
  vi.resetModules();
  return import('../app/intent.model.ts');
}

describe('one-time prompts are remembered (T-1758)', () => {
  it('on a phone, a prompt seen in one launch is not shown in the next, and only the flag is written', async () => {
    const { items, secure } = phone();
    const first = await launch();
    for (const gate of [first.createIntentGate, first.createProfileGate]) {
      const g = gate({ store: createSeenStore({ secure }), accountId: A });
      expect(g.shouldShow()).toBe(true);
      g.markSeen();
    }
    expect([...items]).toEqual([
      [`intent.seen.${A}`, '1'],
      [`profile.prompted.${A}`, '1'],
    ]);
    const second = await launch();
    expect(second.createIntentGate({ store: createSeenStore({ secure }), accountId: A }).shouldShow()).toBe(false);
    expect(second.createProfileGate({ store: createSeenStore({ secure }), accountId: A }).shouldShow()).toBe(false);
  });

  it('a prompt marked as seen stays seen after a sign-out and a new sign-in on the same phone', async () => {
    const { items, secure } = phone();
    const pair = { accessToken: `h.${btoa(JSON.stringify({ sub: A }))}.s`, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' };
    const session = secureSession(secure, 'install-1');
    session.signIn(pair);
    const first = await launch();
    for (const gate of [first.createIntentGate, first.createProfileGate]) gate({ store: createSeenStore({ secure }), accountId: A }).markSeen();
    createSignOut({ session, client: async () => undefined, afterClear: () => undefined })();
    await vi.waitFor(() => expect(items.has(SESSION_KEY)).toBe(false));

    const second = await launch();
    secureSession(secure, 'install-1').signIn(pair);
    expect(items.has(SESSION_KEY)).toBe(true);
    expect(second.createIntentGate({ store: createSeenStore({ secure }), accountId: A }).shouldShow()).toBe(false);
    expect(second.createProfileGate({ store: createSeenStore({ secure }), accountId: A }).shouldShow()).toBe(false);
  });

  it('another member on the same phone is asked once for themselves', async () => {
    const { secure } = phone();
    (await launch()).createProfileGate({ store: createSeenStore({ secure }), accountId: A }).markSeen();
    const second = (await launch()).createProfileGate({ store: createSeenStore({ secure }), accountId: B });
    expect(second.shouldShow()).toBe(true);
    second.markSeen();
    expect((await launch()).createProfileGate({ store: createSeenStore({ secure }), accountId: B }).shouldShow()).toBe(false);
  });

  it('a store that throws on read and on write: no prompt, nothing thrown, and the answer is kept for the run', async () => {
    const { secure } = phone();
    const broken: SecureKeyStore = { ...secure, getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); } };
    const gate = (await launch()).createIntentGate({ store: createSeenStore({ secure: broken }), accountId: A });
    expect(gate.shouldShow()).toBe(false);
    expect(() => gate.markSeen()).not.toThrow();
    expect(gate.shouldShow()).toBe(false);
    const writeOnly: SecureKeyStore = { ...secure, setItem: () => { throw new Error('full'); } };
    const other = (await launch()).createIntentGate({ store: createSeenStore({ secure: writeOnly }), accountId: B });
    expect(other.shouldShow()).toBe(true);
    other.markSeen();
    expect(other.shouldShow()).toBe(false);
  });

  it('with no store the answer is kept in memory for the run', async () => {
    const store = createSeenStore({});
    expect(store).toBeUndefined();
    const gate = (await launch()).createIntentGate({ store, accountId: A });
    expect(gate.shouldShow()).toBe(true);
    gate.markSeen();
    expect(gate.shouldShow()).toBe(false);
  });

  it('on the web the store is localStorage, so a member who has seen a prompt is not asked again', async () => {
    const items = new Map([[`intent.seen.${A}`, '1']]);
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
    const store = createSeenStore({ storage });
    expect(store).toBe(storage);
    expect((await launch()).createIntentGate({ store, accountId: A }).shouldShow()).toBe(false);
  });

  it('on a phone the writes stay on this device', () => {
    const { secure } = phone();
    const setItem = vi.fn();
    createSeenStore({ secure: { ...secure, setItem } })!.setItem(`intent.seen.${A}`, '1');
    expect(setItem).toHaveBeenCalledWith(`intent.seen.${A}`, '1', { keychainAccessible: 6 });
  });

  it("the keys are accepted by the secure store's character rule", () => {
    for (const k of [`intent.seen.${A}`, `profile.prompted.${A}`]) expect(k).toMatch(KEY_RULE);
  });
});
