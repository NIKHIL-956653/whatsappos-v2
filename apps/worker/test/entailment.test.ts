import { resetEnvCache } from "@whatsappos/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/anthropic", () => ({ callAnthropicWithRetry: vi.fn() }));
vi.mock("../src/lib/cost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cost")>()),
  recordAnthropicCost: vi.fn(async () => undefined),
}));

import {
  ENTAILMENT_TOOL_NAME,
  checkEntailment,
  entailmentApplies,
  entailmentEvidence,
} from "../src/agent/entailment";
import type { GroundingRecord } from "../src/agent/grounding";
import { callAnthropicWithRetry } from "../src/lib/anthropic";
import { recordAnthropicCost } from "../src/lib/cost";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@h:5432/db",
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "eyJabc",
  SUPABASE_ANON_KEY: "eyJanon",
  ANTHROPIC_API_KEY: "sk-ant-x",
  TWILIO_ACCOUNT_SID: "ACx",
  TWILIO_AUTH_TOKEN: "tok",
  TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
  REDIS_URL: "rediss://default:p@h.upstash.io:6379",
  SLACK_BOT_TOKEN: "xoxb-x",
  SLACK_SIGNING_SECRET: "sec",
  SLACK_LEADS_CHANNEL_ID: "C123",
  SLACK_ADMIN_CHANNEL_ID: "C456",
};

const mg1: GroundingRecord = {
  kind: "listing",
  id: "a1",
  refNo: "DSR-MG1-2BR-001",
  name: "Marina Gate 1 — 2 Bedroom",
  building: "Marina Gate 1",
  area: "Dubai Marina",
  description: "Partial marina view, fully fitted kitchen, covered parking, vacant on transfer.",
  amenities: '{"gym":true,"pool":true,"concierge":true,"beach_access":false}',
  parkingSpaces: 1,
  furnished: false,
  priceAed: 2_350_000,
  sqft: 1280,
  bedrooms: "2",
  bathrooms: "2.5",
};
const bare: GroundingRecord = { kind: "listing", id: "b1", refNo: "R-2", name: "Bare" };

function verdictReply(input: unknown) {
  return {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t1", name: ENTAILMENT_TOOL_NAME, input }],
    usage: { input_tokens: 500, output_tokens: 30 },
  } as never;
}

// biome-ignore lint/suspicious/noExplicitAny: db handle is mocked away
const db: any = {};
const cost = { db, brokerageId: "b1", conversationId: "c1" };

describe("entailment (Phase 3 layer 2)", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetEnvCache();
    vi.clearAllMocks();
  });
  afterEach(() => vi.restoreAllMocks());

  it("builds evidence only from records that have any, and gates on it", () => {
    const ev = entailmentEvidence([mg1, bare]);
    expect(ev).toContain("DSR-MG1-2BR-001");
    expect(ev).toContain("beach_access");
    // The first live run's false positive: a correct bathroom count was
    // flagged because the checker never saw it. Every record fact ships now.
    expect(ev).toContain("bathrooms: 2.5");
    expect(ev).toContain("sqft: 1280");
    expect(ev).toContain("price_aed: 2350000");
    // Phase 4B's false positive: a TRUE "Bahar is in JBR" was flagged
    // because no evidence field carried the area. Location ships too.
    expect(ev).toContain("area: Dubai Marina");
    expect(ev).toContain("building: Marina Gate 1");
    expect(ev).not.toContain("R-2");
    expect(entailmentApplies([mg1], "A reply long enough to be worth checking, yes.")).toBe(true);
    expect(entailmentApplies([bare], "A reply long enough to be worth checking, yes.")).toBe(false);
    expect(entailmentApplies([mg1], "ok")).toBe(false);
  });

  it("passes a supported reply and charges the single call", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValue(
      verdictReply({ rationale: "All claims in evidence.", unsupported_claims: [] }),
    );
    const v = await checkEntailment("Marina Gate 1 has a gym and a pool.", [mg1], { cost });
    expect(v).toEqual({ supported: true, unsupportedClaims: [], source: "model" });
    expect(recordAnthropicCost).toHaveBeenCalledTimes(1);
    const params = vi.mocked(callAnthropicWithRetry).mock.calls[0]?.[0];
    expect(params?.tool_choice).toEqual({ type: "tool", name: ENTAILMENT_TOOL_NAME });
    expect(String(params?.messages?.[0]?.content)).toContain("beach_access");
  });

  it("flags the invented amenity", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValue(
      verdictReply({
        rationale: "Beach access contradicted.",
        unsupported_claims: ["direct beach access"],
      }),
    );
    const v = await checkEntailment("It also has direct beach access!", [mg1], { cost });
    expect(v.supported).toBe(false);
    expect(v.unsupportedClaims).toEqual(["direct beach access"]);
  });

  it("fails open on a model error, junk input, or a missing tool call", async () => {
    vi.mocked(callAnthropicWithRetry).mockRejectedValueOnce(new Error("529"));
    expect((await checkEntailment("x".repeat(50), [mg1], { cost })).supported).toBe(true);
    vi.mocked(callAnthropicWithRetry).mockResolvedValueOnce(
      verdictReply({ unsupported_claims: "not-an-array" }),
    );
    expect((await checkEntailment("x".repeat(50), [mg1], { cost })).supported).toBe(true);
    vi.mocked(callAnthropicWithRetry).mockResolvedValueOnce({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "looks fine" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    } as never);
    expect((await checkEntailment("x".repeat(50), [mg1], { cost })).supported).toBe(true);
  });
});
