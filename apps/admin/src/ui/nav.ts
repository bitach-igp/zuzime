// The admin shell's areas (T-0901, T-0615, T-0931, T-1139): one list for the side navigation. Labels are plain English
// strings here, like every other admin label (the admin console has no i18n table).
export interface Area {
  code: string;
  label: string;
  href: string;
  /** The staff roles that see the entry (any one of them); absent means every signed-in staff member. A convenience only: the API's role check is the gate. */
  roles?: readonly string[];
}

export const AREAS: readonly Area[] = [
  { code: 'A01', label: 'Customer 360', href: '/customers' },
  { code: 'A02', label: 'Compliance queues', href: '/compliance' },
  { code: 'A03', label: 'Ops queues', href: '/compliance/complaints' },
  { code: 'A04', label: 'Ledger explorer', href: '/ledger' },
  { code: 'A05', label: 'Catalogue and pricing', href: '/catalogue' },
  { code: 'A06', label: 'Plans and niches', href: '/plans' },
  { code: 'A07', label: 'Providers and flags', href: '/providers' },
  { code: 'A08', label: 'CMS and legal', href: '/legal' },
  { code: 'A09', label: 'Institutions', href: '/institutions' },
  { code: 'A10', label: 'Referral codes', href: '/referrals' },
  { code: 'A11', label: 'Qualification review', href: '/qualification', roles: ['compliance'] },
  { code: 'A12', label: 'Ops queue', href: '/ops' },
  // T-1496: the API's live-admin check is the gate; the entry is hidden from everyone else as a convenience.
  { code: 'A14', label: 'Team', href: '/team', roles: ['admin'] },
];

export const areaLabel = (code: string): string | undefined => AREAS.find((a) => a.code === code)?.label;

/** The areas a staff member with these roles sees in the navigation. Hiding an entry does not close the page: the API enforces the role. */
export const visibleAreas = (roles: readonly string[]): Area[] => AREAS.filter((a) => !a.roles || a.roles.some((r) => roles.includes(r)));
