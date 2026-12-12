-- T-1459 projection card authorizations: a grouping id and an observation counter (REQ-CRD-005, REQ-LED-003)
-- 0051 keyed a row by '<cardRef>|<authorizationId>|<status>|<amountMinor>' in ops.external_ref: an amount that went 100, 150, 100 posted two rows (the third is the first's key) and listing one
-- authorization's history meant parsing that text. Now each authorization has an id of OURS, `authorization_id` (a uuid shared by all its rows; the bank's id stays in ops.external_ref,
-- entity_type 'projection_authorization_group', external_id '<cardRef>|<authorizationId>', club-ddl rule 7), and each CHANGE of its status or amount is the next `seq` (1, 2, 3, ...):
-- 100, 150, 100 is three rows, in order. Insert-only is unchanged: a change is a new row, never an update. The unique (authorization_id, seq) is what makes two observers of the same change one row.
-- Pre-launch: `ledger.projection_authorization` has never been written outside tests (ledger.projection.cardAuthorizations has never been on; turning it on waits for this card), so the
-- columns are added nullable and the not-null rule is a NOT VALID check (new rows are checked, no rewrite), then VALIDATEd at once: instant on an empty table, and it FAILS LOUDLY (the migration
-- stops) if any 0051 row exists, which would mean the table was written after all. The unique index locks nothing.
alter table ledger.projection_authorization add column authorization_id uuid;
alter table ledger.projection_authorization add column seq integer;
alter table ledger.projection_authorization add constraint projection_authorization_group_check check (authorization_id is not null and seq is not null and seq >= 1) not valid;
-- squawk-ignore constraint-missing-not-valid
alter table ledger.projection_authorization validate constraint projection_authorization_group_check;
-- squawk-ignore require-concurrent-index-creation
create unique index projection_authorization_group_seq on ledger.projection_authorization (authorization_id, seq);
