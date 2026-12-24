// A16 Webhooks (T-1829, REQ-NOT-002): the words for each endpoint's delivery, who is offered Replay, the filters read off the
// address, what the route answers for each outcome, and what the page shows. The route and the pages run over the memory binding
// or a binding that answers one thing; only the binding and the signed-in staff member are swapped.
import fs from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/webhooks/actions/route.ts';
import WebhooksPage from '../../app/webhooks/page.tsx';
import InstitutionPage from '../../app/institutions/[id]/page.tsx';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, WEBHOOK_EVENT_TYPES, WebhookReplayOutcomeUnknownError, type AdminActor, type AdminData, type WebhookAttemptRow, type WebhookDeliveryRow } from '../data/types.ts';
import { AREAS } from '../ui/nav.ts';
import { canReplay, cursorFrom, DONE_WORDS, errorWords, filterFrom, listQuery, problemWords, statusWords, summaryOf } from './view.ts';

const h = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'zvi', roles: ['admin'] } as { subject: string; roles: string[] } }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => h.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => h.actor }));

const ADMIN: AdminActor = { subject: 'zvi', roles: ['admin'] };
const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const AT = '2026-12-20T10:00:00Z';
const attempt = (n: number, status: WebhookAttemptRow['status'], more: Partial<WebhookAttemptRow> = {}): WebhookAttemptRow => ({ attemptNumber: n, status, at: `2026-12-20T1${n}:00:00Z`, ...more });
const delivery = (over: Partial<WebhookDeliveryRow> = {}): WebhookDeliveryRow => ({
  messageId: 'msg_1',
  institutionId: YESHIVA,
  institutionName: 'Yeshivat <b>Example</b>',
  eventType: 'collection.paid',
  sentAt: AT,
  endpoints: [
    { endpointId: 'ep_live', url: 'https://hooks.example/live', active: true, attempts: [attempt(1, 'succeeded', { responseStatus: 200 })] },
    { endpointId: 'ep_gone', url: 'https://hooks.example/gone', active: false, attempts: [attempt(1, 'exhausted', { responseStatus: 410 })] },
  ],
  ...over,
});

beforeEach(() => {
  h.data = memoryAdminData();
  h.actor = { subject: 'zvi', roles: ['admin'] };
});

describe('the words for an endpoint (T-1829)', () => {
  it('says delivered, retrying at a time, given up, failed or no outcome yet, from the last attempt', () => {
    expect(statusWords([attempt(1, 'succeeded')])).toBe('Delivered');
    expect(statusWords([attempt(1, 'failed', { nextRetryAt: '2026-12-20T12:30:00Z' })])).toBe('Retrying at 2026-12-20 12:30 UTC');
    expect(statusWords([attempt(1, 'failed')])).toBe('Failed');
    expect(statusWords([attempt(7, 'exhausted')])).toBe('Given up');
    expect(statusWords([attempt(1, 'pending')])).toBe('No outcome recorded yet');
    // The last attempt is the highest numbered one, whatever order they arrive in.
    expect(statusWords([attempt(2, 'succeeded'), attempt(1, 'exhausted')])).toBe('Delivered');
  });

  it('keeps saying "retrying" while an earlier attempt has a retry still ahead of a replay that was not accepted', () => {
    const scheduled = attempt(1, 'failed', { nextRetryAt: '2026-12-20T23:00:00Z' });
    expect(statusWords([scheduled, attempt(2, 'exhausted')])).toBe('Retrying at 2026-12-20 23:00 UTC');
    // A retry time that has already been overtaken is not repeated.
    expect(statusWords([attempt(1, 'failed', { nextRetryAt: '2026-12-20T11:30:00Z' }), attempt(2, 'exhausted')])).toBe('Given up');
    // Nor is one left on an attempt that is no longer waiting for it.
    expect(statusWords([attempt(1, 'exhausted', { nextRetryAt: '2026-12-20T23:00:00Z' })])).toBe('Given up');
  });

  it('gives the response number of the last attempt and how many attempts there were', () => {
    expect(summaryOf([attempt(1, 'failed', { responseStatus: 500 }), attempt(2, 'succeeded', { responseStatus: 204 })])).toEqual({ status: 'Delivered', response: 'Response 204', attempts: '2 attempts' });
    expect(summaryOf([attempt(1, 'exhausted')])).toEqual({ status: 'Given up', response: 'No response', attempts: '1 attempt' });
  });

  it('offers Replay to an admin on an active endpoint only', () => {
    const [live, gone] = delivery().endpoints;
    expect(canReplay(live!, ADMIN)).toBe(true);
    expect(canReplay(gone!, ADMIN)).toBe(false);
    expect(canReplay(live!, { subject: 's', roles: ['support', 'finance', 'ops', 'compliance'] })).toBe(false);
  });
});

