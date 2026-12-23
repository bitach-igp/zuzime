-- T-1970 the vendor's fill of a hedge attempt, kept when it is learnt (REQ-FX-001, REQ-FX-007, REQ-LED-001)
-- A fill that no journal books (the conversion's reserve was returned, or it ended first) has nowhere else to stand: the amount and
-- the rate are kept here, one row per attempt, and the vendor's own reference in ops.external_ref (entity_type 'fx_hedge_fill',
-- entity_id the attempt's id), never a column here. A table of its own because ops.fx_hedge_attempt is written before the vendor call
-- and is insert-only. Insert-only too: club_app gets select and insert, never update, delete or truncate.
create table ops.fx_hedge_fill (
  attempt_id  uuid primary key references ops.fx_hedge_attempt (id),
  rate_scaled bigint not null check (rate_scaled > 0),
  total_minor bigint not null check (total_minor >= 0),
  currency    ledger.currency not null,
  learnt_at   timestamptz not null
);
grant select, insert on ops.fx_hedge_fill to club_app;
