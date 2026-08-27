import type { EngineLogger } from "./companion-engine.js";

const blockedKeys = /text|content|prompt|message|memory|session|secret|key/i;

function redact(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, blockedKeys.test(key) ? "[redacted]" : value]));
}

function emit(level: string, data: Record<string, unknown>, summary: string): void {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), level, summary, ...redact(data) })}\n`);
}

export const logger: EngineLogger = {
  info: (data, summary) => emit("info", data, summary),
  warn: (data, summary) => emit("warn", data, summary),
  error: (data, summary) => emit("error", data, summary),
};
