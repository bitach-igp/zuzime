// T-1857 (REQ-MKT-001): a member's help cases. `ops.help_case` says whose a case is; the partner keeps the messages, read through the
// ConciergePort each time. A member's words are personal data: they go to the port and back to the member, never to a row, log line,
// audit entry or error. The partner's text is untrusted data: length-capped, never interpreted.
import { createLogger, DomainError, uuidv7, type Logger } from '@zuz/domain';
import { ConciergeError, type ConciergeCase, type ConciergePort, type Market } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { memberLanguage } from '../notify/language.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';

const FLAG = 'concierge.partner';
const REF = 'help_case';
const KINDS = ['help', 'lost_card', 'travel'] as const;
const MAX_OPEN = 3;
const MAX_MESSAGES_PER_HOUR = 20;
const MAX_MESSAGE = 500;
const MAX_PARTNER_TEXT = 2_000;
const HOUR_MS = 3_600_000;
/** How long a case still `opening` holds one of the member's places; `open` and `in_progress` always do. */
const OPENING_COUNTS_MS = 10 * 60_000;
/** Purpose labels of the keyed hashes: a value matches no other index. */
const REQUEST_HASH = 'ops.help_case.request_hash';
const MESSAGE_HASH = 'ops.workflow_marker.help_message';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type HelpKind = (typeof KINDS)[number];
export type HelpState = 'opening' | ConciergeCase['status'];
export interface HelpCase {
  caseId: string;
  kind: HelpKind;
  status: HelpState;
  openedAt: string;
  updatedAt: string;
}
export interface HelpMessage {
  from: 'member' | 'partner';
  text: string;
  at: string;
}
export interface HelpCasesDeps {
  db: Database;
  port: ConciergePort;
  provider: string;
  market: Market;
  flags: Pick<FeatureFlags, 'isOn'>;
  clock: () => Date;
  /** Its blind index keys the stored hashes: a short message is not found by guessing. */
  pii: Pick<PiiCipher, 'index'>;
  log?: Logger;
}

interface Row {
  id: string;
  kind: HelpKind;
  provider: string;
  state: HelpState;
  request_hash: string;
  opened_at: Date | string;
  updated_at: Date | string;
}
const COLUMNS = 'id, kind, provider, state, request_hash, opened_at, updated_at';

