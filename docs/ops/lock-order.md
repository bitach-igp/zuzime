# The order in which locks are taken

Every path takes its locks left to right, as its row lists them. A change of a path's locks changes its row in the same pull request.
Some files also state an order of their own beside the code; this table is not a list of every lock in the service.

"User row" is the member's `identity.user_account` row. A name that ends in a colon, or with `{id}`, is an advisory lock. File paths are from
`apps/api/src/`.

A decision on an approval request takes that request's row. When the decision could complete the request, it then takes the approvers' role
rows `for share` (`approvals/standing.ts`, T-2124); for a Zuz staff change the staff floor lock comes before them.

## Members, sessions and devices

| Path | File | Locks, in order |
|---|---|---|
| Account recovery | `auth/recovery.ts` | Its `identity.otp_session` row; the user row `for update`; that member's passkey rows, then session rows; the Apple and Google link rows of `ops.external_ref` with their `identity.federated_token` rows; their `identity.social_flow` rows; the new `identity.social_revocation` row of each revoke (a key of its own token only, T-2169); the member's `agent.grant` rows (T-1991) and those grants' pending rows of `agent.pending_intent` in id order (T-2172); the member's card-purchase rows of `agent.pending_intent` in id order (T-2126: the user row first, then the intents in id order); the new passkey row; the member's device rows (T-2008). An approval of an intent takes one intent row alone and no user row; a card authorisation takes no user row, and its posting takes the intent row last (T-2264). So they take turns with it. |
| A first sign-in | `auth/first-sign-in.ts`, `auth/recovery.ts` (`completeFirst`) | (T-2302) Two transactions. The look at the date, which every recovery does first: the user row `for update`; for a date that does not match, its new `ops.workflow_marker` row. The completion: its `identity.otp_session` row; the user row `for update`; the new passkey row; the device row; the audit chain last. |
| A member's sign-out | `auth/tokens.ts` | (T-1742) The user row `for update`; the device's session rows; its device row. |
| A session issue, a session refresh, adding a device | `auth/tokens.ts`, `auth/passkeys.ts` | The user row `for share` first; then the session, passkey and device rows. None of them takes the user row again in a stronger mode. |
| A step-up | `auth/step-up.ts` | (T-2009) The user row `for share`; the one passkey row; the session's own step-up row; last the expired step-up rows of any session (`skip locked`, so it waits for none). |
| A push token set or cleared by its device | `auth/push-token.ts` | (T-2009) The user row `for share`; then every `identity.device` row of that device id, in party order (T-2151): the member's own row is written first, then the token is cleared from the others. |
| Linking Apple or Google, and removing the link | `auth/social-link-handlers.ts` | (T-1918) Linking: the user row `for share`; the `identity.session` row `for share`; the link and token rows and the new `ops.auth_event` row. Removal is the same with the user row `for update`. The session refresh takes the user row and then the session row too, and what ends a session alone takes the user row `for update` first, then the session row and, when it was the device's last live one, the device row, so no two cross. The one-time code is taken in a statement of its own before, and the provider is asked before or after, never inside. |
| A link start, clearing stale flows | `auth/social-link-handlers.ts` | The flow rows (`skip locked`); the `identity.social_revocation` rows of their revokes; nothing else. |
| Removing a passkey | `auth/member-passkeys.ts` | (T-1744) The user row `for update`; the member's passkey rows; the session rows; the step-up rows of the member's other sessions; the one device row; the new `ops.auth_event` row (T-2008); the audit chain last. |
| Signing one device out | `auth/member-devices.ts` | (T-1745) The user row `for update`; the session rows of the device; its device row; the audit chain last. |
| A risk tier change | `p2p/risk-tier-change.ts` | The user row `for update`; the proposal's `ops.approval_request` row; then, for an approval, the `member-send-limit:` advisory lock of both send rails; the audit chain last. It takes no balance row, and nothing that holds one of the later three takes the user row, so it takes turns with the closure, a recovery and a send. |

## Assistants

