import { createHash } from "node:crypto";
import { Api, TelegramClient, events, helpers, sessions } from "teleproto";
import type {
  IncomingTransportMessage,
  SentTransportMessage,
  TransportAdapter,
} from "../domain/types.js";

export class TelegramFloodWaitError extends Error {
  constructor(readonly waitSeconds: number) {
    super(`Telegram requested a ${waitSeconds}-second flood wait`);
  }
}

function normalizeTelegramError(error: unknown): never {
  if (error && typeof error === "object" && "seconds" in error && typeof error.seconds === "number") {
    throw new TelegramFloodWaitError(error.seconds);
  }
  throw error;
}

export class TeleprotoAdapter implements TransportAdapter {
  readonly #session: sessions.StringSession;
  readonly #client: TelegramClient<sessions.StringSession>;
  #handler?: (event: events.NewMessageEvent) => Promise<void>;
  #eventBuilder?: events.NewMessage;

  constructor(
    session: string,
    apiId: number,
    apiHash: string,
    private readonly onSessionChanged?: (session: string) => Promise<void>,
  ) {
    this.#session = new sessions.StringSession(session);
    this.#client = new TelegramClient(this.#session, apiId, apiHash, {
      connectionRetries: 5,
      retryDelay: 1_000,
      autoReconnect: true,
      floodSleepThreshold: 0,
    });
  }

  async start(onMessage: (message: IncomingTransportMessage) => Promise<void>): Promise<void> {
    try {
      await this.#client.connect();
      if (!(await this.#client.checkAuthorization())) {
        throw new Error("Telegram session is not authorized; run onboarding again");
      }
      const currentSession = this.#session.save();
      if (this.onSessionChanged) await this.onSessionChanged(currentSession);
      this.#handler = async (event: events.NewMessageEvent) => {
        const message = event.message;
        const chatId = message.chatId?.toString();
        const senderId = message.senderId?.toString();
        if (!chatId || !senderId) return;
        await onMessage({
          chatId,
          messageId: String(message.id),
          senderId,
          text: message.message ?? "",
          sentAt: new Date(message.date * 1_000),
          isPrivate: message.isPrivate === true,
          isOutgoing: message.out === true,
        });
      };
      this.#eventBuilder = new events.NewMessage({ incoming: true });
      this.#client.addEventHandler(this.#handler, this.#eventBuilder);
    } catch (error) {
      normalizeTelegramError(error);
    }
  }

  async stop(): Promise<void> {
    if (this.#handler && this.#eventBuilder) this.#client.removeEventHandler(this.#handler, this.#eventBuilder);
    if (this.onSessionChanged) await this.onSessionChanged(this.#session.save());
    await this.#client.disconnect();
  }

  async sendText(chatId: string, text: string, idempotency?: { key: string; createdAt: Date; replyToMessageId?: string }): Promise<SentTransportMessage> {
    try {
      let message;
      if (idempotency) {
        const randomIdBytes = Buffer.alloc(8);
        randomIdBytes.writeUInt32BE(Math.floor(idempotency.createdAt.getTime() / 1_000), 0);
        createHash("sha256").update(idempotency.key).digest().copy(randomIdBytes, 4, 0, 4);
        const entity = await this.#client.getInputEntity(chatId);
        const request = new Api.messages.SendMessage({
          peer: entity,
          message: text,
          randomId: helpers.readBigIntFromBuffer(randomIdBytes, false, false),
          noWebpage: true,
          ...(idempotency.replyToMessageId
            ? { replyTo: new Api.InputReplyToMessage({ replyToMsgId: Number(idempotency.replyToMessageId) }) }
            : {}),
        });
        const result = await this.#client.invoke(request);
        const response = this.#client._getResponseMessage(request, result, entity);
        message = response && !Array.isArray(response) && !(response instanceof Map) ? response : undefined;
        if (!message || !("id" in message)) {
          const recent = await this.#client.getMessages(chatId, { limit: 20 });
          message = recent.find((item) => item.out === true && (
            (idempotency.replyToMessageId && item.replyToMsgId === Number(idempotency.replyToMessageId)) || item.message === text
          ));
        }
        if (!message) throw new Error("Telegram accepted the send but its message could not be resolved");
      } else {
        message = await this.#client.sendMessage(chatId, { message: text, parseMode: undefined });
      }
      if (!("chatId" in message) || !("date" in message)) throw new Error("Telegram returned a non-message update");
      if (this.onSessionChanged) await this.onSessionChanged(this.#session.save());
      return {
        chatId: message.chatId?.toString() ?? chatId,
        messageId: String(message.id),
        text,
        sentAt: new Date(message.date * 1_000),
      };
    } catch (error) {
      if (idempotency && error instanceof Error && error.message.includes("RANDOM_ID_DUPLICATE")) {
        const recent = await this.#client.getMessages(chatId, { limit: 100 });
        const prior = recent.find((item) => item.out === true && (
          (idempotency.replyToMessageId && item.replyToMsgId === Number(idempotency.replyToMessageId)) || item.message === text
        ));
        if (prior) {
          return { chatId: prior.chatId?.toString() ?? chatId, messageId: String(prior.id), text: prior.message ?? text, sentAt: new Date(prior.date * 1_000) };
        }
      }
      normalizeTelegramError(error);
    }
  }

  async setTyping(chatId: string, active: boolean): Promise<void> {
    try {
      await this.#client.setTyping(chatId, active ? "typing" : "cancel");
    } catch (error) {
      normalizeTelegramError(error);
    }
  }

  async getRecentMessages(chatId: string, afterMessageId?: string): Promise<IncomingTransportMessage[]> {
    try {
      const messages = await this.#client.getMessages(chatId, {
        limit: 100,
        minId: afterMessageId ? Number(afterMessageId) : 0,
        reverse: true,
      });
      return messages.flatMap((message) => {
        const senderId = message.senderId?.toString();
        const resolvedChatId = message.chatId?.toString();
        if (!senderId || !resolvedChatId) return [];
        return [{
          chatId: resolvedChatId,
          messageId: String(message.id),
          senderId,
          text: message.message ?? "",
          sentAt: new Date(message.date * 1_000),
          isPrivate: message.isPrivate === true,
          isOutgoing: message.out === true,
        }];
      });
    } catch (error) {
      normalizeTelegramError(error);
    }
  }
}
