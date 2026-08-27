import { describe, expect, it } from "vitest";
import { CryptoBox } from "./crypto.js";

const installationId = "ad6fcab8-9168-48f9-a770-a8ef3ab4353c";
const context = { installationId, table: "messages", rowId: "79eb0722-d9fa-493e-95d5-e486da8c51b4", keyVersion: 1 };

describe("CryptoBox", () => {
  it("round trips while using a fresh nonce", () => {
    const box = new CryptoBox(CryptoBox.generateMasterKey());
    const first = box.sealText("a private thought", context);
    const second = box.sealText("a private thought", context);
    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(box.openText(first, context)).toBe("a private thought");
  });

  it("detects tampering, wrong context, and a wrong key", () => {
    const box = new CryptoBox(CryptoBox.generateMasterKey());
    const sealed = box.sealText("do not reveal me", context);
    sealed.ciphertext[0] ^= 1;
    expect(() => box.openText(sealed, context)).toThrow();
    const intact = box.sealText("do not reveal me", context);
    expect(() => box.openText(intact, { ...context, rowId: "different" })).toThrow();
    expect(() => new CryptoBox(CryptoBox.generateMasterKey()).openText(intact, context)).toThrow();
  });
});
