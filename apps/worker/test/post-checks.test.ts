import type { AgentContext, Logger } from "@whatsappos/shared";
import { describe, expect, it } from "vitest";
import { runPostChecks } from "../src/agent/post-checks";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function ctx(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    conversationId: "c1",
    brokerageId: "b1",
    leadId: "l1",
    language: "en",
    currentStep: "matching",
    currentHandler: "ai",
    recentMessages: [],
    leadSummary: {
      name: null,
      budgetMin: null,
      budgetMax: 2_000_000,
      areaPreference: null,
      bedrooms: null,
      timeline: null,
      financing: null,
      qualificationStatus: "qualified",
    },
    listingsSnapshot: [
      {
        id: "snap-1",
        refNo: null,
        title: "Marina Gate 2",
        area: "Dubai Marina",
        bedrooms: "2",
        priceAed: 2_690_000,
        transaction: "sale",
        status: "active",
      },
    ],
    brokerageInfo: {
      name: "Demo",
      reraPermit: null,
      businessHoursStart: "09:00",
      businessHoursEnd: "18:00",
      timezone: "Asia/Dubai",
    },
    ...overrides,
  } as AgentContext;
}

const toolListings = [{ id: "tool-1", building: "Marina Gate 2", priceAed: 2_690_000, sqft: 1448 }];

