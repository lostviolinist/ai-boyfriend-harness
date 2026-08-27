import { describe, expect, it } from "vitest";
import { MemoryIndex } from "./memory-index.js";
import type { PlainMemory } from "../domain/types.js";

function memory(id: string, text: string, kind: PlainMemory["kind"] = "fact"): PlainMemory {
  const now = new Date();
  return { id, text, kind, confidence: 0.9, salience: 0.7, status: "active", sourceMessageIds: [], createdAt: now, updatedAt: now, lastUsedAt: null };
}

describe("MemoryIndex", () => {
  it("prefers relevant memories and active open threads", () => {
    const index = new MemoryIndex();
    index.replace([memory("music", "Joyce loves violin concertos"), memory("tea", "Joyce drinks tea"), memory("open", "Ask how the orchestra audition went", "open_thread")]);
    expect(index.search("How was that orchestra audition?", 2).map((item) => item.id)).toContain("open");
    expect(index.search("Which violin music?", 1)[0]?.id).toBe("music");
  });
});
