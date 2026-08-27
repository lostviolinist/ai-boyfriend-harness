import type { PlainMemory } from "../domain/types.js";

function terms(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((term) => term.length > 2),
  );
}

export class MemoryIndex {
  #memories = new Map<string, PlainMemory>();

  replace(memories: PlainMemory[]): void {
    this.#memories = new Map(memories.filter((memory) => memory.status === "active").map((memory) => [memory.id, memory]));
  }

  upsert(memory: PlainMemory): void {
    if (memory.status === "active") this.#memories.set(memory.id, memory);
    else this.#memories.delete(memory.id);
  }

  remove(id: string): void {
    this.#memories.delete(id);
  }

  search(query: string, limit = 10): PlainMemory[] {
    const queryTerms = terms(query);
    const now = Date.now();
    return [...this.#memories.values()]
      .map((memory) => {
        const memoryTerms = terms(memory.text);
        const overlap = [...queryTerms].filter((term) => memoryTerms.has(term)).length;
        const lexical = queryTerms.size ? overlap / queryTerms.size : 0;
        const ageDays = Math.max(0, (now - memory.updatedAt.getTime()) / 86_400_000);
        const recency = 1 / (1 + ageDays / 30);
        const openThreadBoost = memory.kind === "open_thread" ? 0.15 : 0;
        return { memory, score: lexical * 0.55 + memory.salience * 0.3 + recency * 0.15 + openThreadBoost };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ memory }) => memory);
  }

  all(): PlainMemory[] {
    return [...this.#memories.values()];
  }
}
