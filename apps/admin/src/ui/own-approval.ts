// T-2322 (REQ-ADM-002): whether this console offers a person Approve on their own proposal, where the API allows it (`approvals/own-approval.ts`
// there). The API is the gate: this only chooses what the page shows. Zuz staff changes never ask it.

/**
 * `ADMIN_ENVIRONMENT` preview and staging, whose API states the same. A local console's API runs as `development`, which takes two people, so
 * local offers it only on the seeded data. Every other value, and none, takes two people.
 */
export const ownApprovalAllowed = (environment: string | undefined, data: string | undefined): boolean => environment === 'preview' || environment === 'staging' || (environment === 'local' && data === 'memory');

/** For this process. Boot has already refused a missing or unknown environment; read here, one that is not stated allows nothing. */
export const ownApprovalHere = (): boolean => ownApprovalAllowed(process.env.ADMIN_ENVIRONMENT, process.env.ADMIN_DATA);

export const OWN_APPROVAL_WORDS = 'You proposed this. In this environment you can also approve it yourself; in production a different person has to.';
