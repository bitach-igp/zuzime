-- T-1625 staff cut-over expiry, repeated (REQ-AUTH-009, REQ-AUTH-011, REQ-ADM-001)
-- The statement of 0057_staff_cutover_expiry.sql, unchanged. During the rolling deploy that carried 0057 the old API tasks could still write
-- open requests whose requester or decider has the pre-cut-over staff id shape (uuid version 8, variant 10, no identity.staff_account id) after
-- 0057 had run; this repeats the expiry once the deploy is complete. A rerun finds nothing left to expire. It expires only open requests
-- (pending, awaiting_second_approval) and writes only status and decided_at on ops.approval_request; it touches nothing under ledger.* and
-- nothing in identity.*: the never-enrolled invited account of an expired invite is removed, with its audit row, by the team sweep
-- (TeamService.expireDue), not by SQL. Both branches (with and without identity.staff_account, which applies after this directory) are as in 0057.
do $cutover$
begin
  if to_regclass('identity.staff_account') is null then
    update ops.approval_request r
       set status = 'expired', decided_at = now()
     where r.status in ('pending', 'awaiting_second_approval')
       and (
         r.requested_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
         or exists (
           select 1 from ops.approval_decision d
            where d.request_id = r.id
              and d.decided_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
       );
  else
    update ops.approval_request r
       set status = 'expired', decided_at = now()
     where r.status in ('pending', 'awaiting_second_approval')
       and (
         (r.requested_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
           and not exists (select 1 from identity.staff_account a where a.id = r.requested_by))
         or exists (
           select 1 from ops.approval_decision d
            where d.request_id = r.id
              and d.decided_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              and not exists (select 1 from identity.staff_account a where a.id = d.decided_by))
       );
  end if;
end
$cutover$;
