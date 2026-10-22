import { SYSTEM_PROMPTS } from "@whatsappos/prompts";
import type { AgentContext } from "@whatsappos/shared";
import { describe, expect, it } from "vitest";
import {
  TURN_CONTEXT_MARKER,
  buildMessages,
  buildSystemPrompt,
  formatLocalTime,
} from "../src/agent/prompts";

function ctx(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    conversationId: "c1",
    brokerageId: "b1",
    leadId: "l1",
    language: "en",
    currentStep: "matching",
    currentHandler: "ai",
    consentChoice: "ai",
    recentMessages: [
      {
        id: "m1",
        direction: "inbound",
        body: "2BR in Marina under 3M",
        bodyAnonymized: false,
        sentAt: "2026-10-20T06:00:00.000Z",
        languageDetected: "en",
      },
    ],
    leadSummary: {
      name: "Omar",
      budgetMin: null,
      budgetMax: 3_000_000,
      areaPreference: "Dubai Marina",
      bedrooms: "2",
      timeline: null,
      financing: null,
      qualificationStatus: "qualified",
    },
    listingsSnapshot: [
      {
        id: "snap-1",
        refNo: "MG2",
        title: "Marina Gate 2",
        area: "Dubai Marina",
        bedrooms: "2",
        priceAed: 2_700_000,
        transaction: "sale",
        status: "active",
      },
    ],
    conversationSummary: null,
    messageCount: 1,
    unsummarisedCount: 1,
    brokerageInfo: {
      name: "Demo Brokerage",
      reraPermit: "12345",
      businessHoursStart: "10:00",
      businessHoursEnd: "20:00",
      timezone: "Asia/Dubai",
      defaultLanguage: "en",
      consentMode: "always",
      groundingMode: "guard",
    },
    ...overrides,
  };
}

const NOW = new Date("2026-10-20T06:00:00.000Z");

describe("system prompt templates — cache split (Phase 5)", () => {
  it("every language template has exactly one turn-context marker", () => {
    for (const [lang, template] of Object.entries(SYSTEM_PROMPTS)) {
      expect(template.split(TURN_CONTEXT_MARKER).length, lang).toBe(2);
    }
  });

  it("per-turn placeholders live below the marker, brokerage ones above", () => {
    for (const [lang, template] of Object.entries(SYSTEM_PROMPTS)) {
      const [above, below] = template.split(TURN_CONTEXT_MARKER) as [string, string];
      for (const key of [
        "current_step",
        "lead_summary",
        "conversation_summary",
        "now_local",
        "business_hours_today",
      ]) {
        expect(above, `${lang}: ${key} must not be in the cached prefix`).not.toContain(
          `{{${key}}}`,
        );
        expect(below, `${lang}: ${key}`).toContain(`{{${key}}}`);
      }
      for (const key of ["brokerage_name", "listings_snapshot", "business_hours"]) {
        expect(above, `${lang}: ${key}`).toContain(`{{${key}}}`);
      }
      // The messages array carries the history; the prompt must not repeat it.
      expect(template, lang).not.toContain("{{recent_messages}}");
    }
  });
});

describe("buildSystemPrompt", () => {
  it("renders a static prefix that is byte-identical across turns, leads and clock", () => {
    const a = buildSystemPrompt({ ctx: ctx(), now: NOW });
    const b = buildSystemPrompt({
      ctx: ctx({
        leadId: "l2",
        currentStep: "qualifying",
        recentMessages: [],
        leadSummary: {
          name: null,
          budgetMin: null,
          budgetMax: null,
          areaPreference: null,
          bedrooms: null,
          timeline: null,
          financing: null,
          qualificationStatus: "new",
        },
      }),
      now: new Date("2026-10-21T14:37:12.000Z"),
    });
    expect(a.static).toBe(b.static);
    expect(a.dynamic).not.toBe(b.dynamic);
  });

  it("puts brokerage facts and inventory in the prefix, turn state in the suffix", () => {
    const p = buildSystemPrompt({ ctx: ctx(), now: NOW });
    expect(p.static).toContain("Demo Brokerage");
    expect(p.static).toContain("RERA permit 12345");
    expect(p.static).toContain("Marina Gate 2");
    expect(p.static).not.toContain("Conversation state:");
    expect(p.static).not.toContain("{{");
    expect(p.dynamic).toContain("Conversation state: matching");
    expect(p.dynamic).toContain("name=Omar");
    expect(p.dynamic).toContain("Time now (lead-local): Tue, 20/10/2026, 10:00");
    expect(p.dynamic).not.toContain("2BR in Marina under 3M");
    expect(p.dynamic).not.toContain("{{");
  });

  it("carries the rolling memory in the per-turn block, never in the prefix", () => {
    const none = buildSystemPrompt({ ctx: ctx(), now: NOW });
    expect(none.dynamic).toContain("(none — the whole conversation is in the messages)");
    const withMemory = buildSystemPrompt({
      ctx: ctx({
        conversationSummary: {
          text: "- budget AED 2.4M, needs two parking spaces, has a cat",
          through: "2026-10-20T05:00:00.000Z",
        },
        messageCount: 31,
      }),
      now: NOW,
    });
    expect(withMemory.static).toBe(none.static);
    expect(withMemory.dynamic).toContain("needs two parking spaces, has a cat");
  });

  it("swaps the numbers policy with the brokerage's grounding mode", () => {
    const guard = buildSystemPrompt({ ctx: ctx(), now: NOW });
    const placeholders = buildSystemPrompt({
      ctx: ctx({ brokerageInfo: { ...ctx().brokerageInfo, groundingMode: "placeholders" } }),
      now: NOW,
    });
    expect(guard.static).toContain("ALWAYS write prices in full notation");
    expect(guard.static).not.toContain("{{listing:DSR-MG2-2BR-002:price}}");
    expect(placeholders.static).toContain("{{listing:DSR-MG2-2BR-002:price}}");
    expect(placeholders.static).not.toContain("ALWAYS write prices in full notation");
    // The per-turn block is identical — the policy lives in the cached prefix.
    expect(placeholders.dynamic).toBe(guard.dynamic);
  });

  it("changes the prefix per language and per brokerage, nothing else", () => {
    const en = buildSystemPrompt({ ctx: ctx(), now: NOW });
    const ar = buildSystemPrompt({ ctx: ctx({ language: "ar" }), now: NOW });
    const other = buildSystemPrompt({
      ctx: ctx({ brokerageInfo: { ...ctx().brokerageInfo, name: "Other" } }),
      now: NOW,
    });
    expect(ar.static).not.toBe(en.static);
    expect(other.static).not.toBe(en.static);
  });
});

describe("formatLocalTime", () => {
  it("is minute-granular with the weekday, in the brokerage timezone", () => {
    expect(formatLocalTime(new Date("2026-10-20T06:00:45.000Z"), "Asia/Dubai")).toBe(
      "Tue, 20/10/2026, 10:00",
    );
  });

  it("falls back to ISO minutes on a bad timezone", () => {
    expect(formatLocalTime(new Date("2026-10-20T06:00:45.000Z"), "Not/AZone")).toBe(
      "2026-10-20T06:00",
    );
  });
});

describe("buildMessages", () => {
  it("still carries the history the prompt no longer repeats", () => {
    expect(buildMessages({ ctx: ctx() })).toEqual([
      { role: "user", content: "2BR in Marina under 3M" },
    ]);
  });
});
