-- T-2059 a quote for a load names the member whose purse it credits (REQ-WAL-006, REQ-FX-002)
-- Null on a conversion's quote. A load quote carries that member's markup, is charged by POST /loads and is refused by a conversion.
alter table ops.fx_quote add column load_member_party_id uuid;