const view = (r: Row): HelpCase => ({ caseId: r.id, kind: r.kind, status: r.state, openedAt: new Date(r.opened_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() });

/** Digits of any script, parted by at most eight of: spaces, dots, dashes, underscores, slashes, commas. */
const DIGIT_RUN = /\p{Nd}(?:[\s._\-\u2010-\u2015\u2212/\\\u2044\u2215,\u060C\u066C\u00B7\u2022\u2219\u22C5]{0,8}\p{Nd})*/gu;

const digitValue = (digit: string): number => {
  const code = digit.codePointAt(0)!;
  let zero = code;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero--;
  return (code - zero) % 10;
};

const luhn = (digits: string): boolean =>
  [...digits].reverse().reduce((sum, c, i) => sum + (i % 2 ? (Number(c) > 4 ? Number(c) * 2 - 9 : Number(c) * 2) : Number(c)), 0) % 10 === 0;

/**
 * Whether groups of these sizes, with `marks` between them, are how a card is written, and not dates or phone numbers: every group but
 * the last of 4 or more; or all of those of 2, or all of 3 (the first of which may be shorter), with one same mark throughout and a last
 * group of 4 or less.
 */
function cardGroups(sizes: number[], marks: string[]): boolean {
  const leading = sizes.slice(0, -1);
  if (leading.every((size) => size >= 4)) return true;
  const [first, ...middle] = leading;
  const twos = first === 2 && middle.every((size) => size === 2);
  const threes = first! <= 3 && middle.every((size) => size === 3);
  return (twos || threes) && sizes.at(-1)! <= 4 && new Set(marks).size === 1;
}

/**
 * The first card number in a run of digits: 13 to 19 of them that pass Luhn, starting and ending where a written group does (anywhere
 * in an unbroken group of more than 16), in groups a card is written in. A card starts with 2 to 9: a number that starts with 0 or 1 is
 * a phone or an amount.
 * The usual lengths are tried first, so digits written after a card are not taken for its end.
 */
function findCard(run: string): { from: number; to: number; last4: string } | undefined {
  const found = [...run.matchAll(/\p{Nd}/gu)];
  const digits = found.map((m) => digitValue(m[0])).join('');
  const n = found.length;
  const starts = found.flatMap((m, i) => (i === 0 || m.index !== found[i - 1]!.index + found[i - 1]![0].length ? [i] : []));
  const edges = new Set([...starts, n]);
  starts.forEach((from, g) => {
    const end = starts[g + 1] ?? n;
    if (end - from > 16) for (let i = from; i < end; i++) edges.add(i);
  });
  for (const i of [...edges].sort((a, b) => a - b)) {
    for (const length of [/^3[47]/.test(digits.slice(i)) ? 15 : 16, 16, 15, 19, 18, 17, 14, 13]) {
      const j = i + length;
      if (/^[01]/.test(digits.slice(i)) || !edges.has(j) || !luhn(digits.slice(i, j))) continue;
      const cuts = [i, ...starts.filter((s) => s > i && s < j)];
      const sizes = cuts.map((c, k) => (cuts[k + 1] ?? j) - c);
      // The mark that parts each group from the one before it, spaces aside: spaces alone are one same mark, however many.
      const marks = cuts.slice(1).map((c) => run.slice(found[c - 1]!.index + found[c - 1]![0].length, found[c]!.index).replace(/\s+/g, ''));
      if (cardGroups(sizes, marks)) return { from: found[i]!.index, to: found[j - 1]!.index + found[j - 1]![0].length, last4: digits.slice(j - 4, j) };
    }
  }
  return undefined;
}

/** A card number is cut to its last 4, and every digit written after it is hidden: an expiry or a security code follows a card. */
export function maskCards(text: string): string {
  for (const run of text.matchAll(DIGIT_RUN)) {
    const card = findCard(run[0]);
    if (card) return `${text.slice(0, run.index + card.from)}****${card.last4}${text.slice(run.index + card.to).replace(/\p{Nd}/gu, '*')}`;
  }
  return text;
}

/** The message as it is sent: control and format characters out, trimmed, 1 to 500 characters, card numbers masked. */
function cleanMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim() : '';
  const length = [...text].length;
  if (length < 1 || length > MAX_MESSAGE) throw new DomainError('VALIDATION_FAILED', `A message is 1 to ${MAX_MESSAGE} characters`);
  return maskCards(text);
}

/** Any failure of the partner answers with fixed copy: its own message may repeat what was sent. */
async function partner<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof ConciergeError && e.code === 'CASE_CLOSED') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is closed');
    throw new DomainError('PROVIDER_UNAVAILABLE', 'The help service is not available; try again');
  }
}

export class HelpCases {
  private readonly d: HelpCasesDeps;
  private readonly log: Logger;
  constructor(deps: HelpCasesDeps) {
    this.d = deps;
    this.log = deps.log ?? createLogger({ service: 'api', market: deps.market });
  }

