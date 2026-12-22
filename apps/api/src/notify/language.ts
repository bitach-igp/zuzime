// The language of a notice (T-1842, REQ-NOT-001). For a member: the language stored on their
// notification preferences, else the locale of their latest consent, else English.
import type { NoticeLanguage } from '@zuz/ports';
import type { Database } from '../db.ts';

/** `value` as a notice language; anything else reads as absent. */
export function asLanguage(value: unknown): NoticeLanguage | undefined {
  return value === 'en' || value === 'he' ? value : undefined;
}

/** Every id asked for is in the answer. A failed read answers English, so a send goes ahead. Never call it inside a transaction: a failed read would abort that. */
export async function memberLanguages(db: Database, partyIds: readonly string[]): Promise<Map<string, NoticeLanguage>> {
  const out = new Map<string, NoticeLanguage>(partyIds.map((id) => [id, 'en']));
  if (partyIds.length === 0) return out;
  try {
    const r = await db.query<{ party_id: string; stored: string | null; consented: string | null }>(
      `select ids.id as party_id, p.language as stored,
              (select c.locale from legal.consent c where c.party_id = ids.id::uuid order by c.accepted_at desc limit 1) as consented
         from unnest($1::text[]) as ids(id) left join notify.preference p on p.party_id = ids.id::uuid`,
      [[...partyIds]],
    );
    for (const row of r.rows) out.set(row.party_id, asLanguage(row.stored) ?? asLanguage(row.consented) ?? 'en');
  } catch {
    // English stands.
  }
  return out;
}

export async function memberLanguage(db: Database, partyId: string): Promise<NoticeLanguage> {
  return (await memberLanguages(db, [partyId])).get(partyId) ?? 'en';
}

/** For a person with no account. An email address says nothing about language, so it answers English. */
export function contactLanguage(contact: string): NoticeLanguage {
  return !contact.includes('@') && contact.startsWith('+972') ? 'he' : 'en';
}
