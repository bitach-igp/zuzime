// T-1729 (REQ-PAY-001): the hand-run check that the real per-diem move (`runPerDiemMove`, T-1163) moves ONE CENT between two existing per-diem
// accounts through the real Crowded adapter, against the Crowded SANDBOX only. A person runs it (per-diem-move.sandbox.test.ts); nothing in the
// app imports this file. The database is a throwaway PGlite in this process, seeded from the environment: no staging or production database, and
// the two flags are on in this run only. The command is in docs/setup/sandbox-contracts.md.
// Every line returned is built here from fixed words, leg names, states, booleans, counts, milliseconds and an error's class and code: never an
// id, a balance, a name, a token, a URL or the vendor's text. Each line is handed to `print` as it happens, and a run that ends badly says where
// the cent is, or that it does not know: a person acts on these lines.
import { randomBytes } from 'node:crypto';
import { checkingAccountId, CrowdedApiError, CrowdedClient, CrowdedPerDiemAccounts, SANDBOX_BASE_URL } from '@zuz/adapters';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountError } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legKey, MOVE_FLAG, runPerDiemMove, type MoveLeg, type PerDiemMoveDeps, type PerDiemMoveOutcome } from './per-diem-move.ts';

/** Fixed here and nowhere configurable: one cent. */
const ONE_CENT = 1n;
const PROVIDER = 'crowded';
const LEG_WAIT_MS = 60_000;
const BALANCE_WAIT_MS = 30_000;
const POLL_MS = 2_000;
const PART = /^[A-Za-z0-9_-]{1,64}$/;
const LEGS = ['out', 'in', 'undo'] as const;

export interface CheckDeps {
  fetch: typeof globalThis.fetch;
  /** Makes the workflow ids unique; random by default. */
  runId?: string;
  /** Milliseconds, for the time limits and the printed durations. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Given each line the moment it exists, so a run that is stopped or times out keeps what it had. */
  print?: (line: string) => void;
}

export interface CheckResult {
  ok: boolean;
  lines: string[];
}

