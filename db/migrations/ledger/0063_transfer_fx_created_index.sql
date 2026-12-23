-- atlas:txmode none

-- T-1966 FX created-conversion sweep index (REQ-FX-001) (enabling)
-- The sweep's select of conversions still `created` (kind = 'fx' and state = 'created', ordered by updated_at), so it does not scan every
-- transfer. transfer_fx_sweep_idx covers submitted and failed only. An index only: rows, grants and privileges are unchanged, and it is
-- built concurrently because ops.transfer takes writes. A failed concurrent build leaves an INVALID index behind, and a rerun stops at
-- "relation already exists": drop that index (drop index concurrently) and rerun. Forward-only.

-- squawk-ignore ban-concurrent-index-creation-in-transaction
create index concurrently transfer_fx_created_idx on ops.transfer (updated_at) where kind = 'fx' and state = 'created';
