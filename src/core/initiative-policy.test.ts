import { describe, expect, it } from "vitest";
import { evaluateInitiativeGate, type InitiativeGateInput } from "./initiative-policy.js";

const noon = new Date("2026-08-01T19:00:00.000Z");
function baseline(overrides: Partial<InitiativeGateInput> = {}): InitiativeGateInput {
  return {
    active: true, localHour: 12, quietHourStart: 22, quietHourEnd: 9,
    sentToday: 0, dailyCap: 2, lastSentAt: null, minimumGapMinutes: 360,
    latestUnansweredAt: null, unansweredLastSevenDays: 0, lastConversationAt: null,
    spendUsd: 0, spendCapUsd: 2, now: noon, ...overrides,
  };
}

describe("initiative policy", () => {
  it("enforces every hard gate", () => {
    expect(evaluateInitiativeGate(baseline({ active: false }))).toBe("not_active");
    expect(evaluateInitiativeGate(baseline({ localHour: 23 }))).toBe("quiet_hours");
    expect(evaluateInitiativeGate(baseline({ sentToday: 2 }))).toBe("daily_cap");
    expect(evaluateInitiativeGate(baseline({ lastSentAt: new Date(noon.getTime() - 60_000) }))).toBe("minimum_gap");
    expect(evaluateInitiativeGate(baseline({ latestUnansweredAt: new Date(noon.getTime() - 86_400_000) }))).toBe("unanswered_initiative");
    expect(evaluateInitiativeGate(baseline({ unansweredLastSevenDays: 2, latestUnansweredAt: new Date() }))).toBe("unanswered_cooldown");
    expect(evaluateInitiativeGate(baseline({ lastConversationAt: new Date(noon.getTime() - 60_000) }))).toBe("active_conversation");
    expect(evaluateInitiativeGate(baseline({ spendUsd: 2 }))).toBe("spend_cap");
  });

  it("permits no more than two well-spaced initiatives per synthetic day for 30 days", () => {
    let sends = 0;
    for (let day = 0; day < 30; day += 1) {
      let sentToday = 0;
      let lastSentAt: Date | null = null;
      for (const localHour of [8, 11, 18, 23]) {
        const now = new Date(noon.getTime() + day * 86_400_000 + (localHour - 12) * 3_600_000);
        const gate = evaluateInitiativeGate(baseline({ now, localHour, sentToday, lastSentAt }));
        if (!gate) { sentToday += 1; sends += 1; lastSentAt = now; }
      }
      expect(sentToday).toBeLessThanOrEqual(2);
    }
    expect(sends).toBe(60);
  });
});
