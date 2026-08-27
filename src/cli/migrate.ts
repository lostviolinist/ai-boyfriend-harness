import { loadConfig } from "../config.js";
import { createPool } from "../db/client.js";
import { migrate } from "../db/migrator.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);

try {
  const applied = await migrate(pool, config.MIGRATIONS_DIR);
  process.stdout.write(applied.length ? `Applied: ${applied.join(", ")}\n` : "Database is current.\n");
} finally {
  await pool.end();
}
