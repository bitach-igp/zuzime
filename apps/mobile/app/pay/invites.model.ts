// The invites a member sent (T-1757, REQ-PAY-001): the list with each one's state, and "Send now" for one whose invitee joined.
// "Send now" claims the invite and hands the recipient and the amount hint to the pay model, which opens the ordinary send at its
// next step: the amount, the confirmation, the step-up, the limits and the hold are those of every send. Nothing here moves money.
// The recipient's name is that member's own text, shown as text.
import { toDecimal } from '@zuz/domain';
import { errorIs, type RecipientInvite, type RecipientInvitesApi } from '../../src/api.ts';
import type { ConsentGate } from '../../src/consent.ts';
import type { CopyKey, Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';
import { createRefusals } from '../../src/refusals.ts';
import { capText, WHO_NAME_MAX, type PayModel } from './pay.model.ts';

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string>;
}

export interface InvitesState {
  /** `ready` only after the list answered: until then nothing says there are none. */
  mode: 'loading' | 'ready' | 'error';
  items: readonly RecipientInvite[];
  /** The API answered FEATURE_OFF. */
  off: boolean;
  /** A claim is out, or the send it leads to is being opened. */
  busy: boolean;
  error?: Problem | undefined;
}

export interface InvitesDeps {
  invites: Pick<RecipientInvitesApi, 'list' | 'claim'>;
  /** The screen's own pay model: it opens the send. */
  pay: Pick<PayModel, 'setRecipient' | 'setCurrency' | 'setAmount' | 'goAmount'>;
  router: Router;
  gate?: ConsentGate | undefined;
  locale?: Locale;
}

export interface InvitesModel {
  store: Store<InvitesState>;
  load(): Promise<void>;
  /** "Send now" on a claimable invite. */
  sendNow(id: string): Promise<void>;
  /** The screen is gone: a claim still out opens nothing when it answers. */
  leave(): void;
}

/** Pay home shows its row only when the list answers and holds an invite. */
export async function hasInvites(invites: Pick<RecipientInvitesApi, 'list'>): Promise<boolean> {
  try {
    return (await invites.list()).items.length > 0;
  } catch {
    return false;
  }
}

export function createInvitesModel(deps: InvitesDeps): InvitesModel {
  const store = createStore<InvitesState>({ mode: 'loading', items: [], off: false, busy: false });
  const refusals = createRefusals({ gate: deps.gate, router: deps.router, locale: deps.locale ?? 'en' });
  let visit = 0;
  const fail = (e: unknown): void => {
    const next = refusals.handle(e, '/pay/invites');
    if (next !== undefined) return store.patch({ error: next === 'routed' ? undefined : next });
    if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ off: true, items: [], error: undefined });
    store.patch({ error: { key: 'common.error.generic' } });
  };
  const refresh = async (): Promise<void> => {
    const { items } = await deps.invites.list();
    store.patch({ mode: 'ready', items: [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) });
  };
  const cannotReceive = (displayName?: string): Problem => {
    const name = capText(displayName ?? '', WHO_NAME_MAX).trim();
    return name ? { key: 'pay.invites.cannotReceiveNamed', vars: { name: `\u2068${name}\u2069` } } : { key: 'pay.invites.cannotReceive' };
  };
  return {
    store,
    leave: () => void visit++,
    async load() {
      store.patch({ error: undefined });
      try {
        await refresh();
      } catch (e) {
        store.patch({ mode: 'error' });
        fail(e);
      }
    },
    async sendNow(id) {
      const s = store.get();
      if (s.busy || s.items.find((i) => i.id === id)?.status !== 'claimable') return;
      store.patch({ busy: true, error: undefined });
      const here = visit;
      try {
        const { invite, recipient } = await deps.invites.claim(id);
        if (here !== visit) return;
        if (!recipient.canReceive) return store.patch({ error: cannotReceive(recipient.displayName) });
        // Claimed: the row offers no second send from here.
        store.set((cur) => ({ ...cur, items: cur.items.map((i) => (i.id === id ? invite : i)) }));
        deps.pay.setRecipient(recipient.partyId);
        if (invite.amountHint) deps.pay.setCurrency(invite.amountHint.currency);
        deps.pay.setAmount(invite.amountHint ? toDecimal(BigInt(invite.amountHint.minor)) : '');
        await deps.pay.goAmount();
      } catch (e) {
        if (here !== visit) return;
        if (errorIs(e, { code: 'NOT_FOUND' })) return store.patch({ error: cannotReceive() });
        // Not joined yet, or run out: the list says which.
        if (errorIs(e, { status: 409 })) return await refresh().catch(fail);
        fail(e);
      } finally {
        store.patch({ busy: false });
      }
    },
  };
}
