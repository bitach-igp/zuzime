// Concierge adapters (T-0730): a partner case API (flag concierge.partner) and the day-one email
// bridge that opens cases by email through a NotifyPort. Case text is untrusted data either way.
import { createHash } from 'node:crypto';
import { ConciergeError, IdempotencyStore, type CaseKind, type CaseMessage, type CaseStatus, type ConciergeCase, type ConciergePort, type NotifyPort } from '@zuz/ports';
import { MONEY_TIMEOUT_MS, withinLimit } from '../time-limit.ts';

const SLA: Record<CaseKind, number> = { emergency: 5, medical: 5, lost_card: 15, travel: 60, help: 60 };

/** The partner's states, as ours. */
const STATUS = new Map<unknown, CaseStatus>([['new', 'open'], ['working', 'in_progress'], ['solved', 'resolved'], ['closed', 'closed']]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

// The partner's answer is untrusted: each field is taken only when it is what it is named.
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const idOf = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** An ISO 8601 date and time with its zone, on a day the calendar has. */
const timeOf = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || !ISO_TIME.test(v) || Number.isNaN(Date.parse(v))) return undefined;
  const day = v.slice(0, 10);
  return new Date(Date.parse(day)).toISOString().startsWith(day) ? v : undefined;
};
const kindOf = (v: unknown): CaseKind | undefined => (typeof v === 'string' && Object.hasOwn(SLA, v) ? (v as CaseKind) : undefined);

const unexpected = (what: string): ConciergeError => new ConciergeError('PROVIDER_UNAVAILABLE', `Partner API answered with ${what}`);

/** A message of the partner's answer, or undefined when its id, text or time is not one. */
function messageOf(v: unknown, from: CaseMessage['from'] | undefined): CaseMessage | undefined {
  const m = record(v);
  const messageId = idOf(m?.['id']);
  const text = m?.['text'];
  const at = timeOf(m?.['created_at']);
  return messageId && from && typeof text === 'string' && at ? { messageId, from, text, at } : undefined;
}
/** Who wrote a message of a case; an author the API does not name is nobody, and the message is left out. */
const authorOf = (v: unknown): CaseMessage['from'] | undefined => {
  const author = record(v)?.['author'];
  return author === 'agent' ? 'partner' : author === 'member' ? 'member' : undefined;
};

export interface PartnerConciergeOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  /** How long one request may take, its answer read (T-2027). Default `MONEY_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Generic partner case API: POST /cases, POST /cases/{id}/messages, GET /cases/{id}. */
export class PartnerConciergeAdapter implements ConciergePort {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly idem = new IdempotencyStore<unknown>();

  private readonly opts: PartnerConciergeOptions;
  constructor(opts: PartnerConciergeOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? MONEY_TIMEOUT_MS;
  }

  async openCase(input: { kind: CaseKind; memberId: string; summary: string; locale: 'en' | 'he'; phone?: string }, key: string): Promise<ConciergeCase> {
    if (!input.summary.trim()) throw new ConciergeError('VALIDATION_FAILED', 'Summary required');
    return (await this.idem.run(key, async () => {
      const r = await this.call('POST', '/cases', { kind: input.kind, member_ref: input.memberId, summary: input.summary, locale: input.locale, phone: input.phone, priority: SLA[input.kind] <= 5 ? 'urgent' : 'normal', idempotency_key: key });
      return this.toCase(r, input.memberId);
    })) as ConciergeCase;
  }

  async addMessage(caseId: string, text: string, key: string): Promise<CaseMessage> {
    return (await this.idem.run(key, async () => {
      const sent = messageOf(await this.call('POST', `/cases/${encodeURIComponent(caseId)}/messages`, { text, idempotency_key: key }), 'member');
      if (!sent) throw unexpected('no message');
      return sent;
    })) as CaseMessage;
  }

