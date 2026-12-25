-- T-2172 indexes of pending proposals (REQ-AGT-001, REQ-AGT-006)
-- One for the member's list of their proposals, one for the pending proposals of a grant, which the end of a grant locks in id order.
-- Indexes only: rows, grants and privileges are unchanged. The table is small, so both are built in the file's transaction, which holds
-- inserts and updates of proposals until it commits. Forward-only.

-- squawk-ignore require-concurrent-index-creation
create index pending_intent_party_idx on agent.pending_intent (party_id, expires_at);
-- squawk-ignore require-concurrent-index-creation
create index pending_intent_grant_pending_idx on agent.pending_intent (grant_id, id) where status = 'pending';
