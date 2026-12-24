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
  // T-1636: A01, A02, A03 and A08 mirror the API's named role sets (apps/api/src/admin/handlers.ts); the API stays the gate.
  // CUSTOMER_ROLES
  { code: 'A01', label: 'Customer 360', href: '/customers', roles: ['support', 'ops', 'finance', 'compliance', 'admin'] },
  // ALERT_ROLES
  { code: 'A02', label: 'Compliance queues', href: '/compliance', roles: ['finance', 'compliance', 'admin'] },
  // COMPLAINT_ROLES
  { code: 'A03', label: 'Ops queues', href: '/compliance/complaints', roles: ['support', 'ops', 'finance', 'compliance', 'admin'] },
  // getAdminLedgerJournal and listAdminLedgerJournals ask requireStaff(req, 'finance') (T-1808, T-1809).
  { code: 'A04', label: 'Ledger explorer', href: '/ledger', roles: ['finance'] },
  { code: 'A05', label: 'Catalogue and pricing', href: '/catalogue' },
  // listAdminAddonOrders and getAdminAddonOrder read for these (T-1839, T-1841); the settlement forms are for finance.
  { code: 'A05.1', label: 'Add-on orders', href: '/addon-orders', roles: ['support', 'ops', 'finance'] },
  { code: 'A06', label: 'Plans and niches', href: '/plans' },
  { code: 'A07', label: 'Providers and flags', href: '/providers' },
  // listAdminLegalProposals asks requireStaff(req, 'admin') (T-1621).
  { code: 'A08', label: 'CMS and legal', href: '/legal', roles: ['admin'] },
  { code: 'A09', label: 'Institutions', href: '/institutions' },
  { code: 'A10', label: 'Referral codes', href: '/referrals' },
  { code: 'A11', label: 'Qualification review', href: '/qualification', roles: ['compliance'] },
  { code: 'A12', label: 'Ops queue', href: '/ops' },
  // T-1496: the API's live-admin check is the gate; the entry is hidden from everyone else as a convenience.
  { code: 'A14', label: 'Team', href: '/team', roles: ['admin'] },
  // listAdminFxRates reads for any staff member (T-1804).
  { code: 'A15', label: 'Club FX rates', href: '/rates' },
  // listAdminWebhookDeliveries and replayAdminWebhookDelivery ask requireStaff(req, 'admin') (T-1828, T-1829).
  { code: 'A16', label: 'Webhooks', href: '/webhooks', roles: ['admin'] },
  // listAdminAssistantClients reads for these (T-1873); the block and unblock forms are for compliance and admin (T-1875).
  { code: 'A17', label: 'Assistant clients', href: '/assistants', roles: ['support', 'ops', 'finance', 'compliance', 'admin'] },
];

export const areaLabel = (code: string): string | undefined => AREAS.find((a) => a.code === code)?.label;

/** The areas a staff member with these roles sees in the navigation. Hiding an entry does not close the page: the API enforces the role. */
export const visibleAreas = (roles: readonly string[]): Area[] => AREAS.filter((a) => !a.roles || a.roles.some((r) => roles.includes(r)));