describe('the filters and words (T-1829)', () => {
  it('parses the institution and event type and drops what it does not know', () => {
    expect(filterFrom({ institutionId: YESHIVA, eventType: 'collection.paid' })).toEqual({ institutionId: YESHIVA, eventType: 'collection.paid' });
    expect(filterFrom({ institutionId: 'not-an-id', eventType: 'card.created' })).toEqual({});
    expect(filterFrom({ institutionId: '', eventType: undefined })).toEqual({});
    expect([cursorFrom('eyJhdCI6IjEifQ'), cursorFrom('a b'), cursorFrom('x'.repeat(600)), cursorFrom(undefined)]).toEqual(['eyJhdCI6IjEifQ', undefined, undefined, undefined]);
    expect(listQuery({ institutionId: YESHIVA, eventType: 'collection.paid' }, 'c1')).toBe(`institutionId=${YESHIVA}&eventType=collection.paid&cursor=c1`);
    expect(listQuery({}, undefined)).toBe('');
  });

  it('offers exactly the event types of the contract', () => {
    const contract = fs.readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    const block = contract.slice(contract.indexOf('\n    WebhookEventType:'));
    const enumLine = /\n\s+enum: \[([^\]]+)\]/.exec(block)![1]!;
    expect([...WEBHOOK_EVENT_TYPES].sort()).toEqual(enumLine.split(',').map((s) => s.trim()).sort());
  });

  it('has words for every code the route sends, and none for anything else', () => {
    for (const code of ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'INVALID', 'UNAVAILABLE', 'STEP_UP_REQUIRED', 'RATE_LIMITED', 'OUTCOME_UNKNOWN', 'SESSION_ENDED']) expect(errorWords(code), code).toBeTruthy();
    expect(errorWords('OUTCOME_UNKNOWN')).toContain('may or may not');
    expect(errorWords('OUTCOME_UNKNOWN')).not.toContain('Nothing was sent');
    // The list of attempts does not settle it, and another replay is the same message to the receiver.
    expect(errorWords('OUTCOME_UNKNOWN')).toContain('An attempt that is not listed below may still have been sent');
    expect(errorWords('OUTCOME_UNKNOWN')).toContain('another replay carries the same webhook-id');
    expect(errorWords('SESSION_ENDED')).toBe('Your session has ended. Sign in again, then replay it. Nothing was sent.');
    expect([errorWords(undefined), errorWords('constructor'), problemWords('constructor')]).toEqual([undefined, undefined, undefined]);
    expect(Object.keys(DONE_WORDS)).toEqual(['delivered', 'not_delivered', 'pending']);
    expect(problemWords('form')).toContain('Nothing was sent');
  });
});

const post = (fields: Record<string, string>) => POST(new Request('https://admin.zuz.example/webhooks/actions', { method: 'POST', body: new URLSearchParams(fields) }), {} as never);
const to = async (fields: Record<string, string>) => {
  const r = await post(fields);
  expect(r.status).toBe(303);
  return r.headers.get('location');
};
const replayForm = { action: 'replay', messageId: 'msg_demo_2', endpointId: 'ep_demo_main', key: 'form-key-1' };
const mainAttempts = async () => (await (h.data as AdminData).listWebhookDeliveries({}, undefined, ADMIN)).items.find((d) => d.messageId === 'msg_demo_2')!.endpoints.find((e) => e.endpointId === 'ep_demo_main')!.attempts.length;