| Path | File | Locks, in order |
|---|---|---|
| The assistants' token endpoint | `oauth/token.ts` | The `agent.authorization_request` or `agent.refresh_token` row; the `agent.grant` row; on a replay, also that grant's pending rows of `agent.pending_intent` in id order. It takes no user row, and a recovery takes no request or token row, so the two cannot cross. |
| An assistant's approval | `oauth/consent.ts` | The user row `for share` (the session and the recovery hold are read behind it); the `agent.client` row `for share`; the `agent.grant` row (T-2251: one statement inserts it or replaces the scopes of the active one, and may wait for another approval of the same member and client, or for an end of that grant); the `agent.authorization_request` row; the audit chain last. It does not take the user row again in a stronger mode. |
| An assistant's call | `mcp/auth.ts` | The user row `for share`; then the `agent.grant` row. It takes no lock on the client row, which a block holds while it waits for the grant. |
| A proposal by an assistant | `intents/service.ts` (`propose`) | (T-2252) The `agent.grant` row `for share`; then the new `agent.pending_intent` row. It takes no user row. An end of the grant holds the grant's row while it declines, so it commits before the proposal reads the grant, which is then refused, or after the proposal and declines it with the others. |
| An approval that is refused, or finds the grant ended | `intents/service.ts` (`declineEnded`) | (T-2252) The one `agent.pending_intent` row `for update`; then the grant is read with no lock, so an end of the grant that holds the row has committed by then. It takes no user row. |
| A member's end of a grant, or staff's end of one member's grant | `oauth/grants.ts` | The `agent.grant` row; its pending rows of `agent.pending_intent` in id order; the audit chain last. |
| A block of an assistant client | `admin/assistants.ts` | The request's Idempotency-Key claim; the `agent.client` row `for update`; that client's active `agent.grant` rows; their pending rows of `agent.pending_intent` in id order; the audit chain last. An approval takes the client row before the grant, so the two cannot pass each other. An unblock takes the key's claim, the client row and the audit chain. |

## Staff of institutions

| Path | File | Locks, in order |
|---|---|---|
| A change that removes or demotes an admin, by the institution's team or by Zuz staff | `institutions/team.ts`, `admin/institutions.ts` | (T-2120, T-2155) The institution's admin lock; the person's `institution-staff:` advisory lock; the grant rows; the staff row; the audit chain last. It takes no user row. An assignment from the admin console takes the `institution-staff:` lock of its Idempotency-Key before both. An approval also locks the `org.staff` rows of its approvers and of the person, after the grant's row (`approvals/standing.ts`, T-2124). |
| A staff grant, its approval, an accepted invite and a self-serve application | `admin/institutions.ts`, `institutions/team.ts`, `institutions/application.ts` | (T-2121) The `institution-staff:` lock; then a plain read of the account's status. A link completion accepts behind the user row it shares, and takes no such lock. |
| An unlink of a staff member | `admin/institutions.ts` (`unlinkStaffSso`) | (T-1816, T-2110) Two transactions. First: the party's link key (an advisory lock); its `org.staff_idp_link` row; the audit chain. Second: the party's link key again; the user row `for update`; a link row written since; the member's session rows and device rows; the audit chain last. A sign-in through the link only reads that row, behind the user row it shares. |
| A staff link completion | `institutions/staff-sso.ts` | (T-1131, T-2110) The subject's and the party's link keys in key order; the user row `for share`; the `identity.session` row `for share`; then the invite's acceptance, the staff and link rows and the audit chain. It refuses a live link of the account or of the subject first, so it waits on no other link's row while it holds the chain. |
| A directory removal | `institutions/staff-deprovision.ts` | (T-2110, T-2250) The subject's link key in a transaction of its own, holding nothing else. Then the institution's admin lock; its `org.staff_idp_link` row; the `institution-staff:` advisory lock; the staff and open grant rows; the audit chain. Then, after that commit, the user row `for update` and the member's session rows and device rows. |
| A join request: a creation | `institutions/join/staff.ts` | (T-2075) The `join-requests:` advisory lock of the institution; the new `org.join_request` row and its new `org.member` row; the staff member's hourly row of `identity.auth_rate_bucket`; the audit chain last. |
| A join request: a renewed link | `institutions/join/staff.ts` | (T-2075) The `org.join_request` row `for update`; the staff member's hourly row of `identity.auth_rate_bucket`; the audit chain last. |
| A join request: a refusal | `institutions/join/staff.ts` | (T-2075) The `org.join_request` row `for update`; its `org.member` row; the audit chain last. |
| A join request: an invite for a person who has an account | `institutions/join/staff.ts`, `linkInvite` in `institutions/invites.ts` | (T-2301) The `org.join_request` row `for update`, which makes two calls for one place take turns; the staff member's `org.staff` row `for share`; the place's live `org.invite` rows, then its `org.member` row `for update`, in the order an accept of the link takes them; the new `org.invite` row; the staff member's hourly row of `identity.auth_rate_bucket`; the audit chain last. It locks no account. |
| A join request: an approval | `institutions/join/approve.ts` | (T-2078) The `org.join_request` row `for update`; the approver's `org.staff` row `for share`; the `org.member` row `for update`; the new `identity.user_account` row, whose insert may wait at the phone's unique index for a sign-up or for another approval of the same phone; the `recipient-profile:` advisory lock of the new account and its new profile rows; its new `identity.member_funding_details` row; then the member and the request rows again, both already held; the audit chain last. It locks no user row that was there before. |