interface Config {
  token: string;
  chapterId: string;
  senderId: string;
  recipientId: string;
  keep: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The variables, or the one line that refuses them: it names the variable and never its value. */
function readConfig(env: Env): Config | string {
  const value = (name: string): string | undefined => (env[name] === '' ? undefined : env[name]);
  const bad: string[] = [];
  const need = (name: string, shape: RegExp): string => {
    const v = value(name);
    if (v === undefined) bad.push(`refused: ${name} missing`);
    else if (!shape.test(v)) bad.push(`refused: ${name} malformed`);
    return v ?? '';
  };
  // A person runs this on their own PC: never under CI.
  if (value('CI') !== undefined) return 'refused: CI set';
  const base = value('CROWDED_BASE_URL');
  if (base !== undefined && base !== SANDBOX_BASE_URL) return 'refused: CROWDED_BASE_URL not_the_sandbox_host';
  need('SANDBOX_CONTRACTS', /^1$/);
  const token = need('CROWDED_SANDBOX_TOKEN', /^[\x21-\x7e]+$/);
  const chapterId = need('CROWDED_SANDBOX_CHAPTER_ID', PART);
  const senderId = need('CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID', PART);
  const recipientId = need('CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID', PART);
  const keep = value('CROWDED_SANDBOX_PERDIEM_KEEP');
  if (keep !== undefined && keep !== '1') bad.push('refused: CROWDED_SANDBOX_PERDIEM_KEEP malformed');
  if (bad.length === 0 && senderId === recipientId) bad.push('refused: CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID same_account');
  return bad[0] ?? { token, chapterId, senderId, recipientId, keep: keep === '1' };
}

/** `undefined` (nothing read, nothing requested) unless `CROWDED_SANDBOX_PERDIEM_MOVE` is `1`. */
export async function perDiemMoveCheckFromEnv(env: Env, deps: CheckDeps): Promise<CheckResult | undefined> {
  if (env['CROWDED_SANDBOX_PERDIEM_MOVE'] !== '1') return undefined;
  const lines: string[] = [];
  const say = (line: string): void => {
    lines.push(line);
    try {
      deps.print?.(line);
    } catch {
      // Output only (a full pipe answers EAGAIN): a move under way must not stop for it. The line is still in `lines`.
    }
  };
  const config = readConfig(env);
  if (typeof config === 'string') {
    say(config);
    say('result: FAIL');
    return { ok: false, lines };
  }
  let ok = false;
  let step = 'preflight';
  let db: TestDatabase | undefined;
  // What still has to be said about the cent if the run throws from here on.
  const onThrow: { lines: string[] } = { lines: [] };
  try {
    db = await createTestDatabase();
    ok = await check(config, deps, db, say, (s) => (step = s), onThrow);
  } catch (e) {
    say(errorLine(step, e));
    onThrow.lines.forEach(say);
  } finally {
    await db?.close();
  }
  say(`result: ${ok ? 'PASS' : 'FAIL'}`);
  return { ok, lines };
}

/** The class and our own code (or the HTTP status): never a message, which can carry the vendor's text. */
function errorLine(step: string, e: unknown): string {
  const name = e instanceof Error && /^[A-Za-z]{1,60}$/.test(e.constructor.name) ? e.constructor.name : 'Error';
  const code = e instanceof DomainError || e instanceof MemberAccountError ? e.code : e instanceof CrowdedApiError ? `status_${e.status}` : 'none';
  return `error: step=${step} class=${name} code=${code}`;
}

interface Balances {
  sender: bigint;
  recipient: bigint;
  checking: bigint;
}

async function check(c: Config, deps: CheckDeps, db: TestDatabase, say: (line: string) => void, at: (step: string) => void, onThrow: { lines: string[] }): Promise<boolean> {
  const clock = deps.clock ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const host = new URL(SANDBOX_BASE_URL).origin;
  let paymentsSent = 0;
  // The last guard: whatever builds a URL, only the sandbox is ever called, and a redirect is not followed.
  const guarded: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (url.origin !== host) throw new Error('not the sandbox host');
    if (init?.method === 'POST' && url.pathname.endsWith('/payments')) paymentsSent += 1;
    return deps.fetch(input, { ...init, redirect: 'error' });
  };
  const client = new CrowdedClient({ baseUrl: SANDBOX_BASE_URL, token: c.token, fetch: guarded });
  // Built as the registry builds it (apps/api/src/registry.ts), with a key that lives only for this run and the adapter's in-memory key ledger:
  // the workflow calls the adapter inside a transaction, and PGlite's one connection cannot serve the Postgres ledger from inside it.
  const port = new CrowdedPerDiemAccounts({ client, hmacKey: randomBytes(32).toString('hex') });
  const transfers = new TransferService(db);
  const home = `h:${c.chapterId}`;
  const senderRef = `d:${c.chapterId}:${c.senderId}`;
  const recipientRef = `d:${c.chapterId}:${c.recipientId}`;

  const sender = await port.account(senderRef);
  const recipient = await port.account(recipientRef);
  const checkingId = await checkingAccountId(client, c.chapterId);
  const open = { sender: sender.status === 'open', recipient: recipient.status === 'open', funded: sender.available.minor >= ONE_CENT, checking: checkingId !== undefined };
  say(`preflight: sender_open=${open.sender} recipient_open=${open.recipient} sender_has_one_cent=${open.funded} home_checking_open=${open.checking}`);
  if (!open.sender || !open.recipient || !open.funded || !open.checking) return false;

