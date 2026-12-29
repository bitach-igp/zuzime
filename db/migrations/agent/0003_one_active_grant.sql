-- T-2251 one active grant for each member and assistant (REQ-AGT-008, REQ-AGT-010). Of the active grants of a pair the newest stays
-- and each older one is ended, so the partial unique index builds on the stored rows. Ended grants are not counted by the index, so a
-- member can connect an assistant again.
update agent.grant g set status = 'revoked', revoked_at = now()
 where g.status = 'active'
   and exists (
     select 1 from agent.grant n
      where n.party_id = g.party_id and n.client_id = g.client_id and n.status = 'active' and (n.created_at, n.id) > (g.created_at, g.id)
   );
-- Pre-launch: mcp.enabled is off and Atlas applies each file in a transaction, where a concurrent build is not allowed.
-- squawk-ignore require-concurrent-index-creation
create unique index grant_one_active_per_member_client on agent.grant (party_id, client_id) where status = 'active';
