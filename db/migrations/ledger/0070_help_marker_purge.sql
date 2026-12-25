-- T-2131 the markers of help messages are kept for 12 months (REQ-MKT-001)
-- The guard of ops.workflow_marker also lets `help_message` and `help_message_sent` go, once the row is 12 months old by the database clock,
-- and refuses a younger one. The rules for every other kind are those of 0039. No grant: club_app already has delete (0034), and replacing the
-- function keeps the revoke of 0044. That the two markers of one message go together is the purge's rule (`purgeHelpMarkers`). The messages
-- name no kind, subject or value.
create or replace function ops.workflow_marker_delete_guard() returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if left(old.kind, 17) = 'subaccount_owner:' then
    return old;
  end if;
  if old.kind in ('sso_state', 'sso_state_used', 'sso_code', 'sso_code_attempt', 'sso_code_used', 'sso_code_released', 'sso_link_start') then
    if old.created_at < now() - interval '70 minutes' then
      return old;
    end if;
    raise exception 'ops.workflow_marker: an SSO marker may be deleted only after it expired';
  end if;
  if old.kind in ('help_message', 'help_message_sent') then
    if old.created_at < now() - interval '12 months' then
      return old;
    end if;
    raise exception 'ops.workflow_marker: a help message marker may be deleted only after 12 months';
  end if;
  raise exception 'ops.workflow_marker: only a failed-owner marker may be deleted';
end $$;
