# RUN-13 Security alert undelivered
Owner: on-call engineer, with the security lead when a sign-in is not the member's · Severity: SEV3 (a ticket); SEV2 when a member does not recognise the sign-in · Last tested: never
Alert: `Security alert undelivered (ticket)` (`auth.alert_undelivered`, 1 or more in 5 minutes; alarm `<env>-auth-alert-undelivered`, tickets topic)
Related: REQ-AUTH-008, T-1127; worker job `auth-event-deliver`; tables `ops.auth_event`, `ops.auth_event_attempt`, `ops.auth_event_delivery`; port `notify` (push); RUN-05 for a dead worker

A member signed in on a new device (passkey, Apple/Google or staff SSO) or added a passkey, a passkey was removed (`passkey_removed`, which goes to every device), or an Apple or Google sign-in was added to or removed from the account (`sign_in_method_added`, `sign_in_method_removed`; these go to every device), and the alert was never sent. The sign-in or change itself already happened. The question this runbook answers is whether it was the member's.

**Do NOT degrade the notify binding for this alarm, and do not pause any money sweep.** This is not a provider outage (RUN-01 is for that, and its steps would stop every other member's messages). A degraded notify port would also stop the security alerts still waiting to be retried.

## First five minutes
1. List the stopped events on the read replica, read-only. The query returns party ids, event types and times only. Copy party ids into the ticket, nothing else: no phone, no email, no device id, no push token.
   ```sql
   select e.party_id, e.type, e.occurred_at, a.error_class, a.attempt, a.at as stopped_at
   from ops.auth_event e
   join lateral (select t.* from ops.auth_event_attempt t where t.event_id = e.id order by t.attempt desc limit 1) a on true
   where a.next_at is null
     and not exists (select 1 from ops.auth_event_delivery d where d.event_id = e.id)
     and a.at > now() - interval '1 day'
   order by a.at;
   ```
2. Read `error_class`:
   - `gave_up`: the worker ran, and the push provider failed 8 times over about 2 hours (backoff from 1 minute up to 1 hour). Check the provider's status page and the `provider.error{port=notify}` series. Many `gave_up` rows at once point to the provider; a single one points to that member's devices.
   - `expired`: the event left the 7-day window before it was delivered, so the worker was not running it. Check the `<env>-job-stale-auth-event-deliver` alarm and the worker service (RUN-05, worker health). Fix the worker first; the events are already stopped and will not be sent late.
3. Open one ticket per incident (not per event) with the count by `error_class` and the party ids.

## Resolution path
For each party in the list, treat the sign-in as possibly an account takeover until it is shown to be the member's:
- Compare it with the member's sessions on the replica: `select session_id, device_id, created_at, revoked_at from identity.session where party_id = $1 order by created_at desc`. Look for a session created at the event's `occurred_at` on a device the member had not used before. A `passkey_added`, `passkey_removed` or `sign_in_method_*` event has no session of its own: look at the session that made the change (the same time).
- Decide whether to reach the member another way. If the new device is the member's usual pattern (a phone replaced, the same time zone, a sign-in they started from support), note it and close. If it is not, or you cannot tell, contact the member over a channel already on file (email or SMS) with the message below. Do not use the push channel that failed.
- If the member does not recognise it, hand it to the security lead: revoke every session of the party and restrict the account. There is no console action for this yet. The code paths are `TokenService.revokeAll(partyId, reason)` (what OTP recovery uses) and `IdentityRepository.setRestriction`, run as a reviewed one-off by two people, never as a hand-written SQL update. Then follow RUN-07 (data incident) for the account takeover.
- Do not insert, update or delete rows in `ops.auth_event*` by hand: the tables are insert-only for the app, and a stopped event stays stopped. There is no re-send tool. Contacting the member by another channel is the re-send.
- For `gave_up` caused by the provider, record the outage window; for `expired`, record why the worker did not run.

## Member message
"A new device signed in to your Zuz account on {date} at {time}. If this was you, there is nothing to do. If it was not, reply to this message or call us now and we will lock your account." · Channel: email or SMS, only when the sign-in is not clearly the member's

## Verify it is over
- No new `auth.alert_undelivered` for 24 hours, and the `auth-event-deliver` job is not stale.
- Every party in the ticket is marked either "member confirmed" or "sessions revoked, RUN-07 opened".
- Post-incident note within 2 business days when a takeover was found or the provider failed for more than an hour.
