begin;

create schema if not exists companion;
revoke all on schema companion from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on schema companion from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on schema companion from authenticated;
  end if;
end
$$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'companion_runtime') then
    create role companion_runtime nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'companion_migrator') then
    create role companion_migrator nologin;
  end if;
end
$$;

create type companion.deployment_status as enum ('onboarding', 'active', 'paused', 'disabled');
create type companion.message_direction as enum ('incoming', 'outgoing');
create type companion.memory_kind as enum ('fact', 'preference', 'episode', 'open_thread', 'ritual', 'boundary', 'fictional');
create type companion.memory_status as enum ('active', 'superseded', 'suppressed', 'deleted');
create type companion.job_status as enum ('pending', 'leased', 'completed', 'skipped', 'failed');
create type companion.decision_status as enum ('candidate', 'approved', 'rejected', 'sent', 'expired');

create table companion.installations (
  id uuid primary key,
  owner_peer_id bigint unique,
  timezone text not null default 'America/Los_Angeles',
  status companion.deployment_status not null default 'onboarding',
  config_version integer not null default 1,
  last_telegram_checkpoint bigint,
  paused_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table companion.key_versions (
  installation_id uuid not null references companion.installations(id) on delete cascade,
  version smallint not null,
  state text not null check (state in ('active', 'rotating', 'retired')),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  primary key (installation_id, version)
);

create table companion.runtime_secrets (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  name text not null,
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (installation_id, name),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.messages (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  telegram_chat_id bigint not null,
  telegram_message_id bigint not null,
  direction companion.message_direction not null,
  reply_to_id uuid references companion.messages(id) on delete set null,
  sent_at timestamptz not null,
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  content_digest bytea not null,
  excluded_from_context boolean not null default false,
  created_at timestamptz not null default now(),
  unique (installation_id, telegram_chat_id, telegram_message_id),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);
create index messages_recent_idx on companion.messages (installation_id, sent_at desc);

create table companion.message_feedback (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  message_id uuid not null references companion.messages(id) on delete cascade,
  rating text not null check (rating in ('delightful', 'irrelevant', 'repetitive', 'intrusive')),
  created_at timestamptz not null default now(),
  unique (installation_id, message_id, rating)
);

create table companion.conversation_episodes (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  salience real not null check (salience between 0 and 1),
  status text not null default 'active' check (status in ('active', 'superseded', 'deleted')),
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  created_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.memories (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  kind companion.memory_kind not null,
  status companion.memory_status not null default 'active',
  confidence real not null check (confidence between 0 and 1),
  salience real not null check (salience between 0 and 1),
  topic_digest bytea,
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  valid_from timestamptz,
  valid_until timestamptz,
  last_used_at timestamptz,
  supersedes_id uuid references companion.memories(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);
create index memories_active_idx on companion.memories (installation_id, status, kind, salience desc);

create table companion.memory_sources (
  memory_id uuid not null references companion.memories(id) on delete cascade,
  message_id uuid not null references companion.messages(id) on delete cascade,
  primary key (memory_id, message_id)
);

create table companion.memory_suppressions (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  topic_digest bytea not null,
  reason_ciphertext bytea,
  reason_nonce bytea,
  reason_auth_tag bytea,
  key_version smallint not null,
  created_at timestamptz not null default now(),
  unique (installation_id, topic_digest),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.relationship_snapshots (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  prompt_version text not null,
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  created_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.companion_settings (
  installation_id uuid primary key references companion.installations(id) on delete cascade,
  quiet_hour_start smallint not null default 22 check (quiet_hour_start between 0 and 23),
  quiet_hour_end smallint not null default 9 check (quiet_hour_end between 0 and 23),
  daily_initiative_cap smallint not null default 2 check (daily_initiative_cap between 0 and 5),
  minimum_initiative_gap_minutes integer not null default 360,
  maximum_daily_spend_usd numeric(8, 2) not null default 2.00,
  persona_ciphertext bytea not null,
  persona_nonce bytea not null,
  persona_auth_tag bytea not null,
  boundaries_ciphertext bytea not null,
  boundaries_nonce bytea not null,
  boundaries_auth_tag bytea not null,
  key_version smallint not null,
  updated_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.fictional_events (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  occurred_at timestamptz not null,
  mentioned_at timestamptz,
  status text not null default 'available' check (status in ('available', 'mentioned', 'retired')),
  ciphertext bytea not null,
  nonce bytea not null,
  auth_tag bytea not null,
  key_version smallint not null,
  created_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.initiative_jobs (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  kind text not null,
  run_at timestamptz not null,
  status companion.job_status not null default 'pending',
  lease_owner text,
  lease_expires_at timestamptz,
  attempt_count integer not null default 0,
  idempotency_key text not null,
  send_key text not null,
  send_created_at timestamptz not null,
  payload_ciphertext bytea,
  payload_nonce bytea,
  payload_auth_tag bytea,
  key_version smallint not null,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (installation_id, idempotency_key),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);
create index initiative_jobs_due_idx on companion.initiative_jobs (status, run_at);

create table companion.initiative_decisions (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  job_id uuid references companion.initiative_jobs(id) on delete set null,
  reason_category text not null,
  status companion.decision_status not null,
  relevance_score real,
  novelty_score real,
  policy_score real,
  candidate_ciphertext bytea,
  candidate_nonce bytea,
  candidate_auth_tag bytea,
  key_version smallint not null,
  scheduled_at timestamptz,
  sent_at timestamptz,
  response_received_at timestamptz,
  sent_message_id uuid references companion.messages(id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (installation_id, key_version) references companion.key_versions(installation_id, version)
);

create table companion.model_runs (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  purpose text not null,
  model text not null,
  provider text,
  prompt_tokens integer,
  completion_tokens integer,
  cost_usd numeric(12, 6),
  latency_ms integer,
  status text not null,
  error_code text,
  trace_id uuid not null,
  prompt_hash bytea not null,
  created_at timestamptz not null default now()
);
create index model_runs_daily_cost_idx on companion.model_runs (installation_id, created_at);

create table companion.audit_events (
  id uuid primary key,
  installation_id uuid not null references companion.installations(id) on delete cascade,
  event_type text not null,
  actor text not null,
  target_type text,
  target_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table companion.schema_migrations (
  version text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
);

grant usage on schema companion to companion_runtime;
grant select, insert, update, delete on all tables in schema companion to companion_runtime;
alter default privileges in schema companion grant select, insert, update, delete on tables to companion_runtime;
revoke all on companion.schema_migrations from companion_runtime;
grant usage, create on schema companion to companion_migrator;
grant all on all tables in schema companion to companion_migrator;
alter default privileges in schema companion grant all on tables to companion_migrator;
do $$ begin execute format('grant companion_migrator to %I', current_user); end $$;
alter schema companion owner to companion_migrator;
do $$
declare item record;
begin
  for item in select tablename from pg_tables where schemaname='companion' loop
    execute format('alter table companion.%I owner to companion_migrator', item.tablename);
  end loop;
  for item in select typname from pg_type join pg_namespace on pg_namespace.oid=pg_type.typnamespace
              where pg_namespace.nspname='companion' and typtype='e' loop
    execute format('alter type companion.%I owner to companion_migrator', item.typname);
  end loop;
end
$$;
alter default privileges for role companion_migrator in schema companion
  grant select, insert, update, delete on tables to companion_runtime;

commit;
