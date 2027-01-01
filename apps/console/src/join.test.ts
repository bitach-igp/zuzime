// TST-INS-031 (T-2081): the console adds one beneficiary: who sees the page, what each answer of the API reads as, one key for one press,
// the replay with no link, and the five staff calls of `api.ts`.
// T-2082: the list, the press that approves and then opens, a refusal and a new link.
// T-2301: the press that lets a person who has an account join in the app, and its new link.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '', access: 'access-tok' as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? state.access : null) }),
  cookies: async () => ({ get: () => undefined }),
}));

import { addBeneficiary, approveJoin, inviteJoin, refuseJoin, renewLink } from '../app/roster/join/actions.ts';
import { institutionApi, type Result } from './api.ts';
import { COPY } from './i18n.ts';
import { decide, FLAG, lineOf, NAME_MAX, offered, openingLine, pressApprove, pressInvite, rowsOf, submitName, wordsOf, type Added, type Answer, type Approval, type ApproveDeps, type InviteDeps, type JoinRequest } from './join.ts';
import { UNCONFIRMED, type Kept } from './keyed.ts';
import type { PerDiemAnswer } from './per-diem.ts';
import { encodeLanding } from './session.ts';

const URL_ = 'https://app.example/join#t=test-token';
const EXPIRES = '2027-01-04T09:00:00.000Z';
const made: Added = { url: URL_, expiresAt: EXPIRES };

interface Seen { url: string; method: string; headers: Record<string, string>; body: unknown }
const seen: Seen[] = [];
let reply: { status: number; body: unknown } | 'no answer';
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), method: String(init?.method), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (reply === 'no answer') throw new TypeError('network down');
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const landingFor = (role: 'admin' | 'finance' | 'staff') => encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role, paymentReference: 'ref' });
const linkBody = { id: 'r1', memberId: 'm1', status: 'open', expiresAt: EXPIRES };

beforeEach(() => {
  seen.length = 0;
  reply = { status: 201, body: { ...linkBody, url: URL_ } };
  state.landing = landingFor('finance');
  state.access = 'access-tok';
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
});

