import { z } from "zod";
import { readFileSync } from "node:fs";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3210),
  DATABASE_URL: z.string().min(1),
  INSTALLATION_ID: z.string().uuid(),
  MASTER_KEY_BASE64: z.string().min(40),
  KEY_VERSION: z.coerce.number().int().min(1).max(32_767).default(1),
  CHAT_MODEL: z.string().min(1),
  UTILITY_MODEL: z.string().min(1),
  MAX_DAILY_SPEND_USD: z.coerce.number().positive().default(2),
  CONSOLE_DIR: z.string().default("dist/console"),
  MIGRATIONS_DIR: z.string().default("migrations"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const withFileSecrets = { ...env };
  if (!withFileSecrets.DATABASE_URL && withFileSecrets.DATABASE_URL_FILE) {
    withFileSecrets.DATABASE_URL = readFileSync(withFileSecrets.DATABASE_URL_FILE, "utf8").trim();
  }
  if (!withFileSecrets.MASTER_KEY_BASE64 && withFileSecrets.MASTER_KEY_FILE) {
    withFileSecrets.MASTER_KEY_BASE64 = readFileSync(withFileSecrets.MASTER_KEY_FILE, "utf8").trim();
  }
  return envSchema.parse(withFileSecrets);
}
