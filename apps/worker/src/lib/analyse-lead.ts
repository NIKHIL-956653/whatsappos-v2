import Anthropic from "@anthropic-ai/sdk";
import { type Database, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { recordAnthropicCost, usageFromResponse } from "./cost";

/**
 * One-shot Haiku-backed summary of a lead's conversation. Used by the
 * dashboard's "Analyse conversation" button. Cached on the lead row keyed
 * by conversation message count so repeat clicks are free.
 */

export interface AnalyseLeadArgs {
  db: Database;
  brokerageId: string;
  leadId: string;
  log?: Logger;
}

export interface AnalyseLeadResult {
  text: string;
  generatedAt: Date;
  cached: boolean;
}

const ANALYSIS_SYSTEM = `You are a senior Dubai real-estate broker reviewing a lead's WhatsApp conversation.

Read the lead profile and chat history, then write a tight 60-90 word summary as if briefing a colleague who's about to call this lead. Use plain English, no headers, no bullet points, no AI clichés. One paragraph.

Cover:
- What they're looking for (property type, area, budget range)
- Their urgency / motivation (just looking, browsing, ready to buy this month, etc.)
- Any key signals — flexibility on budget, decision-maker present, financing constraints, timeline pressure
- Recommended next step the human agent should take

Be direct and useful. Never invent details — only use what's in the data.`;

interface LeadRecord {
  name: string | null;
  phone: string;
  area_preference: string | null;
  bedrooms: string | null;
  budget_min: string | null;
  budget_max: string | null;
  timeline: string | null;
  financing: string | null;
  qualification_status: string;
  preferred_language: string | null;
  source: string | null;
  escalated: boolean;
  opted_out: boolean;
  last_analysis_text: string | null;
  last_analysis_at: string | null;
  last_analysis_message_count: number | null;
}

interface ConvMessage {
  direction: string;
  body: string;
  body_anonymized: boolean;
  sent_at: string;
}

export async function analyseLead(args: AnalyseLeadArgs): Promise<AnalyseLeadResult> {
  const env = getEnv();

  const leadRows = (await args.db.execute(
    sql`SELECT name, phone, area_preference, bedrooms, budget_min::text, budget_max::text,
               timeline, financing, qualification_status, preferred_language, source,
               escalated, opted_out,
               last_analysis_text, last_analysis_at::text, last_analysis_message_count
        FROM leads WHERE id = ${args.leadId}::uuid AND brokerage_id = ${args.brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<LeadRecord & Record<string, unknown>>;
  const lead = leadRows[0];
  if (!lead) throw new Error("lead_not_found");

  const msgRows = (await args.db.execute(
    sql`SELECT m.direction, m.body, m.body_anonymized, m.sent_at::text
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        WHERE c.lead_id = ${args.leadId}::uuid
          AND m.direction IN ('inbound','outbound')
        ORDER BY m.sent_at ASC
        LIMIT 100`,
  )) as unknown as ConvMessage[];

  // Cache hit: same message count → reuse cached analysis (no Anthropic call)
  if (
    lead.last_analysis_text &&
    lead.last_analysis_message_count === msgRows.length &&
    msgRows.length > 0
  ) {
    args.log?.info("analyse-lead cache hit", { lead_id: args.leadId });
    return {
      text: lead.last_analysis_text,
      generatedAt: lead.last_analysis_at ? new Date(lead.last_analysis_at) : new Date(),
      cached: true,
    };
  }

  const profileLines: string[] = [];
  if (lead.name) profileLines.push(`Name: ${lead.name}`);
  profileLines.push(`Phone: ${lead.phone}`);
  if (lead.area_preference) profileLines.push(`Area: ${lead.area_preference}`);
  if (lead.bedrooms) profileLines.push(`Bedrooms: ${lead.bedrooms}`);
  if (lead.budget_max)
    profileLines.push(
      `Budget: AED ${Number(lead.budget_max).toLocaleString()}${lead.budget_min && lead.budget_min !== lead.budget_max ? ` (min ${Number(lead.budget_min).toLocaleString()})` : ""}`,
    );
  if (lead.timeline) profileLines.push(`Timeline: ${lead.timeline}`);
  if (lead.financing) profileLines.push(`Financing: ${lead.financing}`);
  profileLines.push(`Qualification: ${lead.qualification_status}`);
  if (lead.escalated) profileLines.push("Currently escalated to human: yes");
  if (lead.opted_out) profileLines.push("Opted out: yes");
  if (lead.preferred_language) profileLines.push(`Language: ${lead.preferred_language}`);
  if (lead.source) profileLines.push(`Source: ${lead.source}`);

  const transcript = msgRows
    .map((m) => {
      const who = m.direction === "inbound" ? "Lead" : "Bot";
      const body = m.body_anonymized ? "(deleted)" : m.body;
      return `[${who}] ${body.length > 400 ? `${body.slice(0, 400)}…` : body}`;
    })
    .join("\n");

  const userMessage = `Lead profile:
${profileLines.join("\n")}

Conversation (${msgRows.length} turns):
${transcript || "(no messages yet)"}`;

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const response = await client.messages.create({
    model: env.ANTHROPIC_MODEL_CLASSIFIER,
    max_tokens: 300,
    system: ANALYSIS_SYSTEM,
    messages: [{ role: "user", content: userMessage }],
  });

  // Operator-triggered call with no lead conversation: charge the brokerage
  // so the H1 daily cap sees it (Phase 0; previously invisible to both caps).
  try {
    await recordAnthropicCost(args.db, {
      brokerageId: args.brokerageId,
      conversationId: null,
      model: env.ANTHROPIC_MODEL_CLASSIFIER,
      ...usageFromResponse(response.usage),
    });
  } catch (err) {
    args.log?.warn("analyse-lead cost record failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  const textBlock = response.content.find((c) => c.type === "text");
  const text = (textBlock?.type === "text" ? textBlock.text : "").trim();
  if (!text) throw new Error("analysis_empty");

  await args.db.execute(
    sql`UPDATE leads
        SET last_analysis_text = ${text},
            last_analysis_at = now(),
            last_analysis_message_count = ${msgRows.length}
        WHERE id = ${args.leadId}::uuid`,
  );

  args.log?.info("analyse-lead generated", {
    lead_id: args.leadId,
    message_count: msgRows.length,
    chars: text.length,
  });

  return { text, generatedAt: new Date(), cached: false };
}
