// The time zone of a member (T-2010, REQ-NOT-001): the one they chose, else the one of the country of their present phone. Whatever reads a member's
// preferences to judge a notice, or to show them, reads them here, so quiet hours are the same everywhere.
import { DEFAULT_PREFERENCES, type Preferences, type PreferenceStore } from '@zuz/ports';
import type { IdentityRepository, UserAccount } from '../auth/repository.ts';
import type { PostgresPreferenceStore, StoredPreferences } from './preferences.ts';

const ZONE_OF_COUNTRY: Readonly<Record<string, string>> = {
  '+972': 'Asia/Jerusalem',
  '+1': 'America/New_York',
};

export function zoneOfPhone(phone: string | undefined): string {
  return Object.entries(ZONE_OF_COUNTRY).find(([code]) => phone?.startsWith(code))?.[1] ?? DEFAULT_PREFERENCES.timeZone;
}

export type AccountRead = () => Promise<UserAccount | undefined>;

export class MemberPreferences implements PreferenceStore {
  private readonly store: PostgresPreferenceStore;
  private readonly identity: Pick<IdentityRepository, 'findUser'>;
  constructor(store: PostgresPreferenceStore, identity: Pick<IdentityRepository, 'findUser'>) {
    this.store = store;
    this.identity = identity;
  }

  /** `account` is for a caller that reads the account itself, so it is read once. */
  async get(partyId: string, account?: AccountRead): Promise<Preferences> {
    return this.inForce(partyId, await this.store.get(partyId), account);
  }

  /** The account is read only when no zone was chosen, and a read that fails throws. */
  async inForce(partyId: string, stored: StoredPreferences | undefined, account: AccountRead = () => this.identity.findUser(partyId)): Promise<Preferences> {
    const { timeZoneChosen, ...prefs } = stored ?? { ...DEFAULT_PREFERENCES, timeZoneChosen: false };
    return timeZoneChosen ? prefs : { ...prefs, timeZone: zoneOfPhone((await account())?.phone) };
  }
}