describe("runPostChecks — layer 1 numeric guard (Phase 1, F2)", () => {
  it("passes a grounded English reply and marks the listing grounded", () => {
    const r = runPostChecks({
      ctx: ctx(),
      body: "Marina Gate 2 is AED 2,690,000 and 1,448 sqft. Your budget is AED 2M.",
      toolListings,
      log,
    });
    expect(r.ok).toBe(true);
    expect(r.groundedListingIds).toEqual(["tool-1"]);
  });

  it("blocks an invented English price", () => {
    const r = runPostChecks({
      ctx: ctx(),
      body: "I also have one at AED 1,950,000.",
      toolListings,
      log,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("ungrounded_claim");
    expect(r.ungroundedPrices).toEqual(["AED 1,950,000"]);
  });

  // The whole point of Phase 1: these four were r.ok === true on the pilot.
  it("blocks an invented Arabic price — Western digits, currency after", () => {
    const r = runPostChecks({
      ctx: ctx({ language: "ar" }),
      body: "هذه الوحدة بسعر 1,950,000 درهم ومساحتها 1,448 قدم مربع.",
      toolListings,
      log,
    });
    expect(r.ok).toBe(false);
    expect(r.ungroundedPrices).toEqual(["1,950,000 درهم"]);
    expect(r.ungroundedSqft).toEqual([]);
  });
  it("blocks an invented Arabic price — Arabic-Indic digits", () => {
    const r = runPostChecks({
      ctx: ctx({ language: "ar" }),
      body: "السعر ١,٩٥٠,٠٠٠ درهم",
      toolListings,
      log,
    });
    expect(r.ok).toBe(false);
  });
  it("blocks an invented Arabic price — مليون shorthand", () => {
    const r = runPostChecks({
      ctx: ctx({ language: "ar" }),
      body: "السعر حوالي 1.9 مليون درهم.",
      toolListings,
      log,
    });
    expect(r.ok).toBe(false);
  });
  it("blocks an invented Hindi price and sqft", () => {
    const r = runPostChecks({
      ctx: ctx({ language: "hi" }),
      body: "यह यूनिट 19 लाख दिरहम की है, 1,200 वर्ग फुट।",
      toolListings,
      log,
    });
    expect(r.ok).toBe(false);
    expect(r.ungroundedPrices).toHaveLength(1);
    expect(r.ungroundedSqft).toEqual(["1,200 वर्ग फुट"]);
  });

  it("passes grounded Arabic and Hindi replies, including honest rounding", () => {
    expect(
      runPostChecks({
        ctx: ctx({ language: "ar" }),
        body: "مارينا جيت 2 بسعر 2.69 مليون درهم، المساحة 1,448 قدم مربع. ميزانيتك مليوني درهم.",
        toolListings,
        log,
      }).ok,
    ).toBe(true);
    expect(
      runPostChecks({
        ctx: ctx({ language: "ar" }),
        body: "حوالي 2.7 مليون درهم",
        toolListings,
        log,
      }).ok,
    ).toBe(true); // 2.69M written as "2.7 million"
    expect(
      runPostChecks({
        ctx: ctx({ language: "hi" }),
        body: "मरीना गेट 2 की कीमत 26.9 लाख दिरहम है, 1,450 वर्ग फुट। आपका बजट 20 लाख दिरहम है।",
        toolListings,
        log,
      }).ok,
    ).toBe(true); // 1,450 for 1,448 is within 1%
  });

  it("accepts prices from the snapshot and from extraAllowedPrices", () => {
    const r = runPostChecks({
      ctx: ctx(),
      body: "Marina Gate 2 is AED 2.69M. Noted your max of AED 2.5M.",
      toolListings: [],
      extraAllowedPrices: [2_500_000],
      log,
    });
    expect(r.ok).toBe(true);
    expect(r.groundedListingIds).toEqual(["snap-1"]);
  });

  it("a reply with no numbers always passes", () => {
    const r = runPostChecks({
      ctx: ctx(),
      body: "Sure — which area do you prefer, Marina or JBR?",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(true);
    expect(r.groundedListingIds).toEqual([]);
  });
});

describe("runPostChecks — lead-stated figures are grounded echoes", () => {
  // The lead has NO persisted budget here: the figure exists only in the
  // inbound message. Pre-fix, every one of these blocked and escalated
  // (behavior-coverage eval, ar/language-switch-to-arabic).
  const noBudget = { budgetMin: null, budgetMax: null };

  it("allows echoing a budget the lead just stated — English", () => {
    const r = runPostChecks({
      ctx: ctx({ leadSummary: { ...ctx().leadSummary, ...noBudget } }),
      body: "Got it — budget around AED 2,500,000, cash. When are you moving?",
      inboundBody: "I'm looking to buy a 2 bedroom, budget around 2.5 million, paying cash.",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(true);
  });

  it("allows echoing a budget the lead just stated — Arabic مليون", () => {
    const r = runPostChecks({
      ctx: ctx({ language: "ar", leadSummary: { ...ctx().leadSummary, ...noBudget } }),
      body: "ممتاز، فهمت: الميزانية حوالي ⁨2,500,000 درهم⁩، دفع كاش. متى تنتقل؟",
      inboundBody: "أبحث عن شقة بغرفتين نوم، الميزانية حوالي 2.5 مليون، دفع كاش.",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(true);
  });

  it("allows echoing a size the lead just stated — sqft", () => {
    const r = runPostChecks({
      ctx: ctx({ leadSummary: { ...ctx().leadSummary, ...noBudget } }),
      body: "Around 1,500 sqft, understood — I'll look for that.",
      inboundBody: "something around 1500 sqft would be ideal",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(true);
  });

  it("still blocks a price the lead did NOT state and no tool returned", () => {
    const r = runPostChecks({
      ctx: ctx({ leadSummary: { ...ctx().leadSummary, ...noBudget } }),
      body: "Marina Gate 2 is AED 3,100,000.",
      inboundBody: "budget around 2.5 million",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(false);
    expect(r.ungroundedPrices).toEqual(["AED 3,100,000"]);
  });

  it("an omitted inboundBody changes nothing", () => {
    const r = runPostChecks({
      ctx: ctx({ leadSummary: { ...ctx().leadSummary, ...noBudget } }),
      body: "Your budget of AED 2,500,000 is noted.",
      toolListings: [],
      log,
    });
    expect(r.ok).toBe(false);
  });
});
