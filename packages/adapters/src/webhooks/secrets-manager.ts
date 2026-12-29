// WebhookSecretStore on AWS Secrets Manager: one secret per endpoint, `{prefix}/{endpointId}`, holding the current and
// previous values and the remembered rotation key hashes. A rotation writes its version under a label of its own, then
// moves AWSCURRENT to it from the version it read, which fails if another writer moved it first. A stop between the two
// leaves AWSCURRENT as it was, and the next rotation takes the label over, so a secret never has more than three labels.
// No value leaves here in an error or a log.
import { EventsError, type Clock } from '@zuz/ports';
import type { SecretsClientLike } from './secrets-manager-client.ts';
import { ROTATION_KEY_MEMORY_MS, ROTATION_KEYS_KEPT, type RotatedSecret, type WebhookSecret, type WebhookSecretStore } from './types.ts';

export const CACHE_MS = 5 * 60_000;
const PENDING_STAGE = 'ZUZPENDING';
const RECOVERY_DAYS = 7;
const MAX_TURNS = 5;
const ENDPOINT_ID = /^whe_[0-9a-f]{32}$/;
const PREFIX = /^[A-Za-z0-9_+=.@-]+(\/[A-Za-z0-9_+=.@-]+)*$/;
const MAX_PREFIX = 400;

interface Stored extends WebhookSecret {
  keys: { hash: string; at: number }[];
}

interface Version {
  versionId: string;
  stored: Stored;
}

const unavailable = (): EventsError => new EventsError('PROVIDER_UNAVAILABLE', 'The webhook secret store is unavailable');
const deleted = (): EventsError => new EventsError('UNKNOWN_ENDPOINT', 'No such webhook endpoint');
const errorName = (e: unknown): string => (e instanceof Error ? e.name : '');
const ended = (secret: WebhookSecret, now: number): boolean => secret.previousUntil !== undefined && Date.parse(secret.previousUntil) <= now;

/** A copy without a previous secret whose end has come. */
function live(secret: WebhookSecret, now: number): WebhookSecret {
  const { previous, previousUntil, ...rest } = secret;
  return ended(secret, now) ? rest : { ...rest, ...(previous ? { previous } : {}), ...(previousUntil ? { previousUntil } : {}) };
}

/** The parser's own error quotes its input, so it goes no further. */
function parse(text: string | undefined): Stored {
  let value: unknown;
  try {
    value = JSON.parse(text ?? '');
  } catch {
    throw unavailable();
  }
  const stored = value as Partial<Stored> | null;
  const texts = [stored?.previous, stored?.previousUntil, stored?.rotatedAt];
  const isKey = (k: Partial<Stored['keys'][number]> | null): boolean => typeof k?.hash === 'string' && typeof k.at === 'number';
  if (typeof stored?.current !== 'string' || !Array.isArray(stored.keys) || !stored.keys.every(isKey) || !texts.every((t) => t === undefined || typeof t === 'string')) throw unavailable();
  return stored as Stored;
}

export class SecretsManagerWebhookSecrets implements WebhookSecretStore {
  // Private fields, so that inspecting or serialising the store shows none of them.
  readonly #client: SecretsClientLike;
  readonly #prefix: string;
  readonly #kmsKeyId: string;
  readonly #clock: Clock;
  readonly #cache = new Map<string, { at: number; secret: WebhookSecret }>();
  /** Counts changes made here: a read that a change overtook is not cached. */
  #changes = 0;

  constructor(deps: { client: SecretsClientLike; prefix: string; kmsKeyId: string; clock?: Clock }) {
    if (deps.prefix.length > MAX_PREFIX || !PREFIX.test(deps.prefix)) throw new Error('Invalid webhook secret prefix');
    if (!deps.kmsKeyId) throw new Error('Webhook secrets need a KMS key');
    this.#client = deps.client;
    this.#prefix = deps.prefix;
    this.#kmsKeyId = deps.kmsKeyId;
    this.#clock = deps.clock ?? { now: () => new Date() };
  }

  /** The KMS key every secret is created under. */
  get kmsKeyId(): string {
    return this.#kmsKeyId;
  }