  async getCase(caseId: string): Promise<ConciergeCase & { messages: readonly CaseMessage[] }> {
    const r = record(await this.call('GET', `/cases/${encodeURIComponent(caseId)}`));
    // No member named is an empty `memberId`: the caller takes that as saying nothing about any member.
    const member = r?.['member_ref'] ?? '';
    if (typeof member !== 'string') throw unexpected('no case');
    const found = this.toCase(r, member);
    if (found.caseId !== caseId) throw unexpected('another case');
    const messages = r?.['messages'] ?? [];
    if (!Array.isArray(messages)) throw unexpected('no list of messages');
    return { ...found, messages: messages.flatMap((m: unknown) => messageOf(m, authorOf(m)) ?? []) };
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<unknown> {
    return withinLimit(this.timeoutMs, async (signal): Promise<unknown> => {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, { method, signal, headers: { authorization: `Bearer ${this.opts.apiKey}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      } catch {
        throw new ConciergeError('PROVIDER_UNAVAILABLE', 'Partner API unreachable');
      }
      // An error is judged by its status: its body is not read, and the connection is let go.
      if (!res.ok) void res.body?.cancel().catch(() => undefined);
      if (res.status === 404) throw new ConciergeError('UNKNOWN_CASE', 'Case not found');
      if (res.status === 409) throw new ConciergeError('CASE_CLOSED', 'Case is closed');
      if (res.status === 429 || res.status >= 500) throw new ConciergeError('PROVIDER_UNAVAILABLE', `Partner API returned ${res.status}`);
      if (!res.ok) throw new ConciergeError('VALIDATION_FAILED', `Partner API rejected the request (${res.status})`);
      return res.json().catch(() => {
        throw unexpected('no JSON');
      });
    }, () => {
      throw new ConciergeError('PROVIDER_UNAVAILABLE', `Partner API timeout (${method} ${path})`);
    });
  }

  private toCase(answer: unknown, memberId: string): ConciergeCase {
    const r = record(answer);
    const caseId = idOf(r?.['id']);
    const kind = kindOf(r?.['kind']);
    const status = STATUS.get(r?.['status']);
    const openedAt = timeOf(r?.['created_at']);
    const externalRef = idOf(r?.['reference'] ?? caseId);
    if (!caseId || !kind || !status || !openedAt || !externalRef) throw unexpected('no case');
    return { caseId, kind, memberId, status, externalRef, openedAt, callbackSlaMinutes: SLA[kind] };
  }
}

/** Day-one fallback: one email per case to the help desk; local state only (no partner to poll). */
export class EmailBridgeConciergeAdapter implements ConciergePort {
  private readonly cases = new Map<string, ConciergeCase & { messages: CaseMessage[] }>();
  private readonly idem = new IdempotencyStore<unknown>();

  private readonly notify: NotifyPort;
  private readonly helpDeskEmail: string;
  private readonly clock: () => Date;
  constructor(
    notify: NotifyPort,
    helpDeskEmail: string,
    clock: () => Date = () => new Date(),
  ) {
    this.notify = notify;
    this.helpDeskEmail = helpDeskEmail;
    this.clock = clock;
  }

  async openCase(input: { kind: CaseKind; memberId: string; summary: string; locale: 'en' | 'he'; phone?: string }, key: string): Promise<ConciergeCase> {
    if (!input.summary.trim()) throw new ConciergeError('VALIDATION_FAILED', 'Summary required');
    return (await this.idem.run(key, async () => {
      const caseId = `case_${createHash('sha256').update(key).digest('base64url').slice(0, 12)}`;
      const now = this.clock().toISOString();
      try {
        await this.notify.send({ channel: 'email', to: this.helpDeskEmail, template: input.kind === 'emergency' || input.kind === 'medical' ? 'concierge.emergency' : 'concierge.case', locale: input.locale, data: { caseId, kind: input.kind, memberRef: input.memberId, summary: input.summary, phone: input.phone ?? '' }, category: input.kind === 'emergency' || input.kind === 'medical' ? 'emergency' : 'service' }, `${key}:email`);
      } catch {
        throw new ConciergeError('PROVIDER_UNAVAILABLE', 'Help desk email could not be sent');
      }
      const c = { caseId, kind: input.kind, memberId: input.memberId, status: 'open' as const, externalRef: `EMAIL-${caseId}`, openedAt: now, callbackSlaMinutes: SLA[input.kind], messages: [{ messageId: `${caseId}-1`, from: 'member' as const, text: input.summary, at: now }] };
      this.cases.set(caseId, c);
      const { messages: _m, ...out } = c;
      return out;
    })) as ConciergeCase;
  }

  async addMessage(caseId: string, text: string, key: string): Promise<CaseMessage> {
    return (await this.idem.run(key, async () => {
      const c = this.cases.get(caseId);
      if (!c) throw new ConciergeError('UNKNOWN_CASE', 'Case not found');
      if (c.status === 'closed') throw new ConciergeError('CASE_CLOSED', 'Case is closed');
      const m: CaseMessage = { messageId: `${caseId}-${c.messages.length + 1}`, from: 'member', text, at: this.clock().toISOString() };
      await this.notify.send({ channel: 'email', to: this.helpDeskEmail, template: 'concierge.message', locale: 'en', data: { caseId, text }, category: 'service' }, `${key}:email`).catch(() => undefined);
      c.messages.push(m);
      if (c.status === 'open') c.status = 'in_progress';
      return m;
    })) as CaseMessage;
  }

  async getCase(caseId: string): Promise<ConciergeCase & { messages: readonly CaseMessage[] }> {
    const c = this.cases.get(caseId);
    if (!c) throw new ConciergeError('UNKNOWN_CASE', 'Case not found');
    return { ...c, messages: [...c.messages] };
  }
}
