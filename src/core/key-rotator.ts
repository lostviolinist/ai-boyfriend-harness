import type { CryptoBox, EncryptedValue } from "./crypto.js";
import type { DatabasePool } from "../db/client.js";

interface ColumnSpec { table: string; context: string; prefix: string }

const columns: ColumnSpec[] = [
  { table: "runtime_secrets", context: "runtime_secrets", prefix: "" },
  { table: "messages", context: "messages", prefix: "" },
  { table: "conversation_episodes", context: "conversation_episodes", prefix: "" },
  { table: "memories", context: "memories", prefix: "" },
  { table: "memory_suppressions", context: "memory_suppressions.reason", prefix: "reason_" },
  { table: "relationship_snapshots", context: "relationship_snapshots", prefix: "" },
  { table: "fictional_events", context: "fictional_events", prefix: "" },
  { table: "initiative_jobs", context: "initiative_jobs.payload", prefix: "payload_" },
  { table: "initiative_decisions", context: "initiative_decisions.candidate", prefix: "candidate_" },
  { table: "companion_settings", context: "companion_settings.persona", prefix: "persona_" },
  { table: "companion_settings", context: "companion_settings.boundaries", prefix: "boundaries_" },
];

export async function rotateEncryptionKey(
  pool: DatabasePool,
  crypto: CryptoBox,
  installationId: string,
  fromVersion: number,
  toVersion: number,
): Promise<number> {
  if (toVersion <= fromVersion) throw new Error("The new key version must be greater than the current version");
  await pool.query(
    `insert into companion.key_versions(installation_id,version,state) values ($1,$2,'rotating')
     on conflict (installation_id,version) do update set state='rotating'`,
    [installationId, toVersion],
  );
  let rotated = 0;
  for (const spec of columns) {
    const idColumn = spec.table === "companion_settings" ? "installation_id" : "id";
    const result = await pool.query<{
      id: string; ciphertext: Buffer | null; nonce: Buffer | null; auth_tag: Buffer | null; key_version: number;
    }>(
      `select ${idColumn} as id, ${spec.prefix}ciphertext as ciphertext, ${spec.prefix}nonce as nonce,
              ${spec.prefix}auth_tag as auth_tag, key_version
       from companion.${spec.table}
       where installation_id=$1 and key_version < $2 and ${spec.prefix}ciphertext is not null`,
      [installationId, toVersion],
    );
    for (const row of result.rows) {
      const oldValue: EncryptedValue = {
        ciphertext: row.ciphertext!, nonce: row.nonce!, authTag: row.auth_tag!, keyVersion: row.key_version,
      };
      const plaintext = crypto.openText(oldValue, { installationId, table: spec.context, rowId: row.id });
      const next = crypto.sealText(plaintext, { installationId, table: spec.context, rowId: row.id, keyVersion: toVersion });
      await pool.query(
        `update companion.${spec.table}
         set ${spec.prefix}ciphertext=$3, ${spec.prefix}nonce=$4, ${spec.prefix}auth_tag=$5, key_version=$6
         where installation_id=$1 and ${idColumn}=$2`,
        [installationId, row.id, next.ciphertext, next.nonce, next.authTag, toVersion],
      );
      // Open immediately: this proves the new tag, AAD, and derived key are valid before progress continues.
      crypto.openText(next, { installationId, table: spec.context, rowId: row.id });
      rotated += 1;
    }
  }
  const remaining = await pool.query<{ count: string }>(
    `select sum(count)::text as count from (${columns.map((spec) =>
      `select count(*) from companion.${spec.table} where installation_id=$1 and key_version < $2 and ${spec.prefix}ciphertext is not null`,
    ).join(" union all ")}) pending`,
    [installationId, toVersion],
  );
  if (Number(remaining.rows[0]?.count ?? 0) !== 0) throw new Error("Key rotation verification found unfinished records");
  await pool.query("begin");
  try {
    await pool.query(
      `update companion.key_versions set state='retired', retired_at=now()
       where installation_id=$1 and version < $2 and state <> 'retired'`,
      [installationId, toVersion],
    );
    await pool.query(
      `update companion.key_versions set state='active' where installation_id=$1 and version=$2`,
      [installationId, toVersion],
    );
    await pool.query("commit");
  } catch (error) {
    await pool.query("rollback");
    throw error;
  }
  return rotated;
}
