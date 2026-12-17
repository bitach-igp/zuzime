// T-1667 tests for the sandbox contact-validation probe (REQ-INS-022): what a printed line may hold, the order and the stop rules of the variants, and
// that the create body is the one `findOrCreateContact` sends. A real CrowdedClient over an injected fake fetch; no network, no sandbox. The made-up
// email and mobile below stand for personal data the vendor's text could echo.
import { describe, expect, it } from 'vitest';
import { CrowdedApiError, CrowdedClient, CrowdedTransportError } from './client.ts';
import { findOrCreateContact } from './contact-accounts.ts';
import { contactShape, describeFailure, PROBE_VARIANTS, probeLine, runContactProbe } from './contact-probe.ts';

const EMAIL = 'jane.doe@example.test';
const MOBILE = '+14155550123';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const refused = (message = `Invalid email ${EMAIL} or mobile ${MOBILE} for Jane Doe`, extra: Record<string, unknown> = { type: 'validation_error', code: 'INVALID_INPUT' }) => json(422, { message, ...extra });

interface Seen {
  method: string;
  path: string;
  body?: { data: Array<{ firstName: string; lastName: string; mobile: string; email: string }> };
}
/** A fake sandbox: `answer` is called for each request, in order, and answers it; every request is recorded. */
function sandbox(answer: (req: Seen, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const req: Seen = { method: init?.method ?? 'GET', path: `${u.pathname}${u.search}`, ...(init?.body ? { body: JSON.parse(init.body as string) } : {}) };
    seen.push(req);
    return answer(req, seen.length);
  };
  return { seen, client: new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: 'tok_secret_value', fetch }) };
}
const emptyList = () => json(200, { data: [], meta: { pagination: { total: 0 } } });
const created = (n = 1) => json(201, { data: [{ id: `c${n}`, status: 'success' }] });
const gets = (s: Seen[]) => s.filter((r) => r.method === 'GET');
const posts = (s: Seen[]) => s.filter((r) => r.method === 'POST');
const run = async (answer: Parameters<typeof sandbox>[0]) => {
  const sb = sandbox(answer);
  const lines: string[] = [];
  const result = await runContactProbe(sb.client, 'ch1', { unique: '1700000000000', print: (l) => lines.push(l) });
  return { ...sb, lines, result };
};

describe('describeFailure and probeLine: safe fields only', () => {
  it('P1 an API error prints the request, the status, the type and the code, and nothing of its message', () => {
    const e = new CrowdedApiError(422, { message: `Invalid email ${EMAIL} and mobile ${MOBILE}, Jane Doe`, type: 'validation_error', code: 'INVALID_EMAIL' });
    const line = probeLine('a', describeFailure('POST /contacts', e));
    expect(line).toBe('crowded contact probe: variant a: POST /contacts HTTP 422 type=validation_error code=INVALID_EMAIL');
    for (const secret of [EMAIL, MOBILE, '4155550123', 'Jane', 'Invalid', '@']) expect(line).not.toContain(secret);
  });

  it('P2 the message is never read, even when it holds text the client did not redact', () => {
    const e = new CrowdedApiError(400, { message: 'x', type: 'bad', code: 'E1' });
    Object.defineProperty(e, 'message', { value: `raw ${EMAIL} ${MOBILE} Jane Doe` });
    const line = describeFailure('GET /contacts lookup', e);
    expect(line).toBe('GET /contacts lookup HTTP 400 type=bad code=E1');
    for (const secret of [EMAIL, MOBILE, 'Jane', 'raw']) expect(line).not.toContain(secret);
  });

  it('P3 a type or code that is not a plain token prints as other', () => {
    for (const bad of [EMAIL, MOBILE, '4155550123', 'Jane Doe', 'a'.repeat(41), '1abc', 'ref4155550123', 'code 4155550123', 'x\ny']) {
      expect(describeFailure('POST /contacts', new CrowdedApiError(422, { type: bad, code: bad }))).toBe('POST /contacts HTTP 422 type=other code=other');
    }
  });

  it('P4 an absent type or code prints as none, and the code is read from errorCode too', () => {
    expect(describeFailure('POST /contacts', new CrowdedApiError(422, {}))).toBe('POST /contacts HTTP 422 type=none code=none');
    expect(describeFailure('POST /contacts', new CrowdedApiError(422, { errorCode: 'DUP' }))).toBe('POST /contacts HTTP 422 type=none code=DUP');
  });

  it('P5 no answer: a lookup says nothing was created; a create says the outcome is unknown and was not retried', () => {
    expect(describeFailure('GET /contacts lookup', new CrowdedTransportError('Crowded could not be reached'))).toBe('GET /contacts lookup no answer (nothing was created)');
    expect(describeFailure('POST /contacts', new CrowdedTransportError('Crowded could not be reached'))).toBe('POST /contacts outcome unknown (no answer; not retried)');
  });

  it('P6 any other error prints its name and never its message', () => {
    const line = describeFailure('POST /contacts', new TypeError(`bad ${EMAIL} ${MOBILE}`));
    expect(line).toBe('POST /contacts error TypeError');
    expect(describeFailure('POST /contacts', 'a string')).toBe('POST /contacts error unknown');
    expect(describeFailure('POST /contacts', new (class extends Error { override name = `x ${EMAIL}`; })('m'))).toBe('POST /contacts error unknown');
  });
});

