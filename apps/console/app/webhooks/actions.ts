'use server';
// Webhook server actions (T-1827): each acts as the signed-in staff member for their own institution; the API decides who may. An error is
// turned into an answer here and never rethrown, so nothing of a response that carries a secret reaches the server's error log.
import type { Schemas } from '@zuz/sdk';
import type { institutionApi } from '../../src/api.ts';
import { asStaff } from '../../src/request.ts';
import { answerOfError, superseded, type Answer, type Body, type Issued } from '../../src/webhooks.ts';

async function answer<T>(call: (api: ReturnType<typeof institutionApi>, id: string) => Promise<T>): Promise<Answer<T>> {
  const r = await asStaff(async (api, id): Promise<Answer<T>> => {
    try {
      return { kind: 'done', value: await call(api, id) };
    } catch (e) {
      return answerOfError(e);
    }
  });
  return r.ok ? r.value : { kind: 'refused', code: r.code };
}

const issued = (e: Schemas['WebhookEndpointSecret']): Issued => ({ secret: e.secret, url: e.url, ...(e.previousSecretValidUntil ? { previousUntil: e.previousSecretValidUntil } : {}) });

export async function createWebhook(body: Body, idempotencyKey: string): Promise<Answer<Issued>> {
  return answer(async (api, id) => issued(await api.createWebhookEndpoint(id, body, idempotencyKey)));
}
/** The list is read before the call, since the call itself moves the last rotation. A superseded secret stays on the server. */
export async function rotateWebhook(endpointId: string, idempotencyKey: string): Promise<Answer<Issued>> {
  const r = await answer(async (api, id) => {
    const before = (await api.webhookEndpoints(id)).items.find((e) => e.endpointId === endpointId)?.rotatedAt;
    return { before, value: issued(await api.rotateWebhookSecret(id, endpointId, idempotencyKey)) };
  });
  if (r.kind !== 'done') return r;
  return superseded(r.value.before, r.value.value.previousUntil) ? { kind: 'refused', code: 'SUPERSEDED' } : { kind: 'done', value: r.value.value };
}
export async function deleteWebhook(endpointId: string): Promise<Answer<true>> {
  return answer(async (api, id) => {
    await api.deleteWebhookEndpoint(id, endpointId);
    return true as const;
  });
}
