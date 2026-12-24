// The sign-in token of the Airalo client (T-2028, REQ-ESIM-001): a token answered 401 is dropped, and no other answer drops it.
// Simulated transport only.
import { describe, expect, it } from 'vitest';
import { AiraloApiError, AiraloClient } from './client.ts';

const PATH = '/v2/packages';
const TOKEN_PATH = '/v2/token';

const ok = (): Response => new Response(JSON.stringify({ data: [] }), { status: 200 });
const jsonRefusal = (status: number): Response => new Response(JSON.stringify({ data: null, meta: { message: 'Refused' } }), { status });
const textRefusal = (status: number): Response => new Response('<html>Refused</html>', { status });

/** Signs in with `token-1`, `token-2`, ... and answers every other request with what `answer` gives for it, in the order sent. */
function harness(answer: (request: number) => Response | Promise<Response>) {
  const calls: { path: string; authorization: string | null }[] = [];
  let tokens = 0;
  let requests = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, authorization: new Headers(init?.headers).get('authorization') });
    if (path === TOKEN_PATH) return new Response(JSON.stringify({ data: { access_token: `token-${++tokens}`, expires_in: 3600 } }), { status: 200 });
    return answer(++requests);
  }) as typeof fetch;
  const client = new AiraloClient({ clientId: 'fake-airalo-client-id', clientSecret: 'fake-airalo-client-secret', fetch: fetchImpl });
  const signIns = () => calls.filter((c) => c.path === TOKEN_PATH).length;
  const sent = () => calls.filter((c) => c.path !== TOKEN_PATH).map((c) => c.authorization);
  return { client, signIns, sent };
}

const failureOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);

describe('AiraloClient sign-in token (REQ-ESIM-001, T-2028)', () => {
  it.each([
    ['a JSON body', jsonRefusal, 'Refused'],
    ['a body that is not JSON', textRefusal, 'Airalo error 401'],
  ])('drops a token answered 401 with %s; the request fails once and the next one signs in again', async (_name, refusal, message) => {
    const { client, signIns, sent } = harness((n) => (n === 1 ? refusal(401) : ok()));

    const failure = await failureOf(client.get(PATH));
    expect(failure).toBeInstanceOf(AiraloApiError);
    expect(failure).toMatchObject({ status: 401, message });
    expect(sent()).toEqual(['Bearer token-1']);
    expect(signIns()).toBe(1);

    await client.get(PATH);
    await client.get(PATH);
    expect(signIns()).toBe(2);
    expect(sent()).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-2']);
  });

  it.each([403, 422])('keeps the token after a %i', async (status) => {
    const { client, signIns, sent } = harness((n) => (n === 1 ? jsonRefusal(status) : ok()));

    expect(await failureOf(client.get(PATH))).toMatchObject({ status });
    await client.get(PATH);
    expect(signIns()).toBe(1);
    expect(sent()).toEqual(['Bearer token-1', 'Bearer token-1']);
  });

  it('keeps a newer token when a request sent with an older one is answered 401', async () => {
    const held: ((r: Response) => void)[] = [];
    const { client, signIns, sent } = harness((n) => (n === 1 ? ok() : n <= 3 ? new Promise<Response>((resolve) => held.push(resolve)) : ok()));
    await client.get(PATH);

    const first = failureOf(client.get(PATH));
    const second = failureOf(client.get(PATH));
    await expect.poll(() => held.length).toBe(2);

    held[0]!(jsonRefusal(401));
    expect(await first).toMatchObject({ status: 401 });
    await client.get(PATH);
    expect(signIns()).toBe(2);

    held[1]!(jsonRefusal(401));
    expect(await second).toMatchObject({ status: 401 });
    await client.get(PATH);
    expect(signIns()).toBe(2);
    expect(sent()).toEqual(['Bearer token-1', 'Bearer token-1', 'Bearer token-1', 'Bearer token-2', 'Bearer token-2']);
  });
});
