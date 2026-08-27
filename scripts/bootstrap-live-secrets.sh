#!/usr/bin/env bash
set -euo pipefail

project_ref="${1:?usage: bootstrap-live-secrets.sh PROJECT_REF [POOLER_HOST]}"
pooler_host="${2:-aws-0-us-west-1.pooler.supabase.com}"
secret_dir="/opt/companion/secrets"
ca_file="/opt/companion/app/supabase-ca.crt"
container_secret_gid="${CONTAINER_SECRET_GID:-10001}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this script as root." >&2
  exit 1
fi

for command_name in openssl psql; do
  command -v "${command_name}" >/dev/null || {
    echo "Missing required command: ${command_name}" >&2
    exit 1
  }
done

if [[ ! -r "${ca_file}" ]]; then
  echo "Missing Supabase CA certificate: ${ca_file}" >&2
  exit 1
fi

read -rsp "Supabase database password: " bootstrap_password
echo
trap 'unset bootstrap_password runtime_password migration_password master_key' EXIT

runtime_password="$(openssl rand -hex 32)"
migration_password="$(openssl rand -hex 32)"
master_key="$(openssl rand -base64 32 | tr -d '\n')"

PGPASSWORD="${bootstrap_password}" psql \
  "host=${pooler_host} port=5432 dbname=postgres user=postgres.${project_ref} sslmode=verify-full sslrootcert=${ca_file}" \
  --set=ON_ERROR_STOP=1 \
  --set=runtime_password="${runtime_password}" \
  --set=migration_password="${migration_password}" <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname='companion_app') then
    create role companion_app login;
  end if;
  if not exists (select 1 from pg_roles where rolname='companion_migrate') then
    create role companion_migrate login;
  end if;
end $$;

alter role companion_app password :'runtime_password';
alter role companion_migrate password :'migration_password';
grant companion_runtime to companion_app;
grant companion_migrator to companion_migrate;
SQL

install -d -m 0750 -o root -g root "${secret_dir}"
umask 077
printf '%s\n' \
  "postgresql://companion_app.${project_ref}:${runtime_password}@${pooler_host}:5432/postgres?sslmode=verify-full&sslrootcert=/app/supabase-ca.crt" \
  >"${secret_dir}/database_url"
printf '%s\n' \
  "postgresql://companion_migrate.${project_ref}:${migration_password}@${pooler_host}:5432/postgres?sslmode=verify-full&sslrootcert=/app/supabase-ca.crt" \
  >"${secret_dir}/migration_database_url"
printf '%s\n' "${master_key}" >"${secret_dir}/master_key"
chown root:"${container_secret_gid}" \
  "${secret_dir}/database_url" \
  "${secret_dir}/migration_database_url" \
  "${secret_dir}/master_key"
chmod 0440 \
  "${secret_dir}/database_url" \
  "${secret_dir}/migration_database_url" \
  "${secret_dir}/master_key"

unset bootstrap_password runtime_password migration_password master_key
trap - EXIT

echo "Database logins and encryption key created on this server."
echo "The Supabase bootstrap password was not saved."
