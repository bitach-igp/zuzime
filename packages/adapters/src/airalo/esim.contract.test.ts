// AiraloEsimAdapter passes esimContract against the fake Airalo (TST-ESIM-001 / REQ-ESIM-001, T-0710).
// The same file runs nightly against the Airalo sandbox with AIRALO_SANDBOX_CLIENT_ID/_SECRET.
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { EsimError, fixedClock, type AdvanceableClock, type EsimPort } from '@zuz/ports';
import { esimContract } from '@zuz/ports/contracts';
import { AiraloEsimAdapter } from './esim.ts';
import { FAKE_AIRALO_FAILING_SKU, FAKE_AIRALO_REFUSED_SKU, FakeAiralo } from './fake-airalo.ts';
import { decimalToMinor } from './money.ts';

const clientId = 'fake-airalo-client-id';
const clientSecret = 'fake-airalo-client-secret';

function harness(clock: AdvanceableClock = fixedClock() as AdvanceableClock) {
  const fake = new FakeAiralo({ clientId, clientSecret, clock });
  const port = new AiraloEsimAdapter({ clientId, clientSecret, fetch: fake.fetch, clock });
  return { fake, port };
}

const fakes = new WeakMap<EsimPort, FakeAiralo>();
esimContract(
  'airalo',
  () => {
    const { fake, port } = harness();
    fakes.set(port, fake);
    return port;
  },
  { failingSku: FAKE_AIRALO_FAILING_SKU, refusedSku: FAKE_AIRALO_REFUSED_SKU, purchases: (port) => fakes.get(port)!.purchases },
);

/** The fake Airalo, with the answer to the order request replaced after the fake has received it. */
function orderAnswers(answer: () => Response) {
  const fake = new FakeAiralo({ clientId, clientSecret });
  const sent: { init: RequestInit | undefined }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const real = await fake.fetch(input, init);
    if (!String(input).endsWith('/v2/orders')) return real;
    sent.push({ init });
    return answer();
  }) as typeof globalThis.fetch;
  return { fake, sent, port: new AiraloEsimAdapter({ clientId, clientSecret, fetch }) };
}

const VENDOR_TEXT = 'vendor-body-marker';
const json = (status: number, body: unknown = { data: null, meta: { message: VENDOR_TEXT } }) => () => new Response(JSON.stringify(body), { status });

async function failure(promise: Promise<unknown>): Promise<EsimError> {
  const e: unknown = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(EsimError);
  const error = e as EsimError;
  for (const secret of [VENDOR_TEXT, clientSecret, 'fake_airalo_token', 'Bearer']) expect(error.message).not.toContain(secret);
  return error;
}