describe('the webhooks route (T-1829)', () => {
  it('a double submit of one form replays once, and a new form replays again', async () => {
    const before = await mainAttempts();
    expect(await to(replayForm)).toBe('/webhooks?done=delivered');
    expect(await to(replayForm)).toBe('/webhooks?done=delivered');
    expect(await mainAttempts()).toBe(before + 1);
    await to({ ...replayForm, key: 'form-key-2' });
    expect(await mainAttempts()).toBe(before + 2);
  });

  it('goes back to the list the form was on', async () => {
    expect(await to({ ...replayForm, institutionId: YESHIVA, eventType: 'collection.paid', cursor: 'c1' })).toBe(`/webhooks?done=delivered&institutionId=${YESHIVA}&eventType=collection.paid&cursor=c1`);
    expect(await to({ ...replayForm, key: 'form-key-9', institutionId: 'x&done=y', eventType: 'nope', cursor: 'a b' })).toBe('/webhooks?done=delivered');
  });

  it('a staff member who is not an admin is refused and nothing is replayed', async () => {
    const before = await mainAttempts();
    h.actor = { subject: 's', roles: ['support', 'finance', 'ops', 'compliance'] };
    expect(await to(replayForm)).toBe('/webhooks?error=FORBIDDEN');
    expect(await mainAttempts()).toBe(before);
  });

  it('an endpoint that is not active takes no replay', async () => {
    expect(await to({ ...replayForm, endpointId: 'ep_demo_old' })).toBe('/webhooks?error=NOT_FOUND');
  });

  it('an incomplete or odd form, or another action, sends nothing', async () => {
    const replay = vi.fn();
    h.data = { replayWebhookDelivery: replay };
    for (const fields of [{ ...replayForm, messageId: '' }, { ...replayForm, messageId: '..' }, { ...replayForm, endpointId: 'a/b' }, { ...replayForm, key: 'short' }, { ...replayForm, key: 'k'.repeat(129) }]) expect(await to(fields), JSON.stringify(fields)).toBe('/webhooks?problem=form');
    expect(await to({ ...replayForm, action: 'delete' })).toBe('/webhooks?error=NOT_FOUND');
    expect(replay).not.toHaveBeenCalled();
  });

  it('says what the receiver answered, never "delivered" for an attempt that was not', async () => {
    for (const [status, done] of [['succeeded', 'delivered'], ['exhausted', 'not_delivered'], ['failed', 'not_delivered'], ['pending', 'pending']] as const) {
      h.data = { replayWebhookDelivery: async () => attempt(2, status) };
      expect(await to(replayForm), status).toBe(`/webhooks?done=${done}`);
    }
  });

  it('keeps an unknown outcome apart from a refusal', async () => {
    for (const [thrown, code] of [
      [new WebhookReplayOutcomeUnknownError('no answer'), 'OUTCOME_UNKNOWN'],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 'RATE_LIMITED'],
      [new AdminDataError('CONFLICT', 'x'), 'CONFLICT'],
      [new AdminDataError('FORBIDDEN', 'x', 'session'), 'SESSION_ENDED'],
      [new AdminDataError('FORBIDDEN', 'x'), 'FORBIDDEN'],
      [new AdminDataError('UNAVAILABLE', 'off', 'off'), 'UNAVAILABLE'],
    ] as const) {
      h.data = {
        replayWebhookDelivery: async () => {
          throw thrown;
        },
      };
      expect(await to(replayForm), code).toBe(`/webhooks?error=${code}`);
    }
  });

  it('a step-up the API asks for is answered with the prompt', async () => {
    h.data = {
      replayWebhookDelivery: async () => {
        throw new StepUpRequiredError('again');
      },
    };
    expect(await to(replayForm)).toBe('/webhooks?error=STEP_UP_REQUIRED');
  });
});

