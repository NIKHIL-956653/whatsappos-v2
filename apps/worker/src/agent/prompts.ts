import type Anthropic from "@anthropic-ai/sdk";
import { NUMBERS_POLICY, SYSTEM_PROMPTS } from "@whatsappos/prompts";
import type { AgentContext } from "@whatsappos/shared";

export interface BuildSystemPromptArgs {
  ctx: AgentContext;
  /** Override "now" for deterministic tests. */
  now?: Date;
}

/**
 * Where each system template splits into the cacheable prefix and the
 * per-turn suffix. Everything above the marker must depend only on the
 * brokerage and the language; everything below may change every turn.
 */
export const TURN_CONTEXT_MARKER = "<!-- turn-context -->";

export interface SystemPromptParts {
  /**
   * Instructions, tools guidance, brokerage facts, inventory snapshot. Same
   * bytes for every turn of every conversation of one brokerage in one
   * language, so Anthropic's prompt cache can serve it (run.ts puts the
   * cache breakpoint here). Empty only if a template lost its marker.
   */
  static: string;
  /** Conversation state, lead summary, clock — rebuilt every turn, never cached. */
  dynamic: string;
}

/**
 * Build the system prompt for one agent invocation, split at the template's
 * turn-context marker (Phase 5). The pilot sent one block carrying a
 * timestamp with seconds and the last ten messages, with cache_control on
 * the whole thing — a cache write (1.25× input) on every turn and a hit only
 * within the turn's own tool loop. The split makes the prefix identical
 * across turns and conversations, so it is written once per five minutes
 * per brokerage-language and read (0.05–0.1× input) thereafter.
 *
 * The messages array (buildMessages) is passed alongside; the dynamic block
 * no longer repeats the recent history the array already carries.
 */
export function buildSystemPrompt(args: BuildSystemPromptArgs): SystemPromptParts {
  const { ctx } = args;
  const template = SYSTEM_PROMPTS[ctx.language] ?? SYSTEM_PROMPTS.en;
  const now = args.now ?? new Date();

  const reraClause = ctx.brokerageInfo.reraPermit
    ? ` (RERA permit ${ctx.brokerageInfo.reraPermit})`
    : "";

  const replacements: Record<string, string> = {
    brokerage_name: ctx.brokerageInfo.name,
    rera_clause: reraClause,
    preferred_language: ctx.language,
    business_hours: `${ctx.brokerageInfo.businessHoursStart}–${ctx.brokerageInfo.businessHoursEnd}`,
    timezone: ctx.brokerageInfo.timezone,
    listings_snapshot: formatListingsSnapshot(ctx),
    numbers_policy: (NUMBERS_POLICY[ctx.brokerageInfo.groundingMode] ?? NUMBERS_POLICY.guard)[
      ctx.language
    ],
    current_step: ctx.currentStep,
    lead_summary: formatLeadSummary(ctx),
    conversation_summary: ctx.conversationSummary
      ? ctx.conversationSummary.text
      : "(none — the whole conversation is in the messages)",
    now_local: formatLocalTime(now, ctx.brokerageInfo.timezone),
    business_hours_today: businessHoursToday(ctx, now),
  };
  const render = (text: string): string =>
    text.replace(/\{\{(\w+)\}\}/g, (_match, key) => replacements[key] ?? "").trim();

  const at = template.indexOf(TURN_CONTEXT_MARKER);
  if (at < 0) return { static: "", dynamic: render(template) };
  return {
    static: render(template.slice(0, at)),
    dynamic: render(template.slice(at + TURN_CONTEXT_MARKER.length)),
  };
}

export interface BuildMessagesArgs {
  ctx: AgentContext;
}

/**
 * Builds the messages array for anthropic.messages.create from the agent
 * context's recent_messages (already in chronological order from the
 * get_conversation_context RPC). The most recent inbound IS the current
 * user turn — there's no separate "new inbound" because the webhook has
 * already inserted it before the agent loop runs.
 *
 * For batched debounce inbounds (multiple inbound rows since the last
 * outbound), they show up as consecutive user turns and get collapsed
 * by collapseConsecutive into one combined user message.
 */