  async get(endpointId: string): Promise<WebhookSecret | undefined> {
    const name = this.#name(endpointId);
    const at = this.#now();
    const hit = this.#cache.get(endpointId);
    // An entry from after `at` means the clock moved back: its age is unknown, so it is read again.
    if (hit && at >= hit.at && at - hit.at < CACHE_MS) return live(hit.secret, at);
    if (hit) this.#cache.delete(endpointId);
    const changes = this.#changes;
    const found = await this.#read(name);
    if (!found) return undefined;
    const { keys: _keys, ...secret } = found.stored;
    if (changes === this.#changes) this.#cache.set(endpointId, { at, secret });
    return live(secret, this.#now());
  }

  async create(endpointId: string, secret: string): Promise<WebhookSecret> {
    const name = this.#name(endpointId);
    try {
      await this.#client.createSecret({ Name: name, SecretString: JSON.stringify({ current: secret, keys: [] } satisfies Stored), KmsKeyId: this.#kmsKeyId });
      return { current: secret };
    } catch (e) {
      // A secret scheduled for deletion belongs to a deleted endpoint and is not brought back.
      if (errorName(e) === 'InvalidRequestException' && (await this.#scheduled(name))) throw deleted();
      if (errorName(e) !== 'ResourceExistsException') throw unavailable();
    } finally {
      this.#drop(endpointId);
    }
    const found = await this.#read(name);
    // It exists and was not read: the endpoint is gone only where a deletion is scheduled.
    if (!found) throw (await this.#scheduled(name)) ? deleted() : unavailable();
    const { keys: _keys, ...stored } = found.stored;
    return live(stored, this.#now());
  }

  async rotate(endpointId: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<RotatedSecret | undefined> {
    const name = this.#name(endpointId);
    try {
      return await this.#rotate(name, next);
    } finally {
      this.#drop(endpointId);
    }
  }

  async remove(endpointId: string): Promise<void> {
    const name = this.#name(endpointId);
    try {
      await this.#client.deleteSecret({ SecretId: name, RecoveryWindowInDays: RECOVERY_DAYS });
    } catch (e) {
      const gone = errorName(e) === 'ResourceNotFoundException' || (errorName(e) === 'InvalidRequestException' && (await this.#scheduled(name)));
      if (!gone) throw unavailable();
    } finally {
      this.#drop(endpointId);
    }
  }

  async #rotate(name: string, next: { secret: string; rotationKeyHash: string; rotatedAt: string; previousUntil: string }): Promise<RotatedSecret | undefined> {
    const at = Date.parse(next.rotatedAt);
    let found = await this.#read(name);
    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      if (!found) return undefined;
      const { keys, ...secret } = found.stored;
      const remembered = keys.filter((k) => at - k.at < ROTATION_KEY_MEMORY_MS);
      // A remembered key was remembered by a rotation, which wrote both times. The end stays in the answer though it came.
      if (remembered.some((k) => k.hash === next.rotationKeyHash)) return { ...live(secret, this.#now()), previousUntil: secret.previousUntil } as RotatedSecret;
      const rotated = { current: next.secret, previous: secret.current, previousUntil: next.previousUntil, rotatedAt: next.rotatedAt };
      const stored: Stored = { ...rotated, keys: [...remembered, { hash: next.rotationKeyHash, at }].slice(-ROTATION_KEYS_KEPT) };
      try {
        const { VersionId } = await this.#client.putSecretValue({ SecretId: name, SecretString: JSON.stringify(stored), VersionStages: [PENDING_STAGE] });
        if (!VersionId) throw unavailable();
        await this.#client.updateSecretVersionStage({ SecretId: name, VersionStage: 'AWSCURRENT', MoveToVersionId: VersionId, RemoveFromVersionId: found.versionId });
        return rotated;
      } catch {
        // Another writer, a delete, or a move whose answer was lost shows as a new version; anything else is a failure.
        const latest = await this.#read(name);
        if (latest?.versionId === found.versionId) throw unavailable();
        found = latest;
      }
    }
    throw unavailable();
  }

  /** Undefined when there is no secret, or it is scheduled for deletion. */
  async #read(name: string): Promise<Version | undefined> {
    let answer: { VersionId?: string | undefined; SecretString?: string | undefined };
    try {
      answer = await this.#client.getSecretValue({ SecretId: name });
    } catch (e) {
      if (errorName(e) === 'ResourceNotFoundException' || (errorName(e) === 'InvalidRequestException' && (await this.#scheduled(name)))) return undefined;
      throw unavailable();
    }
    if (!answer.VersionId) throw unavailable();
    return { versionId: answer.VersionId, stored: parse(answer.SecretString) };
  }

  async #scheduled(name: string): Promise<boolean> {
    try {
      return (await this.#client.describeSecret({ SecretId: name })).DeletedDate !== undefined;
    } catch (e) {
      if (errorName(e) === 'ResourceNotFoundException') return false;
      throw unavailable();
    }
  }

  #name(endpointId: string): string {
    if (!ENDPOINT_ID.test(endpointId)) throw new EventsError('VALIDATION_FAILED', 'Invalid webhook endpoint id');
    return `${this.#prefix}/${endpointId}`;
  }

  #drop(endpointId: string): void {
    this.#changes += 1;
    this.#cache.delete(endpointId);
  }

  #now(): number {
    return this.#clock.now().getTime();
  }
}
