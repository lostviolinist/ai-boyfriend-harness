import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { HarnessStore } from "../db/store.js";

const memoryUpdate = z.object({ text: z.string().trim().min(1).max(2_000), salience: z.number().min(0).max(1) });
const feedback = z.object({ rating: z.enum(["delightful", "irrelevant", "repetitive", "intrusive"]) });

export async function registerOwnerApi(app: FastifyInstance, store: HarnessStore): Promise<void> {
  app.get("/healthz", async (_request, reply) => {
    try {
      await store.getInstallation();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  app.get("/api/dashboard", async () => store.dashboardSummary());
  app.get("/api/messages", async () => store.listRecentMessages(100));
  app.get("/api/memories", async () => store.listMemories(true));
  app.get("/api/settings", async () => store.getSettings());
  app.post("/api/pause", async () => { await store.pause(null); return { ok: true }; });
  app.post("/api/resume", async () => { await store.resume(); return { ok: true }; });

  app.put<{ Params: { id: string } }>("/api/memories/:id", async (request) => {
    const input = memoryUpdate.parse(request.body);
    await store.updateMemory(request.params.id, input.text, input.salience);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/memories/:id/suppress", async (request) => {
    await store.suppressMemory(request.params.id, "Suppressed in the owner console");
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/memories/:id", async (request) => {
    await store.hardDeleteMemory(request.params.id);
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/messages/:id/feedback", async (request) => {
    const input = feedback.parse(request.body);
    await store.rateMessage(request.params.id, input.rating);
    return { ok: true };
  });

  app.get("/api/export", async (_request, reply) => {
    await store.audit("data.exported", "owner", "installation", store.installationId);
    return reply
      .header("content-disposition", `attachment; filename=companion-export-${new Date().toISOString().slice(0, 10)}.json`)
      .type("application/json")
      .send(await store.exportAll());
  });

  app.delete("/api/data", async (request, reply) => {
    if (request.headers["x-delete-confirmation"] !== "DELETE MY RELATIONSHIP DATA") {
      return reply.code(400).send({ error: "Exact deletion confirmation is required" });
    }
    await store.deleteAllRelationshipData();
    return { ok: true };
  });

  app.setErrorHandler((error, _request, reply) => {
    const code = error instanceof z.ZodError ? 400 : 500;
    void reply.code(code).send({ error: code === 400 ? "Invalid request" : "Operation failed" });
  });
}