describe('who sees the page (T-2081)', () => {
  const caps = (on: unknown) => vi.fn(async () => ({ features: { [FLAG]: on } as Record<string, boolean> }));

  it('finance and admins, while phase1.joinPage is on', async () => {
    expect(FLAG).toBe('phase1.joinPage');
    for (const role of ['finance', 'admin'] as const) {
      expect(await offered(role, caps(true))).toBe(true);
      expect(await offered(role, caps(false))).toBe(false);
      expect(await offered(role, async () => ({ features: {} }))).toBe(false);
    }
  });

  it('nobody else, and the capabilities are not read for them', async () => {
    const read = caps(true);
    expect(await offered('staff', read)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('nobody while the capabilities cannot be read', async () => {
    expect(await offered('admin', async () => Promise.reject(new Error('down')))).toBe(false);
  });
});

describe('the server action (T-2081)', () => {
  const refuse = (status: number, code: string) => {
    reply = { status, body: { type: 'about:blank', title: 't', status, code } };
    return addBeneficiary('Dana', 'key-abcdef-1');
  };

  it.each(['finance', 'admin'] as const)('%s: one POST with the name and the key; the answer is the link and its end', async (role) => {
    state.landing = landingFor(role);
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: true, value: made });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: 'http://api.example/v1/institutions/i1/join-requests', body: { name: 'Dana' } });
    expect(seen[0]!.headers['idempotency-key']).toBe('key-abcdef-1');
    expect(seen[0]!.headers['authorization']).toBe('Bearer access-tok');
  });

  it('a replay has no link', async () => {
    reply = { status: 201, body: linkBody };
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: true, value: { expiresAt: EXPIRES } });
  });

  it('a refusal comes back as its code, and an outcome that is open as unconfirmed', async () => {
    expect(await refuse(404, 'FEATURE_OFF')).toEqual({ ok: false, code: 'FEATURE_OFF' });
    expect(await refuse(422, 'VALIDATION_FAILED')).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
    expect(await refuse(429, 'RATE_LIMITED')).toEqual({ ok: false, code: 'RATE_LIMITED' });
    expect(await refuse(409, 'IDEMPOTENCY_CONFLICT')).toEqual({ ok: false, code: UNCONFIRMED });
    expect(await refuse(503, 'PROVIDER_UNAVAILABLE')).toEqual({ ok: false, code: UNCONFIRMED });
  });

  it('role staff and a signed-out person are refused without a request', async () => {
    state.landing = landingFor('staff');
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await addBeneficiary('Dana', 'key-abcdef-1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });
});

function form() {
  const kept: Kept = new Map();
  const calls: [string, string][] = [];
  let n = 0;
  return {
    calls,
    press: (name: string, step: Result<Added> | 'no answer') =>
      submitName(kept, name, () => `key-${++n}`, async (sent, key) => {
        calls.push([sent, key]);
        if (step === 'no answer') throw new Error('network down');
        return step;
      }),
  };
}
const ok = (value: Added): Result<Added> => ({ ok: true, value });
const no = (code: string): Result<Added> => ({ ok: false, code });

describe('one press, one key (T-2081)', () => {
  it('sends the name trimmed, and the next person has a new key, the same name included', async () => {
    const f = form();
    expect(await f.press('  Dana ', ok(made))).toEqual({ kind: 'link', name: 'Dana', url: URL_, expiresAt: EXPIRES });
    await f.press('Dana', ok(made));
    expect(f.calls).toEqual([['Dana', 'key-1'], ['Dana', 'key-2']]);
  });

  it('after no answer the same name goes with the same key; its replay says the person was added', async () => {
    const f = form();
    expect(await f.press('Dana', 'no answer')).toEqual({ kind: 'unknown' });
    expect(await f.press('Dana ', no(UNCONFIRMED))).toEqual({ kind: 'unknown' });
    expect(await f.press('Noa', ok(made))).toMatchObject({ kind: 'link', name: 'Noa' });
    expect(await f.press('Dana', ok({ expiresAt: EXPIRES }))).toEqual({ kind: 'added', name: 'Dana' });
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-2', 'key-1']);
  });

  it('a refusal after no answer does not settle the press', async () => {
    const f = form();
    await f.press('Dana', 'no answer');
    expect(await f.press('Dana', no('UNAUTHENTICATED'))).toEqual({ kind: 'unknown' });
    await f.press('Dana', ok(made));
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('a refused press is over: the next one has a new key', async () => {
    const f = form();
    expect(await f.press('Dana', no('RATE_LIMITED'))).toEqual({ kind: 'limited' });
    await f.press('Dana', ok(made));
    expect(f.calls.map((c) => c[1])).toEqual(['key-1', 'key-2']);
  });

  it('a name that is blank or too long is not sent', async () => {
    const f = form();
    expect(await f.press('  ', ok(made))).toEqual({ kind: 'invalid' });
    expect(await f.press('א'.repeat(NAME_MAX + 1), ok(made))).toEqual({ kind: 'invalid' });
    expect(f.calls).toEqual([]);
    // Characters are counted as the API counts them, not as UTF-16 units.
    expect(await f.press('\u{1F600}'.repeat(NAME_MAX), ok(made))).toMatchObject({ kind: 'link' });
  });
});

describe('the answer for each code (T-2081)', () => {
  it.each([
    ['VALIDATION_FAILED', 'invalid', 'join.invalid'],
    ['RATE_LIMITED', 'limited', 'join.limited'],
    ['UNAUTHENTICATED', 'signed_out', 'error.signedOut'],
    ['FORBIDDEN', 'gone', 'join.gone'],
    ['NOT_FOUND', 'gone', 'join.gone'],
    ['FEATURE_OFF', 'gone', 'join.gone'],
    ['403', 'gone', 'join.gone'],
    ['404', 'gone', 'join.gone'],
    ['429', 'limited', 'join.limited'],
    [UNCONFIRMED, 'unknown', 'join.unknown'],
    ['SOMETHING_NEW', 'retry', 'join.retry'],
  ] as const)('%s reads as %s, an error line in both languages', async (code, kind, key) => {
    const a = await form().press('Dana', no(code));
    expect(a).toEqual({ kind });
    for (const locale of ['en', 'he'] as const) expect(lineOf(a as Exclude<Answer, { kind: 'link' }>, locale)).toEqual({ text: COPY[locale][key], error: true });
  });

  it('the replay line names the person and is no error', () => {
    for (const locale of ['en', 'he'] as const) {
      const line = lineOf({ kind: 'added', name: 'Dana' }, locale);
      expect(line).toEqual({ text: COPY[locale]['join.added'].replace('{name}', 'Dana'), error: false });
      expect(line.text).toContain('Dana');
    }
  });
});

describe('the staff calls of this set in api.ts (T-2081)', () => {
  it('sends each of the six to its operation, with a key where one is taken', async () => {
    reply = { status: 200, body: {} };
    const api = institutionApi('http://api.example/v1', 'tok', 'step-tok', { fetch: fakeFetch });
    await api.joinRequests('i1', { status: 'submitted', cursor: 'c1' });
    await api.createJoinRequest('i1', 'Dana', 'key-create');
    await api.renewJoinLink('i1', 'r1', 'key-renew');
    await api.refuseJoinRequest('i1', 'r1', 'duplicate', 'key-refuse');
    await api.approveJoinRequest('i1', 'r1', 'key-approve');
    await api.inviteFromJoinRequest('i1', 'r1', 'key-invite');
    await api.joinRequests('i1', { status: 'invited', place: 'free' });
    const base = 'http://api.example/v1/institutions/i1/join-requests';
    expect(seen.map((s) => [s.method, s.url, s.headers['idempotency-key'], s.headers['x-step-up'], s.body])).toEqual([
      ['GET', `${base}?status=submitted&cursor=c1`, undefined, undefined, undefined],
      ['POST', base, 'key-create', undefined, { name: 'Dana' }],
      ['POST', `${base}/r1/link`, 'key-renew', undefined, undefined],
      ['POST', `${base}/r1/refuse`, 'key-refuse', undefined, { reason: 'duplicate' }],
      ['POST', `${base}/r1/approve`, 'key-approve', 'step-tok', undefined],
      ['POST', `${base}/r1/invite`, 'key-invite', 'step-tok', undefined],
      ['GET', `${base}?status=invited&place=free`, undefined, undefined, undefined],
    ]);
  });
});

describe('the list (T-2082)', () => {
  const at = (h: number) => `2026-12-28T${String(h).padStart(2, '0')}:00:00.000Z`;
  const open = (id: string, h: number): JoinRequest => ({ id, memberId: `m-${id}`, name: `Typed ${id}`, status: 'open', createdAt: at(h), expiresAt: EXPIRES });
  const sent = (id: string, h: number): JoinRequest => ({ ...open(id, h), status: 'submitted', submittedAt: at(h + 1), given: { firstName: 'Dana', lastName: 'Levi', phoneLast4: '4567', category: 'soldier' } });

  it('has the waiting ones first, each group newest first, with what was typed and what was given', () => {
    const rows = rowsOf([open('a', 9), open('b', 8)], [sent('c', 7), sent('d', 5)], 'en');
    expect(rows.map((r) => [r.id, r.waiting])).toEqual([['c', true], ['d', true], ['a', false], ['b', false]]);
    expect(rows[0]).toMatchObject({ memberId: 'm-c', name: 'Typed c', given: { name: 'Dana Levi', phoneLast4: '4567', category: 'soldier' } });
    // 08:00 UTC is 10:00 in Israel; an open one has the end of its link.
    expect(rows[0]!.time).toContain('10:00');
    expect(rows[2]!.time).toMatch(/\b4\b.*2027/);
  });

  it('one submitted between the two reads is there once, as waiting; one that ended meanwhile is not', () => {
    expect(rowsOf([open('a', 9)], [sent('a', 9)], 'en').map((r) => [r.id, r.waiting])).toEqual([['a', true]]);
    const { given: _gone, ...ended } = sent('a', 9);
    expect(rowsOf([], [ended], 'en')).toEqual([]);
  });

  it('has the invited ones after the waiting ones, with the end of their link; one invited between the reads is there once (T-2301)', () => {
    const asked = (id: string, h: number): JoinRequest => ({ ...open(id, h), status: 'invited' });
    const rows = rowsOf([open('a', 8)], [sent('b', 7), sent('c', 6)], 'en', [asked('c', 6), asked('d', 9)]);
    expect(rows.map((r) => [r.id, r.waiting, r.invited])).toEqual([['b', true, undefined], ['d', false, true], ['a', false, undefined], ['c', false, true]]);
    expect(rows[1]!.time).toMatch(/\b4\b.*2027/);
    expect(rows[3]).not.toHaveProperty('given');
  });
});

type Step = Result<unknown> | 'no answer';
/** The presses on one request; each press names its passkey and the answers it meets. */
function desk(perDiem = true) {
  const kept: Kept = new Map();
  const calls: string[] = [];
  let n = 0;
  let last: Approval | undefined;
  const answer = async <T>(step: Step | undefined): Promise<Result<T>> => {
    if (step === undefined) throw new Error('not expected');
    if (step === 'no answer') throw new Error('network down');
    return step as Result<T>;
  };
  return {
    calls,
    press: async (s: { stepUp?: 'passed' | 'cancelled' | 'signed_out'; approve?: Step; open?: Step; perDiem?: boolean } = {}) => {
      const d: ApproveDeps = {
        newKey: () => `key-${++n}`,
        stepUp: async () => s.stepUp ?? 'passed',
        approve: (id, key) => (calls.push(`approve ${id} ${key}`), answer<true>(s.approve)),
        open: (memberId, key) => (calls.push(`open ${memberId} ${key}`), answer<PerDiemAnswer>(s.open)),
      };
      return (last = await pressApprove(d, kept, { id: 'r1', memberId: 'm1' }, last, s.perDiem ?? perDiem));
    },
  };
}
const yes: Result<true> = { ok: true, value: true };
const opening = (kind: PerDiemAnswer['kind']): Step => ({ ok: true, value: { kind } });

describe('a press of Approve: approve, then open (T-2082)', () => {
  it.each(['opened', 'already', 'rejected', 'details', 'eligibility', 'gone', 'hidden', 'retry', 'unknown', 'signed_out'] as const)('approved, and the open answers %s: two calls, two keys, two answers', async (kind) => {
    const d = desk();
    expect(await d.press({ approve: yes, open: opening(kind) })).toEqual({ approval: 'approved', opening: kind });
    expect(d.calls).toEqual(['approve r1 key-1', 'open m1 key-2']);
  });

  it.each([
    ['account_exists', 'account_exists'],
    ['IDEMPOTENCY_CONFLICT', 'ended'],
    ['STEP_UP_REQUIRED', 'retry'],
    ['RATE_LIMITED', 'retry'],
    ['UNAUTHENTICATED', 'signed_out'],
    ['FORBIDDEN', 'gone'],
    ['NOT_FOUND', 'gone'],
    ['FEATURE_OFF', 'gone'],
    [UNCONFIRMED, 'unknown'],
    ['SOMETHING_NEW', 'retry'],
  ] as const)('an approval answered %s opens nothing', async (code, approval) => {
    const d = desk();
    expect(await d.press({ approve: no(code) })).toEqual({ approval });
    expect(d.calls).toEqual(['approve r1 key-1']);
  });

  it('no answer to the approval: the next press has the same key, then a second one for the open', async () => {
    const d = desk();
    expect(await d.press({ approve: 'no answer' })).toEqual({ approval: 'unknown' });
    expect(await d.press({ approve: yes, open: opening('opened') })).toEqual({ approval: 'approved', opening: 'opened' });
    expect(d.calls).toEqual(['approve r1 key-1', 'approve r1 key-1', 'open m1 key-2']);
  });

  it.each([
    ['the passkey cancelled', { stepUp: 'cancelled' }],
    ['the sign-in ended', { approve: { ok: false, code: 'UNAUTHENTICATED' } }],
    ['the page gone', { approve: { ok: false, code: 'NOT_FOUND' } }],
  ] as const)('an approval that was not confirmed stays so after %s, with its key', async (_name, second) => {
    const d = desk();
    await d.press({ approve: 'no answer' });
    expect(await d.press(second)).toEqual({ approval: 'unknown' });
    await d.press({ approve: yes, open: opening('opened') });
    expect(new Set(d.calls.filter((c) => c.startsWith('approve')))).toEqual(new Set(['approve r1 key-1']));
  });

  it('what the API knows of the request does settle it', async () => {
    for (const [code, approval] of [['account_exists', 'account_exists'], ['IDEMPOTENCY_CONFLICT', 'ended']] as const) {
      const d = desk();
      await d.press({ approve: 'no answer' });
      expect(await d.press({ approve: no(code) })).toEqual({ approval });
    }
  });

  it('no answer to the open: the next press sends the open alone, with its key', async () => {
    const d = desk();
    expect(await d.press({ approve: yes, open: 'no answer' })).toEqual({ approval: 'approved', opening: 'unknown' });
    expect(await d.press({ stepUp: 'cancelled' })).toEqual({ approval: 'approved', opening: 'unknown' });
    // Neither of these says what became of the first one.
    for (const kind of ['retry', 'signed_out', 'hidden'] as const) expect(await d.press({ open: opening(kind) })).toEqual({ approval: 'approved', opening: 'unknown' });
    expect(await d.press({ open: opening('already') })).toEqual({ approval: 'approved', opening: 'already' });
    expect(d.calls).toEqual(['approve r1 key-1', ...Array.from({ length: 5 }, () => 'open m1 key-2')]);
  });

  it('an open to try again after a cancelled passkey does not read as not approved', async () => {
    const d = desk();
    await d.press({ approve: yes, open: opening('retry') });
    expect(await d.press({ stepUp: 'cancelled' })).toEqual({ approval: 'approved', opening: 'retry' });
    expect(await d.press({ stepUp: 'signed_out' })).toEqual({ approval: 'approved', opening: 'signed_out' });
    expect(await d.press({ open: opening('opened') })).toEqual({ approval: 'approved', opening: 'opened' });
    expect(d.calls).toEqual(['approve r1 key-1', 'open m1 key-2', 'open m1 key-2']);
  });

  it('wallet.perDiem off: the approval alone', async () => {
    const d = desk(false);
    expect(await d.press({ approve: yes })).toEqual({ approval: 'approved', opening: 'off' });
    expect(d.calls).toEqual(['approve r1 key-1']);
  });

  it('a refused step-up sends nothing', async () => {
    for (const stepUp of ['cancelled', 'signed_out'] as const) {
      const d = desk();
      expect(await d.press({ stepUp })).toEqual({ approval: stepUp });
      expect(d.calls).toEqual([]);
    }
  });
});

describe('the words (T-2082)', () => {
  it.each(['en', 'he'] as const)('the open reads as on the per-diem card, and one that was not made as not opened yet, in %s', (locale) => {
    expect(openingLine('eligibility', locale)).toEqual({ text: COPY[locale]['perDiem.eligibility'], error: true });
    expect(openingLine('opened', locale)).toEqual({ text: COPY[locale]['perDiem.opened'], error: false });
    expect(openingLine('off', locale)).toEqual({ text: COPY[locale]['join.approved.notOpened'], error: false });
    // FEATURE_OFF is also the API's answer to an account the bank holds in another status, so nothing is said of whether there is one.
    expect(openingLine('hidden', locale)).toEqual({ text: COPY[locale]['join.approved.seeMember'], error: true });
  });

  it('each act has its own line for no answer; a limit is named for a link only', () => {
    expect(new Set((['approve', 'refuse', 'renew', 'invite'] as const).map((act) => wordsOf(act, 'unknown', 'en'))).size).toBe(4);
    expect(wordsOf('invite', 'limited', 'en')).toBe(COPY.en['join.invite.limited']);
    expect(wordsOf('renew', 'limited', 'en')).toBe(COPY.en['join.renew.limited']);
    expect(wordsOf('approve', 'account_exists', 'en')).toBe(COPY.en['join.approve.accountExists']);
    expect(wordsOf('approve', 'cancelled', 'en')).toBe(COPY.en['team.cancelled']);
  });
});

describe('the server actions of a request (T-2082)', () => {
  const ACTS = [
    ['approve', (k: string) => approveJoin('r1', k), undefined],
    ['refuse', (k: string) => refuseJoin('r1', 'duplicate', k), { reason: 'duplicate' }],
    ['link', (k: string) => renewLink('r1', k), undefined],
    ['invite', (k: string) => inviteJoin('r1', k), undefined],
  ] as const;

  it.each(ACTS)('%s: one POST with the key, for finance and admins', async (path, run, body) => {
    reply = { status: 200, body: { ...linkBody, url: URL_ } };
    expect(await run('key-abcdef-1')).toEqual({ ok: true, value: path === 'link' || path === 'invite' ? made : true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: `http://api.example/v1/institutions/i1/join-requests/r1/${path}` });
    expect(seen[0]!.body).toEqual(body);
    expect(seen[0]!.headers['idempotency-key']).toBe('key-abcdef-1');
  });

  it.each(ACTS)('%s: role staff and a signed-out person are refused without a request', async (_path, run) => {
    state.landing = landingFor('staff');
    expect(await run('key-abcdef-1')).toEqual({ ok: false, code: 'FORBIDDEN' });
    state.landing = '';
    expect(await run('key-abcdef-1')).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(seen).toHaveLength(0);
  });

  it.each(ACTS)('%s: a conflict the API names is its answer; a 5xx, a 408 and a 409 of a gateway are not', async (_path, run) => {
    const answered = async (status: number, body: object) => {
      reply = { status, body: { type: 'about:blank', title: 't', status, ...body } };
      return run('key-abcdef-1');
    };
    expect(await answered(409, { code: 'IDEMPOTENCY_CONFLICT', reason: 'account_exists' })).toEqual({ ok: false, code: 'account_exists' });
    expect(await answered(409, { code: 'IDEMPOTENCY_CONFLICT' })).toEqual({ ok: false, code: 'IDEMPOTENCY_CONFLICT' });
    expect(await answered(401, { code: 'STEP_UP_REQUIRED' })).toEqual({ ok: false, code: 'STEP_UP_REQUIRED' });
    expect(await answered(429, { code: 'RATE_LIMITED' })).toEqual({ ok: false, code: 'RATE_LIMITED' });
    for (const [status, body] of [[409, {}], [408, {}], [502, {}], [503, { code: 'UNAUTHENTICATED' }]] as const) expect(await answered(status, body)).toEqual({ ok: false, code: UNCONFIRMED });
    reply = 'no answer';
    await expect(run('key-abcdef-1')).rejects.toThrow('network down');
  });
});

describe('a refusal and a new link: one press, one key (T-2082)', () => {
  it('no answer keeps the key, an answer ends it', async () => {
    const kept: Kept = new Map();
    const keys: string[] = [];
    let n = 0;
    const press = (step: Step) =>
      decide(kept, 'link', () => `key-${++n}`, async (key) => {
        keys.push(key);
        if (step === 'no answer') throw new Error('network down');
        return step as Result<Added>;
      });
    expect(await press('no answer')).toEqual({ kind: 'no', why: 'unknown' });
    expect(await press(no('RATE_LIMITED'))).toEqual({ kind: 'no', why: 'unknown' });
    expect(await press(ok({ expiresAt: EXPIRES }))).toEqual({ kind: 'done', value: { expiresAt: EXPIRES } });
    expect(await press(no('RATE_LIMITED'))).toEqual({ kind: 'no', why: 'limited' });
    expect(await press(ok(made))).toEqual({ kind: 'done', value: made });
    expect(keys).toEqual(['key-1', 'key-1', 'key-1', 'key-2', 'key-3']);
  });
});

describe('letting a person join in the app (T-2301)', () => {
  function asker() {
    const kept: Kept = new Map();
    const keys: string[] = [];
    let n = 0;
    let last: Awaited<ReturnType<typeof pressInvite>> | undefined;
    return {
      keys,
      press: async (step: Step | undefined, stepUp: 'passed' | 'cancelled' | 'signed_out' = 'passed') => {
        const d: InviteDeps = {
          newKey: () => `key-${++n}`,
          stepUp: async () => stepUp,
          invite: async (id, key) => {
            keys.push(`${id} ${key}`);
            if (step === undefined || step === 'no answer') throw new Error('network down');
            return step as Result<Added>;
          },
        };
        return (last = await pressInvite(d, kept, 'r1', last));
      },
    };
  }

  it('the passkey, then one call; each link has a key of its own', async () => {
    const a = asker();
    expect(await a.press(ok(made))).toEqual(made);
    expect(await a.press(ok(made))).toEqual(made);
    expect(a.keys).toEqual(['r1 key-1', 'r1 key-2']);
  });

  it('a refused step-up sends nothing', async () => {
    for (const how of ['cancelled', 'signed_out'] as const) {
      const a = asker();
      expect(await a.press(undefined, how)).toBe(how);
      expect(a.keys).toEqual([]);
    }
  });

  it('no answer keeps the key until the API says what became of it, also over a cancelled passkey', async () => {
    const a = asker();
    expect(await a.press('no answer')).toBe('unknown');
    expect(await a.press(undefined, 'cancelled')).toBe('unknown');
    expect(await a.press(no('RATE_LIMITED'))).toBe('unknown');
    expect(await a.press(ok({ expiresAt: EXPIRES }))).toEqual({ expiresAt: EXPIRES });
    expect(a.keys).toEqual(['r1 key-1', 'r1 key-1', 'r1 key-1']);
  });

  it.each([['IDEMPOTENCY_CONFLICT', 'ended'], ['RATE_LIMITED', 'limited'], ['STEP_UP_REQUIRED', 'retry'], ['UNAUTHENTICATED', 'signed_out'], ['FEATURE_OFF', 'gone']] as const)('%s reads as %s', async (code, why) => {
    expect(await asker().press(no(code))).toBe(why);
  });
});
