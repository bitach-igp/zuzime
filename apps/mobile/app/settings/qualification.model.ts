// Settings, "Your qualification" (T-1756): the member's own standing and a request for a review. The calls are bound over the SDK in
// `api.ts`. The screen shows the status, the reason category and the date the server answers and nothing else; asking sends no body.
// While the API answers FEATURE_OFF the screen says it is not available and has no control.
import { errorIs, problemOf, type MyQualification, type QualificationApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';
import { PROFILE_SETTINGS_HREF } from '../(auth)/profile.model.ts';

export interface QualificationState {
  phase: 'loading' | 'ready' | 'off' | 'error';
  standing?: MyQualification | undefined;
  busy: boolean;
  /** The server needs the Israel profile before a review can be asked for. */
  needsProfile: boolean;
  /** The last request failed; the button stays. */
  failed: boolean;
}

export interface QualificationModel {
  store: Store<QualificationState>;
  load(): Promise<void>;
  /** Asks for a review: only from no record or `needs_more`, and once while busy. */
  ask(): Promise<void>;
  goProfile(): void;
}

const REASONS = ['evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other'] as const;

/** The sentence for a reason category; a value this build does not know reads as `other`. */
export const reasonKey = (reason: string | null): CopyKey => `qualification.reason.${REASONS.find((r) => r === reason) ?? 'other'}`;

/** A review can be asked for when there is no record, or the reviewer needs more. */
export const canAsk = (standing: MyQualification | undefined): boolean => standing !== undefined && (standing.status === null || standing.status === 'needs_more');

/** Whether this build has a sentence for the status; a newer one reads as not available, never as an empty card. */
export const knownStatus = (standing: MyQualification): boolean => standing.status === null || ['pending', 'verified', 'needs_more', 'rejected'].includes(standing.status);

export function createQualificationModel(deps: { qualification: QualificationApi; router: Router }): QualificationModel {
  const store = createStore<QualificationState>({ phase: 'loading', busy: false, needsProfile: false, failed: false });
  return {
    store,

    async load() {
      store.patch({ phase: 'loading', needsProfile: false, failed: false });
      try {
        store.patch({ phase: 'ready', standing: await deps.qualification.mine() });
      } catch (e) {
        store.patch({ phase: errorIs(e, { code: 'FEATURE_OFF' }) ? 'off' : 'error' });
      }
    },

    async ask() {
      const s = store.get();
      if (s.busy || s.phase !== 'ready' || !canAsk(s.standing)) return;
      store.patch({ busy: true, needsProfile: false, failed: false });
      try {
        store.patch({ busy: false, standing: await deps.qualification.request() });
      } catch (e) {
        if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ phase: 'off', busy: false });
        const needsProfile = errorIs(e, { code: 'VALIDATION_FAILED' }) && problemOf(e)?.['field'] === 'profile';
        store.patch({ busy: false, needsProfile, failed: !needsProfile });
      }
    },

    goProfile() {
      store.patch({ needsProfile: false });
      deps.router.push(PROFILE_SETTINGS_HREF);
    },
  };
}
