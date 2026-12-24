-- T-2100 one decision per pending intent (REQ-AGT-006)
-- applying_until: while an approval applies a card change, the intent takes no decline and no expiry until this time.
alter table agent.pending_intent add column applying_until timestamptz;

-- A transfer under an intent's key is made only while that intent is not rejected or expired. The share lock makes the
-- insert and a decline or an expiry of the intent take turns.
create function agent.intent_money_gate() returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
declare
  decided text;
begin
  select status into decided from agent.pending_intent where id = substr(new.idempotency_key, 8)::uuid for share;
  if decided in ('rejected', 'expired') then
    raise exception 'the intent is %: no money starts under its key', decided;
  end if;
  return new;
end $$;

create trigger intent_money_gate before insert on ops.transfer for each row
  when (new.idempotency_key ~ '^intent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  execute function agent.intent_money_gate();
