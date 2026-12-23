# RUN-11 Staff SSO link
Owner: on-call engineer, with the security lead · Severity: SEV3 when the institution confirms the link, SEV2 when it does not · Last tested: never
Alert: `Staff SSO link written` (`staff.sso_link_written`, 1 or more in 5 minutes) and `Staff SSO invite accepted` (`staff.sso_invite_accepted`, 1 or more in 5 minutes)
Related: REQ-AUTH-008, T-1126 (the decision), T-1141; flag `auth.orgSso`; audit actions `institution.staff.idp_link`, `institution.staff.idp_unlink`, `institution.staff.sessions_ended`

RUN-10 is reserved for the staff removal path (T-1117). This alert is a page by design during the pilot: the link flow has two accepted residual risks (an insider who fixates a victim's browser into the attacker's IdP session, and an invite that proves nothing about the invitee's IdP identity), and every link is how either would show up.

## First five minutes
1. Read the log line beside the metric: `staff.sso_link_written` or `staff.sso_invite_accepted`, with the institution id and nothing else. Find the audit row `institution.staff.idp_link` at that time for the institution: it names the party and the link id, never the IdP subject.
2. Ask the institution's admin (not the linked person, and by a channel already on file) whether someone was expected to link their account or accept an invite at that time.
3. Expected: note it in `#incidents`, close the page, done. Not expected or no answer within 30 minutes: a Zuz admin ends the link and every session of the party in one call, `unlinkAdminInstitutionStaffSso` (`POST /admin/institutions/{id}/staff/{partyId}/sso-unlink` with a reason and a staff step-up; it writes `institution.staff.idp_unlink`). It works with `auth.orgSso` on or off; if it fails, send it again: the answer `unlinked: false` with a session count means the link was already ended and the sessions are ended now (audited as `institution.staff.sessions_ended`). The call leaves the person's staff row and role in place: after an unexpected invite, also remove them with `removeAdminInstitutionStaff`. Then continue below.
4. An accepted invite carries the invite's role. If the role is `admin`, check that the second-admin grant did not happen; admin roles still need it.

## Resolution path
- Work out how the link was reached: an IdP session fixated into the person's browser (compare the sign-in device and time with the member's own), or a leaked invite (who held the invite email).
- Revoke the invite if one is still pending; reissue to the right person. No step edits `org.staff_idp_link` or any ledger row by hand.
- If the IdP ignored `prompt=login` and `max_age=0` (the connection type does not honour them), record it: the forced re-authentication is not holding for that institution and follow-up B (a confirmation screen with step-up) of T-1126 becomes urgent.
- Rotate anything that leaked. Review the audit for the same IdP identity linked at another institution.

## Member message
"We linked your Zuz staff account to your institution's single sign-on at {time}. If that was not you, tell us now and we will remove it." · Channel: email, only when the link was not expected

## Verify it is over
- The unexpected identity has no live link and the party has no live session.
- No new `staff.sso_link_written` or `staff.sso_invite_accepted` for the institution that is not accounted for.
- Post-incident note within 2 business days.