  const checkingCents = async (): Promise<bigint> => {
    const a = (await client.get(`/chapters/${c.chapterId}/accounts/${checkingId}`)).data as { balance?: unknown } | null;
    const v = a?.balance;
    if ((typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^-?\d+$/.test(v))) return BigInt(v);
    throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'unreadable');
  };
  const read = async (): Promise<Balances> => ({ sender: (await port.account(senderRef)).balance.minor, recipient: (await port.account(recipientRef)).balance.minor, checking: await checkingCents() });

  // One institution, two enrolments with their stored per-diem refs, and the home.
  const institutionId = uuidv7(new Date());
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Sandbox check', 'IL')`, [institutionId]);
  const enrol = async (accountRef: string): Promise<string> => {
    const id = uuidv7(new Date());
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Sandbox check', $3, 'active')`, [id, institutionId, uuidv7(new Date())]);
    await linkRef(db!, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: accountRef });
    return id;
  };
  const a = await enrol(senderRef);
  const b = await enrol(recipientRef);
  const moveDeps: PerDiemMoveDeps = {
    db,
    flags: new StaticFlags(undefined, { [MOVE_FLAG]: true, 'wallet.perDiem': true }),
    transfers,
    port,
    provider: PROVIDER,
    homeOf: async () => home,
  };

  const states = async (workflowId: string): Promise<Record<MoveLeg, string>> => {
    const found = await Promise.all(LEGS.map(async (l) => [l, (await transfers.byKey(legKey(workflowId, l)))?.state ?? 'absent'] as const));
    return Object.fromEntries(found) as Record<MoveLeg, string>;
  };
  /** For a move that did not settle: where its legs say the cent is. `holder` is who had it before the move. */
  const notes = (s: Record<MoveLeg, string>, holder: 'sender' | 'recipient'): void => {
    const open = LEGS.some((l) => s[l] === 'submitted');
    if (s.out === 'settled' && s.in !== 'settled' && s.undo !== 'settled') say('note: the cent may be in home checking');
    else if (!open) say(`note: the cent is with the ${holder}`);
    if (open) say('note: a leg may still complete at the bank; nothing here continues it: look in the sandbox before running again');
  };

  /** Drives ONE workflow id until it ends or the time limit: every retry is a replay of the same id, never a new move. */
  const move = async (label: 'forward' | 'return', workflowId: string, from: string, to: string): Promise<{ settled: PerDiemMoveOutcome | undefined; open: boolean }> => {
    const input = { workflowId, senderEnrolmentId: from, recipientEnrolmentId: to, amount: money(ONE_CENT, 'USD') };
    const started = clock();
    const before = paymentsSent;
    let outcome: PerDiemMoveOutcome | undefined;
    let failure: unknown;
    for (;;) {
      try {
        outcome = await runPerDiemMove(moveDeps, input, new Date());
        failure = undefined;
      } catch (e) {
        outcome = undefined;
        failure = e;
        // Only a leg still `submitted` can answer differently on a replay.
        if (!(e instanceof DomainError && e.code === 'PROVIDER_UNAVAILABLE' && Object.values(await states(workflowId)).includes('submitted'))) break;
      }
      if ((outcome && outcome.status !== 'pending') || clock() - started >= LEG_WAIT_MS) break;
      await sleep(POLL_MS);
    }
    const s = await states(workflowId);
    const waiting = outcome?.waitingOn;
    say(`${label}: status=${outcome?.status ?? 'error'} out=${s.out} in=${s.in} undo=${s.undo} waiting_on=${waiting ?? 'none'} payments_sent=${paymentsSent - before} elapsed_ms=${clock() - started}`);
    const unfinished = waiting ?? (failure instanceof DomainError && failure.code === 'PROVIDER_UNAVAILABLE' ? LEGS.find((l) => s[l] === 'submitted') : undefined);
    if (unfinished) say(`${label}: not_finished leg=${unfinished} state=${s[unfinished]} last_answer=${waiting ? 'pending' : 'provider_unavailable'} elapsed_ms=${clock() - started}`);
    if (failure !== undefined) say(errorLine(label, failure));
    if (outcome?.status !== 'settled') notes(s, label === 'forward' ? 'sender' : 'recipient');
    return { settled: outcome?.status === 'settled' ? outcome : undefined, open: LEGS.some((l) => s[l] === 'submitted') };
  };

  /** Reads until both accounts moved by exactly one cent and home checking is where it was, or the time limit. */
  const proveBalances = async (label: 'forward' | 'return', before: Balances, direction: 1n | -1n): Promise<boolean> => {
    const started = clock();
    for (;;) {
      let now: Balances;
      try {
        now = await read();
      } catch (e) {
        // A read moves nothing: an outage or a rate limit is waited out within the same time limit.
        if (clock() - started >= BALANCE_WAIT_MS) throw e;
        await sleep(POLL_MS);
        continue;
      }
      const s = now.sender === before.sender - direction * ONE_CENT;
      const r = now.recipient === before.recipient + direction * ONE_CENT;
      const h = now.checking === before.checking;
      if ((s && r && h) || clock() - started >= BALANCE_WAIT_MS) {
        say(`${label}: balances sender_moved_one_cent=${s} recipient_moved_one_cent=${r} home_checking_unchanged=${h} elapsed_ms=${clock() - started}`);
        return s && r && h;
      }
      await sleep(POLL_MS);
    }
  };

  const found = await read();
  const workflowId = `sbx-pdm-${deps.runId ?? randomBytes(8).toString('hex')}`;
  at('forward');
  const forward = (await move('forward', workflowId, a, b)).settled;
  const withRecipient = 'note: the forward legs settled: the cent is with the recipient';
  if (forward) onThrow.lines = c.keep ? [withRecipient] : [withRecipient, 'return: FAILED the one cent was not returned'];
  let unproven = withRecipient;
  let proven = forward !== undefined && (await proveBalances('forward', found, 1n));

  if (forward && proven) {
    at('replay');
    const moved = await read();
    const before = paymentsSent;
    const again = await runPerDiemMove(moveDeps, { workflowId, senderEnrolmentId: a, recipientEnrolmentId: b, amount: money(ONE_CENT, 'USD') }, new Date());
    const same = again.transfers.out === forward.transfers.out && again.transfers.in === forward.transfers.in && again.transfers.undo === forward.transfers.undo;
    const after = await read();
    const unchanged = after.sender === moved.sender && after.recipient === moved.recipient && after.checking === moved.checking;
    say(`replay: status=${again.status} same_transfers=${same} new_payments=${paymentsSent - before} balances_unchanged=${unchanged}`);
    proven = again.status === 'settled' && same && paymentsSent === before && unchanged;
    if (!proven) unproven = 'note: the replay did not hold: read the three accounts in the sandbox before moving anything';
  }

  at('return');
  if (c.keep) {
    say('return: skipped reason=kept_by_request');
    if (forward && !proven) say(unproven);
    return proven;
  }
  if (!forward || !proven) {
    say('return: skipped reason=forward_not_proven');
    // A forward move that did not settle has already said where the cent is.
    if (forward) say(unproven);
    return false;
  }
  const beforeReturn = await read();
  onThrow.lines = ['return: unconfirmed reason=not_read'];
  const back = await move('return', `${workflowId}-back`, b, a);
  if (!back.settled) {
    // "Not returned" only when no leg can still complete.
    onThrow.lines = [];
    say(back.open ? 'return: unconfirmed reason=leg_still_open' : 'return: FAILED the one cent was not returned');
    return false;
  }
  // Both return legs settled: whatever the reads say from here, the cent must not be moved a second time.
  const settled = 'note: the return legs settled: do not move the cent again';
  onThrow.lines = [settled, 'return: unconfirmed reason=not_read'];
  // The return is B to A, so A (the first sender) goes up: the direction is reversed.
  let asFound = await proveBalances('return', beforeReturn, -1n);
  if (asFound) {
    const end = await read();
    asFound = end.sender === found.sender && end.recipient === found.recipient && end.checking === found.checking;
  }
  onThrow.lines = [];
  if (asFound) say('return: balances_as_found=true');
  else {
    say(settled);
    say('return: unconfirmed reason=balances_not_proven');
  }
  return asFound;
}
