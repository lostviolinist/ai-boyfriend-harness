import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterAdapter } from "./openrouter.js";

describe("OpenRouterAdapter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires ZDR and denied data collection on every request", async () => {
    let requestBody: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ model: "test", provider: "eligible", choices: [{ message: { content: "hello" } }], usage: {} }), { status: 200 });
    }));
    const adapter = new OpenRouterAdapter("secret", "https://example.invalid");
    await adapter.generateText({ model: "test", system: "safe", messages: [] });
    expect(requestBody.provider).toEqual({ zdr: true, data_collection: "deny", require_parameters: true });
  });

  it("fails closed when routing rejects the privacy requirements", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no eligible provider", { status: 404 })));
    const adapter = new OpenRouterAdapter("secret", "https://example.invalid");
    await expect(adapter.generateText({ model: "test", system: "safe", messages: [] })).rejects.toMatchObject({ code: "http_404" });
  });
});
