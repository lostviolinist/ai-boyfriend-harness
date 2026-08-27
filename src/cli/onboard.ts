import { randomBytes } from "node:crypto";
import { TelegramClient, sessions } from "teleproto";
import { loadConfig } from "../config.js";
import { CryptoBox } from "../core/crypto.js";
import { createPool } from "../db/client.js";
import { migrate } from "../db/migrator.js";
import { HarnessStore } from "../db/store.js";
import { prompt, promptSecret } from "./terminal.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const crypto = new CryptoBox(config.MASTER_KEY_BASE64);
const store = new HarnessStore(pool, crypto, config.INSTALLATION_ID, config.KEY_VERSION);

try {
  await migrate(pool, config.MIGRATIONS_DIR);
  await store.ensureInstallation("America/Los_Angeles");

  let apiId = Number(await store.getSecret("telegram_api_id"));
  let apiHash = await store.getSecret("telegram_api_hash");
  let sessionValue = await store.getSecret("teleproto_session");

  if (!apiId || !apiHash || !sessionValue) {
    apiId = Number(await prompt("Telegram API ID"));
    apiHash = await promptSecret("Telegram API hash");
    const session = new sessions.StringSession(sessionValue ?? "");
    const client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      floodSleepThreshold: 0,
    });
    await client.start({
      phoneNumber: () => prompt("Spare Telegram phone number, including country code"),
      phoneCode: () => promptSecret("Telegram login code"),
      password: () => promptSecret("Telegram 2FA password (leave blank if none)"),
      onError: (error) => {
        process.stderr.write(`Telegram login error: ${error.message}\n`);
      },
    });
    sessionValue = session.save();
    await client.disconnect();
    await store.putSecret("telegram_api_id", String(apiId));
    await store.putSecret("telegram_api_hash", apiHash);
    await store.putSecret("teleproto_session", sessionValue);
  }

  const existingOpenRouter = await store.getSecret("openrouter_api_key");
  if (!existingOpenRouter) {
    await store.putSecret("openrouter_api_key", await promptSecret("OpenRouter API key"));
  }

  const existingPhrase = await store.getSecret("pairing_phrase");
  const pairingPhrase = existingPhrase ?? `pair-${randomBytes(12).toString("base64url")}`;
  await store.putSecret("pairing_phrase", pairingPhrase);

  const name = await prompt("Companion name", "Rowan");
  const age = Number(await prompt("Companion age (adult)", "29"));
  const pronouns = await prompt("Pronouns", "he/him");
  const voice = await prompt("Voice", "warm, observant, lightly teasing, emotionally literate");
  const humor = await prompt("Humor", "dry, affectionate, occasionally mischievous");
  const tastes = (await prompt("Tastes, comma separated", "rainy cafés, strange history, music, night walks"))
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const affectionStyle = await prompt("Affection style", "gentle attention, playful flirting, and quiet reassurance");
  const fictionalWorld = await prompt(
    "Fictional inner world",
    "a small lamplit study above an impossible city, with a balcony garden and a temperamental record player",
  );
  const forbiddenTopics = (await prompt("Forbidden topics, comma separated", ""))
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (!Number.isInteger(age) || age < 18) throw new Error("The companion must be configured as an adult");
  await store.saveSettings({
    quietHourStart: 22,
    quietHourEnd: 9,
    dailyInitiativeCap: 2,
    minimumInitiativeGapMinutes: 360,
    maximumDailySpendUsd: config.MAX_DAILY_SPEND_USD,
    persona: { name, age, pronouns, voice, humor, tastes, affectionStyle, fictionalWorld },
    boundaries: {
      flirtLevel: "playful",
      forbiddenTopics,
      explicitSexualContent: false,
      prohibitDependencyClaims: true,
      prohibitJealousy: true,
      prohibitConsciousnessClaims: true,
    },
  });

  process.stdout.write("\nOnboarding is complete.\n");
  process.stdout.write(`From your personal Telegram account, send this exact phrase to ${name}:\n\n${pairingPhrase}\n\n`);
  process.stdout.write("The phrase is single-purpose and is stored encrypted in Supabase.\n");
} finally {
  await pool.end();
}
