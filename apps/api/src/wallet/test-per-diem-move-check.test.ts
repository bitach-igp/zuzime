// TST-PAY-001 (T-1729): the hand-run sandbox check of the per-diem move, hermetically over FakeCrowded (the real workflow, transfer service and
// Crowded per-diem adapter; only the network is fake). Money asserts compare bigint.
import { describe, expect, it } from 'vitest';
import { bookWireKey, CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded, SANDBOX_BASE_URL } from '@zuz/adapters';
import { perDiemMoveCheckFromEnv, type CheckDeps, type CheckResult } from './test-per-diem-move-check.ts';

const TOKEN = 'tok-t1729-secret';
const RUN = 'fixedrun';
const SENDER_CENTS = 918_273n;
const RECIPIENT_CENTS = 463_728n;
const CHECKING_CENTS = 564_738n;

/** The only shapes a line may have. */
const LEG = '(?:settled|submitted|failed|created|pending_hold|reversed|released|cancelled|absent)';
const BOOL = '(?:true|false)';
const LEGS = `out=${LEG} in=${LEG} undo=${LEG}`;
const ALLOWED = [
  /^refused: (?:[A-Z][A-Z_]+) (?:missing|malformed|not_the_sandbox_host|same_account|set)$/,
  new RegExp(`^preflight: sender_open=${BOOL} recipient_open=${BOOL} sender_has_one_cent=${BOOL} home_checking_open=${BOOL}$`),
  new RegExp(`^(?:forward|return): status=(?:settled|pending|failed|stuck|error) ${LEGS} waiting_on=(?:out|in|undo|none) payments_sent=\\d+ elapsed_ms=\\d+$`),
  new RegExp(`^(?:forward|return): not_finished leg=(?:out|in|undo) state=${LEG} last_answer=(?:pending|provider_unavailable) elapsed_ms=\\d+$`),
  new RegExp(`^(?:forward|return): balances sender_moved_one_cent=${BOOL} recipient_moved_one_cent=${BOOL} home_checking_unchanged=${BOOL} elapsed_ms=\\d+$`),
  new RegExp(`^replay: status=(?:settled|pending|failed|stuck|error) same_transfers=${BOOL} new_payments=\\d+ balances_unchanged=${BOOL}$`),
  /^return: (?:skipped reason=(?:kept_by_request|forward_not_proven)|balances_as_found=true|FAILED the one cent was not returned|unconfirmed reason=(?:not_read|balances_not_proven|leg_still_open))$/,
  /^note: (?:the cent may be in home checking|the cent is with the (?:sender|recipient)|a leg may still complete at the bank; nothing here continues it: look in the sandbox before running again|the (?:forward legs settled: the cent is with the recipient|return legs settled: do not move the cent again|replay did not hold: read the three accounts in the sandbox before moving anything))$/,
  /^error: step=(?:preflight|forward|replay|return) class=[A-Za-z]+ code=(?:[A-Z_]+|status_\d{3}|none)$/,
  /^result: (?:PASS|FAIL)$/,
];

async function world() {
  const fake = new FakeCrowded({ token: TOKEN, now: () => new Date() });
  const chapter = fake.seedChapter('Home');
  const adapter = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: SANDBOX_BASE_URL, token: TOKEN, fetch: fake.fetch }), hmacKey: 'k'.repeat(32) });
  const open = async (i: number) => {
    const o = await adapter.openAccount({ subjectId: `s${i}`, homeRef: `h:${chapter}`, owner: { firstName: 'Test', lastName: 'Owner', email: `s${i}@example.test`, mobile: `+1415556000${i}` } }, `open-subject-${i}`);
    if (!('accountRef' in o)) throw new Error('no account');
    return o.accountRef.split(':')[2]!;
  };
  const sender = await open(1);
  const recipient = await open(2);
  fake.setBalance(Number(sender), SENDER_CENTS);
  fake.setBalance(Number(recipient), RECIPIENT_CENTS);
  fake.setChecking(chapter, CHECKING_CENTS);
  fake.calls.length = 0;
  const env: Record<string, string> = {
    SANDBOX_CONTRACTS: '1',
    CROWDED_SANDBOX_PERDIEM_MOVE: '1',
    CROWDED_SANDBOX_TOKEN: TOKEN,
    CROWDED_SANDBOX_CHAPTER_ID: chapter,
    CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID: sender,
    CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID: recipient,
  };
  let t = 0;
  const deps: CheckDeps = { fetch: fake.fetch, runId: RUN, clock: () => t, sleep: async (ms) => void (t += ms) };
  const balances = () => {
    const sum = (id: string) => fake.accountRows(id).reduce((a, r) => a + (r.direction === 'Credit' ? r.amount : -r.amount), 0n);
    return { sender: sum(sender), recipient: sum(recipient), checking: fake.checkingBalance(chapter) };
  };
  const payments = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/payments'));
  const run = async (over: Record<string, string | undefined> = {}): Promise<CheckResult> => {
    const r = await perDiemMoveCheckFromEnv({ ...env, ...over }, deps);
    if (!r) throw new Error('the gate was off');
    for (const line of r.lines) {
      expect(line).not.toMatch(/\b[a-z]:[A-Za-z0-9]/);
      expect(ALLOWED.some((a) => a.test(line)), `line outside the allow-list: ${line}`).toBe(true);
      // The fake's account ids are single digits, so a ref is looked for by its shape; any other place for an id is outside the allow-list.
      for (const secret of [TOKEN, chapter, RUN, String(SENDER_CENTS), String(RECIPIENT_CENTS), String(CHECKING_CENTS), 'example.test', 'https']) expect(line).not.toContain(secret);
    }
    return r;
  };
  return { fake, chapter, sender, recipient, env, deps, run, balances, payments };
}

