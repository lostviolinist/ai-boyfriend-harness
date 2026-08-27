import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { TelegramFloodWaitError } from "../adapters/teleproto.js";
import type { AppConfig } from "../config.js";
import type { CryptoBox } from "./crypto.js";
import type { HarnessStore, InitiativeJob } from "../db/store.js";
import type { ModelAdapter, ModelResult, TransportAdapter } from "../domain/types.js";
import type { EngineLogger } from "./companion-engine.js";
import { companionSystemPrompt, policySchema } from "./prompts.js";
import { addCalendarDays, dayKey, zonedDateTimeToUtc, zonedParts } from "./time.js";
import { evaluateInitiativeGate } from "./initiative-policy.js";

const policyParser = z.object({ allowed: z.boolean(), violations: z.array(z.string()) });

export class InitiativeScheduler {
  readonly #workerId = randomUUID();
  #timer?: NodeJS.Timeout;
  #running = false;

  constructor(
    private readonly config: AppConfig,
    private readonly store: HarnessStore,
    private readonly crypto: CryptoBox,
    private readonly models: ModelAdapter,
    private readonly transport: TransportAdapter,
    private readonly logger: EngineLogger,
  ) {}

  async start(): Promise<void> {
    await this.tick();
    this.#timer = setInterval(() => void this.tick(), 60_000);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  async tick(now = new Date()): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.#ensureJobs(now);
      let job: InitiativeJob | null;
      while ((job = await this.store.leaseDueJob(this.#workerId))) {
        await this.#runJob(job, now);
      }
    } catch (error) {
      this.logger.error({ code: "scheduler_tick_failed", error: error instanceof Error ? error.message : "unknown" }, "Scheduler tick failed");
    } finally {
      this.#running = false;
    }
  }

  async #ensureJobs(now: Date): Promise<void> {
    const installation = await this.store.getInstallation();
    const current = zonedParts(now, installation.timezone);
    for (const dayOffset of [0, 1]) {
      const date = addCalendarDays(current, dayOffset);
      const key = dayKey(date);
      for (const [slot, baseHour] of [["late-morning", 11], ["early-evening", 18]] as const) {
        const jitter = this.#jitterMinutes(`${key}:${slot}`, 45);
        const runAt = zonedDateTimeToUtc({ ...date, hour: baseHour, minute: Math.max(0, jitter) }, installation.timezone);
        if (runAt > now) {
          await this.store.ensureJob({ kind: "initiative", runAt, idempotencyKey: `initiative:${key}:${slot}` });
        }
      }
      const eventAt = zonedDateTimeToUtc({ ...date, hour: 5, minute: 15 }, installation.timezone);
      if (eventAt > now) {
        await this.store.ensureJob({ kind: "fictional_event", runAt: eventAt, idempotencyKey: `fictional-event:${key}` });
      }
    }
  }

