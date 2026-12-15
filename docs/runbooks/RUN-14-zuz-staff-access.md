# RUN-14 Zuz staff access
Owner: security lead (admins act in the console; the person with AWS deploy access runs the break-glass) · Severity: SEV3 for onboarding, re-enrolment and offboarding; SEV2 for repeated failed sign-ins on a person who is not trying, or for fewer than two active admins · Last tested: never
Alert: a mail to `STAFF_ALERT_EMAIL` with template `zuz_staff.sign_in_failures` (audit action `zuz_staff.sign_in_failures`), sent once when the failure count of one active Zuz staff account reaches exactly 5 in a row (no lockout; a success resets the count). Also mailed: `zuz_staff.suspended`, and `zuz_staff.founding_issued` for each founding code. There is no CloudWatch alarm for these mails. Mail caveats: (1) no `zuz_staff.*` template exists in `SES_TEMPLATES` or `docs/setup/notify-aws.md`, so with SES each of these sends fails; the sign-in and suspension sends are swallowed with a warn log (`zuz_staff.sign_in_failures.alert_not_sent`, `zuz_staff.suspended.alert_not_sent`) and the founding send ends as `founding_alert_undelivered`. Until ops adds the templates, treat the audit rows and the logs, not the mail, as the signal (follow-up). (2) With `STAFF_ALERT_EMAIL` unset nothing is mailed at all.
Related: REQ-AUTH-009, REQ-ADM-001, ADR-020 sections 5 to 7, [docs/setup/bootstrap.md](../setup/bootstrap.md) ("First admins"); the admin console screens A14 Team (`/team`) and My passkeys (`/account/passkeys`); the WAF rule `admin-auth-rate-limit` (`infra/terraform/modules/alb`). Zuz staff are the people who sign in to the admin console with a passkey. Institution staff (WorkOS, `staff.*` alerts) are a different thing: see RUN-10 and RUN-11.

Every staff change below is two-person except suspension: one admin proposes on `/team`, a second admin (not the proposer, not the person concerned) approves. Each approval asks for a step-up (a fresh passkey touch, valid 5 minutes). Never send an invite code by e-mail, chat or ticket: it is handed over in person (or by voice on a call you started), and it is shown once. At least two active admins must remain; a removal or role change that would break that is refused.

## First five minutes
Pick the case.

**A. New staff member**
1. Admin 1 opens `/team`, section "Invite someone": name, work e-mail, roles, "Propose invite". No e-mail is sent and no code exists yet.
2. Admin 2 opens `/team`, finds the row under "Open changes", and chooses Approve. The "Invite code" card shows the code once. Read it to the new person in person. A reload drops it. If the code is lost or expires before the person enrols, the account is still `Invited, not enrolled` and keeps the address, so a new invite is refused and "Re-enrol passkeys" is not offered (it needs an active account): propose "Remove" on that row (two admins), then invite the address again as a new person. An invite that expires before the second admin approves it frees the address by itself at the next `/team` load.
3. The person opens `https://admin.<domain>/auth/enrol` within 72 hours, types the code and creates a passkey on their device.
4. The same day they open `/account/passkeys` ("My passkeys") and add a second passkey or a security key (the page warns until there are two).

**B. Lost or replaced device**
1. The person tells an admin out of band (in person or a call you place to a known number). Do not act on an e-mail alone.
2. Admin 1 opens `/team`, row of the person, "Re-enrol passkeys". Admin 2 approves. The "Re-enrolment code" card shows the code once; hand it over in person.
3. What happens at approval: every passkey and every session and step-up of that person is revoked at once, their roles stay. The code lives 24 hours. The person enrols again at `https://admin.<domain>/auth/enrol` and then adds a second key under `/account/passkeys`.
4. Only an active account can be re-enrolled. If the person never enrolled (case A, lost code), or the account is `Suspended`, use "Remove" (two admins) and then a fresh invite (case A) instead. Do not reinstate a suspended person whose device is lost or stolen: reinstating brings back their old passkeys, so whoever holds that device could sign in. If the device may be in someone else's hands, suspend first (case C, step 1), then remove and re-invite once the person is verified.

**C. Offboarding**
1. Suspend now. Any one admin, any hour: `/team`, row of the person, "Suspend now", a reason, tick the confirmation, "Suspend". Their sessions and step-ups end at once and every open change they proposed is expired. Suspension is exempt from the two-admin floor and is mailed to `STAFF_ALERT_EMAIL`.
2. Then the removal: admin 1 "Remove" on the row, admin 2 approves. Removal is final (roles revoked, passkeys retired, sessions revoked, status `removed`). A suspended admin no longer counts as active, so the floor message does not appear for them; what blocks the removal is that no second active admin exists to approve it. Then use case E first.

