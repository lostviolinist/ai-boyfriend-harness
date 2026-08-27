import { isQuietHour } from "./time.js";

export interface InitiativeGateInput {
  active: boolean;
  localHour: number;
  quietHourStart: number;
  quietHourEnd: number;
  sentToday: number;
  dailyCap: number;
  lastSentAt: Date | null;
  minimumGapMinutes: number;
  latestUnansweredAt: Date | null;
  unansweredLastSevenDays: number;
  lastConversationAt: Date | null;
  spendUsd: number;
  spendCapUsd: number;
  now: Date;
}

export function evaluateInitiativeGate(input: InitiativeGateInput): string | null {
  if (!input.active) return "not_active";
  if (isQuietHour(input.localHour, input.quietHourStart, input.quietHourEnd)) return "quiet_hours";
  if (input.sentToday >= input.dailyCap) return "daily_cap";
  if (input.lastSentAt && input.now.getTime() - input.lastSentAt.getTime() < input.minimumGapMinutes * 60_000) return "minimum_gap";
  if (input.unansweredLastSevenDays >= 2) return "unanswered_cooldown";
  if (input.latestUnansweredAt) return "unanswered_initiative";
  if (input.lastConversationAt && input.now.getTime() - input.lastConversationAt.getTime() < 90 * 60_000) return "active_conversation";
  if (input.spendUsd >= input.spendCapUsd) return "spend_cap";
  return null;
}