## Per-diem accounts and cases

| Path | File | Locks, in order |
|---|---|---|
| `MemberAccountService.open` | `wallet/member-accounts.ts` | The `org.member` row `for update`; then the user row `for share`. |
| The per-diem leg claim | `wallet/per-diem-leg.ts` | The advisory lock on the leg key; then the user rows `for share`. |
| Finance's end of a stuck per-diem load | `wallet/per-diem-topup-end.ts` | (T-2381) The approval: the leg claim's advisory lock of the last attempt's key; the load's `ops.transfer` row; the attempt's row; the load's stuck `ops.case` row; the approval request's row (and its approvers' staff rows); a new attempt row for one that was only marked; the case of a returned payment; the audit chain last. A proposal takes an advisory lock on its Idempotency-Key, then the load's row; a rejection the load's row. None takes a user or balance row, and no bank call is made. |
| `decide` (ops queue) | `admin/cases.ts` | The `ops.case` row; then what the decision writes with it (for an unconfirmed per-diem open, the `org.member` row `for update nowait`, so a held row refuses the decision); the audit chain last. |

## Closure

| Path | File | Locks, in order |
|---|---|---|
| The closure | `wallet/closure.ts` | The institution's admin lock (a member with an admin seat only); the member's `institution-staff:` advisory lock (T-2120); the user row `for update`; the member's admin row of `org.staff` `for share`; the member's `ops.account_balance` rows `for share` in account-id order; and nothing after them (T-1345) but one write: the member's `account_closed` marker (T-1346), a key only this path writes, serialised by the user lock (T-1335's exception rule). The audit chain lock is never taken inside this transaction. It waits for nothing else, makes no port call and writes no case while holding them. |
| The closure after its commit | `wallet/closure-audit.ts` | (T-2121) Two transactions of their own. The sessions: the user row `for update`, then the member's session rows and device rows. Then the staff membership: the party's link key; its live `org.staff_idp_link` row; the `institution-staff:` advisory lock; the open grant rows; the staff row; the audit chain last (the order of a directory removal, without the admin lock). No user row is held there. The later end of the assistants' grants (T-1865) is a transaction of its own too: the `agent.grant` rows, then their pending rows of `agent.pending_intent` in id order. |
| A refund of the closure | `wallet/closure.ts`, `wallet/refund-follow.ts` | (T-2011, T-2013) Each step is a transaction of its own. Its create takes the row of the load it is of and inserts the refund. Its set-aside takes the `wallet:{id}` advisory lock, the refund's `ops.transfer` row, then the balance rows. Its settle and its return take the refund's row, then the balance rows. Its submit takes the refund's row, then the load's. Its cancel and its end take the refund's row alone. Before the provider is asked, the record of the call (T-2230) takes the refund's row, then writes its `ops.workflow_marker` row; the record of a final refusal writes a marker row alone, under no lock. Its mark to be paid by hand (T-2132) takes the refund's row, then writes its marker and `ops.case` rows; the note on that case that the provider has the refund takes the refund's row, then the case's. None takes the user row, and none is open while the vendor is asked. The worker's turn (`follow`, T-2014) takes these same steps, then the closing; the case of a refund that stays under way takes the refund's row, then writes its `ops.case` row. |
| Finance's end of a refund paid by hand | `admin/closure-refunds.ts` | (T-2133) One transaction: the refund's row; the approval request's row (and its approvers' staff rows); the case's row; the balance rows; the audit chain. It takes no user row. |

