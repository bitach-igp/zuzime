// The `link?token=` screen (T-1373, REQ-WAL-015, REQ-INS-030): a free funding link of either kind, read and accepted signed in
// (as M04 for a funder's invite). A signed-out person signs in or up first and the layout brings them back (resumable). An
// institution's link opens in `verify` until the acceptor has passed T1. Accepting grants no money view; the member chooses
// per account. The token is never logged and never put in another route.
import { errorIs, type FundingLinkApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';

export type LinkMode = 'signin' | 'loading' | 'open' | 'verify' | 'expired' | 'used' | 'own' | 'error' | 'off' | 'done';

export interface LinkState {
  mode: LinkMode;
  kind?: 'from_funder' | 'from_institution' | undefined;
  funderName?: string | undefined;
  institutionName?: string | undefined;
  memberName?: string | undefined;
  busy: boolean;
  /** An accept that failed in transit: the screen stays open and the retry reuses the key. */
  error?: CopyKey | undefined;
}

export interface LinkDeps {
  api: Pick<FundingLinkApi, 'preview' | 'accept'>;
  router: Router;
  token: string | undefined;
  signedIn: () => boolean;
  /** One key per screen. */
  newKey: () => string;
}

/** Tokens are url-safe; anything else is never sent. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,64}$/; // the server's shape (funding-link-invites.ts); anything else never calls

export interface LinkModel {
  store: Store<LinkState>;
  load(): Promise<void>;
  accept(): Promise<void>;
  /** The member has left the screen (T-1949): an answer still out may settle, and takes them nowhere. */
  leave(): void;
  signIn(): void;
  verify(): void;
  /** Back from identity verification (the screen offers it as Try again): reads the link again with the same token. */
  resume(): Promise<void>;
}

export function createLinkModel(deps: LinkDeps): LinkModel {
  const token = deps.token !== undefined && TOKEN_SHAPE.test(deps.token) ? deps.token : undefined;
  const store = createStore<LinkState>(token ? { mode: 'loading', busy: false } : { mode: 'error', busy: false, error: 'link.error' });
  let key: string | undefined;
  const load = async () => {
    if (!token) return;
    if (!deps.signedIn()) return store.patch({ mode: 'signin' });
    store.patch({ mode: 'loading', error: undefined });
    try {
      const p = await deps.api.preview(token);
      const names = { kind: p.kind, funderName: p.funderName, institutionName: p.institutionName, memberName: p.memberName };
      if (p.status === 'accepted') return store.patch({ ...names, mode: 'used' });
      if (p.status === 'expired') return store.patch({ ...names, mode: 'expired' });
      store.patch({ ...names, mode: p.kind === 'from_institution' && p.needsVerification === true ? 'verify' : 'open' });
    } catch (e) {
      if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ mode: 'off', error: undefined });
      store.patch({ mode: 'error', error: 'link.error' });
    }
  };

  let left = false;
  return {
    store,
    leave() {
      left = true;
    },
    load() {
      left = false;
      return load();
    },

    async accept() {
      const s = store.get();
      if (!token || s.mode !== 'open' || s.busy) return;
      key ??= deps.newKey();
      store.patch({ busy: true, error: undefined });
      try {
        await deps.api.accept(token, key);
        store.patch({ mode: 'done', busy: false });
        if (!left) deps.router.replace('/settings/funding-links');
      } catch (e) {
        store.patch({ busy: false });
        // The session ended under the request (T-1975): offer sign-in here, so the same member can come back to this link.
        if (!deps.signedIn()) return store.patch({ mode: 'signin' });
        if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ mode: 'off' });
        // Any other 404: the link no longer exists for this person; a retry would only repeat it.
        if (errorIs(e, { status: 404 })) return store.patch({ mode: 'error', error: 'link.error' });
        if (errorIs(e, { code: 'FORBIDDEN' }) || errorIs(e, { status: 403 })) return store.patch({ mode: 'verify' });
        if (errorIs(e, { status: 422 })) return store.patch({ mode: 'own' });
        if (errorIs(e, { status: 409 })) {
          // Used or expired since the preview: read it again to say which; unreadable reads as used.
          try {
            const p = await deps.api.preview(token);
            return store.patch({ mode: p.status === 'expired' ? 'expired' : 'used' });
          } catch {
            return store.patch({ mode: 'used' });
          }
        }
        store.patch({ error: errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic' });
      }
    },

    signIn() {
      deps.router.push('/sign-in');
    },

    verify() {
      deps.router.push('/kyc');
    },

    async resume() {
      if (store.get().mode === 'verify') await load();
    },
  };
}
