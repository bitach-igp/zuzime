// Random ids on a phone. Hermes, the JavaScript engine of the native app, has no `globalThis.crypto`; `uuidv7` (@zuz/domain) needs
// `getRandomValues` and the SDK's idempotency keys need `randomUUID`. Both come from the platform's own version 4 UUID (Java's
// `UUID.randomUUID`, Swift's `UUID()`), which is drawn from the platform's secure random source. Pure: the native binding passes it in.

/** The two calls of Web Crypto the shared packages use. `subtle` is not offered: nothing in a member's build uses it. */
export interface RandomSource {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
  randomUUID(): string;
}

/** Web Crypto's own limit for one call. */
const MAX_BYTES = 65_536;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A version 4 UUID fixes bits of bytes 6 and 8, so those two are left out: 14 whole random bytes each. */
export function randomFromUuid(v4: () => string): RandomSource {
  const uuid = (): string => {
    const id = v4().toLowerCase();
    if (!UUID_V4.test(id)) throw new Error('The platform gave no version 4 UUID');
    return id;
  };
  return {
    getRandomValues<T extends ArrayBufferView>(array: T): T {
      if (array.byteLength > MAX_BYTES) throw new Error('At most 65536 random bytes at a time');
      const out = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let at = 0;
      while (at < out.length) {
        const hex = uuid().replaceAll('-', '');
        for (let i = 0; i < 16 && at < out.length; i++) if (i !== 6 && i !== 8) out[at++] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return array;
    },
    randomUUID: uuid,
  };
}

/** Fills in what is missing on `scope.crypto` and leaves an engine's own functions alone. */
export function installRandom(scope: { crypto?: unknown }, v4: () => string): void {
  const have = scope.crypto as Partial<RandomSource> | undefined;
  if (typeof have?.getRandomValues === 'function' && typeof have.randomUUID === 'function') return;
  const source = randomFromUuid(v4);
  if (!have) {
    Object.defineProperty(scope, 'crypto', { value: source, configurable: true, enumerable: true, writable: true });
    return;
  }
  for (const key of ['getRandomValues', 'randomUUID'] as const) {
    if (typeof have[key] !== 'function') Object.defineProperty(have, key, { value: source[key], configurable: true, enumerable: true, writable: true });
  }
}
