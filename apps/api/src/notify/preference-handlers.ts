// GET and PATCH /me/notification-preferences (T-1843, REQ-NOT-001). The signed-in member's own row only:
// the party id comes from the principal. `channels` is stored but not part of this API.
import { DomainError } from '@zuz/domain';
import type { Preferences } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { asLanguage, memberLanguage } from './language.ts';
import type { PostgresPreferenceStore } from './preferences.ts';
import { MemberPreferences } from './zone.ts';

const OPT_OUT = ['money', 'service', 'marketing'] as const;
const ALWAYS_ON = ['security', 'emergency'] as const;
const FIELDS = ['language', 'optOut', 'timeZone', 'quietHours'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const refuse = (message: string) => new DomainError('VALIDATION_FAILED', message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The whole body is checked before anything is written. The store checks the time zone name. */
function parsePatch(body: unknown): Partial<Preferences> {
  if (!isObject(body) || Object.keys(body).length === 0) throw refuse('send language, optOut, timeZone or quietHours');
  if (Object.keys(body).some((k) => !FIELDS.includes(k))) throw refuse('unknown field');
  const patch: Partial<Preferences> = {};
  if ('language' in body) {
    const language = body['language'] === null ? null : asLanguage(body['language']);
    if (language === undefined) throw refuse('language must be en, he or null');
    patch.language = language;
  }
  if ('optOut' in body) {
    const list = body['optOut'];
    if (!Array.isArray(list) || !list.every((c) => (OPT_OUT as readonly unknown[]).includes(c))) throw refuse(`optOut takes ${OPT_OUT.join(', ')}`);
    patch.optOut = [...new Set(list as (typeof OPT_OUT)[number][])].sort();
  }
  if ('timeZone' in body) {
    if (typeof body['timeZone'] !== 'string') throw refuse('timeZone must be a string');
    patch.timeZone = body['timeZone'];
  }
  if ('quietHours' in body) {
    const q = body['quietHours'];
    const time = (v: unknown): v is string => typeof v === 'string' && HHMM.test(v);
    if (!isObject(q) || Object.keys(q).length !== 2 || !time(q['start']) || !time(q['end'])) throw refuse('quietHours takes start and end as HH:MM');
    patch.quietHours = { start: q['start'], end: q['end'] };
  }
  return patch;
}

export function notificationPreferenceHandlers(d: { store: PostgresPreferenceStore; identity: Pick<IdentityRepository, 'findUser'>; db: Database }): Record<string, Handler> {
  const preferences = new MemberPreferences(d.store, d.identity);
  const view = async (partyId: string, p: Preferences) => ({
    language: p.language ?? null,
    effectiveLanguage: await memberLanguage(d.db, partyId),
    optOut: p.optOut,
    timeZone: p.timeZone,
    quietHours: p.quietHours ?? null,
    alwaysOn: ALWAYS_ON,
  });
  return {
    getNotificationPreferences: route(async (req) => {
      const { partyId } = requirePrincipal(req);
      return ok(await view(partyId, await preferences.get(partyId)));
    }),
    updateNotificationPreferences: route(async (req) => {
      const { partyId } = requirePrincipal(req);
      return ok(await view(partyId, await preferences.inForce(partyId, await d.store.set(partyId, parsePatch(req.body), req.now))));
    }),
  };
}
