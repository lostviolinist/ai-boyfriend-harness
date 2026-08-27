import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CryptoBox } from "../core/crypto.js";
import { rotateEncryptionKey } from "../core/key-rotator.js";
import { createPool, type DatabasePool } from "./client.js";
import { migrate } from "./migrator.js";
import { HarnessStore } from "./store.js";

const connectionString = process.env.TEST_DATABASE_URL;

describe.skipIf(!connectionString)("Postgres integration", () => {
  let pool: DatabasePool;
  beforeAll(async () => {
    pool = createPool(connectionString!);
    await migrate(pool, "migrations");
  });
  afterAll(async () => {
    const down = await readFile("migrations/down/001_initial.sql", "utf8");
    await pool.query(down);
    expect((await pool.query<{ name: string | null }>("select to_regnamespace('companion')::text as name")).rows[0]?.name).toBeNull();
    await pool.end();
  });

  it("stores no plaintext, suppresses relearning, and resumes key rotation", async () => {
    const installationId = randomUUID();
    const crypto = new CryptoBox(CryptoBox.generateMasterKey());
    const store = new HarnessStore(pool, crypto, installationId);
    await store.ensureInstallation();
    const sourceId = await store.saveMessage({
      telegramChatId: "100", telegramMessageId: "200", direction: "incoming",
      text: "orchid-ciphertext-canary", sentAt: new Date(),
    });
    const created = await store.createMemory({
      kind: "preference", text: "orchid-ciphertext-canary", topic: "orchids",
      confidence: 1, salience: 0.8, sourceMessageIds: [sourceId],
    });
    expect(created).not.toBeNull();
    const raw = await pool.query<{ ciphertext: Buffer }>("select ciphertext from companion.messages where id=$1", [sourceId]);
    expect(raw.rows[0]!.ciphertext.includes(Buffer.from("orchid-ciphertext-canary"))).toBe(false);

    await store.suppressMemory(created!.id, "owner choice");
    expect(await store.createMemory({ kind: "preference", text: "again", topic: "orchids", confidence: 1, salience: 1, sourceMessageIds: [sourceId] })).toBeNull();

    const count = await rotateEncryptionKey(pool, crypto, installationId, 1, 2);
    expect(count).toBeGreaterThan(0);
    const rotatedStore = new HarnessStore(pool, crypto, installationId, 2);
    expect((await rotatedStore.listRecentMessages())[0]?.text).toBe("orchid-ciphertext-canary");
    expect(await rotateEncryptionKey(pool, crypto, installationId, 1, 2)).toBe(0);
  });
});