describe('contactShape', () => {
  it('P7 a and b send the 555 exchange; c and d send a well-formed number outside it; b and d send example.com, a and c example.test', () => {
    const a = contactShape('a', 'loc', () => 7);
    const b = contactShape('b', 'loc', () => 7);
    expect(a).toEqual({ email: 'loc@example.test', mobile: '+14155550007' });
    expect(b).toEqual({ email: 'loc@example.com', mobile: '+14155550007' });
    expect(contactShape('c', 'loc', (min) => min).email).toBe('loc@example.test');
    expect(contactShape('d', 'loc', (min) => min).email).toBe('loc@example.com');
  });

  it('P8 c and d never send the 555 exchange or a service code (N11), whatever the random exchange is, and stay in E.164', () => {
    for (let exchange = 200; exchange < 1000; exchange++) {
      for (const v of ['c', 'd'] as const) {
        const { mobile } = contactShape(v, 'loc', (min) => (min === 200 ? exchange : 1234));
        expect(mobile).toMatch(/^\+1567[2-9]\d{2}1234$/);
        const ex = Number(mobile.slice(5, 8));
        expect(ex).not.toBe(555);
        expect(ex % 100).not.toBe(11);
      }
    }
  });

  it('P9 the tail is four digits, zero padded', () => {
    expect(contactShape('a', 'l', () => 0).mobile).toBe('+14155550000');
    expect(contactShape('c', 'l', (min) => (min === 0 ? 5 : 300)).mobile).toBe('+15673000005');
  });
});

