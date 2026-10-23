import type { Database } from "@whatsappos/db";
import { sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { detectScript } from "../agent/script-detect";
import { callAnthropicWithRetry } from "./anthropic";
import { recordAnthropicCost, usageFromResponse } from "./cost";

/**
 * Operator live-translation (Phase 7, §6 of the audit).
 *
 * The lead page renders each WhatsApp message with an on-demand translation
 * into the operator's locale, so an English-speaking sales director can
 * supervise an Arabic thread and vice versa. One batched Haiku call per page
 * load translates only the messages that (a) have no cached translation for
 * the target language and (b) are not already written in it; results are
 * cached per message in messages.translations, so each translation is paid
 * for exactly once per language, ever.
 *
 * Fail-open: a failed model call renders the page without translations —
 * never a failed page.
 */

export type TranslateTarget = "en" | "ar";

export interface ThreadMessage {
  id: string;
  body: string;
  direction: string;
  bodyAnonymized: boolean;
  /** Cached {"en": "...", "ar": "..."} from messages.translations, or null. */
  translations: Record<string, string> | null;
}

/**
 * Which messages actually need a model call for `target`. Pure, so the
 * skip rules are unit tests: cached, anonymized, system, empty, and
 * already-in-target-script messages never cost a token.
 */
export function pickUntranslated(
  messages: readonly ThreadMessage[],
  target: TranslateTarget,
): ThreadMessage[] {
  return messages.filter((m) => {
    if (m.direction === "system" || m.bodyAnonymized) return false;
    if (!m.body || m.body.trim().length === 0) return false;
    if (m.translations && typeof m.translations[target] === "string") return false;
    // Already written in the target language: an ASCII/Latin message needs no
    // English translation; an Arabic-script message needs no Arabic one.
    const { script } = detectScript(m.body);
    if (target === "en" && script === "latin") return false;
    if (target === "ar" && script === "arabic") return false;
    return true;
  });
}

/** Translations a page can render for `target`: the cache plus `fresh`. */
export function mergeTranslations(
  messages: readonly ThreadMessage[],
  target: TranslateTarget,
  fresh: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of messages) {
    const cached = m.translations?.[target];
    if (typeof cached === "string") out[m.id] = cached;
  }
  return { ...out, ...fresh };
}

const TRANSLATE_TOOL = {
  name: "thread_translation",
  description: "Record the translation of each numbered message.",
  input_schema: {
    type: "object" as const,
    properties: {
      translations: {
        type: "array",
        description: "One entry per numbered message, in the same order.",
        items: {
          type: "object",
          properties: {
            n: { type: "integer", description: "The message number as given." },
            text: { type: "string", description: "The translation, nothing else." },
          },
          required: ["n", "text"],
        },
      },
    },
    required: ["translations"],
  },
};

const TARGET_NAME: Record<TranslateTarget, string> = { en: "English", ar: "Arabic" };

/**
 * Translate the given messages into `target`, cache per message, and return
 * id → translated text (fresh ones only; combine with mergeTranslations for
 * the full render map). Never throws.
 */
export async function translateThread(
  db: Database,
  log: Logger,
  args: {
    brokerageId: string;
    conversationId: string | null;
    messages: readonly ThreadMessage[];
    target: TranslateTarget;
    /** Cap per page load; the rest translate on the next load. */
    maxMessages?: number;
  },
): Promise<Record<string, string>> {
  const todo = pickUntranslated(args.messages, args.target).slice(-(args.maxMessages ?? 40));
  if (todo.length === 0) return {};

  const numbered = todo
    .map((m, i) => `${i + 1}. [${m.direction === "inbound" ? "lead" : "agent"}] ${m.body}`)
    .join("\n");
  const env = getEnv();
  let items: Array<{ n: number; text: string }>;
  try {
    const res = await callAnthropicWithRetry(
      {
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        max_tokens: 4000,
        system: `You translate WhatsApp messages from a Dubai real-estate conversation into ${TARGET_NAME[args.target]} for a brokerage operator supervising the thread. Translate meaning faithfully and naturally; keep names, building names, numbers, prices and phone numbers exactly as written; keep WhatsApp *bold* markers. Translate every numbered message.`,
        messages: [{ role: "user", content: numbered }],
        tools: [TRANSLATE_TOOL],
        tool_choice: { type: "tool", name: TRANSLATE_TOOL.name },
      },
      { log, maxRetries: 1, baseDelayMs: 200 },
    );
    try {
      await recordAnthropicCost(db, {
        brokerageId: args.brokerageId,
        conversationId: args.conversationId,
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        ...usageFromResponse(res.usage),
      });
    } catch (err) {
      log.warn("translation cost record failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    const block = res.content.find((c) => c.type === "tool_use");
    const input =
      block && block.type === "tool_use"
        ? (block.input as { translations?: Array<{ n: number; text: string }> })
        : null;
    items = input?.translations ?? [];
  } catch (err) {
    log.warn("thread translation failed; rendering without it", {
      err: err instanceof Error ? err.message : String(err),
    });
    return {};
  }

  const fresh: Record<string, string> = {};
  for (const item of items) {
    const m = todo[item.n - 1];
    if (!m || typeof item.text !== "string" || item.text.trim().length === 0) continue;
    fresh[m.id] = item.text.trim();
  }

  // Cache each translation; a failed write just means a retranslation later.
  for (const [id, text] of Object.entries(fresh)) {
    try {
      await db.execute(
        sql`UPDATE messages
               SET translations = COALESCE(translations, '{}'::jsonb) || jsonb_build_object(${args.target}::text, ${text}::text)
             WHERE id = ${id}::uuid`,
      );
    } catch (err) {
      log.warn("translation cache write failed", {
        message_id: id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  log.info("thread translated", {
    target: args.target,
    requested: todo.length,
    translated: Object.keys(fresh).length,
  });
  return fresh;
}
