-- T-2010 whether the member chose the time zone of the row (REQ-NOT-001)
-- False with the default zone: the zone in force is the one of the phone's country (apps/api/src/notify/zone.ts). An earlier row with another zone counts as chosen.
alter table notify.preference add column time_zone_chosen boolean not null default false;