  /** Row first (`opening`), then the partner under the row id, then its case id and `open`. The same key finishes a case left in `opening`. */
  async open(member: string, input: { kind: string; message: unknown }, key: string): Promise<HelpCase> {
    await this.requireOn(member);
    const kind = KINDS.find((k) => k === input.kind);
    if (!kind) throw new DomainError('VALIDATION_FAILED', 'Unknown kind of case');
    const summary = cleanMessage(input.message);
    const hash = this.hashOf(REQUEST_HASH, member, kind, summary);
    const before = await this.byKey(this.d.db, member, key);
    if (!before || before.state === 'opening') await this.refreshAtLimit(member, before?.id);

    const row = await this.locked(member, async (tx) => {
      const prior = await this.byKey(tx, member, key);
      if (prior) {
        if (prior.request_hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different case');
        if (prior.state !== 'opening') return prior;
      }
      // A new case, or one still opening: the member's OTHER counted cases leave room for it.
      if ((await this.counted(tx, member, prior?.id)) >= MAX_OPEN) throw new DomainError('LIMIT_EXCEEDED', `At most ${MAX_OPEN} open cases`);
      if (prior) {
        // It holds its place again while the partner is asked, so nothing opened meanwhile takes it.
        await tx.query('update ops.help_case set updated_at = $2 where id = $1', [prior.id, this.d.clock()]);
        return prior;
      }
      const now = this.d.clock();
      const created = await tx.query<Row>(
        `insert into ops.help_case (id, member_party_id, market, kind, provider, state, idempotency_key, request_hash, opened_at, updated_at)
         values ($1, $2, $3, $4, $5, 'opening', $6, $7, $8, $8) returning ${COLUMNS}`,
        [uuidv7(now), member, this.d.market, kind, this.d.provider, key, hash, now],
      );
      return created.rows[0]!;
    });
    if (row.state !== 'opening') return view(row);

    const linked = (): Promise<string | undefined> => refOf(this.d.db, REF, row.id, row.provider);
    // A retry that finds the partner's id stored only has the row left to finish.
    if ((await linked()) === undefined) {
      const locale = await memberLanguage(this.d.db, member);
      const opened = await partner(() => this.d.port.openCase({ kind, memberId: member, summary, locale }, row.id));
      if (!(await linkRef(this.d.db, { entityType: REF, entityId: row.id, provider: row.provider, externalId: opened.caseId })) && (await linked()) === undefined) {
        this.log('help_case_link_failed', { code: 'PARTNER_ID_IN_USE' });
        throw new DomainError('PROVIDER_UNAVAILABLE', 'The help service is not available; try again');
      }
    }
    await this.d.db.query(`update ops.help_case set state = 'open', updated_at = $2 where id = $1 and state = 'opening'`, [row.id, this.d.clock()]);
    return view(await this.own(member, row.id));
  }

  async list(member: string): Promise<HelpCase[]> {
    const r = await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 order by opened_at desc, id desc`, [member]);
    return r.rows.map(view);
  }

  async get(member: string, caseId: string): Promise<HelpCase & { messages: HelpMessage[] }> {
    const row = await this.own(member, caseId);
    if (row.state === 'opening') return { ...view(row), messages: [] };
    const found = await this.sync(member, row);
    const messages = (found?.messages ?? []).map((m) => ({ from: m.from, text: m.text.slice(0, MAX_PARTNER_TEXT), at: m.at }));
    return { ...view(await this.own(member, caseId)), messages };
  }

  /**
   * An accepted key is marked in `ops.workflow_marker` (keyed hashes only), which is also what the hourly limit counts, and marked again
   * once the partner has it: the same key then answers that message again (the port returns the first result for a key it has seen).
   */
  async addMessage(member: string, caseId: string, message: unknown, key: string): Promise<HelpMessage> {
    await this.requireOn(member);
    const row = await this.own(member, caseId);
    const text = cleanMessage(message);
    if (row.state === 'opening') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is not open yet');
    const found = await this.sync(member, row);
    if (found === null) throw new DomainError('PROVIDER_UNAVAILABLE', 'The help service is not available; try again');
    const claim = `${member}:${key}`;
    const value = this.hashOf(MESSAGE_HASH, row.id, text);
    const delivered = (await this.d.db.query(`select 1 from ops.workflow_marker where kind = 'help_message_sent' and claim = $1 and value = $2`, [claim, value])).rows.length > 0;
    if (!found || (!delivered && (found.status === 'resolved' || found.status === 'closed'))) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This case is closed');

    await this.locked(member, async (tx) => {
      const prior = await tx.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'help_message' and claim = $1`, [claim]);
      if (prior.rows[0]) {
        if (prior.rows[0].value !== value) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different message');
        return;
      }
      const now = this.d.clock();
      // Old markers are purged (T-2131): the number follows the highest the member holds, of either kind, never how many there are.
      const counted = await tx.query<{ next: number; recent: number }>(
        `select coalesce(max(seq) + 1, 0)::int as next, (count(*) filter (where kind = 'help_message' and created_at > $2))::int as recent
           from ops.workflow_marker where kind in ('help_message', 'help_message_sent') and subject_id = $1`,
        [member, new Date(now.getTime() - HOUR_MS)],
      );
      const { next, recent } = counted.rows[0]!;
      if (recent >= MAX_MESSAGES_PER_HOUR) throw new DomainError('LIMIT_EXCEEDED', `At most ${MAX_MESSAGES_PER_HOUR} messages an hour`);
      await tx.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim, created_at) values ('help_message', $1, $2, $3, $4, $5)`, [member, next, value, claim, now]);
    });

    const externalId = (await refOf(this.d.db, REF, row.id, row.provider))!;
    const sent = await partner(() => this.d.port.addMessage(externalId, text, `${row.id}:${key}`));
    await this.d.db.query(
      `insert into ops.workflow_marker (kind, subject_id, seq, value, claim, created_at)
       select 'help_message_sent', subject_id, seq, value, claim, $2 from ops.workflow_marker where kind = 'help_message' and claim = $1 on conflict do nothing`,
      [claim, this.d.clock()],
    );
    await this.d.db.query('update ops.help_case set updated_at = $2 where id = $1', [row.id, this.d.clock()]);
    return { from: sent.from, text: sent.text.slice(0, MAX_PARTNER_TEXT), at: sent.at };
  }

  private hashOf(purpose: string, ...parts: string[]): string {
    return this.d.pii.index(JSON.stringify(parts), purpose).toString('hex');
  }

  private async requireOn(member: string): Promise<void> {
    if (!(await this.d.flags.isOn(FLAG, { partyId: member }))) throw new DomainError('FEATURE_OFF', 'Help cases are not available');
  }

  /** One writer at a time per member: the key lookups and both limits are read and written under it. */
  private locked<T>(member: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('help-case:' || $1::text, 0))`, [member]);
      return fn(tx);
    });
  }

  private async byKey(db: SqlClient, member: string, key: string): Promise<Row | undefined> {
    return (await db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 and idempotency_key = $2`, [member, key])).rows[0];
  }

  /** The member's cases that hold a place, `except` aside. An `opening` one does so for OPENING_COUNTS_MS after it was opened or last taken up. */
  private async counted(db: SqlClient, member: string, except?: string): Promise<number> {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from ops.help_case where member_party_id = $1 and id is distinct from $2::uuid
         and (state in ('open', 'in_progress') or (state = 'opening' and greatest(opened_at, updated_at) > $3))`,
      [member, except ?? null, new Date(this.d.clock().getTime() - OPENING_COUNTS_MS)],
    );
    return r.rows[0]!.n;
  }

  /**
   * At the limit, asks the partner about the open cases first: one it has resolved no longer counts, whether the member read it or not.
   * Each is asked on its own; one the partner cannot answer for now stays as it is.
   */
  private async refreshAtLimit(member: string, except?: string): Promise<void> {
    if ((await this.counted(this.d.db, member, except)) < MAX_OPEN) return;
    const r = await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where member_party_id = $1 and state in ('open', 'in_progress') order by opened_at, id`, [member]);
    for (const row of r.rows) {
      await this.sync(member, row).catch((e: unknown) => {
        if (!(e instanceof DomainError)) throw e;
      });
    }
  }

  private async own(member: string, caseId: string): Promise<Row> {
    const row = UUID.test(caseId) ? (await this.d.db.query<Row>(`select ${COLUMNS} from ops.help_case where id = $1 and member_party_id = $2`, [caseId, member])).rows[0] : undefined;
    if (!row) throw new DomainError('NOT_FOUND', 'No such case');
    return row;
  }

  /**
   * Reads the case from the partner and keeps its status on our row. A case the partner does not know, or holds for another member, is
   * recorded `closed` and answers undefined: nothing of it is read or written. An answer that names no member answers null and changes
   * nothing: nothing of it is read or written either.
   */
  private async sync(member: string, row: Row) {
    const externalId = await refOf(this.d.db, REF, row.id, row.provider);
    const answer = await partner(async () => {
      try {
        return externalId === undefined ? undefined : await this.d.port.getCase(externalId);
      } catch (e) {
        if (e instanceof ConciergeError && e.code === 'UNKNOWN_CASE') return undefined;
        throw e;
      }
    });
    if (answer && !answer.memberId) return null;
    const found = answer?.memberId === member ? answer : undefined;
    await this.d.db.query('update ops.help_case set state = $2, updated_at = $3 where id = $1 and state <> $2', [row.id, found?.status ?? 'closed', this.d.clock()]);
    return found;
  }
}
