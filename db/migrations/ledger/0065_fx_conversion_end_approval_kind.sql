-- T-1970 finance ends a conversion whose reserve was returned, by two other finance people (REQ-FX-001, REQ-ADM-002): the request goes
-- through ops.approval_request as kind 'fx_conversion_end'. The kind check is dropped and re-added as a superset of 0061's list; NOT VALID
-- skips only the scan of existing rows, all of which satisfy the wider list.
-- The drop is re-added as a superset by the next statement in the same transaction; pre-launch, no live rows.
-- squawk-ignore ban-drop-constraint
alter table ops.approval_request drop constraint approval_request_kind_check;
alter table ops.approval_request add constraint approval_request_kind_check check (kind in ('allowance_run','payout','flag_flip','provider_binding','ledger_correction','fx_rate','staff_grant','institution_deposit','credit_limit','kyb_decision','price_rule','plan_version','legal_publish','zuz_staff_change','risk_tier_change','fx_conversion_end')) not valid;
