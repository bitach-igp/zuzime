-- T-2294 the sign-offs of a flag's switch-on checklist (REQ-ADM-002)
-- One row per sign-off: a gate of a flag is met, does not apply, or its sign-off is withdrawn. The state of a gate is its latest row, and a row
-- counts for one switch-on: only rows written after the flag's last change (ops.flag_state) count. Both orders are the order of the audit chain
-- (audit.entry.seq), which one lock hands out, so no clock decides them. Which gates a flag has is `gatesFor` in @zuz/domain.
-- Here, not in ledger, because it references audit.entry, as ops.flag_state does.
-- Insert-only: club_app gets select and insert; no other service role reaches it. A new table with no rows: the constraints are inline.
create table ops.flag_gate_signoff (
  id         uuid primary key,
  flag_key   text not null,
  gate_id    text not null,
  outcome    text not null check (outcome in ('met', 'not_applicable', 'withdrawn')),
  note       text not null check (char_length(note) between 1 and 500), -- where the evidence is: staff text, shown as text
  signed_by  uuid not null references identity.staff_account (id),
  signed_at  timestamptz not null,
  audit_id   uuid not null unique references audit.entry (id)
);
create index on ops.flag_gate_signoff (flag_key, gate_id);
create index on ops.flag_gate_signoff (signed_by);

grant select, insert on ops.flag_gate_signoff to club_app;
