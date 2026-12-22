-- T-1842 a member's notice language, en or he; null means never chosen (REQ-NOT-001)
alter table notify.preference add column language text;
alter table notify.preference add constraint preference_language_check check (language in ('en','he')) not valid;
