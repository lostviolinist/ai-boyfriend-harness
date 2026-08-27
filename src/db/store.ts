import { randomUUID } from "node:crypto";
import type { CryptoBox, EncryptedValue } from "../core/crypto.js";
import type {
  CompanionBoundaries,
  CompanionPersona,
  MemoryKind,
  PlainMemory,
  PlainMessage,
} from "../domain/types.js";
import type { DatabasePool } from "./client.js";

interface EncryptedRow {
  id: string;
  ciphertext: Buffer;
  nonce: Buffer;
  auth_tag: Buffer;
  key_version: number;
}

function encryptedFromRow(row: EncryptedRow): EncryptedValue {
  return {
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    authTag: row.auth_tag,
    keyVersion: row.key_version,
  };
}

export interface InstallationState {
  id: string;
  ownerPeerId: string | null;
  timezone: string;
  status: "onboarding" | "active" | "paused" | "disabled";
  lastTelegramCheckpoint: string | null;
  pausedUntil: Date | null;
}

export interface CompanionSettings {
  quietHourStart: number;
  quietHourEnd: number;
  dailyInitiativeCap: number;
  minimumInitiativeGapMinutes: number;
  maximumDailySpendUsd: number;
  persona: CompanionPersona;
  boundaries: CompanionBoundaries;
}

export interface NewMemory {
  kind: MemoryKind;
  text: string;
  topic: string;
  confidence: number;
  salience: number;
  sourceMessageIds: string[];
  supersedesId?: string;
}

export interface InitiativeJob {
  id: string;
  kind: string;
  runAt: Date;
  attemptCount: number;
  sendKey: string;
  sendCreatedAt: Date;
}

export class HarnessStore {
  constructor(
    private readonly pool: DatabasePool,
    private readonly crypto: CryptoBox,
    readonly installationId: string,
    private readonly keyVersion = 1,
  ) {}

  async ensureInstallation(timezone = "America/Los_Angeles"): Promise<void> {
    await this.pool.query(
      `insert into companion.installations(id, timezone)
       values ($1, $2)
       on conflict (id) do nothing`,
      [this.installationId, timezone],
    );
    await this.pool.query(
      `insert into companion.key_versions(installation_id, version, state)
       values ($1, $2, 'active')
       on conflict (installation_id, version) do nothing`,
      [this.installationId, this.keyVersion],
    );
  }

