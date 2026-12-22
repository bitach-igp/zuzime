// POST and GET /help/cases, GET /help/cases/{id} and POST /help/cases/{id}/messages (T-1858, REQ-MKT-001). The signed-in member's
// own cases only: the party id comes from the principal. The answers are built field by field, so nothing of the partner's but its
// message text and time is passed on, and no time is promised. Writes need `concierge.partner`; reads stay, for earlier cases.
import { DomainError } from '@zuz/domain';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { created, ok, requireIdempotencyKey, requireRole, route, type Handler, type HttpRequest } from '../http.ts';
import type { HelpCase, HelpCases, HelpMessage } from './cases.ts';

const PAGE = 20;
const refuse = (message: string) => new DomainError('VALIDATION_FAILED', message);
const caseView = (c: HelpCase) => ({ id: c.caseId, kind: c.kind, state: c.status, openedAt: c.openedAt, updatedAt: c.updatedAt });
const messageView = (m: HelpMessage) => ({ from: m.from === 'member' ? 'member' : 'support', text: m.text, at: m.at });

function fields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw refuse(`send ${allowed.join(' and ')}`);
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw refuse('unknown field');
  return body as Record<string, unknown>;
}

export function helpCaseHandlers(d: { cases: HelpCases; flags: Pick<FeatureFlags, 'isOn'> }): Record<string, Handler> {
  const member = (req: HttpRequest): string => requireRole(req, 'member').partyId;
  /** The flag answers before the key and the body are looked at. */
  const writer = async (req: HttpRequest): Promise<{ partyId: string; key: string }> => {
    const partyId = member(req);
    if (!(await d.flags.isOn('concierge.partner', { partyId }))) throw new DomainError('FEATURE_OFF', 'Help cases are not available');
    return { partyId, key: requireIdempotencyKey(req) };
  };
  return {
    openHelpCase: route(async (req) => {
      const { partyId, key } = await writer(req);
      const b = fields(req.body, ['kind', 'message']);
      return created(caseView(await d.cases.open(partyId, { kind: b['kind'] as string, message: b['message'] }, key)));
    }),
    listHelpCases: route(async (req) => {
      const all = await d.cases.list(member(req));
      const cursor = req.query['cursor'];
      const after = cursor ? all.findIndex((c) => c.caseId === cursor) : -1;
      if (cursor && after < 0) throw refuse('cursor is not one this API gave');
      const rest = all.slice(after + 1);
      const items = rest.slice(0, PAGE).map(caseView);
      return ok({ items, ...(rest.length > PAGE ? { nextCursor: items[PAGE - 1]!.id } : {}) });
    }),
    getHelpCase: route(async (req) => {
      const found = await d.cases.get(member(req), req.params['id'] ?? '');
      return { status: 200, headers: { 'cache-control': 'no-store' }, body: { ...caseView(found), messages: found.messages.map(messageView) } };
    }),
    addHelpCaseMessage: route(async (req) => {
      const { partyId, key } = await writer(req);
      const b = fields(req.body, ['message']);
      return created(messageView(await d.cases.addMessage(partyId, req.params['id'] ?? '', b['message'], key)));
    }),
  };
}
