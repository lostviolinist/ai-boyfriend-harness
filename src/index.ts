import path from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { loadConfig } from "./config.js";
import { TeleprotoAdapter } from "./adapters/teleproto.js";
import { OpenRouterAdapter } from "./adapters/openrouter.js";
import { CompanionEngine } from "./core/companion-engine.js";
import { CryptoBox } from "./core/crypto.js";
import { InitiativeScheduler } from "./core/initiative-scheduler.js";
import { logger } from "./core/logger.js";
import { createPool } from "./db/client.js";
import { HarnessStore } from "./db/store.js";
import { registerOwnerApi } from "./server/api.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const crypto = new CryptoBox(config.MASTER_KEY_BASE64);
const store = new HarnessStore(pool, crypto, config.INSTALLATION_ID, config.KEY_VERSION);
const [apiIdText, apiHash, session, openRouterKey] = await Promise.all([
  store.getSecret("telegram_api_id"), store.getSecret("telegram_api_hash"),
  store.getSecret("teleproto_session"), store.getSecret("openrouter_api_key"),
]);
if (!apiIdText || !apiHash || !session || !openRouterKey) throw new Error("Onboarding is incomplete; run pnpm onboard on the server");

const transport = new TeleprotoAdapter(session, Number(apiIdText), apiHash, (next) => store.putSecret("teleproto_session", next));
const models = new OpenRouterAdapter(openRouterKey);
const engine = new CompanionEngine(config, store, crypto, models, transport, logger);
const scheduler = new InitiativeScheduler(config, store, crypto, models, transport, logger);
const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 64 * 1024 });
await registerOwnerApi(app, store);
await app.register(fastifyStatic, { root: path.resolve(config.CONSOLE_DIR), wildcard: false });
app.setNotFoundHandler((request, reply) => {
  if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
  return reply.sendFile("index.html");
});

await engine.start();
await engine.backfill().catch((error: unknown) => logger.warn({ code: "initial_backfill_failed", error: error instanceof Error ? error.message : "unknown" }, "Telegram backfill deferred"));
await scheduler.start();
await app.listen({ host: config.HOST, port: config.PORT });
logger.info({ host: config.HOST, port: config.PORT }, "Companion harness started");

const reconciliationTimer = setInterval(() => {
  void engine.backfill().catch((error: unknown) => logger.warn({ code: "backfill_failed", error: error instanceof Error ? error.message : "unknown" }, "Telegram backfill deferred"));
}, 60_000);

async function shutdown(signal: string): Promise<void> {
  clearInterval(reconciliationTimer);
  scheduler.stop();
  await app.close();
  await engine.stop();
  await pool.end();
  logger.info({ signal }, "Companion harness stopped");
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void shutdown(signal).finally(() => process.exit(0)));
}