const wire = (key: string) => bookWireKey('perdiem:move:', key);
const FORWARD = `sbx-pdm-${RUN}`;
const BACK = `${FORWARD}-back`;
const START = { sender: SENDER_CENTS, recipient: RECIPIENT_CENTS, checking: CHECKING_CENTS };

describe('the per-diem move sandbox check (T-1729)', () => {
  it('moves exactly one cent through two legs, proves the replay, and returns it', async () => {
    const w = await world();
    const r = await w.run();
    expect(r.ok).toBe(true);
    expect(r.lines.at(-1)).toBe('result: PASS');
    expect(r.lines).toContain('preflight: sender_open=true recipient_open=true sender_has_one_cent=true home_checking_open=true');
    expect(r.lines).toContain('forward: status=settled out=settled in=settled undo=absent waiting_on=none payments_sent=2 elapsed_ms=0');
    expect(r.lines).toContain('forward: balances sender_moved_one_cent=true recipient_moved_one_cent=true home_checking_unchanged=true elapsed_ms=0');
    expect(r.lines).toContain('replay: status=settled same_transfers=true new_payments=0 balances_unchanged=true');
    expect(r.lines).toContain('return: balances_as_found=true');
    const sent = w.fake.bookRows(w.chapter);
    expect(sent.map((p) => p.amount)).toEqual([1n, 1n, 1n, 1n]);
    expect(sent.map((p) => p.description).sort()).toEqual([`${BACK}:in`, `${BACK}:out`, `${FORWARD}:in`, `${FORWARD}:out`].sort());
    expect(w.balances()).toEqual(START);
  }, 60_000);

  it('KEEP leaves the cent with the recipient: exact cent deltas, two payments, the replay added none', async () => {
    const w = await world();
    const r = await w.run({ CROWDED_SANDBOX_PERDIEM_KEEP: '1' });
    expect(r.ok).toBe(true);
    expect(r.lines).toContain('return: skipped reason=kept_by_request');
    expect(w.balances()).toEqual({ sender: SENDER_CENTS - 1n, recipient: RECIPIENT_CENTS + 1n, checking: CHECKING_CENTS });
    expect(w.payments()).toHaveLength(2);
  }, 60_000);

  it('a leg that settles late is waited for under the same workflow id', async () => {
    const w = await world();
    w.fake.autoSettlePendingBook = true;
    w.fake.bookStatus(wire(`${FORWARD}:out`), 'Pending', { settleIn: 8 });
    const r = await w.run({ CROWDED_SANDBOX_PERDIEM_KEEP: '1' });
    expect(r.ok).toBe(true);
    expect(w.payments()).toHaveLength(2);
    expect(w.balances().recipient).toBe(RECIPIENT_CENTS + 1n);
  }, 60_000);

  it('an unknown answer is retried under the same id and books once', async () => {
    const w = await world();
    w.fake.loseBookAnswer(wire(`${FORWARD}:out`));
    const r = await w.run({ CROWDED_SANDBOX_PERDIEM_KEEP: '1' });
    expect(r.ok).toBe(true);
    expect(w.balances()).toEqual({ sender: SENDER_CENTS - 1n, recipient: RECIPIENT_CENTS + 1n, checking: CHECKING_CENTS });
    expect(w.fake.bookRows(w.chapter)).toHaveLength(2);
  }, 60_000);

  it('a first leg that stays pending is reported as out, and the second leg is never sent', async () => {
    const w = await world();
    w.fake.bookStatus(wire(`${FORWARD}:out`), 'Pending');
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines).toContain('forward: not_finished leg=out state=submitted last_answer=pending elapsed_ms=60000');
    expect(r.lines).toContain('return: skipped reason=forward_not_proven');
    expect(r.lines).not.toContain('note: the cent is with the sender');
    expect(w.payments()).toHaveLength(1);
    expect(w.fake.bookRows(w.chapter).map((p) => p.description)).toEqual([`${FORWARD}:out`]);
  }, 60_000);

  it('a second leg that stays pending says the cent may be in home checking', async () => {
    const w = await world();
    w.fake.bookStatus(wire(`${FORWARD}:in`), 'Pending');
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines).toContain('forward: not_finished leg=in state=submitted last_answer=pending elapsed_ms=60000');
    expect(r.lines).toContain('note: the cent may be in home checking');
    expect(w.payments()).toHaveLength(2);
  }, 60_000);

  it('a rejected second leg runs the undo and leaves the sender whole', async () => {
    const w = await world();
    w.fake.refuseBook(wire(`${FORWARD}:in`), 'ACCOUNT_FROZEN');
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines).toContain('forward: status=failed out=settled in=failed undo=settled waiting_on=none payments_sent=3 elapsed_ms=0');
    expect(r.lines).toContain('note: the cent is with the sender');
    expect(w.balances()).toEqual(START);
    expect(w.payments()).toHaveLength(3);
  }, 60_000);

  it('a return that fails says so plainly and the run fails', async () => {
    const w = await world();
    w.fake.refuseBook(wire(`${BACK}:out`), 'ACCOUNT_FROZEN');
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines.slice(-3)).toEqual(['note: the cent is with the recipient', 'return: FAILED the one cent was not returned', 'result: FAIL']);
    expect(w.balances().recipient).toBe(RECIPIENT_CENTS + 1n);
  }, 60_000);

  it('a rejected second leg of the return is undone: not returned, the cent is still with the recipient', async () => {
    const w = await world();
    w.fake.refuseBook(wire(`${BACK}:in`), 'ACCOUNT_FROZEN');
    const r = await w.run();
    expect(r.lines.slice(-3)).toEqual(['note: the cent is with the recipient', 'return: FAILED the one cent was not returned', 'result: FAIL']);
    expect(w.balances()).toEqual({ sender: SENDER_CENTS - 1n, recipient: RECIPIENT_CENTS + 1n, checking: CHECKING_CENTS });
  }, 60_000);

  it('a return leg still open at the time limit is unconfirmed, not "not returned"', async () => {
    const w = await world();
    w.fake.bookStatus(wire(`${BACK}:in`), 'Pending');
    const r = await w.run();
    expect(r.lines).toContain('note: the cent may be in home checking');
    expect(r.lines.slice(-2)).toEqual(['return: unconfirmed reason=leg_still_open', 'result: FAIL']);
    expect(r.lines).not.toContain('return: FAILED the one cent was not returned');
  }, 60_000);

  /** Runs `then` before every GET the check makes once `payments` payments were posted, with how many GETs of the sender came since. */
  function afterPayments(w: Awaited<ReturnType<typeof world>>, payments: number, then: (senderReads: number) => void): void {
    let senderReads = 0;
    w.deps.fetch = (input, init) => {
      if ((init?.method ?? 'GET') === 'GET' && w.payments().length === payments) {
        if (String(input).endsWith(`/accounts/${w.sender}`)) senderReads += 1;
        then(senderReads);
      }
      return w.fake.fetch(input, init);
    };
  }

  it('both forward legs settled but the balances are not shown: nothing is returned and the line says where the cent is', async () => {
    const w = await world();
    afterPayments(w, 2, () => w.fake.setBalance(Number(w.sender), SENDER_CENTS));
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines).toContain('forward: balances sender_moved_one_cent=false recipient_moved_one_cent=true home_checking_unchanged=true elapsed_ms=30000');
    expect(r.lines.slice(-3)).toEqual(['return: skipped reason=forward_not_proven', 'note: the forward legs settled: the cent is with the recipient', 'result: FAIL']);
    expect(w.payments()).toHaveLength(2);
  }, 60_000);

  it('with KEEP, unshown balances still say where the cent is', async () => {
    const w = await world();
    afterPayments(w, 2, () => w.fake.setBalance(Number(w.sender), SENDER_CENTS));
    const r = await w.run({ CROWDED_SANDBOX_PERDIEM_KEEP: '1' });
    expect(r.lines).toContain('note: the forward legs settled: the cent is with the recipient');
    expect(r.ok).toBe(false);
  }, 60_000);

  it('a replay that does not hold sends nothing back and claims no location', async () => {
    const w = await world();
    afterPayments(w, 2, (reads) => {
      if (reads === 3) w.fake.setBalance(Number(w.sender), SENDER_CENTS);
    });
    const r = await w.run();
    expect(r.lines).toContain('replay: status=settled same_transfers=true new_payments=0 balances_unchanged=false');
    expect(r.lines.slice(-3)).toEqual(['return: skipped reason=forward_not_proven', 'note: the replay did not hold: read the three accounts in the sandbox before moving anything', 'result: FAIL']);
    expect(w.payments()).toHaveLength(2);
  }, 60_000);

  it('return legs settled but the reads fail: unconfirmed, and the cent is not to be moved again', async () => {
    const w = await world();
    afterPayments(w, 4, () => (w.fake.outageRequests = 1));
    const r = await w.run();
    expect(r.lines.slice(-4)).toEqual(['error: step=return class=MemberAccountError code=PROVIDER_UNAVAILABLE', 'note: the return legs settled: do not move the cent again', 'return: unconfirmed reason=not_read', 'result: FAIL']);
    expect(r.lines).not.toContain('return: FAILED the one cent was not returned');
    expect(w.balances()).toEqual(START);
  }, 60_000);

  it('return legs settled but the balances differ: unconfirmed, not "not returned"', async () => {
    const w = await world();
    afterPayments(w, 4, () => w.fake.setBalance(Number(w.sender), SENDER_CENTS + 5n));
    const r = await w.run();
    expect(r.lines.slice(-3)).toEqual(['note: the return legs settled: do not move the cent again', 'return: unconfirmed reason=balances_not_proven', 'result: FAIL']);
    expect(r.lines).not.toContain('return: FAILED the one cent was not returned');
  }, 60_000);

  it('every request goes to the sandbox and refuses a redirect', async () => {
    const w = await world();
    const seen: { origin: string; redirect: string | undefined }[] = [];
    w.deps.fetch = (input, init) => {
      seen.push({ origin: new URL(String(input)).origin, redirect: init?.redirect });
      return w.fake.fetch(input, init);
    };
    expect((await w.run()).ok).toBe(true);
    expect(seen.length).toBe(w.fake.calls.length);
    expect(seen.length).toBeGreaterThan(10);
    expect(new Set(seen.map((s) => `${s.origin} ${s.redirect}`))).toEqual(new Set([`${new URL(SANDBOX_BASE_URL).origin} error`]));
  }, 60_000);

  it('each line is handed out as it happens, so a stopped run keeps what it had', async () => {
    const w = await world();
    const printed: string[] = [];
    const atPayment: string[][] = [];
    w.deps.print = (line) => printed.push(line);
    w.deps.fetch = (input, init) => {
      if (init?.method === 'POST') atPayment.push([...printed]);
      return w.fake.fetch(input, init);
    };
    const r = await w.run();
    expect(printed).toEqual(r.lines);
    expect(atPayment[0]).toEqual([r.lines[0]]);
    expect(atPayment[2]!.some((l) => l.startsWith('replay: '))).toBe(true);
    printed.length = 0;
    await w.run({ CI: 'true' });
    expect(printed).toEqual(['refused: CI set', 'result: FAIL']);
  }, 60_000);

  it('a line that cannot be written does not stop a run mid-move', async () => {
    const w = await world();
    w.deps.print = () => {
      throw Object.assign(new Error('resource temporarily unavailable'), { code: 'EAGAIN' });
    };
    const r = await w.run();
    expect(r.ok).toBe(true);
    expect(r.lines.at(-1)).toBe('result: PASS');
    expect(w.payments()).toHaveLength(4);
    expect(w.balances()).toEqual(START);
  }, 60_000);

  it('is refused under CI, with no request', async () => {
    const w = await world();
    for (const CI of ['true', '1', 'false']) expect(await w.run({ CI })).toEqual({ ok: false, lines: ['refused: CI set', 'result: FAIL'] });
    expect(w.fake.calls).toHaveLength(0);
  }, 60_000);

  it('a vendor that stops answering reads after the move says the cent was not returned', async () => {
    const w = await world();
    w.deps.fetch = (input, init) => {
      if ((init?.method ?? 'GET') === 'GET' && w.payments().length === 2) w.fake.outageRequests = 1;
      return w.fake.fetch(input, init);
    };
    const r = await w.run();
    expect(r.ok).toBe(false);
    expect(r.lines.slice(-4)).toEqual(['error: step=forward class=MemberAccountError code=PROVIDER_UNAVAILABLE', 'note: the forward legs settled: the cent is with the recipient', 'return: FAILED the one cent was not returned', 'result: FAIL']);
    expect(w.payments()).toHaveLength(2);
  }, 60_000);

  it('any host but the sandbox is refused with no request', async () => {
    const w = await world();
    for (const url of ['https://api.crowdedfinance.com/api/v1', `${SANDBOX_BASE_URL}.evil.test/api/v1`, 'http://sandbox-api.crowdedfinance.com/api/v1']) {
      const r = await w.run({ CROWDED_BASE_URL: url });
      expect(r).toEqual({ ok: false, lines: ['refused: CROWDED_BASE_URL not_the_sandbox_host', 'result: FAIL'] });
    }
    expect(w.fake.calls).toHaveLength(0);
    expect((await w.run({ CROWDED_BASE_URL: SANDBOX_BASE_URL })).ok).toBe(true);
  }, 60_000);

  it('equal accounts, a missing or a malformed variable are refused by name with no request', async () => {
    const w = await world();
    const cases: [Record<string, string | undefined>, string][] = [
      [{ CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID: w.sender }, 'refused: CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID same_account'],
      [{ SANDBOX_CONTRACTS: undefined }, 'refused: SANDBOX_CONTRACTS missing'],
      [{ CROWDED_SANDBOX_TOKEN: '' }, 'refused: CROWDED_SANDBOX_TOKEN missing'],
      [{ CROWDED_SANDBOX_TOKEN: 'two words' }, 'refused: CROWDED_SANDBOX_TOKEN malformed'],
      [{ CROWDED_SANDBOX_CHAPTER_ID: 'a/b' }, 'refused: CROWDED_SANDBOX_CHAPTER_ID malformed'],
      [{ CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID: 'd:x:1' }, 'refused: CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID malformed'],
      [{ CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID: undefined }, 'refused: CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID missing'],
      [{ CROWDED_SANDBOX_PERDIEM_KEEP: 'yes' }, 'refused: CROWDED_SANDBOX_PERDIEM_KEEP malformed'],
    ];
    for (const [over, line] of cases) expect(await w.run(over)).toEqual({ ok: false, lines: [line, 'result: FAIL'] });
    expect(w.fake.calls).toHaveLength(0);
  }, 60_000);

  it('with the opt-in off nothing runs and nothing is requested', async () => {
    const w = await world();
    for (const flag of [undefined, '', '0', 'true']) expect(await perDiemMoveCheckFromEnv({ ...w.env, CROWDED_SANDBOX_PERDIEM_MOVE: flag }, w.deps)).toBeUndefined();
    expect(w.fake.calls).toHaveLength(0);
  }, 60_000);

  it('an account that is not open, or a sender with under one cent, stops before any payment', async () => {
    const frozen = await world();
    frozen.fake.freezeAccount(Number(frozen.recipient));
    const a = await frozen.run();
    expect(a.lines).toEqual(['preflight: sender_open=true recipient_open=false sender_has_one_cent=true home_checking_open=true', 'result: FAIL']);
    const empty = await world();
    empty.fake.setBalance(Number(empty.sender), 0n);
    const b = await empty.run();
    expect(b.lines).toEqual(['preflight: sender_open=true recipient_open=true sender_has_one_cent=false home_checking_open=true', 'result: FAIL']);
    const held = await world();
    held.fake.holdWallet(Number(held.sender), SENDER_CENTS);
    expect((await held.run()).ok).toBe(false);
    for (const w of [frozen, empty, held]) expect(w.payments()).toHaveLength(0);
  }, 60_000);

  it('a vendor failure is reported by class and code only', async () => {
    const w = await world();
    w.fake.outageRequests = 1;
    const r = await w.run();
    expect(r.lines).toEqual(['error: step=preflight class=MemberAccountError code=PROVIDER_UNAVAILABLE', 'result: FAIL']);
  }, 60_000);
});
