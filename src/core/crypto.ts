import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export interface EncryptedValue {
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
  keyVersion: number;
}

export interface EncryptionContext {
  installationId: string;
  table: string;
  rowId: string;
  keyVersion: number;
}

function contextBytes(context: EncryptionContext): Buffer {
  return Buffer.from(
    `${context.installationId}\0${context.table}\0${context.rowId}\0${context.keyVersion}`,
    "utf8",
  );
}

export class CryptoBox {
  readonly #masterKey: Buffer;

  constructor(masterKeyBase64: string) {
    const key = Buffer.from(masterKeyBase64, "base64");
    if (key.length !== 32) {
      throw new Error("MASTER_KEY_BASE64 must decode to exactly 32 bytes");
    }
    this.#masterKey = key;
  }

  static generateMasterKey(): string {
    return randomBytes(32).toString("base64");
  }

  #deriveKey(purpose: string, installationId: string, version: number): Buffer {
    return Buffer.from(
      hkdfSync(
        "sha256",
        this.#masterKey,
        Buffer.from(installationId, "utf8"),
        Buffer.from(`ai-boyfriend-harness:${purpose}:v${version}`, "utf8"),
        32,
      ),
    );
  }

  sealText(plaintext: string, context: EncryptionContext): EncryptedValue {
    const nonce = randomBytes(12);
    const key = this.#deriveKey("content", context.installationId, context.keyVersion);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(contextBytes(context));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return { ciphertext, nonce, authTag: cipher.getAuthTag(), keyVersion: context.keyVersion };
  }

  openText(value: EncryptedValue, context: Omit<EncryptionContext, "keyVersion">): string {
    const fullContext = { ...context, keyVersion: value.keyVersion };
    const key = this.#deriveKey("content", context.installationId, value.keyVersion);
    const decipher = createDecipheriv("aes-256-gcm", key, value.nonce);
    decipher.setAAD(contextBytes(fullContext));
    decipher.setAuthTag(value.authTag);
    return Buffer.concat([decipher.update(value.ciphertext), decipher.final()]).toString("utf8");
  }

  sealJson(value: unknown, context: EncryptionContext): EncryptedValue {
    return this.sealText(JSON.stringify(value), context);
  }

  openJson<T>(value: EncryptedValue, context: Omit<EncryptionContext, "keyVersion">): T {
    return JSON.parse(this.openText(value, context)) as T;
  }

  keyedDigest(value: string, installationId: string, version = 1): Buffer {
    const key = this.#deriveKey("digest", installationId, version);
    return createHmac("sha256", key).update(value.normalize("NFKC").trim().toLowerCase()).digest();
  }

  publicDigest(value: string): Buffer {
    return createHash("sha256").update(value).digest();
  }
}