## Ledger

| Path | File | Locks, in order |
|---|---|---|
| A ledger posting (`post`, `postNoOverdraft`, `reverse`) | `ledger/post.ts` | The advisory `wallet:{id}` locks of debited wallets (`postNoOverdraft`, and a `reverse` that requires the wallets to hold the amount); then a guard's lock if any (an `ops.transfer` row, or a card hold's advisory lock); then the `ops.account_balance` rows in account-id order. The ledger core NEVER takes the user row (a source guard in `wallet/closure-balance-race.test.ts` fails on it). A caller's guard may take it, but only `for share` and before the balance rows: the load credit journals (T-1351), a payout's reversal (T-1925) and an add-on order's refund (T-1832) do. |
| A card hold (`auth_hold`) | `cards/jit.ts` | (T-2264) The posting's locks above; then, after the balance rows, the card allowance's `billing.entitlement_usage` row (the order of its release, late claim and correction); then the agent approval's `agent.pending_intent` row, when the authorisation spends one. No other holder of that row takes a wallet, balance or allowance lock after it. A release of the claim locks the row, then reads whether the hold exists. |
| A load credit journal (`load`, `load_hold`, `load_release`) | `wallet/loads.ts`, `wallet/load-closed.ts` | The member's user row `for share` (its guard, T-1351); the load's `ops.transfer` row (T-1460, T-1996); the `ops.account_balance` rows in account-id order. The reversals of `fail` lock the load's row too, and no user row. |
| A payout's reversal | `payouts/service.ts` (`end`) | (T-1925) Its guard takes the payer's user row `for share`, then the payout's `ops.transfer` row, then the balance rows, so it reads `closed` and posts nothing, or the closure waits for it. Nothing that holds a payout's row waits for the user row. |
| A ledger correction | `approvals/ledger-correction.ts` | (T-1998) On the second approval, its `ops.approval_request` row (T-2150) and the approvers' staff rows; the `wallet:{id}` locks of the wallets it takes from; the `ops.transfer` row of the transfer its first journal belongs to; the `card-hold:` advisory lock when that journal is a card hold's; the balance rows; the audit chain last. It takes no user row, and nothing that holds a card hold's lock waits for a transfer row. Of a load it reads the refund too (T-2013), with no lock on it: whoever holds a load's row never waits for the row of a refund, so the submit of a refund, here and in `wallet/load-closed.ts`, may wait for the load's. |

## Why the closure and the load credits take turns

A load credit journal takes the member's user row `for share` (its guard), then the balance rows in account-id order. The closure takes the
user row `for update`, then the balance rows `for share` in account-id order. Both take the user row first, so they cannot cross. The debit
side (`partner_settlement`) is a system account no closure locks.

So of the rows the user row is taken first by the closure and by nobody after a balance row, and both sides take balance rows in account-id
order, so two of them cannot cross. A load credit journal may wait for its load's `ops.transfer` row while holding the user row `for share`;
there is still no cycle, because nothing that holds a load row waits on the user row, and a reversal takes the balance rows in the closure's
order. The three journals take the user row before the load row, never after it. The guard transactions that lock a load row (`failGuard`,
`returnGuard`, `liveGuard`, `refundGuard`) take no user row: `liveGuard` and `returnGuard` write only system-account balance rows (suspense,
`partner_settlement`), which no closure locks, and `failGuard` and `refundGuard` write none. Otherwise no path waits for a lock while holding
a balance row it is not about to release,
except a card hold, which takes its allowance and intent rows after its balance rows (T-2264): no holder of those waits for a balance row.

Those are row locks. The two advisory locks of the closure come before every row and use the `institution-staff:` prefix, so the advisory
lock table of T-1204 P8 (`identity/phase1-races.pg.test.ts`) does not change.
