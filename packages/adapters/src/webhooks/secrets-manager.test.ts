import { createHash, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { eventsContract } from '@zuz/ports/contracts';
import { describe, expect, it, vi } from 'vitest';
import { InHouseEvents, type WebhookTransport } from './in-house.ts';
import { MemoryWebhookSecrets, MemoryWebhookStore } from './memory.ts';
import { wrapSecretsManager, type SecretsClientLike } from './secrets-manager-client.ts';
import { CACHE_MS, SecretsManagerWebhookSecrets } from './secrets-manager.ts';
import { ROTATION_KEY_MEMORY_MS, ROTATION_KEYS_KEPT, type WebhookSecretStore } from './types.ts';

const HOUR = 3_600_000;
const PREFIX = 'test/webhooks';
const ID = `whe_${'a'.repeat(32)}`;
const NAME = `${PREFIX}/${ID}`;
const KEY = 'arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000';
const MARKER = 'whsec_marker-value';

type Method = keyof SecretsClientLike;

interface Held {
  versions: Map<string, string>;
  stages: Map<string, string>;
  deletedDate?: Date;
}

const awsError = (name: string, request?: unknown): Error => Object.assign(new Error(`${name} ${JSON.stringify(request)}`), { name, $request: request });

/** Secrets Manager in memory: versions, staging labels, conditional label moves and scheduled deletion. */
class FakeSecrets implements SecretsClientLike {
  readonly secrets = new Map<string, Held>();
  readonly calls: { method: Method; input: Record<string, unknown> }[] = [];
  /** Runs before a call takes effect; throwing fails the call. */
  before: (method: Method, input: Record<string, unknown>) => void | Promise<void> = () => {};
  /** Runs after a call took effect; throwing loses its answer. */
  after: (method: Method) => void | Promise<void> = () => {};

  private async call<T>(method: Method, input: object, act: () => T): Promise<T> {
    const seen = input as Record<string, unknown>;
    this.calls.push({ method, input: seen });
    await new Promise((done) => setImmediate(done));
    await this.before(method, seen);
    const answer = act();
    await this.after(method);
    return answer;
  }

  private live(name: string): Held {
    const held = this.secrets.get(name);
    if (!held) throw awsError('ResourceNotFoundException');
    if (held.deletedDate) throw awsError('InvalidRequestException');
    return held;
  }

  createSecret(input: { Name: string; SecretString: string; KmsKeyId: string }) {
    return this.call('createSecret', input, () => {
      const held = this.secrets.get(input.Name);
      if (held) throw awsError(held.deletedDate ? 'InvalidRequestException' : 'ResourceExistsException', input);
      const id = randomUUID();
      this.secrets.set(input.Name, { versions: new Map([[id, input.SecretString]]), stages: new Map([['AWSCURRENT', id]]) });
      return {};
    });
  }

  getSecretValue(input: { SecretId: string }) {
    return this.call('getSecretValue', input, () => {
      const held = this.live(input.SecretId);
      const id = held.stages.get('AWSCURRENT')!;
      return { VersionId: id, SecretString: held.versions.get(id)! };
    });
  }

  putSecretValue(input: { SecretId: string; SecretString: string; VersionStages: string[] }) {
    return this.call('putSecretValue', input, () => {
      const held = this.live(input.SecretId);
      const id = randomUUID();
      held.versions.set(id, input.SecretString);
      for (const stage of input.VersionStages) held.stages.set(stage, id);
      if (held.stages.size > 20) throw awsError('LimitExceededException');
      return { VersionId: id };
    });
  }

  updateSecretVersionStage(input: { SecretId: string; VersionStage: string; MoveToVersionId: string; RemoveFromVersionId: string }) {
    return this.call('updateSecretVersionStage', input, () => {
      const held = this.live(input.SecretId);
      const from = held.stages.get(input.VersionStage);
      if (from !== input.RemoveFromVersionId) throw awsError('InvalidParameterException');
      held.stages.set(input.VersionStage, input.MoveToVersionId);
      if (input.VersionStage === 'AWSCURRENT') held.stages.set('AWSPREVIOUS', from);
      return {};
    });
  }

  deleteSecret(input: { SecretId: string; RecoveryWindowInDays: number }) {
    return this.call('deleteSecret', input, () => {
      this.live(input.SecretId).deletedDate = new Date();
      return {};
    });
  }

  describeSecret(input: { SecretId: string }) {
    return this.call('describeSecret', input, () => {
      const held = this.secrets.get(input.SecretId);
      if (!held) throw awsError('ResourceNotFoundException');
      return held.deletedDate ? { DeletedDate: held.deletedDate } : {};
    });
  }

  value(name = NAME): { current: string; previous?: string; keys: { hash: string }[] } {
    const held = this.secrets.get(name)!;
    return JSON.parse(held.versions.get(held.stages.get('AWSCURRENT')!)!);
  }

  count(method: Method): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

function setup() {
  const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  const fake = new FakeSecrets();
  const store = new SecretsManagerWebhookSecrets({ client: fake, prefix: PREFIX, kmsKeyId: KEY, clock });
  /** A second process on the same secrets. */
  const other = new SecretsManagerWebhookSecrets({ client: fake, prefix: PREFIX, kmsKeyId: KEY, clock });
  return { clock, fake, store, other };
}

const rotation = (clock: AdvanceableClock, secret: string, key: string) => ({
  secret,
  rotationKeyHash: createHash('sha256').update(key).digest('hex'),
  rotatedAt: clock.now().toISOString(),
  previousUntil: new Date(clock.now().getTime() + 24 * HOUR).toISOString(),
});

function harness(make: (clock: AdvanceableClock) => WebhookSecretStore) {
  const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
  const requests: { headers: Record<string, string>; body: string }[] = [];
  const transport: WebhookTransport = async (url, init) => {
    requests.push({ headers: init.headers!, body: String(init.body) });
    return { status: url.includes('/fail') ? 500 : 200, headers: { get: () => null }, truncated: false, text: async () => '' };
  };
  const store = new MemoryWebhookStore();
  const secrets = make(clock);
  const recorded: { attemptNumber: number; status: string }[] = [];
  const record = store.recordDelivery.bind(store);
  store.recordDelivery = async (claim, attempt) => {
    const kept = await record(claim, attempt);
    if (kept) recorded.push(kept);
    return kept;
  };
  const port = new InHouseEvents({ store, secrets, transport, clock });
  const endpoint = () => port.createEndpoint({ institutionId: 'org_1', url: 'https://hooks.example/ok', eventTypes: ['collection.paid'] }, 'ep-1');
  return { clock, requests, secrets, recorded, port, endpoint };
}

const awsStore = (clock: AdvanceableClock) => new SecretsManagerWebhookSecrets({ client: new FakeSecrets(), prefix: PREFIX, kmsKeyId: KEY, clock });

const contracted = new WeakMap<object, ReturnType<typeof harness>>();
eventsContract(
  'in-house on Secrets Manager',
  () => {
    const h = harness(awsStore);
    contracted.set(h.port, h);
    return h.port;
  },
  {
    goodUrl: 'https://console.yeshiva.example/hooks/zuz',
    failingUrl: 'https://console.yeshiva.example/hooks/fail',
    settle: async (port) => {
      const h = contracted.get(port)!;
      await h.port.deliverDue(100, h.clock.now());
    },
    lastRequest: async (port) => contracted.get(port)!.requests.at(-1)!,
    runRetriesAfter: async (port, ms) => {
      const h = contracted.get(port)!;
      h.clock.advance(ms);
      const before = h.recorded.length;
      await h.port.deliverDue(100, h.clock.now());
      return h.recorded.slice(before);
    },
  },
);

describe.each([
  ['memory', (): WebhookSecretStore => new MemoryWebhookSecrets()],
  ['Secrets Manager', awsStore],
] as const)('WebhookSecretStore: %s', (_name, make) => {
  const start = () => {
    const clock = fixedClock('2026-11-01T10:00:00Z') as AdvanceableClock;
    return { clock, store: make(clock) };
  };

  it('creates once, answers the stored secret on a repeat and rotates only what exists', async () => {
    const { clock, store } = start();
    expect(await store.get(ID)).toBeUndefined();
    expect(await store.rotate(ID, rotation(clock, 'whsec_two', 'k'))).toBeUndefined();
    expect(await store.get(ID)).toBeUndefined();
    const [a, b] = await Promise.all([store.create(ID, 'whsec_one'), store.create(ID, 'whsec_other')]);
    expect(a).toEqual(b);
    expect(await store.create(ID, 'whsec_third')).toEqual(a);
    expect(await store.get(ID)).toEqual(a);
  });

  it('a rotation keeps the previous secret for 24 hours', async () => {
    const { clock, store } = start();
    await store.create(ID, 'whsec_one');
    const next = rotation(clock, 'whsec_two', 'a');
    const rotated = { current: 'whsec_two', previous: 'whsec_one', previousUntil: next.previousUntil, rotatedAt: next.rotatedAt };
    expect(await store.rotate(ID, next)).toEqual(rotated);
    clock.advance(24 * HOUR - 1);
    expect(await store.get(ID)).toEqual(rotated);
  });

  it('keys A, B and A again rotate twice, and A is new again after its time', async () => {
    const { clock, store } = start();
    await store.create(ID, 'whsec_one');
    await store.rotate(ID, rotation(clock, 'whsec_a', 'a'));
    clock.advance(HOUR);
    const b = await store.rotate(ID, rotation(clock, 'whsec_b', 'b'));
    clock.advance(ROTATION_KEY_MEMORY_MS - HOUR - 1);
    expect(await store.rotate(ID, rotation(clock, 'whsec_repeat', 'a'))).toEqual(b);
    clock.advance(1);
    expect(await store.rotate(ID, rotation(clock, 'whsec_later', 'a'))).toMatchObject({ current: 'whsec_later', previous: 'whsec_b' });
  });

  it('keeps a bounded number of rotation keys, dropping the oldest', async () => {
    const { clock, store } = start();
    await store.create(ID, 'whsec_one');
    for (let i = 0; i <= ROTATION_KEYS_KEPT; i += 1) await store.rotate(ID, rotation(clock, `whsec_${i}`, `k${i}`));
    expect((await store.rotate(ID, rotation(clock, 'whsec_again', 'k1')))!.current).toBe(`whsec_${ROTATION_KEYS_KEPT}`);
    expect((await store.rotate(ID, rotation(clock, 'whsec_again', 'k0')))!.current).toBe('whsec_again');
  });

  it('removes, and removing again is a success', async () => {
    const { clock, store } = start();
    await store.remove(ID);
    await store.create(ID, 'whsec_one');
    await store.remove(ID);
    await store.remove(ID);
    expect(await store.get(ID)).toBeUndefined();
    expect(await store.rotate(ID, rotation(clock, 'whsec_two', 'a'))).toBeUndefined();
  });

  it('a delete that completes while a repeated create is writing leaves no secret', async () => {
    const h = harness(make);
    const ep = await h.endpoint();
    const create = h.secrets.create.bind(h.secrets);
    vi.spyOn(h.secrets, 'create').mockImplementationOnce(async (id, secret) => {
      await h.port.deleteEndpoint(id, 'del');
      return create(id, secret);
    });
    await expect(h.endpoint()).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(await h.secrets.get(ep.endpointId)).toBeUndefined();
    await expect(h.port.rotateSecret(ep.endpointId, 'rot')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
  });
});

describe('SecretsManagerWebhookSecrets: names', () => {
  it('keeps one secret per endpoint under the prefix', async () => {
    const { fake, store } = setup();
    await store.create(ID, 'whsec_one');
    expect([...fake.secrets.keys()]).toEqual([NAME]);
  });

  it('an endpoint id of any other shape reaches no name', async () => {
    const { clock, fake, store } = setup();
    for (const id of ['', '..', `${ID}/x`, `../${ID}`, `${ID}\n`, `x${ID}`, ID.toUpperCase(), 'whe_abc']) {
      for (const call of [() => store.get(id), () => store.create(id, 'whsec_x'), () => store.rotate(id, rotation(clock, 'whsec_x', 'k')), () => store.remove(id)]) {
        await expect(call()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      }
    }
    expect(fake.calls).toEqual([]);
  });

  it('refuses a prefix that is not a plain path', () => {
    for (const prefix of ['', '/a', 'a/', 'a//b', 'a b', 'a*', 'a\n', 'a'.repeat(401)]) {
      expect(() => new SecretsManagerWebhookSecrets({ client: new FakeSecrets(), prefix, kmsKeyId: KEY })).toThrow('prefix');
    }
  });
});

describe('SecretsManagerWebhookSecrets: rotation', () => {
  it('reads without a previous secret whose end has come', async () => {
    const { clock, store } = setup();
    await store.create(ID, 'whsec_one');
    const next = rotation(clock, 'whsec_two', 'a');
    await store.rotate(ID, next);
    clock.advance(24 * HOUR - 1);
    expect(await store.get(ID)).toHaveProperty('previous', 'whsec_one');
    clock.advance(1);
    const ended = { current: 'whsec_two', rotatedAt: next.rotatedAt };
    expect(await store.get(ID)).toEqual(ended);
    expect(await store.create(ID, 'whsec_x')).toEqual(ended);
  });

  it('a repeat of a remembered key answers without a previous secret from its end on, and keeps the end', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    // An end well before the key is forgotten.
    const next = { ...rotation(clock, 'whsec_two', 'a'), previousUntil: new Date(clock.now().getTime() + HOUR).toISOString() };
    await store.rotate(ID, next);
    const repeat = () => store.rotate(ID, { ...next, secret: 'whsec_repeat', rotatedAt: clock.now().toISOString() });
    const ended = { current: 'whsec_two', previousUntil: next.previousUntil, rotatedAt: next.rotatedAt };
    clock.advance(HOUR - 1);
    expect(await repeat()).toEqual({ ...ended, previous: 'whsec_one' });
    clock.advance(1);
    expect(await repeat()).toEqual(ended);
    expect(fake.count('putSecretValue')).toBe(1);
  });

  it('a rotation in this process or another at once takes effect after the first, and neither is lost', async () => {
    const { clock, fake, store, other } = setup();
    await store.create(ID, 'whsec_one');
    const [a, b] = await Promise.all([store.rotate(ID, rotation(clock, 'whsec_a', 'a')), other.rotate(ID, rotation(clock, 'whsec_b', 'b'))]);
    const last = fake.value();
    expect([last.current, last.previous].sort()).toEqual(['whsec_a', 'whsec_b']);
    expect(last.keys).toHaveLength(2);
    expect([a!.current, b!.current]).toEqual(['whsec_a', 'whsec_b']);
    expect([a!.previous, b!.previous]).toContain('whsec_one');
  });

  it('keeps three staging labels at most over many rotations', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    for (let i = 0; i < 25; i += 1) await store.rotate(ID, rotation(clock, `whsec_${i}`, `k${i}`));
    expect([...fake.secrets.get(NAME)!.stages.keys()].sort()).toEqual(['AWSCURRENT', 'AWSPREVIOUS', 'ZUZPENDING']);
  });

  it('a stop between the two writes changes nothing that is read, and a repeat of the key rotates', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    fake.before = (method) => {
      if (method === 'updateSecretVersionStage') throw awsError('InternalServiceError');
    };
    await expect(store.rotate(ID, rotation(clock, 'whsec_lost', 'a'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(fake.count('putSecretValue')).toBe(1);
    expect(await store.get(ID)).toEqual({ current: 'whsec_one' });
    fake.before = () => {};
    expect(await store.rotate(ID, rotation(clock, 'whsec_two', 'a'))).toMatchObject({ current: 'whsec_two', previous: 'whsec_one' });
  });

  it('a move whose answer is lost rotates once', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    fake.after = (method) => {
      if (method === 'updateSecretVersionStage') throw awsError('TimeoutError');
    };
    expect(await store.rotate(ID, rotation(clock, 'whsec_two', 'a'))).toMatchObject({ current: 'whsec_two', previous: 'whsec_one' });
    expect(fake.count('putSecretValue')).toBe(1);
  });

  it('gives up after a bounded number of lost turns', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    fake.before = (method) => {
      if (method !== 'updateSecretVersionStage') return;
      const held = fake.secrets.get(NAME)!;
      const id = randomUUID();
      held.versions.set(id, held.versions.get(held.stages.get('AWSCURRENT')!)!);
      held.stages.set('AWSCURRENT', id);
    };
    await expect(store.rotate(ID, rotation(clock, 'whsec_two', 'a'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(fake.count('putSecretValue')).toBe(5);
  });

  it('a delete between the two writes answers no secret', async () => {
    const { clock, fake, store, other } = setup();
    await store.create(ID, 'whsec_one');
    fake.before = async (method) => {
      if (method === 'updateSecretVersionStage') await other.remove(ID);
    };
    expect(await store.rotate(ID, rotation(clock, 'whsec_two', 'a'))).toBeUndefined();
  });

  it('schedules a deletion with a recovery window, and a create for it is refused', async () => {
    const { fake, store } = setup();
    await store.create(ID, 'whsec_one');
    await store.remove(ID);
    expect(fake.calls.find((c) => c.method === 'deleteSecret')!.input).toEqual({ SecretId: NAME, RecoveryWindowInDays: 7 });
    await expect(store.create(ID, 'whsec_two')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
    expect(fake.secrets.get(NAME)!.versions.size).toBe(1);
  });
});

describe('SecretsManagerWebhookSecrets: a secret that exists and cannot be read', () => {
  it('create answers PROVIDER_UNAVAILABLE unless a deletion is scheduled', async () => {
    const { fake, store } = setup();
    await store.create(ID, 'whsec_one');
    fake.before = (method) => {
      if (method === 'getSecretValue') throw awsError('ResourceNotFoundException');
    };
    await expect(store.create(ID, 'whsec_two')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    fake.secrets.get(NAME)!.deletedDate = new Date();
    fake.before = (method) => {
      if (method === 'createSecret') throw awsError('ResourceExistsException');
    };
    await expect(store.create(ID, 'whsec_two')).rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
  });

  it.each([
    ['get', (s: WebhookSecretStore) => s.get(ID)],
    ['create', (s: WebhookSecretStore) => s.create(ID, MARKER)],
    ['rotate', (s: WebhookSecretStore, clock: AdvanceableClock) => s.rotate(ID, rotation(clock, MARKER, 'a'))],
    ['remove', (s: WebhookSecretStore) => s.remove(ID)],
  ] as const)('a failing describe makes %s PROVIDER_UNAVAILABLE with no value', async (_name, run) => {
    const { clock, fake, store } = setup();
    await store.create(ID, MARKER);
    await store.remove(ID);
    fake.before = (method, input) => {
      if (method === 'describeSecret') throw awsError('ThrottlingException', { ...input, marker: MARKER });
    };
    const error = await run(store, clock).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ name: 'EventsError', code: 'PROVIDER_UNAVAILABLE' });
    expect(`${String(error)} ${inspect(error, { depth: 10, showHidden: true })}`).not.toContain(MARKER);
  });
});

describe('SecretsManagerWebhookSecrets: cache', () => {
  it('serves for 5 minutes and reads again after', async () => {
    const { clock, fake, store, other } = setup();
    await store.create(ID, 'whsec_one');
    await store.get(ID);
    await other.rotate(ID, rotation(clock, 'whsec_two', 'a'));
    const reads = fake.count('getSecretValue');
    clock.advance(CACHE_MS - 1);
    expect(await store.get(ID)).toEqual({ current: 'whsec_one' });
    expect(fake.count('getSecretValue')).toBe(reads);
    clock.advance(1);
    expect(await store.get(ID)).toMatchObject({ current: 'whsec_two' });
    expect(CACHE_MS).toBe(5 * 60_000);
  });

  it('reads again when the clock has moved back', async () => {
    let now = Date.parse('2026-11-01T10:00:00Z');
    const fake = new FakeSecrets();
    const store = new SecretsManagerWebhookSecrets({ client: fake, prefix: PREFIX, kmsKeyId: KEY, clock: { now: () => new Date(now) } });
    await store.create(ID, 'whsec_one');
    await store.get(ID);
    now -= 1;
    const reads = fake.count('getSecretValue');
    await store.get(ID);
    expect(fake.count('getSecretValue')).toBe(reads + 1);
  });

  it('drops an entry that a read finds expired', async () => {
    const start = Date.parse('2026-11-01T10:00:00Z');
    let now = start;
    const fake = new FakeSecrets();
    const store = new SecretsManagerWebhookSecrets({ client: fake, prefix: PREFIX, kmsKeyId: KEY, clock: { now: () => new Date(now) } });
    await store.create(ID, 'whsec_one');
    await store.get(ID);
    now = start + CACHE_MS;
    fake.before = () => {
      throw awsError('ThrottlingException');
    };
    await expect(store.get(ID)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    now = start + 1;
    await expect(store.get(ID)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('a cached secret past its end is read without it', async () => {
    const { clock, store } = setup();
    await store.create(ID, 'whsec_one');
    await store.rotate(ID, rotation(clock, 'whsec_two', 'a'));
    clock.advance(24 * HOUR - 1_000);
    expect(await store.get(ID)).toHaveProperty('previous');
    clock.advance(1_000);
    expect(await store.get(ID)).not.toHaveProperty('previous');
  });

  it('does not keep an absence', async () => {
    const { store, other } = setup();
    expect(await store.get(ID)).toBeUndefined();
    await other.create(ID, 'whsec_one');
    expect(await store.get(ID)).toEqual({ current: 'whsec_one' });
  });

  it.each([
    ['create', (s: WebhookSecretStore) => s.create(ID, 'whsec_x')],
    ['rotate', (s: WebhookSecretStore, clock: AdvanceableClock) => s.rotate(ID, rotation(clock, 'whsec_three', 'c'))],
    ['remove', (s: WebhookSecretStore) => s.remove(ID)],
  ] as const)('is dropped on %s', async (_name, change) => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    await store.get(ID);
    await change(store, clock);
    const reads = fake.count('getSecretValue');
    await store.get(ID);
    expect(fake.count('getSecretValue')).toBe(reads + 1);
  });

  it('a read that began before a change is not kept', async () => {
    const { clock, fake, store } = setup();
    await store.create(ID, 'whsec_one');
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let first = true;
    fake.after = async (method) => {
      if (method === 'getSecretValue' && first) {
        first = false;
        await held;
      }
    };
    const slow = store.get(ID);
    await vi.waitFor(() => expect(first).toBe(false));
    await store.rotate(ID, rotation(clock, 'whsec_two', 'a'));
    release();
    await slow;
    expect(await store.get(ID)).toMatchObject({ current: 'whsec_two' });
  });
});

describe('SecretsManagerWebhookSecrets: the key (T-2186)', () => {
  it('every secret is created under the given key', async () => {
    const { fake, store } = setup();
    await store.create(ID, MARKER);
    await store.create(`whe_${'b'.repeat(32)}`, MARKER);
    expect(fake.calls.filter((c) => c.method === 'createSecret').map((c) => c.input['KmsKeyId'])).toEqual([KEY, KEY]);
  });

  it('a store needs a key', () => {
    expect(() => new SecretsManagerWebhookSecrets({ client: new FakeSecrets(), prefix: PREFIX, kmsKeyId: '' })).toThrow('key');
  });
});

describe('SecretsManagerWebhookSecrets: failures and values', () => {
  const shown = (e: unknown) => `${String(e)} ${JSON.stringify(e)} ${inspect(e, { depth: 10, showHidden: true })}`;

  it.each(['ThrottlingException', 'TimeoutError', 'InternalServiceError', 'AccessDeniedException', 'LimitExceededException', 'InvalidRequestException'])('maps %s in every call to PROVIDER_UNAVAILABLE with no value', async (name) => {
    const cases: [Method, (s: WebhookSecretStore, clock: AdvanceableClock) => Promise<unknown>][] = [
      ['createSecret', (s) => s.create(`whe_${'b'.repeat(32)}`, MARKER)],
      ['getSecretValue', (s) => s.get(ID)],
      ['getSecretValue', (s) => s.create(ID, MARKER)],
      ['putSecretValue', (s, c) => s.rotate(ID, rotation(c, MARKER, 'm'))],
      ['updateSecretVersionStage', (s, c) => s.rotate(ID, rotation(c, MARKER, 'm'))],
      ['deleteSecret', (s) => s.remove(ID)],
    ];
    for (const [method, run] of cases) {
      const { clock, fake, store, other } = setup();
      await other.create(ID, MARKER);
      fake.before = (m, input) => {
        if (m === method) throw awsError(name, { ...input, SecretString: MARKER });
      };
      const error = await run(store, clock).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, method).toMatchObject({ name: 'EventsError', code: 'PROVIDER_UNAVAILABLE' });
      expect(shown(error)).not.toContain(MARKER);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it.each([`{"current":"${MARKER}`, `"${MARKER}"`, `{"current":7,"keys":[],"x":"${MARKER}"}`, `{"current":"${MARKER}"}`, 'null', `{"current":"${MARKER}","keys":[null]}`, `{"current":"${MARKER}","keys":["${MARKER}"]}`, `{"current":"${MARKER}","keys":[{"hash":7,"at":0}]}`, `{"current":"${MARKER}","keys":[{"hash":"h"}]}`])('a stored value of another shape is PROVIDER_UNAVAILABLE with no value (%#)', async (stored) => {
    const { fake, store } = setup();
    await fake.createSecret({ Name: NAME, SecretString: stored, KmsKeyId: KEY });
    const error = await store.get(ID).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ name: 'EventsError', code: 'PROVIDER_UNAVAILABLE', message: 'The webhook secret store is unavailable' });
    expect(shown(error)).not.toContain(MARKER);
    const rotated = fake.secrets.get(NAME)!;
    await expect(store.rotate(ID, rotation(fixedClock() as AdvanceableClock, 'whsec_two', 'a'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(rotated.versions.size).toBe(1);
  });

  it('the store shows no value when inspected or serialised, and logs none', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const { store } = setup();
    await store.create(ID, MARKER);
    await store.get(ID);
    expect(shown(store)).not.toContain(MARKER);
    for (const spy of logs) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('wrapSecretsManager', () => {
  it('sends one command per call with its input and a deadline', async () => {
    const sent: { command: string; input: unknown; signal: unknown }[] = [];
    const client = wrapSecretsManager({
      send: async (command: { constructor: { name: string }; input: unknown }, options: { abortSignal: AbortSignal }) => {
        sent.push({ command: command.constructor.name, input: command.input, signal: options.abortSignal });
        return {};
      },
    });
    const calls: [Method, string, object][] = [
      ['createSecret', 'CreateSecretCommand', { Name: NAME, SecretString: 'v', KmsKeyId: KEY }],
      ['getSecretValue', 'GetSecretValueCommand', { SecretId: NAME }],
      ['putSecretValue', 'PutSecretValueCommand', { SecretId: NAME, SecretString: 'v', VersionStages: ['S'] }],
      ['updateSecretVersionStage', 'UpdateSecretVersionStageCommand', { SecretId: NAME, VersionStage: 'S', MoveToVersionId: 'b', RemoveFromVersionId: 'a' }],
      ['deleteSecret', 'DeleteSecretCommand', { SecretId: NAME, RecoveryWindowInDays: 7 }],
      ['describeSecret', 'DescribeSecretCommand', { SecretId: NAME }],
    ];
    for (const [method, , input] of calls) await (client[method] as (i: object) => Promise<unknown>)(input);
    expect(sent.map((s) => [s.command, s.input])).toEqual(calls.map(([, command, input]) => [command, input]));
    for (const s of sent) expect(s.signal).toBeInstanceOf(AbortSignal);
  });
});
