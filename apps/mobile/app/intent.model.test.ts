// T-1113: the 'What do you want to do today?' choice. Deterministic and offline apart from the status the home already reads:
// the choices follow the capabilities (a capability that is not ok is hidden, as on Home), each routes to an existing screen,
// a first-time member sees it once per account, and a storage failure shows the dashboard instead of blocking.
import { describe, expect, it } from 'vitest';
import type { CapabilityState, ServiceStatus, StatusApi } from '../src/api.ts';
import { COPY } from '../src/i18n.ts';
import { INTENT_HREF, memoryRouter } from '../src/navigation.ts';
import { createIntentGate, createIntentModel, intentChoices, type IntentSeenStore } from './intent.model.ts';

const status = (over: Partial<ServiceStatus['capabilities']> = {}): ServiceStatus => ({ capabilities: { wallet: 'ok', p2p: 'ok', fx: 'ok', card: 'ok', ...over } }) as ServiceStatus;
const api = (s: ServiceStatus | Error): StatusApi & { calls: number } => {
  const a = { calls: 0, async get() { a.calls += 1; if (s instanceof Error) throw s; return s; } };
  return a;
};
const store = (): IntentSeenStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe('choices', () => {
  it('offers send, receive, add and convert in that order, each routed to an existing screen', () => {
    expect(intentChoices(status(), false).map((c) => [c.key, c.href])).toEqual([
      ['send', '/pay/recipient'],
      ['receive', '/pay/request'],
      ['add', '/fund/add-money'],
      ['convert', '/convert'],
    ]);
  });

  it('receive opens the request link when it is bound, and the ordinary request when it is not', () => {
    expect(intentChoices(status(), true).find((c) => c.key === 'receive')?.href).toBe('/pay/request-link');
  });

  it('hides a choice whose capability is degraded or off, and offers none while the status is unknown', () => {
    const keys = (s: ServiceStatus | undefined) => intentChoices(s, false).map((c) => c.key);
    expect(keys(status({ p2p: 'off' as CapabilityState }))).toEqual(['add', 'convert']);
    expect(keys(status({ fx: 'degraded' as CapabilityState, wallet: 'off' as CapabilityState }))).toEqual(['send', 'receive']);
    expect(keys(undefined)).toEqual([]);
  });

  it('every choice has English and Hebrew copy', () => {
    for (const c of intentChoices(status(), false)) for (const k of [c.label, c.hint]) for (const l of ['en', 'he'] as const) expect(COPY[l][k]).toBeTruthy();
  });
});

