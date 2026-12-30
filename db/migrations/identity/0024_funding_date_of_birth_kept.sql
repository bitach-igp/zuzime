-- T-2290 a member's date of birth is set once (REQ-WAL-002)
-- When an invitation email replaces the owner contact, the names go and the date of birth stays (sealed, class P1, as before). The check
-- still keeps the first and last name together. Every existing row satisfies it, so NOT VALID takes no scan.
-- The drop is replaced by the next statement, in the same transaction.
-- squawk-ignore ban-drop-constraint
alter table identity.member_funding_details drop constraint member_funding_details_shape;
alter table identity.member_funding_details add constraint member_funding_details_shape check ((first_name is null) = (last_name is null)) not valid;
