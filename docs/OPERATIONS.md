# Operations runbook

## 1. Generate identifiers and the recovery key

Generate these on the Droplet or in a password manager—not in a shell whose history is synchronized:

- one UUID for `INSTALLATION_ID`;
- 32 cryptographically random bytes, base64 encoded, for the master recovery key;
- independent high-entropy passwords for the migration and runtime Postgres roles.

Save the recovery key in the owner's password manager before continuing. Do not place it in `.env`, Terraform variables, GitHub Actions, Supabase, chat, or a local project file.

## 2. Supabase

Create the project in the exact `us-west-1` region. In the SQL editor, apply `migrations/001_initial.sql` as the bootstrap database user. Prefer running the live bootstrap helper directly on the Droplet; it keeps generated passwords and the master key off the development machine:

```sh
sudo scripts/bootstrap-live-secrets.sh PROJECT_REF
```

For local development only, `infra/supabase/bootstrap-logins.psql` remains available for a trusted interactive `psql` session.

Use the Connect dialog to construct session-mode pooler strings on port 5432 for the custom roles. For Supavisor, the username includes the role and project reference. Test that the runtime user can read/write application tables but cannot read `companion.schema_migrations`, create schema objects, or access unrelated schemas.

Use the migration login only for `migrate`. Keep its URL in the separate root-only `migration_database_url` file; the long-running daemon mounts and uses `database_url` instead.

## 3. Droplet

Install Terraform and provide the DigitalOcean token only through `TF_VAR_do_token`. Set the fingerprint of an existing DigitalOcean SSH key and the administrator's current public `/32` or `/128` CIDR.

```sh
cd infra/digitalocean
terraform init
terraform plan -var='ssh_fingerprint=…' -var='admin_cidr=…/32'
terraform apply -var='ssh_fingerprint=…' -var='admin_cidr=…/32'
```

The resource has `prevent_destroy=true`. Replacement is deliberately a two-step, reviewed operation.

SSH as root initially. Confirm cloud-init completed, then authenticate Tailscale:

```sh
cloud-init status --wait
tailscale up --ssh
tailscale status
```

Confirm Tailscale SSH from a second terminal before applying Terraform with an empty `admin_cidr`. Scan the public IP afterward; no inbound TCP port should answer.

## 4. Secrets and deployment

On the server, create the runtime URL, migration URL, and master-key secret files as root, group `10001`, with `0440` permissions. Group `10001` is the image's dedicated non-login user, so Compose can mount the files into the non-root container while ordinary VM users remain unable to read them. Their values never enter environment variables or the image. Mount `/opt/companion/app/supabase-ca.crt` read-only and use `sslmode=verify-full` plus `sslrootcert=/app/supabase-ca.crt` in both database URLs.

Create `/opt/companion/app/.env` from `.env.example`, but omit `DATABASE_URL` and `MASTER_KEY_BASE64`. Set an immutable `COMPANION_IMAGE`, the installation UUID, key version, models, and spend cap.

Deploy; the script overrides the connection only for the migration command and starts the daemon with the runtime connection:

```sh
sudo bash /opt/companion/app/scripts/deploy.sh
docker compose -f /opt/companion/app/compose.yaml run --rm companion node dist/server/cli/onboard.js
sudo tailscale serve 3210
```

Onboarding asks for the Telegram API ID/hash, spare-account phone, Telegram code, optional 2FA password, OpenRouter key, companion identity, fictional-world premise, and forbidden topics. Only encrypted forms of replaceable secrets are persisted.

## 5. Verification

- `docker compose ps` reports healthy and exactly one daemon is running.
- `curl http://127.0.0.1:3210/healthz` succeeds on the VM.
- the owner console opens at the device's `https://…ts.net` Serve URL and nowhere else;
- a different Telegram account, group, and channel produce no response;
- the owner pairing phrase works once;
- pausing in Telegram and in the console both work;
- a deliberate ZDR-ineligible model fails without fallback;
- database inspection finds ciphertext/nonce/tag, never fixture plaintext;
- `journalctl -t ai-boyfriend-harness` contains no conversation text.

## 6. Release and rollback

Tag a reviewed commit (`v0.x.y`). GitHub Actions publishes both a version tag and a commit-SHA image. Resolve and pin the digest in `.env`, deploy, and retain the prior digest. Rollback means restoring the prior digest and running `docker compose up -d`; database changes require the explicit reviewed down migration for that version.

Never run an old application against a schema it cannot understand. Test up/down/apply in a disposable Postgres instance first.

## 7. Recovery drills

### Replacement VM

Create a test Droplet from the same Terraform, restore only the root-readable runtime URL and password-manager recovery key, pull the pinned image, start it, and confirm it decrypts existing state and reconciles Telegram without duplicate replies. Destroy the test VM only after recording the result.

### Supabase backup

After upgrading to Pro, choose a backup in a planned maintenance window and restore it to a test/duplicate project. Reset custom-role passwords because Supabase backups do not preserve them. Run migrations, point a stopped test daemon at the restored project, and verify counts plus sampled authentication tags.

### Telegram session loss

Stop the daemon, rerun onboarding, and complete login interactively. Do not open two simultaneous main MTProto sessions with the same authorization key. Pairing remains bound to the existing owner unless the installation is deliberately reset.

## 8. Capacity and incidents

Watch DigitalOcean memory and container restart count. Upgrade to `s-1vcpu-2gb` when memory remains above 80% or any OOM restart occurs. During a database incident, leave Telegram history intact and restore database access; do not manually resend missed initiatives. Stale initiative jobs intentionally expire.