export function buildMessages(args: BuildMessagesArgs): Anthropic.Messages.MessageParam[] {
  const turns: Anthropic.Messages.MessageParam[] = [];
  const history = args.ctx.recentMessages.filter((m) => m.direction !== "system");
  for (const m of history) {
    const role = m.direction === "outbound" ? "assistant" : "user";
    const content = m.bodyAnonymized
      ? "(message deleted at user request — content unavailable)"
      : m.body;
    // Anthropic 400s if user/assistant turns have empty content. This can
    // happen for media-only inbounds where Whisper/vision returns nothing.
    // Skip the turn rather than letting an empty message poison the array.
    if (!content || !content.trim()) continue;
    turns.push({ role, content });
  }
  const collapsed = collapseConsecutive(turns);
  // Anthropic rejects messages arrays that end with `assistant`. This happens
  // when an outbound reply was sent AFTER the inbound that triggered this job
  // (race when N inbounds arrive faster than the worker can drain). Strip
  // trailing assistant turns so the array always ends with the user. The
  // stale-inbound check in the worker should normally short-circuit this
  // case, but keep this guard as a safety net.
  while (collapsed.length > 0 && collapsed[collapsed.length - 1]?.role === "assistant") {
    collapsed.pop();
  }
  return collapsed;
}

/**
 * Anthropic requires user/assistant turns to alternate. If the recent_messages
 * include two inbound rows in a row (rare, but possible across debounce
 * windows), collapse them into one with a newline join.
 */
function collapseConsecutive(
  turns: Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
  const out: Anthropic.Messages.MessageParam[] = [];
  for (const t of turns) {
    const last = out[out.length - 1];
    if (
      last &&
      last.role === t.role &&
      typeof last.content === "string" &&
      typeof t.content === "string"
    ) {
      last.content = `${last.content}\n${t.content}`;
    } else {
      out.push({ ...t });
    }
  }
  return out;
}

function formatLeadSummary(ctx: AgentContext): string {
  const s = ctx.leadSummary;
  const parts: string[] = [];
  if (s.name) parts.push(`name=${s.name}`);
  if (s.budgetMin || s.budgetMax) {
    parts.push(`budget=${s.budgetMin ?? "?"}–${s.budgetMax ?? "?"} AED`);
  }
  if (s.areaPreference) parts.push(`area=${s.areaPreference}`);
  if (s.bedrooms) parts.push(`bedrooms=${s.bedrooms}`);
  if (s.timeline) parts.push(`timeline=${s.timeline}`);
  if (s.financing) parts.push(`financing=${s.financing}`);
  parts.push(`status=${s.qualificationStatus}`);
  return parts.length ? parts.join(", ") : "(none yet)";
}

function formatListingsSnapshot(ctx: AgentContext): string {
  if (ctx.listingsSnapshot.length === 0) return "(no active listings)";
  return ctx.listingsSnapshot
    .slice(0, 10)
    .map(
      (l) =>
        `- ${l.title} | area=${l.area} | beds=${l.bedrooms} | AED ${l.priceAed.toLocaleString()} (${l.transaction})`,
    )
    .join("\n");
}

/**
 * Minute granularity, with the weekday: "Tue, 20/10/2026, 10:00". The pilot
 * printed seconds, so no two turns ever shared a prompt; this block is not
 * cached any more, but the weekday is what "tomorrow" / "Sunday" reasoning
 * actually needs, and seconds were noise.
 */
export function formatLocalTime(now: Date, timezone: string): string {
  try {
    return now.toLocaleString("en-GB", {
      timeZone: timezone,
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return now.toISOString().slice(0, 16);
  }
}

function businessHoursToday(ctx: AgentContext, now: Date): string {
  // Just emit start–end; the agent decides whether the current time fits.
  return `${ctx.brokerageInfo.businessHoursStart}–${ctx.brokerageInfo.businessHoursEnd} ${ctx.brokerageInfo.timezone} (now: ${formatLocalTime(now, ctx.brokerageInfo.timezone)})`;
}
