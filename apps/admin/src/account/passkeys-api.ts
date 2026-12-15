// The console's calls to the staff passkey API (T-1501): list, add (two steps) and remove, over the typed SDK. Pure over a client, so a test
// drives it with a fake fetch. The API refuses without a fresh staff step-up; that surfaces as `StepUpRequiredError`, which the route
// wrapper (`withStepUpRoute`) and the add flow's client component both answer with the passkey ceremony, never as a failure.
import { ApiError, type Client } from '@zuz/sdk';
import { StepUpRequiredError } from '../data/http.ts';
import type { PasskeyItem } from './passkeys-view.ts';

/** A refusal the person should read, by kind; `message` is the API's own words (server-authored, no secret in it). */
export class PasskeyError extends Error {
  readonly kind: 'conflict' | 'ambiguous' | 'not_found' | 'invalid' | 'unavailable' | 'failed';
  constructor(kind: PasskeyError['kind'], message: string) {
    super(message);
    this.name = 'PasskeyError';
    this.kind = kind;
  }
}

export interface PasskeysApi {
  list(): Promise<PasskeyItem[]>;
  /** Registration options for a new passkey (`excludeCredentials` already holds the account's own). */
  begin(): Promise<{ options: unknown }>;
  finish(input: { response: unknown; nickname?: string | undefined }): Promise<void>;
  remove(hint: string): Promise<void>;
}

const mapError = (e: unknown): never => {
  if (e instanceof ApiError) {
    const code = e.problem.code;
    if (code === 'STEP_UP_REQUIRED') throw new StepUpRequiredError(e.message);
    if (code === 'IDEMPOTENCY_CONFLICT') throw new PasskeyError(e.problem['reason'] === 'ambiguous_hint' ? 'ambiguous' : 'conflict', e.message);
    if (code === 'NOT_FOUND') throw new PasskeyError('not_found', e.message);
    if (code === 'VALIDATION_FAILED') throw new PasskeyError('invalid', e.message);
    if (code === 'FEATURE_OFF' || code === 'PROVIDER_UNAVAILABLE') throw new PasskeyError('unavailable', e.message);
    throw new PasskeyError('failed', e.message);
  }
  throw e;
};

export function passkeysApi(client: Client): PasskeysApi {
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      return mapError(e);
    }
  };
  return {
    async list() {
      const r = await run(() => client.get('/admin/auth/passkeys'));
      return r.items.map((i) => ({ credentialIdHint: i.credentialIdHint, ...(i.nickname !== undefined ? { nickname: i.nickname } : {}), createdAt: i.createdAt, ...(i.lastUsedAt !== undefined ? { lastUsedAt: i.lastUsedAt } : {}) }));
    },
    async begin() {
      const r = await run(() => client.post('/admin/auth/passkeys', { body: {} }));
      if (r.options === undefined) throw new PasskeyError('failed', 'The API gave no passkey options');
      return { options: r.options };
    },
    async finish({ response, nickname }) {
      await run(() => client.post('/admin/auth/passkeys', { body: { response: response as Record<string, never>, ...(nickname !== undefined ? { nickname } : {}) } }));
    },
    async remove(hint) {
      await run(() => client.delete('/admin/auth/passkeys/{credentialId}', { path: { credentialId: hint } }));
    },
  };
}
