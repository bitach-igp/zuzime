# RUN-18 Stuck phone number
Owner: ops staff for the release, with engineering for the SQL and the person who handles Crowded support · Severity: SEV3; SEV2 when several members cannot open a per-diem · Last tested: never
Alert: none pages it. It starts with a report that a student's per-diem will not open.
Related: REQ-INS-022, REQ-PAY-001, T-2050, T-2051, T-2052, T-2068, T-2069, T-2070; flag `wallet.perDiem`; port `MemberAccountPort`

A number is stuck when staff released it from one enrolment (the previous holder), the next enrolment with it (the new holder) still cannot open, and releasing it from the new holder is refused because Crowded holds a contact with the number. Crowded frees it; Zuz does not.

Do not write the phone number in a ticket, a `reason`, a note, a chat or `#incidents`. Name people by enrolment id.

## How to recognise it
Reading only; nothing here changes anything.
1. The record of the previous holder, `GET /admin/audit?subject={enrolment id}` (admin or compliance role, newest first, the id in lower case), may already show a release: a `mobile.release_requested` and, after it in time, `mobile.released` (or `mobile.release_nothing_held`).
2. The new holder's open, `POST /institutions/{id}/members/{memberId}/per-diem` (the institution's finance staff or admin), has answered 409 `IDEMPOTENCY_CONFLICT`, "A per-diem account could not be opened for these details".

The number is stuck when, after the release from the previous holder, a release for the new holder is also refused (step 3 of the resolution path). Send no release until every check in "Stop before any release" has passed.

## First five minutes
1. Take from the report the new holder's enrolment id, the institution and the previous holder's enrolment id (the person who had the number before). Nothing here moves money.
2. Read both records (above).
3. Ask the institution not to press open again for either enrolment, from a case or elsewhere, until the checks below have passed.
4. If more than one number is affected, tell `#incidents`: RUN-18, the count, who is driving.

## Stop before any release
Make all four checks, in order, before any release. If one says stop: stop, send no release, change nothing and give it to the engineering lead.

1. **The institution confirms who uses the number.** It confirms that the previous holder no longer uses it and that the new holder does. Stop if both claim it, or if the institution cannot confirm both.
2. **The database records nothing for either enrolment.** Run the query below. Stop on any row, from either statement.

```sql
begin transaction read only;
select entity_id, entity_type from ops.external_ref
where provider = 'crowded' and entity_type in ('perdiem_owner', 'perdiem_account')
  and entity_id in ('<previous holder enrolment id>', '<new holder enrolment id>');
select subject_id, value from ops.workflow_marker
where kind = 'perdiem_open_bank_answered'
  and subject_id in ('<previous holder enrolment id>', '<new holder enrolment id>');
rollback;
```

3. **Read the open cases.** No row does not prove that there is no account: a frozen or closed answer, an open that was never confirmed and an answer whose refs were not stored keep no ref, and an open that was never confirmed keeps no marker either. Look in `/ops?kind=per_diem_open_unconfirmed&status=open` for a case of either enrolment. A case there means check 4 has to cover that student by name; leave the case open and follow its own hint after this runbook.
4. **Crowded confirms there is no account.** Through Crowded support, in the institution's home chapter, ask whether the contact that holds the number has an account, and whether either student has one. Give the number in that support conversation only. Stop if there is an account, or if Crowded cannot say.

## Resolution path
1. Release the number from the previous holder, if that has not been done: `POST /admin/mobile-releases` with `enrolmentId`, `mobile` (E.164) and a `reason` that holds no phone number. It needs a staff token with the ops or admin role and a staff step-up (`X-Step-Up`). If this answers 409 with no `reason`, the number is not released: stop and give it to the engineering lead.
   - A release waits for an earlier open of that enrolment. It answers 409 `open_in_progress` while an open is running, and 409 `open_settling` for 375 seconds after an open started, unless that open has a recorded outcome (refused, or decided absent). A successful open records none, so the wait follows it too. Wait, then send the release again.
2. Ask the institution to open the new holder's per-diem. If it opens, stop here.
3. On a 409, send a release for the new holder. The number is stuck when this answers 409 `IDEMPOTENCY_CONFLICT` with no `reason` field: "The mobile is still in use at the provider and was not released". The newest release entry on the new holder's record is then `mobile.release_refused` with `refusal` `mobile_in_use`. A release recorded before T-2386 may still show as `mobile.release_requested` with no entry after it. It is something else when:
   - it answers 409 with `reason` `open_in_progress` or `open_settling`: an open holds the release back; wait and send it again. The record shows `mobile.release_refused` with that value as `refusal`;
   - it answers 200 `released: false`: the new holder does not hold the number. Another enrolment may; find it with the institution;
   - it answers 200 `released: true`: the number is free. The institution opens the per-diem again;
   - it answers 503 `PROVIDER_UNAVAILABLE`: the outcome is unknown. Send it again later.
4. Ask Crowded support to free the number, only from a contact they confirmed has no account (check 4).
5. Never PATCH the contact, and do not give it the new holder's details. Staff make no change to the contact; Crowded does.
6. When Crowded says the number is free, the institution opens the new holder's per-diem again. No second release is needed. If it still answers 409, go back to Crowded: they still hold a contact with the number, or the cause is another one (engineering).

## Read-only SQL check
Engineering runs it on the database of the environment in question, as a role that may read `ops.vendor_idempotency` and `ops.external_ref` (`club_app` or the schema owner). It asks Crowded nothing and prints two counts, no personal data. **Both must be 0.** It is also part of the turn-on condition of `wallet.perDiem` (`config/flags.json`).

```sql
begin transaction read only;
-- one contact bound to two enrolments
select count(*) from (
  select result->>'contactId' from ops.vendor_idempotency
  where provider = 'crowded' and key like 'perdiem:subject:%' group by 1 having count(*) > 1) d;
-- bound enrolments that never had a claim
select count(*) from ops.vendor_idempotency s
where s.provider = 'crowded' and s.key like 'perdiem:subject:%' and not exists (
  select 1 from ops.vendor_idempotency m where m.provider = 'crowded' and m.key like 'perdiem:mobile:%'
    and m.key not like '%:released:%' and m.result #>> '{}' = substr(s.key, length('perdiem:subject:') + 1));
rollback;
```

The second count asks whether each bound enrolment ever had a claim (a released claim counts), not which number the claim is for.

If a count is above 0: in staging, discard the sandbox test records; in production, stop, leave `wallet.perDiem` off (or switch it off, two admins), and ask for a card that repairs the entries. Nobody edits `ops.vendor_idempotency` or `ops.external_ref` by hand.

## Member message
"We could not open your per-diem with this phone number yet. We are working on it and will tell you when to try again." · Channel: through the institution or a support reply; no banner.

## Verify it is over
- The new holder's open answers 200 with `status` `open`.
- The first statement of check 2 shows the new holder's `perdiem_owner` and `perdiem_account` rows, and none for the previous holder.
- Both counts of the SQL check are 0.
- A note with the two enrolment ids, the dates and what Crowded did, without the number. Set `Last tested` to the date.
