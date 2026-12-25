-- T-2133 two finance members settle a closure refund that was paid by hand, or was not (REQ-WAL-005, REQ-ADM-002, REQ-ADM-005): the proposal
-- goes through ops.approval_request as kind 'closure_refund'. The kind check is dropped and re-added as a superset of 0068's list; NOT VALID
-- skips only the scan of existing rows, all of which satisfy the wider list.
-- The drop is re-added as a superset by the next statement in the same transaction; pre-launch, no live rows.
-- squawk-ignore ban-drop-constraint
alter table ops.approval_request drop constraint approval_request_kind_check;
alter table ops.approval_request add constraint approval_request_kind_check check (kind in ('allowance_run','payout','flag_flip','provider_binding','ledger_correction','fx_rate','staff_grant','institution_deposit','credit_limit','kyb_decision','price_rule','plan_version','legal_publish','zuz_staff_change','risk_tier_change','fx_conversion_end','addon_resolution','closure_refund')) not valid;
