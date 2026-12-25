// Request link view model (T-1109, REQ-PAY-004): ask for money from someone who has not joined. The requester enters an amount
// (and an optional note), the model asks the API for a link, and hands the link to the platform share sheet (an injected
// dependency, so tests and the screen own the real one). The link's token is shown once by the API and kept only in this
// model's memory: it is never written to storage or logged. The same file holds the other end: an app opened on a request link
// (a deep link) gives the token to `claimFromUrl`, which claims it; the request then appears in the inbox as an ordinary one.
// Nothing here moves money; a request's note is the requester's own text, never put in the share message.
import { format, money, toWire, type Currency } from '@zuz/domain';
import { errorIs, type KycApi, type MoneyWire, type RequestLinkApi, type RequestLinkCreated, type RequestLinkItem } from '../../src/api.ts';
import type { ConsentGate } from '../../src/consent.ts';
import { intlLocale, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';
import { createRefusals, holdProblem } from '../../src/refusals.ts';
import { NOTE_MAX, parseAmount } from './pay.model.ts';

export type { RequestLinkApi, RequestLinkCreated, RequestLinkItem };

/** The platform share sheet (React Native `Share.share`). Resolves when it closes; it may be dismissed. */
export type ShareText = (message: string) => Promise<unknown>;

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

export interface RequestLinkState {
  currency: Currency;
  amountText: string;
  note: string;
  busy: boolean;
  /** The link just made: its shareable URL stays in memory so "share again" needs no second link. */
  link?: { id: string; url: string; amount: MoneyWire } | undefined;
  links: RequestLinkItem[];
  /** The first list read has answered (success or failure, T-1394): until then the screen shows no control, since it cannot know it is off. */
  loaded: boolean;
  /** The API answered FEATURE_OFF: every control on the screen is hidden. */
  off: boolean;
  error?: Problem | undefined;
  notice?: Problem | undefined;
}

export interface RequestLinkDeps {
  links: RequestLinkApi;
  share: ShareText;
  router: Router;
  /** T-1754: held when making or claiming a link answers that a consent is owed. The app always gives it. */
  gate?: ConsentGate | undefined;
  /** The web base the link opens on, from build config (`EXPO_PUBLIC_LEGAL_BASE_URL` today). Never a product name in code. */
  linkBase: string;
  locale?: Locale;
}

export interface RequestLinkModel {
  store: Store<RequestLinkState>;
  setAmount(v: string): void;
  setNote(v: string): void;
  setCurrency(c: Currency): void;
  /** "Share a request link": makes the link and opens the share sheet. */
  create(): Promise<void>;
  /** Opens the share sheet again on the link just made. */
  shareAgain(): Promise<void>;
  load(): Promise<void>;
  cancel(id: string): Promise<void>;
  /** The screen is gone: a refusal that answers a press made on it opens no other screen (T-2206). */
  leave(): void;
  /**
   * The deep link: an app URL that is a request link claims it. Anything else is ignored (returns false). `'keep'` (T-1754): the
   * server did nothing with the link, for a consent owed or a recovery hold, so it is to be claimed again later.
   */
  claimFromUrl(url: string): Promise<boolean | 'keep'>;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The shareable URL: the token goes after `#`, which no server or log ever receives. */
export const requestLinkUrl = (base: string, token: string): string => `${base.replace(/\/+$/, '')}/r#${token}`;

/**
 * The token in a request-link URL on `base`, or undefined. Only `<base>/r#<token>` counts: a token in a query string or a path
 * (which servers log) is refused, and so is any other host or path.
 */
export function parseRequestLinkUrl(url: string, base: string): string | undefined {
  let u: URL;
  let b: URL;
  try {
    u = new URL(url);
    b = new URL(base);
  } catch {
    return undefined;
  }
  const prefix = b.pathname.replace(/\/+$/, '');
  if (u.protocol !== b.protocol || u.host !== b.host || u.pathname.replace(/\/+$/, '') !== `${prefix}/r` || u.search !== '') return undefined;
  const token = u.hash.startsWith('#') ? u.hash.slice(1) : '';
  return TOKEN.test(token) ? token : undefined;
}

export function createRequestLinkModel(deps: RequestLinkDeps): RequestLinkModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<RequestLinkState>({ currency: 'ILS', amountText: '', note: '', busy: false, loaded: false, off: false, links: [] });
  const refusals = createRefusals({ gate: deps.gate, router: deps.router, locale });
  /** How many times the screen was left. */
  let visit = 0;
  /** T-1754: true for a refusal that has a next step, which is then taken or said. `stayed` false (T-2206): no screen is opened. */
  const gated = (e: unknown, returnTo: string, stayed = true): boolean => {
    const next = stayed ? refusals.handle(e, returnTo) : holdProblem(e, locale);
    if (next === undefined) return false;
    store.patch({ busy: false, error: next === 'routed' ? undefined : next });
    return true;
  };
  const fail = (e: unknown): void => {
    if (errorIs(e, { code: 'RATE_LIMITED' })) return store.patch({ busy: false, error: { key: 'pay.link.tooMany' } });
    if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ busy: false, off: true, error: { key: 'pay.link.unavailable' } });
    store.patch({ busy: false, error: { key: 'common.error.generic' } });
  };
  const open = async (url: string, amount: MoneyWire): Promise<void> => {
    const text = format(money(BigInt(amount.minor), amount.currency), intlLocale(locale));
    // A dismissed sheet is not an error: the link exists and can be shared again.
    await deps.share(t('pay.link.shareMessage', locale, { amount: text, url })).catch(() => undefined);
  };
  const refresh = async () => {
    const { items } = await deps.links.list();
    store.patch({ links: [...items] });
  };
  return {
    store,
    setAmount: (v) => store.patch({ amountText: v, error: undefined }),
    setNote: (v) => store.patch({ note: v.slice(0, NOTE_MAX), error: undefined }),
    setCurrency: (currency) => store.patch({ currency }),
    leave: () => void visit++,
    async create() {
      const here = visit;
      const s = store.get();
      const r = parseAmount(s.amountText, s.currency);
      if ('problem' in r) return store.patch({ error: { key: r.problem } });
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        const made = await deps.links.create({ amount: toWire(r.amount), ...(s.note.trim() ? { note: s.note.trim() } : {}) });
        const url = requestLinkUrl(deps.linkBase, made.token);
        store.patch({ busy: false, link: { id: made.id, url, amount: made.amount }, notice: { key: 'pay.link.created' }, amountText: '', note: '' });
        await open(url, made.amount);
        await refresh().catch(() => undefined);
      } catch (e) {
        if (!gated(e, '/pay/request-link', here === visit)) fail(e);
      }
    },
    async shareAgain() {
      const link = store.get().link;
      if (link) await open(link.url, link.amount);
    },
    async load() {
      try {
        await refresh();
        store.patch({ loaded: true });
      } catch (e) {
        fail(e);
        store.patch({ loaded: true });
      }
    },
    async cancel(id) {
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.links.cancel(id);
        store.set((s) => ({ ...s, busy: false, link: s.link?.id === id ? undefined : s.link, notice: { key: 'pay.link.cancelled' } }));
        await refresh().catch(() => undefined);
      } catch (e) {
        if (errorIs(e, { status: 409 })) return store.patch({ busy: false, error: { key: 'pay.link.gone' } });
        fail(e);
      }
    },
    async claimFromUrl(url) {
      const token = parseRequestLinkUrl(url, deps.linkBase);
      if (!token) return false;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.links.claim(token);
        store.patch({ busy: false, notice: { key: 'pay.link.claimed' } });
        deps.router.push(href('/pay/inbox'));
      } catch (e) {
        // The claim's own screen is the inbox it goes on to, so the way back is Home.
        if (gated(e, '/(tabs)/home')) return 'keep';
        // One answer for a link that cannot be used, whatever the reason (the server gives none either).
        if (errorIs(e, { code: 'NOT_FOUND' })) store.patch({ busy: false, error: { key: 'pay.link.gone' } });
        else if (errorIs(e, { code: 'FORBIDDEN' })) store.patch({ busy: false, error: { key: 'pay.link.needsVerify' } });
        else fail(e);
      }
      return true;
    },
  };
}

