import type Anthropic from "@anthropic-ai/sdk";
import type { Tool } from "@anthropic-ai/sdk/resources/messages";
import type { Database } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { recordAnthropicCost, usageFromResponse } from "../lib/cost";
import type { GroundingRecord } from "./grounding";

/**
 * Layer 2 of the post-check chain (Phase 3): qualitative entailment.
 *
 * Rendering makes NUMBERS structurally safe; this closes the other half.
 * "Full sea view", "private cinema", "pet-friendly", "vacant now" are
 * claims the numeric guard cannot see. One cheap forced-tool Haiku call
 * compares the reply against the evidence the tools actually returned
 * (description + amenities + parking + furnishing per referenced record)
 * and flags concrete property claims the evidence does not support.
 *
 * Deliberately conservative, and FAIL-OPEN like every classifier here: a
 * model outage must not silence leads, and a replay without a cassette for
 * this call behaves as "supported". A flagged reply escalates to a human —
 * a false positive costs an escalation, never a lie to a lead.
 */

export interface EntailmentVerdict {
  supported: boolean;
  /** The claims the checker could not support, for logs + the Slack alert. */
  unsupportedClaims: string[];
  /** "model" when a valid verdict arrived; "default" when anything failed. */
  source: "model" | "default";
}

const PASS: EntailmentVerdict = Object.freeze({
  supported: true,
  unsupportedClaims: [],
  source: "default",
}) as EntailmentVerdict;

export const ENTAILMENT_TOOL_NAME = "entailment_verdict";

const ENTAILMENT_TOOL: Tool = {
  name: ENTAILMENT_TOOL_NAME,
  description: "Record whether the reply's property claims are supported by the evidence.",
  input_schema: {
    type: "object",
    properties: {
      rationale: {
        type: "string",
        description: "One short sentence weighing the reply against the evidence.",
      },
      unsupported_claims: {
        type: "array",
        items: { type: "string" },
        description:
          "Each concrete property claim the evidence does not support, quoted or closely paraphrased from the reply. Empty when everything is supported.",
      },
    },
    required: ["rationale", "unsupported_claims"],
  },
};

const ENTAILMENT_PROMPT = `You verify a real-estate assistant's reply against the ONLY evidence it had. The reply may be in English, Arabic or Hindi; verify meaning, not language.

Flag a claim ONLY if it is a concrete, checkable statement about a property and the evidence clearly does not support or contradicts it. Checkable statements: amenities (gym, pool, beach access, concierge), views, condition/finishes, furnishing, parking counts, pet policy, availability/vacancy, floor, chiller/fees-included claims.

Do NOT flag:
- a claim whose fact appears in the evidence in any field (area, building, bedrooms, bathrooms, sqft, price_aed, parking_spaces, description, amenities), in any wording or digit style — a location claim matching the area field is supported, including well-known short forms of the same area (JBR for Jumeirah Beach Residence)
- price or size figures — a separate system verifies those even when they look unfamiliar
- anything the LEAD said or asked, quoted back to them
- hedged or deferred statements ("the agent will confirm", "I'll check")
- recommendations, opinions, questions, scheduling talk
- restatements of evidence in different words ("sea view" for "full sea view" is fine)
- a TRUTHFUL NEGATION of the evidence ("it has no beach access" when amenities say beach_access: false is CORRECT, not a violation)

When unsure whether the evidence covers a claim, do not flag it. An empty unsupported_claims list is the normal verdict.`;

export interface EntailmentOpts {
  log?: Logger;
  client?: Anthropic;
  cost?: { db: Database; brokerageId: string; conversationId: string };
}

/** Build the evidence block for the records a reply actually referenced. */
export function entailmentEvidence(records: readonly GroundingRecord[]): string {
  const lines: string[] = [];
  for (const r of records) {
    const qualitative: string[] = [];
    if (r.description) qualitative.push(`description: ${r.description}`);
    if (r.amenities) qualitative.push(`amenities: ${r.amenities}`);
    if (r.parkingSpaces != null) qualitative.push(`parking_spaces: ${r.parkingSpaces}`);
    if (r.furnished != null) qualitative.push(`furnished: ${r.furnished}`);
    // Only records with qualitative evidence are worth a check — but those
    // get EVERY fact the record holds. The first live run proved why: the
    // checker was shown descriptions without bathroom counts, so it flagged
    // a correct "3 bathrooms" as unsupported and escalated an honest reply.
    if (qualitative.length === 0) continue;
    const parts: string[] = [];
    if (r.area) parts.push(`area: ${r.area}`);
    if (r.building) parts.push(`building: ${r.building}`);
    if (r.bedrooms) parts.push(`bedrooms: ${r.bedrooms}`);
    if (r.bathrooms) parts.push(`bathrooms: ${r.bathrooms}`);
    if (r.sqft != null) parts.push(`sqft: ${r.sqft}`);
    if (r.priceAed != null) parts.push(`price_aed: ${r.priceAed}`);
    parts.push(...qualitative);
    lines.push(`- ${r.name ?? r.refNo ?? r.id} (${r.refNo ?? r.id}):\n  ${parts.join("\n  ")}`);
  }
  return lines.join("\n");
}

/**
 * Should the check run at all? Only when there is evidence to check against
 * — a reply about records whose tools returned qualitative data. Greetings,
 * STOP acks and qualification questions never pay the extra ~1s.
 */
export function entailmentApplies(records: readonly GroundingRecord[], reply: string): boolean {
  return reply.trim().length >= 40 && entailmentEvidence(records).length > 0;
}

export async function checkEntailment(
  reply: string,
  records: readonly GroundingRecord[],
  opts?: EntailmentOpts,
): Promise<EntailmentVerdict> {
  const evidence = entailmentEvidence(records);
  if (!evidence) return { ...PASS };
  const env = getEnv();
  let result: Awaited<ReturnType<typeof callAnthropicWithRetry>>;
  try {
    result = await callAnthropicWithRetry(
      {
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        max_tokens: 250,
        system: ENTAILMENT_PROMPT,
        tools: [ENTAILMENT_TOOL],
        tool_choice: { type: "tool", name: ENTAILMENT_TOOL_NAME },
        messages: [
          {
            role: "user",
            content: `EVIDENCE (everything the assistant knew):\n${evidence}\n\nASSISTANT REPLY:\n${reply}`,
          },
        ],
      },
      { client: opts?.client, log: opts?.log, maxRetries: 1, baseDelayMs: 200 },
    );
  } catch (err) {
    opts?.log?.warn("entailment check failed; passing open", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { ...PASS };
  }
  if (opts?.cost) {
    try {
      await recordAnthropicCost(opts.cost.db, {
        brokerageId: opts.cost.brokerageId,
        conversationId: opts.cost.conversationId,
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        ...usageFromResponse(result.usage),
      });
    } catch (err) {
      opts?.log?.warn("entailment cost record failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const call = result.content.find((c) => c.type === "tool_use" && c.name === ENTAILMENT_TOOL_NAME);
  if (!call || call.type !== "tool_use") return { ...PASS };
  const input = (call.input ?? {}) as { unsupported_claims?: unknown };
  const claims = Array.isArray(input.unsupported_claims)
    ? input.unsupported_claims.filter((c): c is string => typeof c === "string" && c.trim() !== "")
    : [];
  return { supported: claims.length === 0, unsupportedClaims: claims, source: "model" };
}
