// Monthly fee authorization model (T-1528, ADR-019 decision 5, owner decision F8): one enrolment's fee agreement in both languages, the
// member's live authorization, and the two things they can do: authorize (the passkey step-up, taken by the SDK) and withdraw.
// House rules of the T-0062 consent: nothing starts agreed, the full text is shown, what is sent is the version and hash of the agreement
// SHOWN (the server's own sha256 of that text), a failure records nothing and offers the same action again with the same key, and every
// change shown comes from a server answer (a success re-reads, nothing is optimistic). This model moves no money: it records a consent.
import { fromWire, type Money } from '@zuz/domain';
import { errorIs, problemOf, type FeeAuthorization, type FeeAuthorizationApi } from '../../src/api.ts';
import type { CopyKey, Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';

export type FeeAuthorizationMode = 'loading' | 'ready' | 'withdrawOnly' | 'withdrawn' | 'off' | 'missing' | 'error';

/** T-1538: with the flag off the server sends only this summary of the agreement, and the live authorization. */
export interface FeeSummaryView {
  version: number;
  title: Record<Locale, string>;
  fee: Money;
}

export interface FeeAgreementView {
  version: number;
  title: Record<Locale, string>;
  /** Untrusted-shaped text: shown as plain text, never as markup or links. */
  body: Record<Locale, string>;
  fee: Money;
  /** Lowercase 64-hex sha256 the server published for exactly this text. */
  hash: string;
  placeholder: boolean;
}

export interface FeeAuthorizationState {
  mode: FeeAuthorizationMode;
  agreement?: FeeAgreementView | undefined;
  /** `withdrawOnly` mode: the summary in place of the agreement (nothing can be granted, so no body). */
  summary?: FeeSummaryView | undefined;
  /** The live authorization, as the server last said; undefined is "Not authorized". */
  live?: FeeAuthorization | undefined;
  /** The language the agreement is shown in; the grant says it was read in this one. */
  shown: Locale;
  /** The "I have read and agree" toggle. Starts off, and goes off again when the text changes. */
  agreed: boolean;
  busy: boolean;
  /** Draft wording: the banner shows. */
  placeholder: boolean;
  /** The authorize button is offered (no live authorization, and not draft wording in production). */
  canAuthorize: boolean;
  confirmingRevoke: boolean;
  /** A newer agreement replaced the one the member was reading. */
  changed: boolean;
  error?: CopyKey | undefined;
}

export interface FeeAuthorizationDeps {
  feeAuthorization: FeeAuthorizationApi;
  enrolmentId: string | undefined;
  /** The app's language: the agreement is first shown in it. */
  locale: Locale;
  newKey: () => string;
  /** In production the server refuses draft wording, so the authorize button is hidden for it. */
  isProd?: boolean;
}

export interface FeeAuthorizationModel {
  store: Store<FeeAuthorizationState>;
  load(): Promise<void>;
  setAgreed(on: boolean): void;
  showLanguage(locale: Locale): void;
  authorize(): Promise<void>;
  /** Opens the confirm step; nothing is called yet. */
  revoke(): void;
  cancelRevoke(): void;
  confirmRevoke(): Promise<void>;
}

const HASH = /^[0-9a-f]{64}$/;
const isOff = (e: unknown) => errorIs(e, { code: 'FEATURE_OFF' });
const isDown = (e: unknown) => errorIs(e, { code: 'PROVIDER_UNAVAILABLE' }) || errorIs(e, { status: 503 });
/** A 4xx is a definite refusal: the request did not land, so its key is spent. Anything else may have landed and keeps its key. */
const isDefinite = (e: unknown) => {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
};
/** A failed READ: nothing was written, so the plain wording is true. */
const readFailure = (e: unknown): CopyKey => (isDown(e) ? 'common.error.unavailable' : 'feeAuth.error');
const isCeremonyRefused = (e: unknown) => errorIs(e, { code: 'PASSKEY_CANCELLED' }) || errorIs(e, { code: 'NO_PASSKEY' });
/**
 * A failed WRITE. Only a 4xx refusal, or a passkey that was never taken (nothing was sent), is known to have changed nothing; a 5xx, a
 * timeout or a lost connection may have landed, so it says only that the result could not be confirmed.
 */
const writeFailure = (e: unknown): CopyKey => (isDefinite(e) || isCeremonyRefused(e) ? 'feeAuth.error' : 'feeAuth.unconfirmed');

export function createFeeAuthorizationModel(deps: FeeAuthorizationDeps): FeeAuthorizationModel {
  const store = createStore<FeeAuthorizationState>({ mode: 'loading', shown: deps.locale, agreed: false, busy: false, placeholder: false, canAuthorize: false, confirmingRevoke: false, changed: false });
  const id = deps.enrolmentId;
  let seq = 0;
  // One key per attempt: minted at the first tap, kept for a retry after a failure that may have landed, dropped on success or a definite refusal.
  let grantKey: string | undefined;
  let revokeKey: string | undefined;

  const derive = (s: Pick<FeeAuthorizationState, 'mode' | 'live' | 'placeholder'>): boolean => s.mode === 'ready' && !s.live && !(s.placeholder && deps.isProd === true);

  /** Reads the state; `quiet` keeps what is shown when the read fails (a refresh after a write). Returns whether it was read. */
  const read = async (quiet = false, afterRevoke = false): Promise<boolean> => {
    if (id === undefined) {
      store.patch({ mode: 'missing', canAuthorize: false });
      return false;
    }
    const mine = ++seq;
    try {
      const r = await deps.feeAuthorization.get(id);
      if (mine !== seq) return false;
      if (r.enabled === false) {
        // The flag is off and an authorization is live: it can be withdrawn, nothing can be granted.
        const summary: FeeSummaryView = { version: r.agreement.version, title: { en: r.agreement.title.en, he: r.agreement.title.he }, fee: fromWire(r.agreement.fee) };
        store.patch({ mode: 'withdrawOnly', summary, agreement: undefined, live: r.live, placeholder: false, canAuthorize: false, agreed: false, changed: false, error: undefined });
        return true;
      }
      const a = r.agreement;
      if (!HASH.test(a.hash)) throw new Error('agreement hash is not 64 lowercase hex');
      const agreement: FeeAgreementView = { version: a.version, title: { en: a.title.en, he: a.title.he }, body: { en: a.body.en, he: a.body.he }, fee: fromWire(a.fee), hash: a.hash, placeholder: a.placeholder };
      const live = r.live ?? undefined;
      // A different text than the one the toggle was given for: the member agrees again.
      const same = store.get().agreement?.version === agreement.version && store.get().agreement?.hash === agreement.hash;
      store.patch({ mode: 'ready', summary: undefined, agreement, live, placeholder: agreement.placeholder, canAuthorize: derive({ mode: 'ready', live, placeholder: agreement.placeholder }), ...(same ? {} : { agreed: false }), error: undefined });
      return true;
    } catch (e) {
      if (mine !== seq) return false;
      // A withdrawal just landed and the flag is off: the authorization is gone and nothing else is offered.
      if (isOff(e) && afterRevoke) store.patch({ mode: 'withdrawn', agreement: undefined, summary: undefined, live: undefined, agreed: false, canAuthorize: false, confirmingRevoke: false, error: undefined });
      else if (isOff(e)) store.patch({ mode: 'off', agreement: undefined, summary: undefined, live: undefined, agreed: false, canAuthorize: false, confirmingRevoke: false, error: undefined });
      else if (errorIs(e, { code: 'NOT_FOUND' })) store.patch({ mode: 'missing', agreement: undefined, live: undefined, agreed: false, canAuthorize: false, confirmingRevoke: false, error: undefined });
      else if (!quiet) store.patch({ mode: 'error', agreement: undefined, live: undefined, agreed: false, canAuthorize: false, confirmingRevoke: false, error: readFailure(e) });
      return false;
    }
  };

  const load = async () => {
    store.patch({ mode: 'loading', error: undefined });
    await read();
  };

  const authorize = async () => {
    const s = store.get();
    if (id === undefined || s.busy || !s.canAuthorize || !s.agreed || !s.agreement) return;
    const shownAgreement = s.agreement;
    const key = (grantKey ??= deps.newKey());
    store.patch({ busy: true, error: undefined, changed: false });
    try {
      const granted = await deps.feeAuthorization.grant(id, { agreementVersion: shownAgreement.version, agreementHash: shownAgreement.hash, locale: s.shown }, key);
      grantKey = undefined;
      store.patch({ busy: false });
      // The state comes from the server; if that read fails the server's own answer to the grant stands in for it.
      if (!(await read(true))) store.patch({ live: granted, canAuthorize: false });
    } catch (e) {
      if (isDefinite(e)) grantKey = undefined;
      if (isOff(e)) return store.patch({ mode: 'off', busy: false, agreed: false, canAuthorize: false });
      if (errorIs(e, { code: 'NOT_FOUND' })) return store.patch({ mode: 'missing', busy: false, agreed: false, canAuthorize: false });
      const newer = errorIs(e, { code: 'VALIDATION_FAILED' }) && typeof problemOf(e)?.['agreementVersion'] === 'number';
      if (newer) {
        store.patch({ busy: false, agreed: false });
        await read(true);
        return store.patch({ agreed: false, changed: true });
      }
      const error = writeFailure(e);
      store.patch({ busy: false, error });
      // It may have landed: read again, quietly. A grant now live is done (its key is spent and no failure is shown); otherwise the same key stays.
      if (error === 'feeAuth.unconfirmed' && (await read(true))) {
        if (store.get().live) grantKey = undefined;
        store.patch({ error: store.get().live ? undefined : error });
      }
    }
  };

  const confirmRevoke = async () => {
    const s = store.get();
    if (id === undefined || s.busy || !s.confirmingRevoke || !s.live) return;
    const key = (revokeKey ??= deps.newKey());
    store.patch({ busy: true, error: undefined });
    try {
      await deps.feeAuthorization.revoke(id, key);
      revokeKey = undefined;
      store.patch({ busy: false, confirmingRevoke: false, agreed: false });
      if (!(await read(true, true))) {
        // The read failed: the server's answer to the withdrawal stands in for it.
        const wasWithdrawOnly = store.get().mode === 'withdrawOnly';
        store.patch({ live: undefined, ...(wasWithdrawOnly ? { mode: 'withdrawn' as const } : {}), canAuthorize: derive({ mode: store.get().mode, live: undefined, placeholder: store.get().placeholder }) });
      }
    } catch (e) {
      if (isDefinite(e)) revokeKey = undefined;
      const error = writeFailure(e);
      store.patch({ busy: false, confirmingRevoke: false, error });
      // Nothing live to withdraw any more (NOT_FOUND), or an unconfirmed answer that may have landed: show what the server says now.
      if (errorIs(e, { code: 'NOT_FOUND' }) || error === 'feeAuth.unconfirmed') {
        const readOk = await read(true, true);
        // The flag is off and nothing is live any more: withdrawn, with nothing left to report.
        if (store.get().mode === 'withdrawn') {
          revokeKey = undefined;
          store.patch({ error: undefined });
        } else if (readOk) {
          const gone = !store.get().live;
          if (gone) revokeKey = undefined;
          // A read clears the message; it stays while the authorization is still live (the answer is still unconfirmed), and goes once it is gone.
          store.patch({ error: gone || error === 'feeAuth.error' ? undefined : error });
        }
      }
    }
  };

  return {
    store,
    load,
    setAgreed: (on) => {
      if (store.get().canAuthorize && !store.get().busy) store.patch({ agreed: on, ...(on ? { changed: false } : {}) });
    },
    showLanguage: (locale) => store.patch({ shown: locale }),
    authorize,
    revoke: () => {
      const s = store.get();
      if (s.live && !s.busy) store.patch({ confirmingRevoke: true, error: undefined });
    },
    cancelRevoke: () => store.patch({ confirmingRevoke: false }),
    confirmRevoke,
  };
}
