-- T-2085 a per-diem top-up is a transfer of its own kind (REQ-WAL-016): the book payment that takes one collected load from the
-- institution's home account to the member's per-diem account. The kind check of ops.transfer is dropped and re-added as a superset of
-- 0019's list; NOT VALID skips only the scan of existing rows, all of which satisfy the wider list.
-- The drop is re-added as a superset by the next statement in the same transaction; pre-launch, no live rows.
-- squawk-ignore ban-drop-constraint
alter table ops.transfer drop constraint transfer_kind_check;
alter table ops.transfer add constraint transfer_kind_check check (kind in ('p2p','load','payout','fx','allowance','addon','refund','fee','deposit','topup')) not valid;