  async getInstallation(): Promise<InstallationState> {
    const result = await this.pool.query<{
      id: string;
      owner_peer_id: string | null;
      timezone: string;
      status: InstallationState["status"];
      last_telegram_checkpoint: string | null;
      paused_until: Date | null;
    }>(
      `select id, owner_peer_id, timezone, status, last_telegram_checkpoint, paused_until
       from companion.installations where id = $1`,
      [this.installationId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Installation is not initialized");
    return {
      id: row.id,
      ownerPeerId: row.owner_peer_id,
      timezone: row.timezone,
      status: row.status,
      lastTelegramCheckpoint: row.last_telegram_checkpoint,
      pausedUntil: row.paused_until,
    };
  }

  async pairOwner(peerId: string): Promise<void> {
    const result = await this.pool.query(
      `update companion.installations
       set owner_peer_id = $2, status = 'active', updated_at = now()
       where id = $1 and (owner_peer_id is null or owner_peer_id = $2)`,
      [this.installationId, peerId],
    );
    if (result.rowCount !== 1) throw new Error("This installation is already paired to another owner");
    await this.audit("owner.paired", "owner", "installation", this.installationId);
  }

  async updateCheckpoint(messageId: string): Promise<void> {
    await this.pool.query(
      `update companion.installations
       set last_telegram_checkpoint = greatest(coalesce(last_telegram_checkpoint, 0), $2::bigint), updated_at = now()
       where id = $1`,
      [this.installationId, messageId],
    );
  }

  async pause(until: Date | null): Promise<void> {
    await this.pool.query(
      `update companion.installations
       set status = 'paused', paused_until = $2, updated_at = now() where id = $1`,
      [this.installationId, until],
    );
    await this.audit("companion.paused", "owner", "installation", this.installationId, {
      until: until?.toISOString() ?? null,
    });
  }

  async resume(): Promise<void> {
    await this.pool.query(
      `update companion.installations
       set status = 'active', paused_until = null, updated_at = now() where id = $1`,
      [this.installationId],
    );
    await this.audit("companion.resumed", "owner", "installation", this.installationId);
  }

  async resumeIfDue(now = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `update companion.installations set status='active', paused_until=null, updated_at=now()
       where id=$1 and status='paused' and paused_until is not null and paused_until <= $2`,
      [this.installationId, now],
    );
    if (result.rowCount === 1) await this.audit("companion.auto_resumed", "system", "installation", this.installationId);
    return result.rowCount === 1;
  }

  async putSecret(name: string, value: string): Promise<void> {
    const prior = await this.pool.query<{ id: string }>(
      "select id from companion.runtime_secrets where installation_id = $1 and name = $2",
      [this.installationId, name],
    );
    const id = prior.rows[0]?.id ?? randomUUID();
    const sealed = this.crypto.sealText(value, {
      installationId: this.installationId,
      table: "runtime_secrets",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    await this.pool.query(
      `insert into companion.runtime_secrets
         (id, installation_id, name, ciphertext, nonce, auth_tag, key_version)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (installation_id, name) do update set
         ciphertext = excluded.ciphertext, nonce = excluded.nonce,
         auth_tag = excluded.auth_tag, key_version = excluded.key_version, updated_at = now()`,
      [id, this.installationId, name, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyVersion],
    );
  }

  async getSecret(name: string): Promise<string | null> {
    const result = await this.pool.query<EncryptedRow>(
      `select id, ciphertext, nonce, auth_tag, key_version
       from companion.runtime_secrets where installation_id = $1 and name = $2`,
      [this.installationId, name],
    );
    const row = result.rows[0];
    if (!row) return null;
    return this.crypto.openText(encryptedFromRow(row), {
      installationId: this.installationId,
      table: "runtime_secrets",
      rowId: row.id,
    });
  }

  async saveSettings(settings: CompanionSettings): Promise<void> {
    const persona = this.crypto.sealJson(settings.persona, {
      installationId: this.installationId,
      table: "companion_settings.persona",
      rowId: this.installationId,
      keyVersion: this.keyVersion,
    });
    const boundaries = this.crypto.sealJson(settings.boundaries, {
      installationId: this.installationId,
      table: "companion_settings.boundaries",
      rowId: this.installationId,
      keyVersion: this.keyVersion,
    });
    await this.pool.query(
      `insert into companion.companion_settings
         (installation_id, quiet_hour_start, quiet_hour_end, daily_initiative_cap,
          minimum_initiative_gap_minutes, maximum_daily_spend_usd,
          persona_ciphertext, persona_nonce, persona_auth_tag,
          boundaries_ciphertext, boundaries_nonce, boundaries_auth_tag, key_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       on conflict (installation_id) do update set
         quiet_hour_start=excluded.quiet_hour_start, quiet_hour_end=excluded.quiet_hour_end,
         daily_initiative_cap=excluded.daily_initiative_cap,
         minimum_initiative_gap_minutes=excluded.minimum_initiative_gap_minutes,
         maximum_daily_spend_usd=excluded.maximum_daily_spend_usd,
         persona_ciphertext=excluded.persona_ciphertext, persona_nonce=excluded.persona_nonce,
         persona_auth_tag=excluded.persona_auth_tag,
         boundaries_ciphertext=excluded.boundaries_ciphertext, boundaries_nonce=excluded.boundaries_nonce,
         boundaries_auth_tag=excluded.boundaries_auth_tag, key_version=excluded.key_version, updated_at=now()`,
      [
        this.installationId,
        settings.quietHourStart,
        settings.quietHourEnd,
        settings.dailyInitiativeCap,
        settings.minimumInitiativeGapMinutes,
        settings.maximumDailySpendUsd,
        persona.ciphertext,
        persona.nonce,
        persona.authTag,
        boundaries.ciphertext,
        boundaries.nonce,
        boundaries.authTag,
        this.keyVersion,
      ],
    );
    await this.audit("settings.updated", "owner", "installation", this.installationId);
  }

  async getSettings(): Promise<CompanionSettings | null> {
    const result = await this.pool.query<{
      quiet_hour_start: number;
      quiet_hour_end: number;
      daily_initiative_cap: number;
      minimum_initiative_gap_minutes: number;
      maximum_daily_spend_usd: string;
      persona_ciphertext: Buffer;
      persona_nonce: Buffer;
      persona_auth_tag: Buffer;
      boundaries_ciphertext: Buffer;
      boundaries_nonce: Buffer;
      boundaries_auth_tag: Buffer;
      key_version: number;
    }>("select * from companion.companion_settings where installation_id = $1", [this.installationId]);
    const row = result.rows[0];
    if (!row) return null;
    const baseContext = { installationId: this.installationId, rowId: this.installationId };
    const persona = this.crypto.openJson<CompanionPersona>(
      {
        ciphertext: row.persona_ciphertext,
        nonce: row.persona_nonce,
        authTag: row.persona_auth_tag,
        keyVersion: row.key_version,
      },
      { ...baseContext, table: "companion_settings.persona" },
    );
    const boundaries = this.crypto.openJson<CompanionBoundaries>(
      {
        ciphertext: row.boundaries_ciphertext,
        nonce: row.boundaries_nonce,
        authTag: row.boundaries_auth_tag,
        keyVersion: row.key_version,
      },
      { ...baseContext, table: "companion_settings.boundaries" },
    );
    return {
      quietHourStart: row.quiet_hour_start,
      quietHourEnd: row.quiet_hour_end,
      dailyInitiativeCap: row.daily_initiative_cap,
      minimumInitiativeGapMinutes: row.minimum_initiative_gap_minutes,
      maximumDailySpendUsd: Number(row.maximum_daily_spend_usd),
      persona,
      boundaries,
    };
  }

  async saveMessage(input: {
    telegramChatId: string;
    telegramMessageId: string;
    direction: "incoming" | "outgoing";
    text: string;
    sentAt: Date;
    replyToId?: string;
  }): Promise<string> {
    const id = randomUUID();
    const sealed = this.crypto.sealText(input.text, {
      installationId: this.installationId,
      table: "messages",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    const result = await this.pool.query<{ id: string }>(
      `insert into companion.messages
         (id, installation_id, telegram_chat_id, telegram_message_id, direction, reply_to_id,
          sent_at, ciphertext, nonce, auth_tag, key_version, content_digest)
       values ($1,$2,$3::bigint,$4::bigint,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (installation_id, telegram_chat_id, telegram_message_id)
       do update set telegram_message_id=excluded.telegram_message_id
       returning id`,
      [
        id,
        this.installationId,
        input.telegramChatId,
        input.telegramMessageId,
        input.direction,
        input.replyToId ?? null,
        input.sentAt,
        sealed.ciphertext,
        sealed.nonce,
        sealed.authTag,
        sealed.keyVersion,
        this.crypto.keyedDigest(input.text, this.installationId),
      ],
    );
    return result.rows[0]!.id;
  }

  async getIncomingMessageState(chatId: string, messageId: string): Promise<{ id: string; hasReply: boolean } | null> {
    const result = await this.pool.query<{ id: string; has_reply: boolean }>(
      `select incoming.id, exists(
         select 1 from companion.messages outgoing
         where outgoing.installation_id=$1 and outgoing.direction='outgoing' and outgoing.reply_to_id=incoming.id
       ) as has_reply
       from companion.messages incoming
       where incoming.installation_id=$1 and incoming.telegram_chat_id=$2::bigint
         and incoming.telegram_message_id=$3::bigint and incoming.direction='incoming'`,
      [this.installationId, chatId, messageId],
    );
    const row = result.rows[0];
    return row ? { id: row.id, hasReply: row.has_reply } : null;
  }

  async listRecentMessages(limit = 30): Promise<PlainMessage[]> {
    const result = await this.pool.query<EncryptedRow & {
      telegram_chat_id: string;
      telegram_message_id: string;
      direction: "incoming" | "outgoing";
      sent_at: Date;
      excluded_from_context: boolean;
    }>(
      `select id, telegram_chat_id, telegram_message_id, direction, sent_at,
              excluded_from_context, ciphertext, nonce, auth_tag, key_version
       from companion.messages where installation_id = $1
       order by sent_at desc limit $2`,
      [this.installationId, limit],
    );
    return result.rows.reverse().map((row) => ({
      id: row.id,
      telegramChatId: row.telegram_chat_id,
      telegramMessageId: row.telegram_message_id,
      direction: row.direction,
      sentAt: row.sent_at,
      excludedFromContext: row.excluded_from_context,
      text: this.crypto.openText(encryptedFromRow(row), {
        installationId: this.installationId,
        table: "messages",
        rowId: row.id,
      }),
    }));
  }

  async createMemory(input: NewMemory): Promise<PlainMemory | null> {
    const topicDigest = this.crypto.keyedDigest(input.topic, this.installationId);
    const suppressed = await this.pool.query(
      `select 1 from companion.memory_suppressions
       where installation_id = $1 and topic_digest = $2`,
      [this.installationId, topicDigest],
    );
    if (suppressed.rowCount) return null;

    const id = randomUUID();
    const sealed = this.crypto.sealText(input.text, {
      installationId: this.installationId,
      table: "memories",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      if (input.supersedesId) {
        await client.query(
          `update companion.memories set status='superseded', updated_at=now()
           where id=$1 and installation_id=$2`,
          [input.supersedesId, this.installationId],
        );
      }
      await client.query(
        `insert into companion.memories
           (id, installation_id, kind, confidence, salience, topic_digest,
            ciphertext, nonce, auth_tag, key_version, supersedes_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          this.installationId,
          input.kind,
          input.confidence,
          input.salience,
          topicDigest,
          sealed.ciphertext,
          sealed.nonce,
          sealed.authTag,
          sealed.keyVersion,
          input.supersedesId ?? null,
        ],
      );
      for (const sourceId of input.sourceMessageIds) {
        await client.query(
          `insert into companion.memory_sources(memory_id, message_id)
           values ($1,$2) on conflict do nothing`,
          [id, sourceId],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    const now = new Date();
    return {
      id,
      kind: input.kind,
      text: input.text,
      confidence: input.confidence,
      salience: input.salience,
      status: "active",
      sourceMessageIds: input.sourceMessageIds,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
    };
  }

  async listMemories(includeInactive = false): Promise<PlainMemory[]> {
    const result = await this.pool.query<EncryptedRow & {
      kind: MemoryKind;
      confidence: number;
      salience: number;
      status: PlainMemory["status"];
      created_at: Date;
      updated_at: Date;
      last_used_at: Date | null;
      source_ids: string[] | null;
    }>(
      `select m.id, m.kind, m.confidence, m.salience, m.status, m.created_at, m.updated_at,
              m.last_used_at, m.ciphertext, m.nonce, m.auth_tag, m.key_version,
              array_remove(array_agg(ms.message_id), null) as source_ids
       from companion.memories m
       left join companion.memory_sources ms on ms.memory_id=m.id
       where m.installation_id=$1 and ($2::boolean or m.status='active')
       group by m.id order by m.salience desc, m.updated_at desc`,
      [this.installationId, includeInactive],
    );
    return result.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      confidence: row.confidence,
      salience: row.salience,
      status: row.status,
      sourceMessageIds: row.source_ids ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at,
      text: this.crypto.openText(encryptedFromRow(row), {
        installationId: this.installationId,
        table: "memories",
        rowId: row.id,
      }),
    }));
  }

  async updateMemory(id: string, text: string, salience: number): Promise<void> {
    const sealed = this.crypto.sealText(text, {
      installationId: this.installationId,
      table: "memories",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    await this.pool.query(
      `update companion.memories set ciphertext=$3, nonce=$4, auth_tag=$5,
       key_version=$6, salience=$7, updated_at=now()
       where installation_id=$1 and id=$2 and status <> 'deleted'`,
      [this.installationId, id, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyVersion, salience],
    );
    await this.audit("memory.updated", "owner", "memory", id);
  }

  async rateMessage(messageId: string, rating: "delightful" | "irrelevant" | "repetitive" | "intrusive"): Promise<void> {
    await this.pool.query(
      `insert into companion.message_feedback(id,installation_id,message_id,rating)
       values ($1,$2,$3,$4) on conflict (installation_id,message_id,rating) do nothing`,
      [randomUUID(), this.installationId, messageId, rating],
    );
    await this.audit("message.rated", "owner", "message", messageId, { rating });
  }

  async suppressMemory(id: string, reason: string): Promise<void> {
    const row = await this.pool.query<{ topic_digest: Buffer | null }>(
      `select topic_digest from companion.memories where installation_id=$1 and id=$2`,
      [this.installationId, id],
    );
    const topicDigest = row.rows[0]?.topic_digest;
    if (!topicDigest) throw new Error("Memory not found");
    const suppressionId = randomUUID();
    const sealed = this.crypto.sealText(reason, {
      installationId: this.installationId,
      table: "memory_suppressions.reason",
      rowId: suppressionId,
      keyVersion: this.keyVersion,
    });
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into companion.memory_suppressions
         (id, installation_id, topic_digest, reason_ciphertext, reason_nonce, reason_auth_tag, key_version)
         values ($1,$2,$3,$4,$5,$6,$7) on conflict (installation_id, topic_digest) do nothing`,
        [suppressionId, this.installationId, topicDigest, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyVersion],
      );
      await client.query(
        `update companion.memories set status='suppressed', updated_at=now()
         where installation_id=$1 and topic_digest=$2`,
        [this.installationId, topicDigest],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    await this.audit("memory.suppressed", "owner", "memory", id);
  }

  async hardDeleteMemory(id: string): Promise<void> {
    await this.pool.query(
      `delete from companion.memories where installation_id=$1 and id=$2`,
      [this.installationId, id],
    );
    await this.audit("memory.deleted", "owner", "memory", id);
  }

  async saveRelationshipSnapshot(summary: string, promptVersion: string): Promise<void> {
    const id = randomUUID();
    const sealed = this.crypto.sealText(summary, {
      installationId: this.installationId,
      table: "relationship_snapshots",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    await this.pool.query(
      `insert into companion.relationship_snapshots
       (id,installation_id,prompt_version,ciphertext,nonce,auth_tag,key_version)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, this.installationId, promptVersion, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyVersion],
    );
  }

  async saveFictionalEvent(text: string, occurredAt = new Date()): Promise<string> {
    const id = randomUUID();
    const sealed = this.crypto.sealText(text, {
      installationId: this.installationId,
      table: "fictional_events",
      rowId: id,
      keyVersion: this.keyVersion,
    });
    await this.pool.query(
      `insert into companion.fictional_events
       (id,installation_id,occurred_at,ciphertext,nonce,auth_tag,key_version)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, this.installationId, occurredAt, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyVersion],
    );
    return id;
  }

  async listAvailableFictionalEvents(limit = 5): Promise<Array<{ id: string; text: string; occurredAt: Date }>> {
    const result = await this.pool.query<EncryptedRow & { occurred_at: Date }>(
      `select id,occurred_at,ciphertext,nonce,auth_tag,key_version
       from companion.fictional_events where installation_id=$1 and status='available'
       order by occurred_at desc limit $2`,
      [this.installationId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      occurredAt: row.occurred_at,
      text: this.crypto.openText(encryptedFromRow(row), {
        installationId: this.installationId,
        table: "fictional_events",
        rowId: row.id,
      }),
    }));
  }

  async markFictionalEventMentioned(id: string): Promise<void> {
    await this.pool.query(
      `update companion.fictional_events set status='mentioned', mentioned_at=now()
       where installation_id=$1 and id=$2`,
      [this.installationId, id],
    );
  }

  async ensureJob(input: { kind: string; runAt: Date; idempotencyKey: string; sendKey?: string; sendCreatedAt?: Date; payload?: unknown }): Promise<void> {
    const id = randomUUID();
    const sealed = input.payload === undefined
      ? null
      : this.crypto.sealJson(input.payload, {
          installationId: this.installationId,
          table: "initiative_jobs.payload",
          rowId: id,
          keyVersion: this.keyVersion,
        });
    await this.pool.query(
      `insert into companion.initiative_jobs
       (id,installation_id,kind,run_at,idempotency_key,send_key,send_created_at,
        payload_ciphertext,payload_nonce,payload_auth_tag,key_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (installation_id,idempotency_key) do nothing`,
      [
        id,
        this.installationId,
        input.kind,
        input.runAt,
        input.idempotencyKey,
        input.sendKey ?? input.idempotencyKey,
        input.sendCreatedAt ?? input.runAt,
        sealed?.ciphertext ?? null,
        sealed?.nonce ?? null,
        sealed?.authTag ?? null,
        this.keyVersion,
      ],
    );
  }

  async leaseDueJob(workerId: string, leaseSeconds = 120): Promise<InitiativeJob | null> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await client.query<{
        id: string;
        kind: string;
        run_at: Date;
        attempt_count: number;
        send_key: string;
        send_created_at: Date;
      }>(
        `select id,kind,run_at,attempt_count,send_key,send_created_at from companion.initiative_jobs
         where installation_id=$1
           and run_at <= now()
           and (status='pending' or (status='leased' and lease_expires_at < now()))
         order by run_at for update skip locked limit 1`,
        [this.installationId],
      );
      const row = result.rows[0];
      if (!row) {
        await client.query("commit");
        return null;
      }
      await client.query(
        `update companion.initiative_jobs set status='leased', lease_owner=$2,
         lease_expires_at=now()+make_interval(secs=>$3), attempt_count=attempt_count+1, updated_at=now()
         where id=$1`,
        [row.id, workerId, leaseSeconds],
      );
      await client.query("commit");
      return {
        id: row.id,
        kind: row.kind,
        runAt: row.run_at,
        attemptCount: row.attempt_count + 1,
        sendKey: row.send_key,
        sendCreatedAt: row.send_created_at,
      };
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async finishJob(id: string, status: "completed" | "skipped" | "failed", errorCode?: string): Promise<void> {
    await this.pool.query(
      `update companion.initiative_jobs set status=$3, lease_owner=null, lease_expires_at=null,
       last_error_code=$4, updated_at=now() where installation_id=$1 and id=$2`,
      [this.installationId, id, status, errorCode ?? null],
    );
  }

  async recordInitiativeDecision(input: {
    jobId: string;
    reasonCategory: string;
    status: "candidate" | "approved" | "rejected" | "sent" | "expired";
    candidate?: string;
    relevanceScore?: number;
    noveltyScore?: number;
    policyScore?: number;
    sentAt?: Date;
    sentMessageId?: string;
  }): Promise<string> {
    const id = randomUUID();
    const sealed = input.candidate === undefined
      ? null
      : this.crypto.sealText(input.candidate, {
          installationId: this.installationId,
          table: "initiative_decisions.candidate",
          rowId: id,
          keyVersion: this.keyVersion,
        });
    await this.pool.query(
      `insert into companion.initiative_decisions
       (id,installation_id,job_id,reason_category,status,relevance_score,novelty_score,policy_score,
        candidate_ciphertext,candidate_nonce,candidate_auth_tag,key_version,scheduled_at,sent_at,sent_message_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
               (select run_at from companion.initiative_jobs where id=$3),$13,$14)`,
      [
        id,
        this.installationId,
        input.jobId,
        input.reasonCategory,
        input.status,
        input.relevanceScore ?? null,
        input.noveltyScore ?? null,
        input.policyScore ?? null,
        sealed?.ciphertext ?? null,
        sealed?.nonce ?? null,
        sealed?.authTag ?? null,
        this.keyVersion,
        input.sentAt ?? null,
        input.sentMessageId ?? null,
      ],
    );
    return id;
  }

  async initiativeStats(timezone = "America/Los_Angeles"): Promise<{
    sentToday: number;
    lastSentAt: Date | null;
    latestUnansweredAt: Date | null;
    unansweredLastSevenDays: number;
  }> {
    const result = await this.pool.query<{
      sent_today: string;
      last_sent_at: Date | null;
      latest_unanswered_at: Date | null;
      unanswered: string;
    }>(
      `select
        count(*) filter (where status='sent' and
          (sent_at at time zone $2)::date = (now() at time zone $2)::date)::text as sent_today,
        max(sent_at) filter (where status='sent') as last_sent_at,
        max(sent_at) filter (where status='sent' and response_received_at is null) as latest_unanswered_at,
        count(*) filter (where status='sent' and response_received_at is null and sent_at >= now()-interval '7 days')::text as unanswered
       from companion.initiative_decisions where installation_id=$1`,
      [this.installationId, timezone],
    );
    const row = result.rows[0]!;
    return {
      sentToday: Number(row.sent_today),
      lastSentAt: row.last_sent_at,
      latestUnansweredAt: row.latest_unanswered_at,
      unansweredLastSevenDays: Number(row.unanswered),
    };
  }

  async markLatestInitiativeResponded(at = new Date()): Promise<void> {
    await this.pool.query(
      `update companion.initiative_decisions set response_received_at=$2
       where id=(select id from companion.initiative_decisions
                 where installation_id=$1 and status='sent' and response_received_at is null
                 order by sent_at desc limit 1)`,
      [this.installationId, at],
    );
  }

  async getLatestRelationshipSnapshot(): Promise<string | null> {
    const result = await this.pool.query<EncryptedRow>(
      `select id,ciphertext,nonce,auth_tag,key_version from companion.relationship_snapshots
       where installation_id=$1 order by created_at desc limit 1`,
      [this.installationId],
    );
    const row = result.rows[0];
    return row
      ? this.crypto.openText(encryptedFromRow(row), {
          installationId: this.installationId,
          table: "relationship_snapshots",
          rowId: row.id,
        })
      : null;
  }

  async recordModelRun(input: {
    purpose: string;
    model: string;
    provider?: string | undefined;
    promptTokens?: number | undefined;
    completionTokens?: number | undefined;
    costUsd?: number | undefined;
    latencyMs: number;
    status: string;
    errorCode?: string | undefined;
    traceId: string;
    promptHash: Buffer;
  }): Promise<void> {
    await this.pool.query(
      `insert into companion.model_runs
       (id,installation_id,purpose,model,provider,prompt_tokens,completion_tokens,cost_usd,
        latency_ms,status,error_code,trace_id,prompt_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        randomUUID(),
        this.installationId,
        input.purpose,
        input.model,
        input.provider ?? null,
        input.promptTokens ?? null,
        input.completionTokens ?? null,
        input.costUsd ?? null,
        input.latencyMs,
        input.status,
        input.errorCode ?? null,
        input.traceId,
        input.promptHash,
      ],
    );
  }

  async dailySpend(): Promise<number> {
    const result = await this.pool.query<{ total: string }>(
      `select coalesce(sum(cost_usd),0)::text as total from companion.model_runs
       where installation_id=$1 and created_at >= date_trunc('day', now())`,
      [this.installationId],
    );
    return Number(result.rows[0]?.total ?? 0);
  }

  async audit(
    eventType: string,
    actor: string,
    targetType?: string,
    targetId?: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.pool.query(
      `insert into companion.audit_events
       (id,installation_id,event_type,actor,target_type,target_id,metadata)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), this.installationId, eventType, actor, targetType ?? null, targetId ?? null, metadata],
    );
  }

  async dashboardSummary(): Promise<Record<string, unknown>> {
    const [installation, memoryCount, messageCount, recentRuns] = await Promise.all([
      this.getInstallation(),
      this.pool.query<{ count: string }>(
        "select count(*)::text as count from companion.memories where installation_id=$1 and status='active'",
        [this.installationId],
      ),
      this.pool.query<{ count: string }>(
        "select count(*)::text as count from companion.messages where installation_id=$1",
        [this.installationId],
      ),
      this.pool.query(
        `select purpose,model,provider,prompt_tokens,completion_tokens,cost_usd,latency_ms,status,created_at
         from companion.model_runs where installation_id=$1 order by created_at desc limit 20`,
        [this.installationId],
      ),
    ]);
    return {
      installation,
      activeMemoryCount: Number(memoryCount.rows[0]?.count ?? 0),
      messageCount: Number(messageCount.rows[0]?.count ?? 0),
      dailySpendUsd: await this.dailySpend(),
      recentModelRuns: recentRuns.rows,
    };
  }

  async exportAll(): Promise<Record<string, unknown>> {
    return {
      exportedAt: new Date().toISOString(),
      installation: await this.getInstallation(),
      settings: await this.getSettings(),
      messages: await this.listRecentMessages(100_000),
      memories: await this.listMemories(true),
      relationship: await this.getLatestRelationshipSnapshot(),
    };
  }

  async deleteAllRelationshipData(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      for (const table of [
        "memory_suppressions",
        "message_feedback",
        "companion_settings",
        "relationship_snapshots",
        "fictional_events",
        "initiative_decisions",
        "initiative_jobs",
        "conversation_episodes",
        "memories",
        "messages",
        "model_runs",
      ]) {
        await client.query(`delete from companion.${table} where installation_id=$1`, [this.installationId]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    await this.audit("data.deleted_all", "owner", "installation", this.installationId);
  }
}
