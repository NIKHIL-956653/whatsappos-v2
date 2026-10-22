import { type Database, sql } from "@whatsappos/db";
import type { AgentContext, AgentContextMessage, DetectedLanguage } from "@whatsappos/shared";

/**
 * Loads everything the agent loop needs in one round-trip via the
 * get_conversation_context RPC. Per H5, message bodies marked anonymized
 * come back with the placeholder string `(message deleted at user request
 * — content unavailable)` so the agent never sees raw deleted PII.
 *
 * The RPC returns a single jsonb value; we coerce it to AgentContext.
 */
export async function loadAgentContext(
  db: Database,
  conversationId: string,
): Promise<AgentContext> {
  const [rows, memoryRows] = await Promise.all([
    db.execute<{ get_conversation_context: unknown }>(
      sql`SELECT get_conversation_context(${conversationId}::uuid) AS get_conversation_context`,
    ) as unknown as Promise<Array<{ get_conversation_context: unknown }>>,
    // Rolling summary + counts (Phase 5, F6), in parallel with the RPC so the
    // memory check adds no sequential round trip. Kept out of the RPC so the
    // RPC's jsonb contract stays as the pilot shipped it.
    db.execute(
      sql`SELECT c.context_summary AS summary,
                 (SELECT b.grounding_mode FROM brokerages b WHERE b.id = c.brokerage_id) AS grounding_mode,
                 c.context_summary_through AS through,
                 (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count,
                 (SELECT COUNT(*)::int FROM messages m
                   WHERE m.conversation_id = c.id
                     AND (c.context_summary_through IS NULL OR m.sent_at > c.context_summary_through)) AS unsummarised
            FROM conversations c
           WHERE c.id = ${conversationId}::uuid`,
    ) as unknown as Promise<
      Array<{
        summary: string | null;
        grounding_mode: string | null;
        through: string | Date | null;
        message_count: number;
        unsummarised: number;
      }>
    >,
  ]);
  const memory = memoryRows[0];

  const raw = rows[0]?.get_conversation_context;
  if (raw == null || typeof raw !== "object") {
    throw new Error(`get_conversation_context returned no rows for ${conversationId}`);
  }
  const data = raw as Record<string, unknown>;

  const conversation = (data.conversation ?? {}) as Record<string, unknown>;
  const lead = (data.lead ?? {}) as Record<string, unknown>;
  const brokerage = (data.brokerage ?? {}) as Record<string, unknown>;
  const recentMessagesRaw = Array.isArray(data.recent_messages) ? data.recent_messages : [];
  const listingsSnapshotRaw = Array.isArray(data.listings_snapshot) ? data.listings_snapshot : [];

  return {
    conversationId: String(conversation.id ?? conversationId),
    brokerageId: String(brokerage.id ?? ""),
    leadId: String(lead.id ?? ""),
    language: pickLanguage(lead.preferred_language, brokerage.default_language),
    currentStep: (conversation.current_step ?? "awaiting_consent") as never,
    currentHandler: (conversation.current_handler ?? "none") as never,
    consentChoice: (conversation.consent_choice ?? null) as never,
    recentMessages: recentMessagesRaw.map(toAgentContextMessage),
    leadSummary: {
      name: (lead.name as string | null) ?? null,
      budgetMin: numberOrNull(lead.budget_min),
      budgetMax: numberOrNull(lead.budget_max),
      areaPreference: (lead.area_preference as string | null) ?? null,
      bedrooms: (lead.bedrooms as string | null) ?? null,
      timeline: (lead.timeline as string | null) ?? null,
      financing: (lead.financing as string | null) ?? null,
      qualificationStatus: (lead.qualification_status ?? "new") as never,
    },
    // Stable order: the RPC aggregates without ORDER BY, so two databases
    // with the same rows can hand back different orders — and the first 10
    // of these are rendered into the system prompt. Sorting here keeps the
    // prompt (and therefore the eval cassettes) identical across databases.
    listingsSnapshot: listingsSnapshotRaw
      .map((l) => {
        const obj = l as Record<string, unknown>;
        return {
          id: String(obj.id ?? ""),
          refNo: (obj.ref_no as string | null) ?? null,
          title: String(obj.title ?? ""),
          area: String(obj.area ?? ""),
          bedrooms: String(obj.bedrooms ?? ""),
          priceAed: Number(obj.price_aed ?? 0),
          transaction: (obj.transaction ?? "sale") as never,
          status: (obj.status ?? "active") as never,
        };
      })
      .sort((a, b) => (a.refNo ?? a.title).localeCompare(b.refNo ?? b.title)),
    conversationSummary:
      memory?.summary && memory.through
        ? {
            text: memory.summary,
            through:
              memory.through instanceof Date
                ? memory.through.toISOString()
                : String(memory.through),
          }
        : null,
    messageCount: Number(memory?.message_count ?? recentMessagesRaw.length),
    unsummarisedCount: Number(memory?.unsummarised ?? recentMessagesRaw.length),
    brokerageInfo: {
      name: String(brokerage.name ?? "the brokerage"),
      reraPermit: (brokerage.rera_permit as string | null) ?? null,
      businessHoursStart: String(brokerage.business_hours_start ?? "10:00"),
      businessHoursEnd: String(brokerage.business_hours_end ?? "20:00"),
      timezone: String(brokerage.timezone ?? "Asia/Dubai"),
      defaultLanguage: pickLanguage(brokerage.default_language, "en"),
      consentMode: (brokerage.consent_mode ?? "always") as never,
      // Fail-safe: anything unexpected reads as the pilot behaviour.
      groundingMode: memory?.grounding_mode === "placeholders" ? "placeholders" : "guard",
    },
  };
}

function toAgentContextMessage(raw: unknown): AgentContextMessage {
  const obj = raw as Record<string, unknown>;
  return {
    id: String(obj.id ?? ""),
    direction: (obj.direction ?? "inbound") as never,
    body: String(obj.body ?? ""),
    bodyAnonymized: obj.body_anonymized === true,
    sentAt: String(obj.sent_at ?? ""),
    languageDetected: toDetectedLanguage(obj.language_detected),
  };
}

function toDetectedLanguage(value: unknown): DetectedLanguage | null {
  return value === "en" || value === "ar" || value === "hi" || value === "other" ? value : null;
}

function pickLanguage(value: unknown, fallback: unknown): "en" | "ar" | "hi" {
  const s = typeof value === "string" ? value : typeof fallback === "string" ? fallback : "en";
  return s === "ar" || s === "hi" ? s : "en";
}

function numberOrNull(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}
