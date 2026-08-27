# Threat model

## Protected assets

Conversation text, memories, relationship summaries, fictional continuity, Telegram session material, Telegram API hash, OpenRouter key, owner peer ID, companion preferences, database credentials, and the recovery key.

## Trust boundaries

- Telegram sees Telegram messages and account metadata.
- OpenRouter and the selected model endpoint see the context required for each model request under their ZDR/data policies.
- Supabase sees ciphertext, identifiers, timestamps, sizes, access patterns, operational state, token/cost metadata, and keyed digests—not relationship plaintext.
- DigitalOcean hosts the process that necessarily sees active plaintext and the master key.
- Devices admitted to the Tailscale ACL may reach the owner console unless the tailnet policy is narrower.

Encryption at rest does not protect against a compromised running Droplet, a malicious model provider while processing a request, an unlocked owner device, Telegram itself, traffic-analysis metadata, or screenshots/exports made by the owner.

## Main controls

- Root-owned host secret sources, a non-root/read-only container, dropped Linux capabilities, no public app port, Tailscale-only administration, and temporary public SSH removed after bootstrap.
- Per-record AEAD with contextual AAD, authenticated rotation, a recovery key outside the database, and no plaintext logs or embeddings.
- Separate database login roles, revoked client API roles, no browser database access, small connection pool, migrations in source control, and explicit destructive confirmation.
- One-owner allowlisting, Telegram ID deduplication, database leases, durable checkpoints, history reconciliation, flood-wait handling, and fail-closed model routing.
- Prompt-level character limits plus an independent policy-review call. These reduce but cannot eliminate model behavior risk; pilot ratings and transcript sampling remain necessary.

## Residual risks

Teleproto and Telegram behavior may change, and an unofficial-client login can be restricted or banned even without malicious intent. Model policy labels and endpoint availability can change. Application encryption leaks record timing, approximate length, counts, link structure, and access patterns. A $2 daily limit is an application control, not a provider-side billing limit; configure an OpenRouter account limit too. Tailscale's default tailnet policy may be broader than one person, so use an owner-only ACL for the console and SSH.

This is a fictional companion, not a human relationship, mental-health service, crisis service, or emergency contact. The implementation avoids manipulation patterns but cannot promise emotional suitability for every user.
