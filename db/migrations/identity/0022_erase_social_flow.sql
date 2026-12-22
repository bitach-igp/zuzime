-- T-1917 erasing a closed account also removes its Apple or Google link flows (REQ-AUTH-005, REQ-AUTH-013)
-- identity.erase_closed_party (0016) replaced with one more delete, identity.social_flow of the party, so no unfinished link flow is
-- left after an erasure. Same signature, owner, SECURITY DEFINER, pinned search_path and grants (`create or replace` keeps the owner
-- and the execute rights); club_app gets no new right.
create or replace function identity.erase_closed_party(party uuid, tombstone_index bytea, empty_phone bytea)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, identity
as $$
declare
  current_status identity.user_status;
  already_erased timestamptz;
begin
  select u.status, u.erased_at into current_status, already_erased
    from identity.user_account u where u.party_id = party for update;
  if not found then
    raise exception 'erase_closed_party: no such account' using errcode = 'P0001';
  end if;
  if current_status <> 'closed' then
    raise exception 'erase_closed_party: the account is not closed' using errcode = 'P0001';
  end if;
  if already_erased is not null then
    return false;
  end if;
  update identity.user_account set phone_index = tombstone_index, phone_sealed = empty_phone, erased_at = pg_catalog.clock_timestamp() where party_id = party;
  delete from identity.member_display_name where party_id = party;
  delete from identity.member_funding_details where party_id = party;
  delete from identity.recipient_profile where party_id = party;
  delete from identity.passkey where party_id = party;
  delete from identity.device where party_id = party;
  delete from identity.social_flow where party_id = party;
  update identity.session set revoked_at = pg_catalog.clock_timestamp(), revoked_reason = 'account_erased' where party_id = party and revoked_at is null;
  return true;
end;
$$;
