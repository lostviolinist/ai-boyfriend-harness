export type MemoryKind =
  | "fact"
  | "preference"
  | "episode"
  | "open_thread"
  | "ritual"
  | "boundary"
  | "fictional";

export type MessageDirection = "incoming" | "outgoing";

export interface PlainMessage {
  id: string;
  telegramChatId: string;
  telegramMessageId: string;
  direction: MessageDirection;
  text: string;
  sentAt: Date;
  excludedFromContext: boolean;
}

export interface PlainMemory {
  id: string;
  kind: MemoryKind;
  text: string;
  confidence: number;
  salience: number;
  status: "active" | "superseded" | "suppressed" | "deleted";
  sourceMessageIds: string[];
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

export interface CompanionPersona {
  name: string;
  age: number;
  pronouns: string;
  voice: string;
  humor: string;
  tastes: string[];
  affectionStyle: string;
  fictionalWorld: string;
}

export interface CompanionBoundaries {
  flirtLevel: "gentle" | "playful" | "romantic";
  forbiddenTopics: string[];
  explicitSexualContent: false;
  prohibitDependencyClaims: true;
  prohibitJealousy: true;
  prohibitConsciousnessClaims: true;
}

export interface IncomingTransportMessage {
  chatId: string;
  messageId: string;
  senderId: string;
  text: string;
  sentAt: Date;
  isPrivate: boolean;
  isOutgoing: boolean;
}

export interface SentTransportMessage {
  chatId: string;
  messageId: string;
  text: string;
  sentAt: Date;
}

export interface TransportAdapter {
  start(onMessage: (message: IncomingTransportMessage) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string, idempotency?: { key: string; createdAt: Date; replyToMessageId?: string }): Promise<SentTransportMessage>;
  setTyping(chatId: string, active: boolean): Promise<void>;
  getRecentMessages(chatId: string, afterMessageId?: string): Promise<IncomingTransportMessage[]>;
}

export interface ModelUsage {
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  costUsd?: number | undefined;
  provider?: string | undefined;
}

export interface ModelResult<T> {
  value: T;
  model: string;
  usage: ModelUsage;
  latencyMs: number;
}

export interface ModelAdapter {
  generateText(input: {
    model: string;
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    maxTokens?: number;
  }): Promise<ModelResult<string>>;
  generateObject<T>(input: {
    model: string;
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    schemaName: string;
    schema: Record<string, unknown>;
    parse: (value: unknown) => T;
  }): Promise<ModelResult<T>>;
}