describe('the model', () => {
  it('loads the choices from the status and routes a choice by push', async () => {
    const router = memoryRouter(INTENT_HREF);
    const gate = createIntentGate({ store: store(), accountId: 'a1' });
    const m = createIntentModel({ status: api(status()), gate, router, requestLink: true });
    await m.load();
    expect(m.store.get().mode).toBe('ready');
    expect(m.store.get().choices.map((c) => c.key)).toEqual(['send', 'receive', 'add', 'convert']);
    m.choose('receive');
    expect(router.current()).toBe('/pay/request-link');
    m.choose('add');
    expect(router.current()).toBe('/fund/add-money');
    router.back();
    router.back();
    expect(router.current()).toBe(INTENT_HREF);
  });

  it('a choice that is not offered goes nowhere', async () => {
    const router = memoryRouter(INTENT_HREF);
    const m = createIntentModel({ status: api(status({ fx: 'off' as CapabilityState })), gate: createIntentGate({ store: store(), accountId: 'a1' }), router, requestLink: false });
    await m.load();
    m.choose('convert');
    expect(router.current()).toBe(INTENT_HREF);
  });

  it('skip goes home and replaces the screen', async () => {
    const router = memoryRouter(INTENT_HREF);
    const m = createIntentModel({ status: api(status()), gate: createIntentGate({ store: store(), accountId: 'a1' }), router, requestLink: false });
    m.skip();
    expect(router.current()).toBe('/(tabs)/home');
    expect(router.history).toHaveLength(1);
  });

  it('a status failure leaves an error with no choices, and Skip still works', async () => {
    const router = memoryRouter(INTENT_HREF);
    const m = createIntentModel({ status: api(new Error('offline')), gate: createIntentGate({ store: store(), accountId: 'a1' }), router, requestLink: false });
    await m.load();
    expect(m.store.get()).toMatchObject({ mode: 'error', choices: [] });
    m.skip();
    expect(router.current()).toBe('/(tabs)/home');
  });

  // T-1696: the screen is never shown with zero choices (the phase 1 posture, every money capability off): it marks itself seen and goes Home.
  it('zero choices: marked seen and the screen is replaced by Home, never an empty list', async () => {
    const router = memoryRouter(INTENT_HREF);
    const gate = createIntentGate({ store: store(), accountId: 'z1' });
    const off = status({ wallet: 'off' as CapabilityState, p2p: 'off' as CapabilityState, fx: 'off' as CapabilityState, card: 'off' as CapabilityState });
    const m = createIntentModel({ status: api(off), gate, router, requestLink: false });
    await m.load();
    expect(router.current()).toBe('/(tabs)/home');
    expect(router.history).toHaveLength(1);
    expect(m.store.get().choices).toEqual([]);
    expect(gate.shouldShow()).toBe(false);
  });

  it('with a choice the screen stays; only a status that read and offered nothing leaves', async () => {
    const stay = memoryRouter(INTENT_HREF);
    await createIntentModel({ status: api(status({ p2p: 'off' as CapabilityState, fx: 'off' as CapabilityState, card: 'off' as CapabilityState })), gate: createIntentGate({ store: store(), accountId: 'z2' }), router: stay, requestLink: false }).load();
    expect(stay.current()).toBe(INTENT_HREF);
    const failed = memoryRouter(INTENT_HREF);
    await createIntentModel({ status: api(new Error('offline')), gate: createIntentGate({ store: store(), accountId: 'z3' }), router: failed, requestLink: false }).load();
    expect(failed.current()).toBe(INTENT_HREF);
  });

  it('showing the screen marks it seen, so the dashboard never redirects to it twice', async () => {
    const s = store();
    const gate = createIntentGate({ store: s, accountId: 'a2' });
    expect(gate.shouldShow()).toBe(true);
    const m = createIntentModel({ status: api(new Error('offline')), gate, router: memoryRouter(INTENT_HREF), requestLink: false });
    await m.load();
    expect(gate.shouldShow()).toBe(false);
    expect(createIntentGate({ store: s, accountId: 'a2' }).shouldShow()).toBe(false);
  });
});

describe('seen once per account', () => {
  it('is per account: one member having seen it does not hide it from another', () => {
    const s = store();
    createIntentGate({ store: s, accountId: 'one' }).markSeen();
    expect(createIntentGate({ store: s, accountId: 'one' }).shouldShow()).toBe(false);
    expect(createIntentGate({ store: s, accountId: 'two' }).shouldShow()).toBe(true);
  });

  it('no account id means no screen', () => {
    expect(createIntentGate({ store: store() }).shouldShow()).toBe(false);
  });

  it('a store that throws on read shows the dashboard, never the choice', () => {
    const bad: IntentSeenStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => undefined };
    expect(createIntentGate({ store: bad, accountId: 'a3' }).shouldShow()).toBe(false);
  });

  it('a store that throws on write still remembers for this launch', () => {
    const bad: IntentSeenStore = { getItem: () => null, setItem: () => { throw new Error('full'); } };
    const gate = createIntentGate({ store: bad, accountId: 'a4' });
    expect(gate.shouldShow()).toBe(true);
    expect(() => gate.markSeen()).not.toThrow();
    expect(createIntentGate({ store: bad, accountId: 'a4' }).shouldShow()).toBe(false);
  });

  it('with no storage at all it falls back to memory: once per launch', () => {
    const gate = createIntentGate({ accountId: 'a5' });
    expect(gate.shouldShow()).toBe(true);
    gate.markSeen();
    expect(createIntentGate({ accountId: 'a5' }).shouldShow()).toBe(false);
  });
});
