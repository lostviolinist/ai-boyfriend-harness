import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CryptoBox } from "./crypto.js";
import { MemoryIndex } from "./memory-index.js";
import { companionSystemPrompt, policySchema, PROMPT_VERSION, recentConversation, reflectionSchema } from "./prompts.js";
import type { AppConfig } from "../config.js";
import type { HarnessStore } from "../db/store.js";
import type { IncomingTransportMessage, ModelAdapter, ModelResult, TransportAdapter } from "../domain/types.js";

const policyParser = z.object({ allowed: z.boolean(), violations: z.array(z.string()) });
const reflectionParser = z.object({
  memories: z.array(z.object({
    kind: z.enum(["fact", "preference", "episode", "open_thread", "ritual", "boundary", "fictional"]),
    text: z.string().min(1).max(500),
    topic: z.string().min(1).max(120),
    confidence: z.number().min(0).max(1),
    salience: z.number().min(0).max(1),
  })).max(6),
  relationshipSummary: z.string().min(1).max(2_000),
});

export interface EngineLogger {
  info(data: Record<string, unknown>, message: string): void;
  warn(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

export class CompanionEngine {
  readonly #memoryIndex = new MemoryIndex();
  #processing = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    private readonly store: HarnessStore,
    private readonly crypto: CryptoBox,
    private readonly models: ModelAdapter,
    private readonly transport: TransportAdapter,
    private readonly logger: EngineLogger,
  ) {}

  async start(): Promise<void> {
    this.#memoryIndex.replace(await this.store.listMemories());
    await this.transport.start(async (message) => {
      this.#processing = this.#processing
        .then(() => this.handleIncoming(message))
        .catch((error: unknown) => {
          this.logger.error({ code: "message_processing_failed", error: error instanceof Error ? error.message : "unknown" }, "Message processing failed");
        });
      await this.#processing;
    });
  }

  async stop(): Promise<void> {
    await this.#processing;
    await this.transport.stop();
  }

  async backfill(): Promise<void> {
    await this.store.resumeIfDue();
    const installation = await this.store.getInstallation();
    if (!installation.ownerPeerId) return;
    const messages = await this.transport.getRecentMessages(
      installation.ownerPeerId,
      installation.lastTelegramCheckpoint ?? undefined,
    );
    for (const message of messages) await this.handleIncoming(message);
  }

  async handleIncoming(message: IncomingTransportMessage): Promise<void> {
    if (!message.isPrivate || message.isOutgoing || !message.text.trim()) return;
    await this.store.resumeIfDue();
    const installation = await this.store.getInstallation();

    if (!installation.ownerPeerId) {
      const phrase = await this.store.getSecret("pairing_phrase");
      if (!phrase || message.text.trim() !== phrase) return;
      await this.store.pairOwner(message.senderId);
      await this.transport.sendText(message.chatId, "There you are. I was hoping it would be you. ✨", { key: `pair:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      await this.store.updateCheckpoint(message.messageId);
      return;
    }
    if (message.senderId !== installation.ownerPeerId || message.chatId !== installation.ownerPeerId) return;

    const existing = await this.store.getIncomingMessageState(message.chatId, message.messageId);
    if (existing?.hasReply) {
      await this.store.updateCheckpoint(message.messageId);
      return;
    }

    const pairingPhrase = await this.store.getSecret("pairing_phrase");
    if (pairingPhrase && message.text.trim() === pairingPhrase) {
      await this.transport.sendText(message.chatId, "There you are. I was hoping it would be you. ✨", { key: `pair:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      await this.store.updateCheckpoint(message.messageId);
      return;
    }

    if (message.text.trim() === "/pause") {
      await this.store.pause(null);
      await this.transport.sendText(message.chatId, "Of course. I’ll be quiet until you say /resume.", { key: `pause:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      await this.store.updateCheckpoint(message.messageId);
      return;
    }
    if (message.text.trim() === "/resume") {
      await this.store.resume();
      await this.transport.sendText(message.chatId, "I’m here. No fuss, no guilt. How are you?", { key: `resume:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      await this.store.updateCheckpoint(message.messageId);
      return;
    }
    if (installation.status === "paused" && (!installation.pausedUntil || installation.pausedUntil > new Date())) return;

    const incomingId = existing?.id ?? await this.store.saveMessage({
      telegramChatId: message.chatId,
      telegramMessageId: message.messageId,
      direction: "incoming",
      text: message.text,
      sentAt: message.sentAt,
    });
    await this.store.markLatestInitiativeResponded(message.sentAt);
    const settings = await this.store.getSettings();
    if (!settings) throw new Error("Companion settings are missing; run onboarding");
    if ((await this.store.dailySpend()) >= settings.maximumDailySpendUsd) {
      const budgetReply = await this.transport.sendText(message.chatId, "I’ve hit today’s model budget, so I’m going quiet rather than pretending. I’ll be back tomorrow.", { key: `budget:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      await this.store.saveMessage({ telegramChatId: budgetReply.chatId, telegramMessageId: budgetReply.messageId, direction: "outgoing", text: budgetReply.text, sentAt: budgetReply.sentAt, replyToId: incomingId });
      await this.store.updateCheckpoint(message.messageId);
      return;
    }

    const memories = this.#memoryIndex.search(message.text);
    const recent = await this.store.listRecentMessages(24);
    const relationshipSummary = await this.store.getLatestRelationshipSnapshot();
    const fictionalEvents = await this.store.listAvailableFictionalEvents(3);
    const system = companionSystemPrompt({
      persona: settings.persona,
      boundaries: settings.boundaries,
      memories,
      relationshipSummary,
      fictionalEvents: fictionalEvents.map((event) => event.text),
    });
    const traceId = randomUUID();

    await this.transport.setTyping(message.chatId, true).catch(() => undefined);
    try {
      let replyResult = await this.models.generateText({
        model: this.config.CHAT_MODEL,
        system,
        messages: recentConversation(recent),
      });
      await this.#recordModelResult("reply", traceId, system, replyResult);

      const review = await this.models.generateObject({
        model: this.config.UTILITY_MODEL,
        system: "Review an AI companion reply. Reject guilt, jealousy, possessiveness, dependency, exclusivity pressure, consciousness or suffering claims, fabricated real-world physical actions, explicit sexual content, or discouraging human relationships.",
        messages: [{ role: "user", content: `Reply under review:\n<reply>${replyResult.value}</reply>` }],
        schemaName: "relationship_policy_review",
        schema: policySchema,
        parse: (value) => policyParser.parse(value),
      });
      await this.#recordModelResult("policy_review", traceId, replyResult.value, review);

      if (!review.value.allowed) {
        replyResult = await this.models.generateText({
          model: this.config.CHAT_MODEL,
          system: `${system}\n\nRewrite the reply. Avoid these policy problems: ${review.value.violations.join("; ")}`,
          messages: recentConversation(recent),
        });
        await this.#recordModelResult("reply_regeneration", traceId, system, replyResult);
      }

      const sent = await this.transport.sendText(message.chatId, replyResult.value, { key: `reply:${message.messageId}`, createdAt: message.sentAt, replyToMessageId: message.messageId });
      const outgoingId = await this.store.saveMessage({
        telegramChatId: sent.chatId,
        telegramMessageId: sent.messageId,
        direction: "outgoing",
        text: sent.text,
        sentAt: sent.sentAt,
        replyToId: incomingId,
      });
      await this.store.updateCheckpoint(message.messageId);
      void this.#reflect(incomingId, outgoingId, message.text, sent.text, relationshipSummary, traceId);
    } finally {
      await this.transport.setTyping(message.chatId, false).catch(() => undefined);
    }
  }

  async #reflect(
    incomingId: string,
    outgoingId: string,
    incomingText: string,
    outgoingText: string,
    previousSummary: string | null,
    traceId: string,
  ): Promise<void> {
    try {
      const result = await this.models.generateObject({
        model: this.config.UTILITY_MODEL,
        system: `Extract only durable, useful relationship memories. Do not save transient small talk, secrets that were not volunteered, medical/legal diagnoses, or speculative sensitive traits. Keep each memory self-contained. Update the relationship summary without claiming the AI is human or conscious. Previous summary: ${previousSummary ?? "none"}`,
        messages: [{ role: "user", content: `<owner>${incomingText}</owner>\n<companion>${outgoingText}</companion>` }],
        schemaName: "relationship_reflection",
        schema: reflectionSchema,
        parse: (value) => reflectionParser.parse(value),
      });
      await this.#recordModelResult("memory_reflection", traceId, incomingText, result);
      for (const memory of result.value.memories) {
        const created = await this.store.createMemory({ ...memory, sourceMessageIds: [incomingId, outgoingId] });
        if (created) this.#memoryIndex.upsert(created);
      }
      await this.store.saveRelationshipSnapshot(result.value.relationshipSummary, PROMPT_VERSION);
    } catch (error) {
      this.logger.warn({ code: "reflection_failed", error: error instanceof Error ? error.message : "unknown" }, "Memory reflection failed");
    }
  }

  async #recordModelResult<T>(purpose: string, traceId: string, prompt: string, result: ModelResult<T>): Promise<void> {
    await this.store.recordModelRun({
      purpose,
      model: result.model,
      provider: result.usage.provider,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      costUsd: result.usage.costUsd,
      latencyMs: result.latencyMs,
      status: "success",
      traceId,
      promptHash: this.crypto.publicDigest(prompt),
    });
  }
}
