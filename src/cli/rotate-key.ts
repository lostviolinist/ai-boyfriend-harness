import { loadConfig } from "../config.js";
import { CryptoBox } from "../core/crypto.js";
import { rotateEncryptionKey } from "../core/key-rotator.js";
import { createPool } from "../db/client.js";

const config = loadConfig();
const target = Number(process.env.NEW_KEY_VERSION ?? config.KEY_VERSION + 1);
const pool = createPool(config.DATABASE_URL);
try {
  const count = await rotateEncryptionKey(
    pool,
    new CryptoBox(config.MASTER_KEY_BASE64),
    config.INSTALLATION_ID,
    config.KEY_VERSION,
    target,
  );
  process.stdout.write(`Rotated and authenticated ${count} encrypted values. Set KEY_VERSION=${target} before restarting.\n`);
} finally {
  await pool.end();
}
