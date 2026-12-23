// Postgres-backed PreferenceStore for the NotifyService (T-0801). Members edit these from
// Settings; security and emergency cannot be opted out of (DB check).
import { DomainError } from '@zuz/domain';
import { DEFAULT_PREFERENCES, type Category, type Channel, type PreferenceStore, type Preferences } from '@zuz/ports';
import type { Database } from '../db.ts';
import { asLanguage } from './language.ts';

interface Row {
  channels: Partial<Record<Category, Channel[]>>;
  opt_out: string[];
  time_zone: string;
  time_zone_chosen: boolean;
  quiet_start: string;
  quiet_end: string;
  language: string | null;
}

/** What the row says. When no zone was chosen, `timeZone` is not the one in force: `MemberPreferences` (zone.ts) answers that. */
export type StoredPreferences = Preferences & { timeZoneChosen: boolean };

/** Equal quiet times mean no quiet hours. A zone that is not the default was chosen, also in a row from before the column (T-2010). */
function fromRow(p: Row): StoredPreferences {
  const language = asLanguage(p.language);
  return { channels: p.channels, optOut: p.opt_out as Preferences['optOut'], timeZone: p.time_zone, timeZoneChosen: p.time_zone_chosen || p.time_zone !== DEFAULT_PREFERENCES.timeZone, ...(p.quiet_start === p.quiet_end ? {} : { quietHours: { start: p.quiet_start, end: p.quiet_end } }), ...(language ? { language } : {}) };
}

export class PostgresPreferenceStore implements PreferenceStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async get(partyId: string): Promise<StoredPreferences | undefined> {
    const r = await this.db.query<Row>('select * from notify.preference where party_id = $1', [partyId]);
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }

  /** A zone name must be listed, spelled exactly so, by the database and be usable by the runtime. */
  private async checkTimeZone(timeZone: string): Promise<void> {
    const unknown = new DomainError('VALIDATION_FAILED', 'Unknown time zone');
    try {
      Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
      throw unknown;
    }
    const r = await this.db.query('select 1 from pg_timezone_names where name = $1', [timeZone]);
    if (r.rows.length === 0) throw unknown;
  }

  /** Writes only the fields given, so saves made at once keep each other's. A first save takes the defaults for the rest. */
  async set(partyId: string, prefs: Partial<Preferences>, now: Date): Promise<StoredPreferences> {
    if (((prefs.optOut ?? []) as string[]).some((c) => c === 'security' || c === 'emergency')) throw new DomainError('VALIDATION_FAILED', 'Security and emergency messages cannot be turned off');
    if (prefs.timeZone !== undefined) await this.checkTimeZone(prefs.timeZone);
    const first: Preferences = { ...DEFAULT_PREFERENCES, ...prefs };
    const r = await this.db.query<Row>(
      `insert into notify.preference (party_id, channels, opt_out, time_zone, quiet_start, quiet_end, updated_at, language, time_zone_chosen) values ($1, $2, $3, $4, $5, $6, $7, $8, $11)
       on conflict (party_id) do update set
         channels = case when $9::boolean then excluded.channels else preference.channels end,
         opt_out = case when $10::boolean then excluded.opt_out else preference.opt_out end,
         time_zone = case when $11::boolean then excluded.time_zone else preference.time_zone end,
         time_zone_chosen = preference.time_zone_chosen or excluded.time_zone_chosen,
         quiet_start = case when $12::boolean then excluded.quiet_start else preference.quiet_start end,
         quiet_end = case when $12::boolean then excluded.quiet_end else preference.quiet_end end,
         language = case when $13::boolean then excluded.language else preference.language end,
         updated_at = excluded.updated_at
       returning *`,
      [
        partyId, JSON.stringify(first.channels), [...first.optOut], first.timeZone, first.quietHours?.start ?? '23:00', first.quietHours?.end ?? '07:00', now, first.language ?? null,
        prefs.channels !== undefined, prefs.optOut !== undefined, prefs.timeZone !== undefined, prefs.quietHours !== undefined, prefs.language !== undefined,
      ],
    );
    return fromRow(r.rows[0]!);
  }
}
