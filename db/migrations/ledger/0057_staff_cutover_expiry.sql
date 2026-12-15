-- T-1494 staff cut-over expiry (REQ-AUTH-009, REQ-ADM-001)
-- ADR-020 sections 1, 3, 5. Until now a staff principal's partyId was a hash of the
-- Identity Center subject (the old staff-party-id function: a name-based uuid with version nibble 8 and variant 10); from this release it is the
-- identity.staff_account id. A request proposed under the old id could otherwise be approved by the same person under the new one, so every
-- open request (pending, awaiting_second_approval) whose requested_by, or any decision's decided_by, has that shape and is not a staff
-- account id is expired: status = 'expired', decided_at = now(), nothing else. The match is on the SHAPE and never on "unknown party":
-- SYSTEM_OWNER (00000000-0000-7000-8000-000000000000, the requester of bank-feed deposits) and institution staff without a member row are
-- version 7 and stay open. Decided requests are never touched. This is a data change on ops.approval_request, which club_app may update
-- (0004: grant select, insert, update); it touches nothing under ledger.*, and a rerun finds nothing left to expire.
-- identity.* is applied after this directory (db/migrate.mjs), so where identity.staff_account does not exist yet no staff id can exist
-- either: the first branch then treats every version-8, variant-10 requester or decider as legacy. Where it exists, the second branch also
-- spares an id that is a staff account id. Both branches expire only open requests and write only status and decided_at.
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
