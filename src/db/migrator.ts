import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabasePool } from "./client.js";

export async function migrate(pool: DatabasePool, migrationsDir: string): Promise<string[]> {
  const files = (await readdir(migrationsDir)).filter((file) => /^\d+.*\.sql$/.test(file)).sort();
  const applied: string[] = [];

  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const exists = await pool.query<{ exists: string | null }>(
      "select to_regclass('companion.schema_migrations')::text as exists",
    );
    if (exists.rows[0]?.exists) {
      const prior = await pool.query<{ checksum: string }>(
        "select checksum from companion.schema_migrations where version = $1",
        [version],
      );
      if (prior.rows[0]) {
        if (prior.rows[0].checksum !== checksum) {
          throw new Error(`Migration ${version} changed after it was applied`);
        }
        continue;
      }
    }
    await pool.query(sql);
    await pool.query(
      "insert into companion.schema_migrations(version, checksum) values ($1, $2) on conflict do nothing",
      [version, checksum],
    );
    applied.push(version);
  }
  return applied;
}