describe('runContactProbe', () => {
  it('P10 the variants go in order, one at a time, and the probe stops at the first accepted one', async () => {
    let sent = 0;
    const r = await run((req) => (req.method === 'GET' ? emptyList() : ++sent === 1 ? refused() : created()));
    expect(r.result).toEqual({ status: 'accepted', variant: 'b' });
    expect(r.seen.map((q) => q.method)).toEqual(['GET', 'POST', 'GET', 'POST']);
    expect(r.lines).toEqual([
      'crowded contact probe: variant a: POST /contacts HTTP 422 type=validation_error code=INVALID_INPUT',
      'crowded contact probe: variant b: accepted',
    ]);
    // a, then b: the email domain changed and nothing else
    const [first, second] = posts(r.seen).map((q) => q.body!.data[0]!);
    expect(first!.email).toMatch(/@example\.test$/);
    expect(second!.email).toMatch(/@example\.com$/);
  });

  it('P11 every variant sends a fresh email and mobile', async () => {
    const r = await run((req) => (req.method === 'GET' ? emptyList() : refused()));
    expect(r.result).toEqual({ status: 'none' });
    const sent = posts(r.seen).map((q) => q.body!.data[0]!);
    expect(sent).toHaveLength(PROBE_VARIANTS.length);
    expect(new Set(sent.map((s) => s.email)).size).toBe(4);
    expect(sent.map((s) => s.email.split('@')[1])).toEqual(['example.test', 'example.com', 'example.test', 'example.com']);
    expect(sent.slice(0, 2).every((s) => s.mobile.startsWith('+1415555'))).toBe(true);
    expect(sent.slice(2).every((s) => /^\+1567[2-9]\d{2}\d{4}$/.test(s.mobile) && s.mobile.slice(5, 8) !== '555')).toBe(true);
    expect(r.lines).toHaveLength(4);
  });

  it('P12 the lookup is the one findOrCreateContact reads, for the variant mobile', async () => {
    const r = await run((req) => (req.method === 'GET' ? emptyList() : created()));
    const sent = posts(r.seen)[0]!.body!.data[0]!;
    expect(gets(r.seen)[0]!.path).toBe(`/api/v1/chapters/ch1/contacts?search=${encodeURIComponent(sent.mobile)}&pagination[limit]=100&pagination[offset]=0`);
  });

  it('P13 a refused lookup is told apart from the create: the create is still sent, and the variant is not accepted', async () => {
    const r = await run((req) => (req.method === 'GET' ? refused(undefined, { type: 'bad_search', code: 'SEARCH' }) : refused()));
    expect(r.result).toEqual({ status: 'none' });
    expect(r.lines.slice(0, 2)).toEqual([
      'crowded contact probe: variant a: GET /contacts lookup HTTP 422 type=bad_search code=SEARCH',
      'crowded contact probe: variant a: POST /contacts HTTP 422 type=validation_error code=INVALID_INPUT',
    ]);
    expect(r.lines).toHaveLength(8);
  });

  it('P14 a create accepted after a refused lookup is not "accepted", and the probe goes on', async () => {
    const r = await run((req) => (req.method === 'GET' ? refused() : created()));
    expect(r.result).toEqual({ status: 'none' });
    expect(r.lines[1]).toBe('crowded contact probe: variant a: POST /contacts accepted (the lookup was refused)');
    expect(posts(r.seen)).toHaveLength(4);
  });

  it('P15 a create that times out is printed as an unknown outcome, is sent once, and stops the probe', async () => {
    const r = await run((req) => {
      if (req.method === 'GET') return emptyList();
      throw new Error('aborted');
    });
    expect(r.result).toEqual({ status: 'stopped', variant: 'a' });
    expect(r.lines).toEqual(['crowded contact probe: variant a: POST /contacts outcome unknown (no answer; not retried)']);
    expect(posts(r.seen)).toHaveLength(1);
    expect(r.seen).toHaveLength(2);
  });

  it('P16 a lookup with no answer stops the probe before any create', async () => {
    const r = await run(() => {
      throw new Error('aborted');
    });
    expect(r.result).toEqual({ status: 'stopped', variant: 'a' });
    expect(r.lines).toEqual(['crowded contact probe: variant a: GET /contacts lookup no answer (nothing was created)']);
    expect(posts(r.seen)).toHaveLength(0);
  });

  it('P17 an auth failure, a 429 or a 5xx stops the probe at once (no refusal to compare)', async () => {
    for (const status of [401, 403, 429, 500, 503]) {
      const r = await run((req) => (req.method === 'GET' ? emptyList() : json(status, { type: 'server', code: 'DOWN' })));
      expect(r.result).toEqual({ status: 'stopped', variant: 'a' });
      expect(r.lines).toEqual([`crowded contact probe: variant a: POST /contacts HTTP ${status} type=server code=DOWN`]);
      expect(posts(r.seen)).toHaveLength(1);
    }
    const lookup = await run(() => json(403, { code: 'FORBIDDEN' }));
    expect(lookup.result).toEqual({ status: 'stopped', variant: 'a' });
    expect(posts(lookup.seen)).toHaveLength(0);
  });

  it('P18 a created answer with no contact id is not accepted; its field names print, never a value', async () => {
    const r = await run((req) => (req.method === 'GET' ? emptyList() : json(201, { data: [{ status: 'Failed', error: `bad ${EMAIL} ${MOBILE}`, 'x@y': 1 }] })));
    expect(r.result).toEqual({ status: 'none' });
    expect(r.lines[0]).toBe('crowded contact probe: variant a: POST /contacts HTTP 201 answered with no contact id; entry fields: status,error');
    for (const secret of [EMAIL, MOBILE, 'bad ', 'Failed']) expect(r.lines.join('\n')).not.toContain(secret);
  });

  it('P19 a lookup that finds the mobile prints that and does not send a create', async () => {
    const r = await run((req) => (req.method === 'GET' ? json(200, { data: [{ id: 'x', mobile: new URL(`https://h${req.path}`).searchParams.get('search') }], meta: {} }) : created()));
    expect(posts(r.seen)).toHaveLength(0);
    expect(r.lines[0]).toBe('crowded contact probe: variant a: GET /contacts lookup found a contact before any create; the create was not tried');
    expect(r.result).toEqual({ status: 'none' });
  });

  it('P20 whatever the vendor says, no printed line holds what was sent or what the vendor wrote', async () => {
    let sentEmail = '';
    let sentMobile = '';
    const r = await run((req) => {
      if (req.method === 'GET') {
        sentMobile = new URL(`https://h${req.path}`).searchParams.get('search')!;
        return refused(`no contact for ${sentMobile} Sandbox Probe`, { type: sentMobile, code: sentMobile });
      }
      sentEmail = req.body!.data[0]!.email;
      return refused(`email ${sentEmail} refused for mobile ${sentMobile}`, { type: sentEmail, code: 'ok_CODE' });
    });
    expect(sentEmail).not.toBe('');
    const all = r.lines.join('\n');
    for (const secret of [sentEmail, sentMobile, sentMobile.slice(2), 'refused for', 'no contact for', 'Sandbox', 'Probe', 'tok_secret_value']) expect(all).not.toContain(secret);
    expect(all).toContain('type=other');
    expect(all).toContain('code=ok_CODE');
    expect(r.lines.length).toBeGreaterThan(0);
  });
});

describe('the create body', () => {
  it('P21 is the one findOrCreateContact sends', async () => {
    const real = sandbox((req) => (req.method === 'GET' ? emptyList() : created()));
    const probe = sandbox((req) => (req.method === 'GET' ? emptyList() : created()));
    await runContactProbe(probe.client, 'ch1', { unique: 'u', print: () => undefined, rand: () => 4 });
    const sent = posts(probe.seen)[0]!;
    const { email, mobile } = sent.body!.data[0]!;
    await findOrCreateContact(
      { client: real.client, chapterId: 'ch1', errors: { isOwn: () => false, make: (_c, m) => new Error(m) } },
      { firstName: 'Sandbox', lastName: 'Probe', email, mobile },
    );
    expect(posts(real.seen)[0]).toEqual(sent);
    expect(gets(real.seen)[0]).toEqual(gets(probe.seen)[0]);
  });
});
