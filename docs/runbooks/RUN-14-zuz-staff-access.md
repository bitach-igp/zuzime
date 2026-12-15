# RUN-14 Zuz staff access
Owner: security lead (admins act in the console; the person with AWS deploy access runs the break-glass) · Severity: SEV3 for onboarding, re-enrolment and offboarding; SEV2 for repeated failed sign-ins on a person who is not trying, or for fewer than two active admins · Last tested: never
Alert: a mail to `STAFF_ALERT_EMAIL` with template `zuz_staff.sign_in_failures` (audit action `zuz_staff.sign_in_failures`: five failed sign-ins in a row on one active Zuz staff account; no lockout). Also mailed: `zuz_staff.suspended`, and `zuz_staff.founding_issued` for each founding code. There is no CloudWatch alarm for these mails.
Related: REQ-AUTH-009, REQ-ADM-001, ADR-020 sections 5 to 7, [docs/setup/bootstrap.md](../setup/bootstrap.md) ("First admins"); the admin console screens A14 Team (`/team`) and My passkeys (`/account/passkeys`); the WAF rule `admin-auth-rate-limit` (`infra/terraform/modules/alb`). Zuz staff are the people who sign in to the admin console with a passkey. Institution staff (WorkOS, `staff.*` alerts) are a different thing: see RUN-10 and RUN-11.

Every staff change below is two-person except suspension: one admin proposes on `/team`, a second admin (not the proposer, not the person concerned) approves. Each approval asks for a step-up (a fresh passkey touch, valid 5 minutes). Never send an invite code by e-mail, chat or ticket: it is handed over in person (or by voice on a call you started), and it is shown once. At least two active admins must remain; a removal or role change that would break that is refused.

## First five minutes
Pick the case.

**A. New staff member**
1. Admin 1 opens `/team`, section "Invite someone": name, work e-mail, roles, "Propose invite". No e-mail is sent and no code exists yet.
2. Admin 2 opens `/team`, finds the row under "Open changes", and chooses Approve. The "Invite code" card shows the code once. Read it to the new person in person. A reload drops it; a lost code means proposing a re-enrolment (case B) or a new invite once the old one expires.
3. The person opens `https://admin.<domain>/auth/enrol` within 72 hours, types the code and creates a passkey on their device.
4. The same day they open `/account/passkeys` ("My passkeys") and add a second passkey or a security key (the page warns until there are two).

**B. Lost or replaced device**
1. The person tells an admin out of band (in person or a call you place to a known number). Do not act on an e-mail alone.
2. Admin 1 opens `/team`, row of the person, "Re-enrol passkeys". Admin 2 approves. The "Re-enrolment code" card shows the code once; hand it over in person.
3. What happens at approval: every passkey and every session and step-up of that person is revoked at once, their roles stay. The code lives 24 hours. The person enrols again at `https://admin.<domain>/auth/enrol` and then adds a second key under `/account/passkeys`.
4. If the device may be in someone else's hands, suspend first (case C, step 1) and re-enrol once the person is verified.

**C. Offboarding**
1. Suspend now. Any one admin, any hour: `/team`, row of the person, "Suspend now", a reason, tick the confirmation, "Suspend". Their sessions and step-ups end at once and every open change they proposed is expired. Suspension is exempt from the two-admin floor and is mailed to `STAFF_ALERT_EMAIL`.
2. Then the removal: admin 1 "Remove" on the row, admin 2 approves. Removal is final (roles revoked, passkeys retired, sessions revoked, status `removed`). If it would leave fewer than two active admins the page shows "At least 2 active admins must remain"; restore the floor first (case E).

**D. Alert: five failed sign-ins**
1. Read the mail: it carries the staff id and display name only. Ask the person whether they were trying, and from where.
2. Likely causes, in order: they used the wrong device or a removed key; a key they lost; someone guessing against a known staff name (the console is public). Look at the WAF in the AWS console: web ACL of the public ALB, rule `admin-auth-rate-limit` (its CloudWatch metric has the same name, with sampled requests) for blocked addresses on `/auth/` paths. A rule that blocks nothing while failures continue means the failures are slow and spread out.
3. Not trying, or cannot be reached: suspend them (case C, step 1). Trying and has a working second key: let them sign in; the counter resets on a success. Lost the key: case B.