/** What the root shows about a tapped request link: waiting for T1, or how the claim ended. Never the token or the URL. */
export interface LinkEntryState {
  waiting: boolean;
  message?: Problem | undefined;
}

export interface LinkEntry {
  store: Store<LinkEntryState>;
  /**
   * The app opened on a URL. True when it is a request link on this build's base (only `<base>/r#<token>`); anything else is ignored.
   * `account` is who is signed in right now (undefined when signed out): a link taken while signed in belongs to that account.
   */
  receive(url: string, account?: string | undefined): boolean;
  /** Whether a link is held and not yet claimed. */
  held(): boolean;
  /**
   * Call when the member is signed in as `account`, owes no consent and is past the sign-up screens; claims a held link once T1 is approved.
   * A link held for another account is dropped, never claimed. A link taken while signed out belongs to whoever signs in next.
   */
  settle(account: string): Promise<void>;
  /** The member closes the message or gives the link up; also what sign-out does. Drops the link, the waiting and the result. */
  dismiss(): void;
}

/**
 * The deep-link entry (T-1136). The URL (its fragment is the token) is held in memory only: never in a route, a query string, storage
 * or a log. Ownership: a link taken while signed out is kept until the sign-in that follows (the same flow) and then belongs to that
 * account; a link taken while signed in belongs to that account; sign-out (`dismiss`) clears the link and every message, and `settle`
 * refuses a link owned by another account, so one member can never claim, or see the notice of, another's link. A claim is tried once
 * T1 is approved (`GET /kyc/status`): not approved reads "finish verifying" and the link waits; a status that cannot be read shows the
 * generic error and the link is kept for the next try. The attempt itself drops the token whatever the answer, except a consent owed
 * or a recovery hold (T-1754), which keeps the link for the next try; after every attempt the address-bar
 * fragment is removed (`scrub`, web only). Every dead link reads as the model's one 'no longer valid' message.
 */
