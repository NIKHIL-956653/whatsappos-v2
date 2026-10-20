import { type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "./anthropic";

export interface DescribeImageArgs {
  twilioMediaUrl: string;
  /** Caption the lead included with the image, if any. */
  caption?: string;
  /** Listings snapshot the agent already has — passed in to give the model
   *  a chance to identify a known listing. */
  listingsHint?: Array<{ id: string; title: string; area: string; building: string | null }>;
  log?: Logger;
}

export interface DescribeImageResult {
  description: string;
  matchedListingId: string | null;
  /** Token usage from the Sonnet vision call; caller records cost. */
  usage: { inputTokens: number; outputTokens: number; model: string };
}

/**
 * Sonnet 4.6 multimodal: describe what's in the inbound image and try to
 * match it against the brokerage's listings. The output is short and
 * structured so the agent loop can paste it as additional context. Per
 * post-checks, vision output cannot ground a price/address — only structured
 * tool results can. Vision is used purely for matching + describing.
 */
export async function describeImage(args: DescribeImageArgs): Promise<DescribeImageResult> {
  const env = getEnv();

  // Twilio media is auth-gated. Fetch as base64 so Anthropic can read it.
  const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
  const res = await fetch(args.twilioMediaUrl, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!res.ok) {
    throw new Error(`twilio image fetch failed: ${res.status} ${res.statusText}`);
  }
  const rawMediaType = res.headers.get("content-type") ?? "image/jpeg";
  const mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp" =
    rawMediaType.startsWith("image/png")
      ? "image/png"
      : rawMediaType.startsWith("image/gif")
        ? "image/gif"
        : rawMediaType.startsWith("image/webp")
          ? "image/webp"
          : "image/jpeg";
  const buf = await res.arrayBuffer();
  const base64 = Buffer.from(buf).toString("base64");

  const listingsBlock =
    args.listingsHint && args.listingsHint.length > 0
      ? `Known listings (only refer to these by id; reply 'no_match' if none apply):
${args.listingsHint.map((l) => `- ${l.id}: ${l.title} (${l.area}, building ${l.building ?? "n/a"})`).join("\n")}`
      : "No listings provided.";

  const systemPrompt = `You describe images sent by leads to a Dubai real-estate brokerage. Output ONLY a JSON object: {"description": "<one short sentence>", "matched_listing_id": "<uuid|null>"}.

If the image is a screenshot of a property (Bayut/Property Finder/etc.), extract the listing's name and area. If it matches one of the known listings below, set matched_listing_id to that uuid. Otherwise null.

If the image is unrelated to real estate (a meme, a selfie, etc.), describe it briefly and set matched_listing_id to null.

NEVER invent prices, sqft, or addresses. Just describe what you see.

${listingsBlock}`;

  const response = await callAnthropicWithRetry(
    {
      model: env.ANTHROPIC_MODEL_BRAIN,
      max_tokens: 200,
      system: systemPrompt,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: mediaType, data: base64 },
            },
            {
              type: "text",
              text: args.caption ? `Caption from lead: "${args.caption}"` : "(no caption)",
            },
          ],
        },
      ],
    },
    { log: args.log, maxRetries: 2 },
  );

  const block = response.content.find((c) => c.type === "text");
  const raw = block && block.type === "text" ? block.text.trim() : "";
  const usage = {
    inputTokens: response.usage?.input_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
    model: env.ANTHROPIC_MODEL_BRAIN,
  };
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
    const parsed = JSON.parse(cleaned) as {
      description?: string;
      matched_listing_id?: string | null;
    };
    return {
      description: parsed.description ?? raw,
      matchedListingId:
        typeof parsed.matched_listing_id === "string" && parsed.matched_listing_id.length > 0
          ? parsed.matched_listing_id
          : null,
      usage,
    };
  } catch {
    return { description: raw || "(no description)", matchedListingId: null, usage };
  }
}