**E. Break-glass: fewer than two active admins**
1. Check `/team`: the header text says "At least two active admins always remain (N now)". If N is below 2 (suspensions, a departure), no admin can approve anything.
2. Whoever holds AWS deploy access (a separate trust domain, not a console role) runs the existing bootstrap exactly as `docs/setup/bootstrap.md` ("Run it") says, with one `--admin-email` for each admin who should be able to enrol (the remaining and any new addresses, up to three). Read the command there; do not improvise a different one. It prints one `founding_invite` line per address with a 24-hour single-use code.
3. It refuses an address whose account is suspended (`refused: suspended or pending`); it never reinstates anyone. A suspended person is reinstated through `/team` ("Reinstate") by two active admins, so with fewer than two admins that needs this step first.
4. Hand each code over in person. They enrol at `https://admin.<domain>/auth/enrol`. When the second admin is active every other unused founding code is revoked and the bootstrap issues nothing more.
5. Every issuance is audited (`zuz_staff.founding_issued`) and mailed to `STAFF_ALERT_EMAIL` by the worker within a minute; every enrolment is audited (`zuz_staff.enrolled`). Check that the mail arrived. If the worker logs `founding_alert_undelivered` (error, with the invite id) the mail did not go: check that `STAFF_ALERT_EMAIL` is set on the worker and that the e-mail binding is healthy (RUN-01 for the notify provider, RUN-05 for a stopped worker), then tell the other admins directly that codes were issued, by phone.

## Resolution path
- New staff and re-enrolment: finished when the person is `Active` on `/team`, with at least two passkeys.
- Offboarding: finished when the person no longer appears on `/team` (removed accounts are not listed). If a removal cannot proceed because of the floor, case E first.
- Failed sign-ins: finished when the person signed in, or is suspended and the cause (lost key, guessing) is noted in the ticket. A guessing source that keeps coming back is a WAF question (out of scope here: ask the infrastructure owner to tune `admin-auth-rate-limit`).
- An approval nobody takes up expires: the "Expires" column on `/team` shows when. Propose it again.
- Do not write to the database by hand, and do not give anyone a role by any route other than the invite and role-change flows. A suspended person returns only through "Reinstate" (two admins).
- A code that may have been seen by someone else: re-enrol (case B), which kills the old code, or suspend and remove.

## Staff message
In person or on a call you place, not by e-mail: "Your admin console code is read out once and works once, for the next {72 hours | 24 hours}. Enrol at admin.<domain>/auth/enrol, then add a second key under My passkeys. If you lose a key, tell an admin; there is no self-service recovery." · Channel: in person or voice

## Verify it is over
- `/team` shows the person as `Active` (enrolled) with their roles and 2 or more passkeys, or no longer lists them (removed), or shows `Suspended` as intended; "Open changes" is empty; the header count of active admins is 2 or more.
- `GET /admin/team` (operation `listAdminTeam`, the same data the page renders) agrees: the status, roles and passkey count of the person.
- Audit rows for the change exist: `GET /admin/audit?subject=<staff id>` (operation `listAdminAudit`) lists `zuz_staff.change_proposed`, `zuz_staff.change_approved`, and the result (`zuz_staff.invited`, `zuz_staff.reenrolment_issued`, `zuz_staff.removed`, `zuz_staff.suspended`, `zuz_staff.reinstated`), then `zuz_staff.enrolled` and `zuz_staff.signed_in` after the person signs in. The console has no screen for this feed yet: an admin's staff token on that route is the way (T-1498 notes).
- Case D: no further `zuz_staff.sign_in_failures` mail for the same person in 24 hours.
- Case E: the worker log has no `founding_alert_undelivered`, and the founding mail arrived once per code.
- Post-incident note within 2 business days for case D and E.