export function createLinkEntry(deps: { model: Pick<RequestLinkModel, 'claimFromUrl' | 'store'>; kyc: Pick<KycApi, 'status'>; base: string; scrub?: (() => void) | undefined }): LinkEntry {
  const store = createStore<LinkEntryState>({ waiting: false });
  let url: string | undefined;
  let owner: string | undefined;
  let running = false;
  let again: string | undefined;
  let generation = 0;
  // The address bar is a courtesy: a throw (a sandboxed frame, say) is swallowed and never logged, since the message could name the URL.
  const scrub = () => {
    try {
      deps.scrub?.();
    } catch {
      // ignored
    }
  };
  const drop = () => {
    generation++;
    url = undefined;
    owner = undefined;
    again = undefined;
  };
  const entry: LinkEntry = {
    store,
    held: () => url !== undefined,
    receive(next, account) {
      if (!parseRequestLinkUrl(next, deps.base)) return false;
      url = next;
      owner = account;
      store.set({ waiting: false });
      return true;
    },
    async settle(account) {
      if (!url) return;
      if (running) {
        // A link that arrived while a claim is in flight is tried right after it.
        again = account;
        return;
      }
      if (owner !== undefined && owner !== account) {
        drop();
        return void store.set({ waiting: false });
      }
      owner = account;
      running = true;
      const mine = generation;
      try {
        const status = await deps.kyc.status().then(
          (k) => (k.status === 'approved' ? 'approved' : 'not'),
          () => 'failed',
        );
        if (mine !== generation) return;
        if (status === 'not') return void store.set({ waiting: true });
        if (status === 'failed') return void store.set({ waiting: false, message: { key: 'common.error.generic' } });
        const claiming = url;
        if (!claiming) return;
        url = undefined;
        store.set({ waiting: false });
        const claimed = await deps.model.claimFromUrl(claiming);
        scrub();
        if (mine !== generation) return;
        // Kept, unless a newer link arrived meanwhile; the next try waits for the next call.
        if (claimed === 'keep' && url === undefined) {
          url = claiming;
          again = undefined;
        }
        const m = deps.model.store.get();
        const message = m.error ?? m.notice;
        store.set({ waiting: false, ...(message ? { message } : {}) });
      } finally {
        running = false;
        const next = again;
        again = undefined;
        if (next !== undefined && url) void entry.settle(next);
      }
    },
    dismiss() {
      const held = url !== undefined;
      drop();
      store.set({ waiting: false });
      if (held) scrub();
    },
  };
  return entry;
}