const page = async (searchParams: Record<string, string> = {}) => renderToStaticMarkup(await WebhooksPage({ searchParams: Promise.resolve(searchParams) }));
const failing = (e: Error): Partial<AdminData> => ({
  listWebhookDeliveries: async () => {
    throw e;
  },
});

describe('the webhooks page (T-1829)', () => {
  it('shows each message with its endpoints, names as text, and Replay on active endpoints only', async () => {
    const list = vi.fn(async () => ({ items: [delivery()], nextCursor: 'c2' }));
    h.data = { listWebhookDeliveries: list, listInstitutions: async () => [] };
    const html = await page({ institutionId: YESHIVA, eventType: 'collection.paid', cursor: 'c1' });
    expect(list).toHaveBeenCalledWith({ institutionId: YESHIVA, eventType: 'collection.paid' }, 'c1', ADMIN);
    expect(html).toContain('Yeshivat &lt;b&gt;Example&lt;/b&gt;');
    expect(html).toContain(`href="/institutions/${YESHIVA}"`);
    expect(html).toContain('https://hooks.example/live');
    expect(html).not.toContain('href="https://hooks.example');
    expect(html).toContain('webhook-id');
    expect(html.match(/name="action" value="replay"/g)).toHaveLength(1);
    expect(html).toContain('name="endpointId" value="ep_live"');
    expect(html).not.toContain('value="ep_gone"');
    expect(html).toMatch(/name="key" value="[0-9a-f-]{36}"/);
    expect(html).toContain(`href="/webhooks?institutionId=${YESHIVA}&amp;eventType=collection.paid&amp;cursor=c2"`);
  });

  it('keeps the outcome words and the institution filter when the institutions cannot be read', async () => {
    h.data = {
      listWebhookDeliveries: async () => ({ items: [] }),
      listInstitutions: async () => {
        throw new TypeError('fetch failed');
      },
    };
    const html = await page({ institutionId: YESHIVA, error: 'OUTCOME_UNKNOWN' });
    expect(html).toContain('may or may not');
    expect(html).toContain(`<option value="${YESHIVA}" selected="">${YESHIVA}</option>`);
  });

  it('while outbound webhooks are off it says so and shows nothing else', async () => {
    h.data = failing(new AdminDataError('UNAVAILABLE', 'off', 'off'));
    const html = await page({ done: 'delivered', error: 'OUTCOME_UNKNOWN' });
    expect(html).toBe('<h1>Webhooks</h1><p class="tag" role="status">Outbound webhooks are switched off.</p>');
  });

  it('shows a staff member who is not an admin no list and no button', async () => {
    h.actor = { subject: 's', roles: ['support'] };
    const html = await page();
    expect(html).toContain('Only Zuz admins see webhook deliveries.');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('hooks.');
  });

  it('says the session ended, not that the role is missing, and keeps the outcome words', async () => {
    h.data = failing(new AdminDataError('FORBIDDEN', 'x', 'session'));
    const html = await page({ error: 'OUTCOME_UNKNOWN' });
    expect(html).toContain('may or may not');
    expect(html).toContain('Your session has ended. Sign in again.');
    expect(html).not.toContain('Only Zuz admins');
    expect(html).not.toContain('<form');
  });

  it('keeps the unknown-outcome words when the list cannot be read afterwards', async () => {
    h.data = failing(new AdminDataError('UNAVAILABLE', 'down'));
    const html = await page({ error: 'OUTCOME_UNKNOWN' });
    expect(html).toContain('may or may not');
    expect(html).toContain('could not be read');
  });
});

describe('the institution page (T-1829)', () => {
  const institution = async () => renderToStaticMarkup(await InstitutionPage({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve({}) }));

  it('links an admin to the deliveries of this institution, and nobody else', async () => {
    const link = `href="/webhooks?institutionId=${YESHIVA}"`;
    expect(await institution()).toContain(link);
    h.actor = { subject: 's', roles: ['finance'] };
    expect(await institution()).not.toContain(link);
  });

  it('the area is A16', () => {
    expect(AREAS.find((a) => a.href === '/webhooks')?.code).toBe('A16');
  });
});
