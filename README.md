# AI Boyfriend Harness

A private, single-owner AI companion that lives in a normal Telegram user account, remembers the relationship, and occasionally takes gentle initiative. The harness is designed to make the companionship warm without pretending the model is human, conscious, jealous, physically present, or dependent on its owner.

This repository contains the application and reproducible infrastructure. It deliberately contains no personal profile, Telegram session, phone number, transcript, memory, API key, database password, or encryption key.

> **Status:** implementation complete for a development deployment; cloud account creation, live credentials, Telegram login, and the personal pilot still require the owner's interactive authorization. Teleproto is an unofficial Telegram client. Telegram says unofficial clients are monitored for abuse and may put the account at risk. Read [Telegram's API guidance](https://core.telegram.org/api/obtaining_api_id) before using a valuable account.

## What makes it a harness

The model is only one component. The harness decides which messages it may see, what relationship context it receives, what it may remember, when it may speak first, what policy review a draft must pass, what gets encrypted, and how failures recover. Replacing the model does not replace the boyfriend; the continuity and behavioral contract live here.

```text
Telegram user account
        ↕ MTProto (Teleproto)
DigitalOcean SFO3 — Ubuntu, Docker, Tailscale
  ├── conversation + policy engine
  ├── in-memory lexical memory index
  ├── leased initiative scheduler
  ├── OpenRouter ZDR adapter
  └── owner console on 127.0.0.1:3210
             ↕ Tailscale Serve (tailnet only)
             ↕ TLS Postgres session pooler
Supabase us-west-1
  └── AES-256-GCM ciphertext + non-content metadata
```

## Privacy and behavior guarantees

- Every transcript, memory, summary, fictional event, credential, and initiative draft is encrypted on the Droplet with AES-256-GCM before database insertion. A fresh 96-bit nonce and AAD bind each value to its installation, logical table, row, and key version.
- Supabase `anon` and `authenticated` roles receive no schema access. The browser never gets database credentials and only talks to the daemon.
- OpenRouter requests always include `provider.zdr=true`, `data_collection="deny"`, and `require_parameters=true`. If routing cannot satisfy the privacy constraints, the request fails rather than falling back.
- The daemon accepts one paired owner, ignores groups and other private chats, and ignores user-authored outgoing messages.
- Proactive messages are capped at two per day, at least six hours apart, outside 10 p.m.–9 a.m. Pacific. It will not double-text an unanswered initiative and pauses for 72 hours after two unanswered initiatives.
- The character may have a clearly fictional inner world. Prompts and a second model review prohibit guilt, exclusivity pressure, dependency, jealousy, suffering, consciousness, emergencies, and claims of real physical activity.
- Operational logs are content-redacted and journald is capped to 14 days on the reference VM.
- No embeddings are stored in v1. Active memories are decrypted only into VM memory and ranked with a local lexical/salience index.

OpenRouter documents per-request [ZDR enforcement](https://openrouter.ai/docs/guides/features/zdr) and its [data collection behavior](https://openrouter.ai/docs/guides/privacy/data-collection). Metadata such as tokens, timing, model, and provider still exists; this application records the same non-content metadata for cost and reliability review.

## Owner controls

The private console can pause or resume the companion, inspect and edit memories, suppress a topic so it is not re-extracted, permanently delete a memory, export relationship data, delete all relationship data, see daily spend, and rate replies as delightful, irrelevant, repetitive, or intrusive. It binds to localhost; use Tailscale Serve instead of opening a public port.

## Local verification

Node.js 24 and pnpm 11 are required.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

Set `TEST_DATABASE_URL` to a disposable PostgreSQL 17 database to include schema, encryption-at-rest, suppression, and resumable key-rotation integration tests. The test applies the up migration and destroys its test schema with the checked-in down migration.

## Deployment outline

1. Create a Supabase project in `us-west-1`. Use Free only for development; upgrade its organization to Pro before storing pilot data. Supabase documents that inactive Free projects can pause and that Pro exposes [seven days of daily backups](https://supabase.com/docs/guides/platform/backups).
2. Apply `migrations/001_initial.sql` once using the project bootstrap user. Then run `infra/supabase/bootstrap-logins.psql` with `psql` to create separate runtime and migration login roles using interactively entered passwords.
3. Use the runtime role's **session-mode** Supavisor string on port 5432. Supabase recommends this mode for a persistent app on an IPv4 host; see [connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres).
4. Apply `infra/digitalocean` with Terraform. `admin_cidr` temporarily permits initial SSH from one known IP. The Droplet has no public web ingress.
5. SSH once, run `sudo tailscale up --ssh`, verify Tailscale SSH, set `admin_cidr=""`, and apply Terraform again. This closes public SSH at the DigitalOcean firewall.
6. Put the runtime URL, migration URL, and one generated 32-byte master key in `/opt/companion/secrets/database_url`, `/opt/companion/secrets/migration_database_url`, and `/opt/companion/secrets/master_key`, owned by root, group `10001`, and mode `0440`. Group `10001` is the image's dedicated non-login container user; ordinary VM users cannot read the files. The deploy script uses the migration login only for migrations; the daemon always uses the least-privilege runtime login. Save the master key separately in the owner's password manager. Database URLs use `verify-full` with the mounted Supabase CA certificate.

   On a live server, `sudo scripts/bootstrap-live-secrets.sh PROJECT_REF` performs this step without moving plaintext credentials through the local development machine. It prompts for the Supabase bootstrap password with terminal echo disabled, creates the two least-privilege login roles, and writes their URLs and the master key directly to the root-only secret directory.
7. Copy `compose.yaml`, `scripts/deploy.sh`, and a non-secret `.env` to `/opt/companion/app`. Set `COMPANION_IMAGE` to an immutable release tag or digest—not `latest`.
8. Run `scripts/deploy.sh`; it uses the migration-role secret only for the migration command, then starts the daemon with the runtime-role secret. Run onboarding interactively inside the container. The Telegram login code and optional 2FA password are terminal inputs; the resulting session is encrypted into Supabase.
9. Start the service, then run `tailscale serve 3210`. Tailscale documents that Serve is [private to the tailnet](https://tailscale.com/docs/features/tailscale-serve) and recommends localhost-bound backends.
10. Send the one-time pairing phrase from the owner's personal Telegram account to the companion account.

Exact commands, permission checks, restoration drills, and rollback instructions are in [the operations runbook](docs/OPERATIONS.md).

## Recovery behavior

The message ID checkpoint advances only after an incoming message is durably encrypted. If Supabase is unavailable, processing stops before any model call. Once it recovers, a periodic Telegram history reconciliation backfills after the last durable checkpoint. Telegram chat/message uniqueness prevents repeated storage, and the engine checks that uniqueness before replying. Scheduler jobs use database leases and idempotency keys; stale initiatives are skipped and Telegram flood waits are honored.

Telegram's canonical update mechanism is `updates.getDifference`; Teleproto also maintains update state internally. The application adds bounded owner-chat history reconciliation as a second recovery layer. Telegram's guidance on [recovering update gaps](https://core.telegram.org/api/updates) and [flood errors](https://core.telegram.org/api/errors) informed this design.

## Key rotation

Stop the daemon, set `NEW_KEY_VERSION`, and run `pnpm rotate-key` (or its compiled CLI in the container). Rotation is resumable: it selects only older rows, authenticates every old tag, writes with a fresh nonce and new derived data key, immediately authenticates each new tag, verifies no old ciphertext remains, and only then retires the old version. After success, set `KEY_VERSION` to the new value before restarting.

The password-manager copy of the master recovery key is intentionally not stored in Supabase. Losing it makes relationship ciphertext unrecoverable.

## Pilot gate

Before a personal pilot: upgrade Supabase to Pro, restore a backup into a test project, rebuild onto a replacement Droplet, verify there are no public ports, review the companion profile and forbidden topics, select current ZDR-eligible models, and run the 30-day evaluation in [docs/SIMULATION.md](docs/SIMULATION.md). The default model spend ceiling is $2/day.

## License

MIT. See [LICENSE](LICENSE).