**D. Alert: five failed sign-ins**
1. The mail carries the staff id and display name only; it is sent once, at the fifth failure, and continued failures send no more mail. Open `/team` and find the person (Status, Passkeys, Last sign-in). Ask them whether they were trying, and from where.
2. What counts as a failure: only a sign-in naming one of that person's live passkey credentials that then fails verification. Knowing a staff name is not enough to add to the count; whoever fails has presented a credential id of that account. A replayed or lower signature counter (a cloned key) also counts. Likely causes, in order: a wrong or stale key on their device; a damaged key; a cloned or copied credential. The API limits staff ceremonies to 10 a minute per address. Look at the WAF in the AWS console: web ACL of the public ALB, rule `admin-auth-rate-limit` (its CloudWatch metric has the same name, with sampled requests) for blocked addresses on `/auth/` paths. A rule that blocks nothing while failures continue means the failures are slow and spread out.
3. Not trying, or cannot be reached, or a cloned key is possible: suspend them (case C, step 1), then case B or C. Trying and has a working second key: let them sign in; a success resets the count. Lost the key: case B. Because mail is sent only at exactly 5, a person can keep failing with no second mail: check `/team` again (Last sign-in, Passkeys) rather than waiting for another one.

**E. Break-glass: fewer than two active admins**
1. Check `/team`: the header text says "At least two active admins always remain (N now)". If N is below 2 (suspensions, a departure), no admin can approve anything.
2. Whoever holds AWS deploy access (a separate trust domain, not a console role) runs the existing bootstrap exactly as `docs/setup/bootstrap.md` ("Run it") says, with one `--admin-email` for each admin who should be able to enrol (the remaining and any new addresses, up to three). Read the command there; do not improvise a different one. It prints one `founding_invite` line per address with a 24-hour single-use code.
3. It refuses an address whose account is suspended (`refused: suspended or pending`); it never reinstates anyone. A suspended person is reinstated through `/team` ("Reinstate") by two active admins, so with fewer than two admins that needs this step first.
4. Hand each code over in person. They enrol at `https://admin.<domain>/auth/enrol`. When the second admin is active every other unused founding code is revoked and the bootstrap issues nothing more.
5. Every issuance is audited (`zuz_staff.founding_issued`) and mailed to `STAFF_ALERT_EMAIL` by the worker within a minute; every enrolment is audited (`zuz_staff.enrolled`). Check that the mail arrived. Two worker log lines mean it did not: `founding_alert_skipped` (warn, reason `no_staff_alert_email`: `STAFF_ALERT_EMAIL` is not set on the worker; the invite is marked announced and no mail will ever come) and `founding_alert_undelivered` (error, with the invite id: the send failed for an invite at least 10 minutes old; see the SES template caveat above, the e-mail binding (RUN-01) and a stopped worker (RUN-05)). In either case tell the other admins directly, by phone, that founding codes were issued.

## Resolution path
- New staff and re-enrolment: finished when the person is `Active` on `/team`, with at least two passkeys.
- Offboarding: finished when the person no longer appears on `/team` (removed accounts are not listed). If a removal cannot proceed because there is no second active admin to approve it, case E first.
- Failed sign-ins: finished when the person signed in, or is suspended and the cause (lost key, cloned key) is noted in the ticket. A source that keeps coming back is a WAF question (out of scope here: ask the infrastructure owner to tune `admin-auth-rate-limit`).
- An approval nobody takes up expires: the "Expires" column on `/team` shows when. Propose it again.
- Do not write to the database by hand, and do not give anyone a role by any route other than the invite and role-change flows. A suspended person returns only through "Reinstate" (two admins).
- A code that may have been seen by someone else: for an active account, re-enrol (case B), which kills the old code, or suspend and remove; for a person who never enrolled, only Remove (two admins) and a fresh invite.

## Staff message
In person or on a call you place, not by e-mail: "Your admin console code is read out once and works once, for the next {72 hours | 24 hours}. Enrol at admin.<domain>/auth/enrol, then add a second key under My passkeys. If you lose a key, tell an admin; there is no self-service recovery." · Channel: in person or voice

## Verify it is over
- `/team` shows the person as `Active` (enrolled) with their roles and 2 or more passkeys, or no longer lists them (removed), or shows `Suspended` as intended; "Open changes" is empty; the header count of active admins is 2 or more.
- `GET /admin/team` (operation `listAdminTeam`, the same data the page renders) agrees: the status, roles and passkey count of the person.
- The audit rows for each change are written (`zuz_staff.change_proposed`, `zuz_staff.change_approved`, then `zuz_staff.invited`, `zuz_staff.reenrolment_issued`, `zuz_staff.removed`, `zuz_staff.suspended`, `zuz_staff.reinstated`, `zuz_staff.enrolled`, `zuz_staff.signed_in`, `zuz_staff.sign_in_failures`), but the admin console has no screen that lists them for staff (Customer 360 shows a member's audit only). Follow-up: an audit view for staff subjects. Until then the `/team` state above is the check.
- Case D: `/team` shows the person's Last sign-in after the incident, or the person suspended. Do not use "no further mail" as the proof: the mail is sent only at the fifth failure.
- Case E: the worker log has no `founding_alert_undelivered`, and the founding mail arrived once per code (until the `zuz_staff.*` SES templates exist it cannot: with no `STAFF_ALERT_EMAIL` the log shows `founding_alert_skipped`, with SES `founding_alert_undelivered`; tell the other admins directly).
- Post-incident note within 2 business days for case D and E.
