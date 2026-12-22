-- T-1917 two more auth events: a sign-in method added or removed (REQ-AUTH-008, REQ-AUTH-013)
-- The type check of ops.auth_event gains `sign_in_method_added` and `sign_in_method_removed`. A superset of the old check, so every
-- existing row satisfies it and it goes on NOT VALID (no scan). No grant changes: the table stays insert-only for club_app.
-- The old check is replaced in this same migration by a wider one; that is the point of the ignore line.
-- squawk-ignore ban-drop-constraint
alter table ops.auth_event drop constraint auth_event_type_check;
alter table ops.auth_event add constraint auth_event_type_check
  check (type in ('new_device_sign_in', 'passkey_added', 'sign_in_method_added', 'sign_in_method_removed')) not valid;