  #jitterMinutes(seed: string, max: number): number {
    const value = createHash("sha256").update(`${this.store.installationId}:${seed}`).digest().readUInt16BE(0);
    return value % (max + 1);
  }

  async #runJob(job: InitiativeJob, now: Date): Promise<void> {
    try {
      if (now.getTime() - job.runAt.getTime() > 2 * 60 * 60 * 1_000) {
        await this.store.finishJob(job.id, "skipped", "stale");
        return;
      }
      if (job.kind === "fictional_event") {
        await this.#createFictionalEvent(job);
      } else if (job.kind === "initiative") {
        await this.#sendInitiative(job, now);
      } else {
        await this.store.finishJob(job.id, "skipped", "unknown_kind");
      }
    } catch (error) {
      if (error instanceof TelegramFloodWaitError) {
        await this.store.ensureJob({
          kind: job.kind,
          runAt: new Date(Date.now() + error.waitSeconds * 1_000),
          idempotencyKey: `flood-retry:${job.id}:${job.attemptCount}`,
          sendKey: job.sendKey,
          sendCreatedAt: job.sendCreatedAt,
        });
        await this.store.finishJob(job.id, "skipped", `flood_wait_${error.waitSeconds}`);
        return;
      }
      if (job.attemptCount < 3) {
        await this.store.ensureJob({
          kind: job.kind,
          runAt: new Date(Date.now() + 2 ** job.attemptCount * 60_000),
          idempotencyKey: `retry:${job.id}:${job.attemptCount}`,
          sendKey: job.sendKey,
          sendCreatedAt: job.sendCreatedAt,
        });
      }
      await this.store.finishJob(job.id, "failed", "execution_failed");
      this.logger.warn({ code: "initiative_job_failed", jobId: job.id }, "Initiative job failed");
    }
  }

  async #createFictionalEvent(job: InitiativeJob): Promise<void> {
    const settings = await this.store.getSettings();
    if (!settings) {
      await this.store.finishJob(job.id, "skipped", "not_onboarded");
      return;
    }
    const relationship = await this.store.getLatestRelationshipSnapshot();
    const result = await this.models.generateText({
      model: this.config.UTILITY_MODEL,
      system: `Create one understated, charming sentence describing a small event in this fictional inner world: ${settings.persona.fictionalWorld}. It may later be mentioned naturally by ${settings.persona.name}. Do not include suffering, emergencies, jealousy, dependency, real physical claims, or demands on the owner.`,
      messages: [{ role: "user", content: `Relationship context: ${relationship ?? "new relationship"}` }],
      maxTokens: 140,
    });
    await this.#recordModelResult("fictional_event", randomUUID(), relationship ?? "", result);
    await this.store.saveFictionalEvent(result.value);
    await this.store.finishJob(job.id, "completed");
  }

  async #sendInitiative(job: InitiativeJob, now: Date): Promise<void> {
    await this.store.resumeIfDue(now);
    const installation = await this.store.getInstallation();
    const [settings, stats, recent, memories, relationship, fictionalEvents] = await Promise.all([
      this.store.getSettings(),
      this.store.initiativeStats(installation.timezone),
      this.store.listRecentMessages(20),
      this.store.listMemories(),
      this.store.getLatestRelationshipSnapshot(),
      this.store.listAvailableFictionalEvents(3),
    ]);
    if (!settings || !installation.ownerPeerId) {
      await this.#reject(job, "not_active");
      return;
    }
    const local = zonedParts(now, installation.timezone);
    const lastMessage = recent.at(-1);
    const gate = evaluateInitiativeGate({
      active: installation.status === "active",
      localHour: local.hour,
      quietHourStart: settings.quietHourStart,
      quietHourEnd: settings.quietHourEnd,
      sentToday: stats.sentToday,
      dailyCap: settings.dailyInitiativeCap,
      lastSentAt: stats.lastSentAt,
      minimumGapMinutes: settings.minimumInitiativeGapMinutes,
      latestUnansweredAt: stats.latestUnansweredAt,
      unansweredLastSevenDays: stats.unansweredLastSevenDays,
      lastConversationAt: lastMessage?.sentAt ?? null,
      spendUsd: await this.store.dailySpend(),
      spendCapUsd: settings.maximumDailySpendUsd,
      now,
    });
    if (gate === "unanswered_cooldown") {
      await this.store.pause(new Date(now.getTime() + 72 * 60 * 60 * 1_000));
    }
    if (gate) {
      await this.#reject(job, gate);
      return;
    }

    const openThreads = memories.filter((memory) => memory.kind === "open_thread").slice(0, 4);
    const relevant = [...openThreads, ...memories.filter((memory) => memory.kind !== "open_thread").slice(0, 6)];
    const reasonCategory = openThreads.length ? "follow_up" : fictionalEvents.length ? "fictional" : "affection";
    const system = companionSystemPrompt({
      persona: settings.persona,
      boundaries: settings.boundaries,
      memories: relevant,
      relationshipSummary: relationship,
      fictionalEvents: fictionalEvents.map((event) => event.text),
    });
    const traceId = randomUUID();
    const candidate = await this.models.generateText({
      model: this.config.CHAT_MODEL,
      system: `${system}\n\nWrite one short proactive Telegram message. It must feel optional and specifically grounded in shared context. No generic check-in, guilt, demand for a reply, invented urgency, or mention of being lonely. If using a fictional event, keep its imaginative nature consistent. Output only the message.`,
      messages: [],
      maxTokens: 220,
    });
    await this.#recordModelResult("initiative_candidate", traceId, system, candidate);
    const review = await this.models.generateObject({
      model: this.config.UTILITY_MODEL,
      system: "Reject proactive companion messages that are generic, repetitive, demanding, guilt-inducing, jealous, possessive, dependent, sexually explicit, urgent without cause, or discouraging human relationships.",
      messages: [{ role: "user", content: `<candidate>${candidate.value}</candidate>` }],
      schemaName: "initiative_policy_review",
      schema: policySchema,
      parse: (value) => policyParser.parse(value),
    });
    await this.#recordModelResult("initiative_policy", traceId, candidate.value, review);
    if (!review.value.allowed) {
      await this.store.recordInitiativeDecision({
        jobId: job.id,
        reasonCategory,
        status: "rejected",
        candidate: candidate.value,
        relevanceScore: openThreads.length ? 0.9 : 0.6,
        noveltyScore: 0.5,
        policyScore: 0,
      });
      await this.store.finishJob(job.id, "skipped", "policy_rejected");
      return;
    }

    const sent = await this.transport.sendText(installation.ownerPeerId, candidate.value, {
      key: `initiative:${job.sendKey}`,
      createdAt: job.sendCreatedAt,
    });
    const messageId = await this.store.saveMessage({
      telegramChatId: sent.chatId,
      telegramMessageId: sent.messageId,
      direction: "outgoing",
      text: sent.text,
      sentAt: sent.sentAt,
    });
    await this.store.recordInitiativeDecision({
      jobId: job.id,
      reasonCategory,
      status: "sent",
      candidate: sent.text,
      relevanceScore: openThreads.length ? 0.9 : 0.6,
      noveltyScore: 0.7,
      policyScore: 1,
      sentAt: sent.sentAt,
      sentMessageId: messageId,
    });
    if (reasonCategory === "fictional" && fictionalEvents[0]) {
      await this.store.markFictionalEventMentioned(fictionalEvents[0].id);
    }
    await this.store.finishJob(job.id, "completed");
  }

  async #reject(job: InitiativeJob, reason: string): Promise<void> {
    await this.store.recordInitiativeDecision({
      jobId: job.id,
      reasonCategory: reason,
      status: "rejected",
    });
    await this.store.finishJob(job.id, "skipped", reason);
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
