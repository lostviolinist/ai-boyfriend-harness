begin;
alter default privileges for role companion_migrator in schema companion revoke all on tables from companion_runtime;
drop schema if exists companion cascade;
drop role if exists companion_runtime;
drop role if exists companion_migrator;
commit;