describe('AiraloEsimAdapter order outcomes (REQ-ESIM-001)', () => {
  const order = (port: EsimPort) => failure(port.order('israel-7days-1gb', 'k-outcome'));

  it('a token failure is refused and sends no order request', async () => {
    const { fake, port } = harness();
    fake.outageRequests = 1;
    expect(await order(port)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'refused' });
    expect(fake.calls.map((c) => c.path)).toEqual(['/v2/token']);
  });

  it.each([
    ['rejected credentials', async () => json(401)()],
    ['a dropped connection', async () => Promise.reject(new TypeError('fetch failed'))],
    ['an unreadable body', async () => new Response('<html>', { status: 200 })],
    ['no access token', async () => json(200, { data: {} })()],
  ])('a token request with %s is refused', async (_name, reply) => {
    const port = new AiraloEsimAdapter({ clientId, clientSecret, fetch: reply as typeof fetch });
    expect(await order(port)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'refused' });
  });

  it('an unknown SKU is refused', async () => {
    expect(await failure(harness().port.order('NOPE', 'k'))).toMatchObject({ code: 'UNKNOWN_SKU', outcome: 'refused' });
  });

  it.each([400, 401, 403, 404, 422, 429])('%i on the order is refused', async (status) => {
    expect(await order(orderAnswers(json(status)).port)).toMatchObject({ outcome: 'refused' });
  });

  it.each([401, 422, 429])('a %i with an unreadable body is refused', async (status) => {
    const { port } = orderAnswers(() => new Response(VENDOR_TEXT, { status }));
    expect(await order(port)).toMatchObject({ outcome: 'refused' });
  });

  it.each([500, 502, 503, 504])('a %i is unknown', async (status) => {
    expect(await order(orderAnswers(json(status)).port)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' });
  });

  it('a dropped connection after the request is unknown', async () => {
    const { fake, port } = orderAnswers(() => {
      throw new TypeError(VENDOR_TEXT);
    });
    expect(await order(port)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' });
    expect(fake.purchases).toBe(1);
  });

  it.each([
    ['not JSON', () => new Response(VENDOR_TEXT, { status: 200 })],
    ['not an object', json(200, [VENDOR_TEXT])],
  ])('an unreadable body is unknown (%s)', async (_name, answer) => {
    expect(await order(orderAnswers(answer).port)).toMatchObject({ outcome: 'unknown' });
  });

  it.each([
    ['no data', { meta: { message: VENDOR_TEXT } }],
    ['no sims', { data: { id: 1, sims: [] } }],
    ['no activation code', { data: { id: 1, sims: [{ iccid: '8997' }] } }],
  ])('a 200 without an eSIM is unknown (%s)', async (_name, body) => {
    expect(await order(orderAnswers(json(200, body)).port)).toMatchObject({ outcome: 'unknown' });
  });

  it.each([302, 402, 408, 409, 418])('an unlisted status is unknown (%i)', async (status) => {
    expect(await order(orderAnswers(json(status)).port)).toMatchObject({ outcome: 'unknown' });
  });

  it('an unlisted status naming the package is unknown', async () => {
    const { port } = orderAnswers(json(409, { data: { package_id: [VENDOR_TEXT] } }));
    expect(await order(port)).toMatchObject({ code: 'UNKNOWN_SKU', outcome: 'unknown' });
  });

  it('the order request follows no redirect, so its status is the answer to the order', async () => {
    const { sent, port } = orderAnswers(json(500));
    await order(port);
    expect(sent.map((s) => s.init?.redirect)).toEqual(['manual']);
  });

  it('reads and top-ups keep the default outcome', async () => {
    const { fake, port } = harness();
    await expect(port.getUsage('000')).rejects.toMatchObject({ code: 'UNKNOWN_ICCID', outcome: 'unknown' });
    await expect(port.topUp('000', 'israel-7days-1gb', 't')).rejects.toMatchObject({ outcome: 'unknown' });
    fake.outageRequests = 1;
    await expect(port.listPackages('IL')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' });
  });
});

describe('AiraloEsimAdapter specifics', () => {
  it('maps Airalo packages: price -> USD minor units, amount MB -> GB, unlimited skipped (REQ-ESIM-001)', async () => {
    const { port } = harness();
    const pkgs = await port.listPackages('IL');
    expect(pkgs.map((p) => p.sku)).not.toContain('israel-30days-unlimited');
    expect(pkgs.find((p) => p.sku === 'israel-7days-1gb')).toEqual({ sku: 'israel-7days-1gb', country: 'IL', dataGb: 1, days: 7, cost: money(450n, 'USD') });
    expect(pkgs.find((p) => p.sku === 'israel-30days-10gb')!.cost).toEqual(money(2650n, 'USD'));
    expect(await port.listPackages('US')).toHaveLength(1);
  });

  it('builds the iOS 17.4 universal link from the LPA string and keeps the vendor order id', async () => {
    const { fake, port } = harness();
    const o = await port.order('israel-7days-1gb', 'k-1');
    expect(o.lpa).toBe(`LPA:1$fake.smdp.airalo.example$FAKE-${Number(o.orderId) - 100_000}`);
    expect(o.installUrl).toBe(`https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(o.lpa)}`);
    expect(o.iccid).toMatch(/^8997/);
    const call = fake.calls.find((c) => c.path === '/v2/orders')!;
    expect(call.form).toMatchObject({ package_id: 'israel-7days-1gb', quantity: '1', type: 'sim', description: 'k-1' });
  });

  it('fetches a client-credentials token once and reuses it until it expires', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const { fake, port } = harness(clock);
    await port.listPackages('IL');
    await port.listPackages('IL');
    expect(fake.tokenRequests).toBe(1);
    clock.advance(3600 * 1000);
    await port.listPackages('IL');
    expect(fake.tokenRequests).toBe(2);
    const bad = new AiraloEsimAdapter({ clientId, clientSecret: 'wrong', fetch: fake.fetch, clock });
    await expect(bad.listPackages('IL')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('usage comes back in MB with an ISO expiry; top-ups add the package and are idempotent', async () => {
    const { fake, port } = harness(fixedClock('2026-11-01T09:00:00Z') as AdvanceableClock);
    const o = await port.order('israel-7days-1gb', 'k-1');
    fake.setRemaining(o.iccid, 300);
    const u = await port.getUsage(o.iccid);
    expect(u).toEqual({ iccid: o.iccid, usedMb: 724, totalMb: 1024, expiresAt: '2026-11-08T09:00:00.000Z' });
    const t1 = await port.topUp(o.iccid, 'israel-15days-3gb', 't-1');
    const t2 = await port.topUp(o.iccid, 'israel-15days-3gb', 't-1');
    expect(t1.totalMb).toBe(1024 + 3072);
    expect(t2).toEqual(t1);
    expect(fake.calls.filter((c) => c.path === '/v2/orders/topups')).toHaveLength(1);
    await expect(port.topUp(o.iccid, 'NOPE', 't-2')).rejects.toMatchObject({ code: 'UNKNOWN_SKU' });
    await expect(port.topUp('000', 'israel-15days-3gb', 't-3')).rejects.toMatchObject({ code: 'UNKNOWN_ICCID' });
  });

  it('maps vendor errors to typed codes and never retries', async () => {
    const { fake, port } = harness();
    await expect(port.order('NOPE', 'k')).rejects.toMatchObject({ code: 'UNKNOWN_SKU' });
    await expect(port.getUsage('000')).rejects.toMatchObject({ code: 'UNKNOWN_ICCID' });
    fake.outageRequests = 1;
    const before = fake.calls.length;
    await expect(port.listPackages('IL')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(fake.calls.length).toBe(before + 1);
    const down = new AiraloEsimAdapter({ clientId, clientSecret, fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    await expect(down.listPackages('IL')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('decimalToMinor never floats and refuses sub-cent precision', () => {
    expect(decimalToMinor(4.5, 'USD')).toEqual(money(450n, 'USD'));
    expect(decimalToMinor('26.50', 'USD')).toEqual(money(2650n, 'USD'));
    expect(decimalToMinor(11, 'USD')).toEqual(money(1100n, 'USD'));
    expect(decimalToMinor('0.07', 'USD')).toEqual(money(7n, 'USD'));
    expect(() => decimalToMinor(1.005, 'USD')).toThrow(RangeError);
    expect(() => decimalToMinor(-1, 'USD')).toThrow(RangeError);
    expect(() => decimalToMinor('abc', 'USD')).toThrow(RangeError);
    expect(() => decimalToMinor(undefined, 'USD')).toThrow(RangeError);
  });
});

describe('AiraloEsimAdapter repeated order keys (REQ-ESIM-001)', () => {
  const SKU = 'israel-7days-1gb';

  /** The fake Airalo; each order request takes the next answer, and after the last one the fake's own. */
  function scripted(...answers: (() => Response)[]) {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeAiralo({ clientId, clientSecret, clock });
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const real = await fake.fetch(input, init);
      if (!String(input).endsWith('/v2/orders')) return real;
      const answer = answers.shift();
      return answer ? answer() : real;
    }) as typeof globalThis.fetch;
    const orders = () => fake.calls.filter((c) => c.path === '/v2/orders').length;
    return { clock, fake, orders, port: new AiraloEsimAdapter({ clientId, clientSecret, fetch, clock }) };
  }

  const lost = (): Response => {
    throw new TypeError('fetch failed');
  };
  const unknown = { code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' };

  it('after a lost answer, the same key with a token failure to come answers unknown', async () => {
    const { clock, fake, orders, port } = scripted(lost);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    clock.advance(3600 * 1000);
    fake.outageRequests = 1;
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    expect(orders()).toBe(1);
  });

  it('after a lost answer, the same key with a 422 to come answers unknown', async () => {
    const { orders, port } = scripted(lost, json(422));
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    expect(orders()).toBe(1);
  });

  it('after a lost answer, the same key sends nothing to a vendor that would succeed', async () => {
    const { fake, orders, port } = scripted(lost);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    expect(orders()).toBe(1);
    expect(fake.purchases).toBe(1);
  });

  it.each([
    ['a 500', json(500)],
    ['an unlisted status', json(409)],
    ['a 200 without an eSIM', json(200, { data: {} })],
  ])('after %s, the same key sends nothing more', async (_name, answer) => {
    const { orders, port } = scripted(answer);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    expect(orders()).toBe(1);
  });

  it('after a refusal the same key sends again, and a success then replays', async () => {
    const { orders, port } = scripted(json(422));
    await expect(port.order(SKU, 'k')).rejects.toMatchObject({ outcome: 'refused' });
    const bought = await port.order(SKU, 'k');
    expect(await port.order(SKU, 'k')).toEqual(bought);
    expect(orders()).toBe(2);
  });

  it('after a token failure the same key sends the order', async () => {
    const { fake, orders, port } = scripted();
    fake.outageRequests = 1;
    await expect(port.order(SKU, 'k')).rejects.toMatchObject({ outcome: 'refused' });
    await port.order(SKU, 'k');
    expect(orders()).toBe(1);
  });

  it('concurrent calls with one key send one order and share a lost answer', async () => {
    const { orders, port } = scripted(lost);
    const results = await Promise.allSettled([port.order(SKU, 'k'), port.order(SKU, 'k')]);
    const reasons = results.map((r) => (r.status === 'rejected' ? (r.reason as unknown) : undefined));
    expect(reasons[0]).toMatchObject(unknown);
    expect(reasons[1]).toBe(reasons[0]);
    expect(orders()).toBe(1);
  });

  it('a remembered key holds back no other key', async () => {
    const { orders, port } = scripted(lost);
    await expect(port.order(SKU, 'k')).rejects.toMatchObject(unknown);
    await port.order(SKU, 'other');
    expect(orders()).toBe(2);
  });
});

describe('AiraloEsimAdapter repeated top-up keys (REQ-ESIM-001, T-2173)', () => {
  const PACKAGE = 'israel-15days-3gb';
  const TOPUPS = '/v2/orders/topups';

  /** The fake Airalo with one eSIM bought; each request to `path` takes the next answer after the fake has received it, then the fake's own. */
  async function scripted(path: string | RegExp, ...answers: (() => Response)[]) {
    const clock = fixedClock() as AdvanceableClock;
    const fake = new FakeAiralo({ clientId, clientSecret, clock });
    const sent: { init: RequestInit | undefined }[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const real = await fake.fetch(input, init);
      const url = String(input);
      if (url.endsWith(TOPUPS)) sent.push({ init });
      if (typeof path === 'string' ? !url.endsWith(path) : !path.test(url)) return real;
      const answer = answers.shift();
      return answer ? answer() : real;
    }) as typeof globalThis.fetch;
    const port = new AiraloEsimAdapter({ clientId, clientSecret, fetch, clock });
    const { iccid } = await port.order('israel-7days-1gb', 'k-bought');
    const topUps = () => fake.calls.filter((c) => c.path === TOPUPS).length;
    const total = async () => (await port.getUsage(iccid)).totalMb;
    return { clock, fake, sent, port, iccid, topUps, total };
  }

  const lost = (): Response => {
    throw new TypeError('fetch failed');
  };
  const unknown = { code: 'PROVIDER_UNAVAILABLE', outcome: 'unknown' };

  it.each([
    ['a lost answer', lost],
    ['a 500', json(500)],
    ['an unlisted status', json(409)],
    ['a redirect', json(302)],
    ['an unreadable body', () => new Response(VENDOR_TEXT, { status: 200 })],
  ])('after %s, the same key sends the top-up no more', async (_name, answer) => {
    const t = await scripted(TOPUPS, answer);
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toMatchObject(unknown);
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toMatchObject(unknown);
    expect(t.topUps()).toBe(1);
    expect(await t.total()).toBe(1024 + 3072);
  });

  it('a top-up accepted whose usage read is lost is not sent again', async () => {
    const t = await scripted(/\/usage$/, lost);
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toMatchObject(unknown);
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toMatchObject(unknown);
    expect(t.topUps()).toBe(1);
    expect(await t.total()).toBe(1024 + 3072);
  });

  it('the top-up request follows no redirect, so its status is the answer to it', async () => {
    const t = await scripted(TOPUPS);
    await t.port.topUp(t.iccid, PACKAGE, 't');
    expect(t.sent.map((s) => s.init?.redirect)).toEqual(['manual']);
  });

  it.each([400, 401, 403, 404, 422, 429])('after a %i, which bought nothing, the same key sends again, and a success then replays', async (status) => {
    const t = await scripted(TOPUPS, json(status));
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toBeInstanceOf(EsimError);
    const done = await t.port.topUp(t.iccid, PACKAGE, 't');
    expect(await t.port.topUp(t.iccid, PACKAGE, 't')).toEqual(done);
    expect(t.topUps()).toBe(2);
  });

  it('after a token failure the same key sends the top-up', async () => {
    const t = await scripted(TOPUPS);
    t.clock.advance(3600 * 1000);
    t.fake.outageRequests = 1;
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toBeInstanceOf(EsimError);
    expect(t.topUps()).toBe(0);
    await t.port.topUp(t.iccid, PACKAGE, 't');
    expect(t.topUps()).toBe(1);
  });

  it('concurrent calls with one key send one top-up and share its answer', async () => {
    const t = await scripted(TOPUPS, lost);
    const results = await Promise.allSettled([t.port.topUp(t.iccid, PACKAGE, 't'), t.port.topUp(t.iccid, PACKAGE, 't')]);
    const reasons = results.map((r) => (r.status === 'rejected' ? (r.reason as unknown) : undefined));
    expect(reasons[0]).toMatchObject(unknown);
    expect(reasons[1]).toBe(reasons[0]);
    expect(t.topUps()).toBe(1);
  });

  it('a remembered top-up key holds back no other key, and no order under the same key', async () => {
    const t = await scripted(TOPUPS, lost);
    await expect(t.port.topUp(t.iccid, PACKAGE, 't')).rejects.toMatchObject(unknown);
    await t.port.topUp(t.iccid, PACKAGE, 'other');
    await t.port.order('israel-7days-1gb', 't');
    expect(t.topUps()).toBe(2);
    expect(t.fake.purchases).toBe(2);
  });
});
