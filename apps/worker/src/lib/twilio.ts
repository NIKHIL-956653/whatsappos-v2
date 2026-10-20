import { type Database, messages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import twilio, { type Twilio } from "twilio";

export type TwilioClient = Pick<Twilio, "messages">;

let cachedClient: TwilioClient | undefined;

export function getTwilioClient(): TwilioClient {
  if (!cachedClient) {
    const env = getEnv();
    cachedClient = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
  }
  return cachedClient;
}

export function resetTwilioClient(): void {
  cachedClient = undefined;
}

/**
 * Either send text (body) OR an interactive Twilio Content template
 * (contentSid + contentVariables). Exactly one of these must be set.
 *
 * Interactive templates are pre-created via tools/setup-twilio-content.ts
 * and live as Twilio Content resources (HX...). At send time we pass the
 * SID + variables to fill placeholders. Runtime-built dynamic lists
 * (1-10 listings or slots) use the freeform interactive path which is
 * built on top of body text + a separate metadata blob — see Phase 3.
 *
 * For interactive sends, also pass `bodySnapshot` — the rendered text
 * we want to STORE in messages.body so the agent loop / dashboard /
 * AI history all see what was sent. The AI's recentMessages context
 * uses this.
 */
export type SendContent =
  | { kind: "text"; body: string }
  | {
      kind: "interactive";
      contentSid: string;
      contentVariables?: Record<string, string>;
      bodySnapshot: string;
      /**
       * Buttons / list items being shown to the lead. Stored on the
       * outbound message row so the /chat dev UI can render the same
       * clickable buttons WhatsApp shows. Optional but recommended for
       * every picker. Each action's `id` becomes the buttonPayload /
       * listId when the user taps it.
       */
      actions?: Array<{ id: string; title: string; description?: string }>;
    }
  | {
      /**
       * Outbound text + media attachment (PDF brochures, images, etc.).
       * Twilio fetches mediaUrl at send time and forwards to WhatsApp.
       * The URL must be publicly accessible HTTPS and return the file
       * directly (no auth). Recommended <16MB for reliability; WhatsApp's
       * hard cap is 100MB. The body text shows as caption above the
       * attachment.
       */
      kind: "media";
      body: string;
      mediaUrl: string;
      /** Optional filename shown in WhatsApp UI + stored for /chat render. */
      mediaFilename?: string;
    };

export interface TwoPhaseSendArgs {
  conversationId: string;
  toPhone: string;
  /** @deprecated pass `content: { kind: "text", body }` instead. Kept for back-compat. */
  body?: string;
  /** New unified payload — preferred over `body`. */
  content?: SendContent;
  /** From number; defaults to env.TWILIO_WHATSAPP_FROM. */
  fromPhone?: string;
  /** grounded_listing_ids audit trail (post-check layer 4). */
  groundedListingIds?: string[];
  /** agent_action_json audit trail (tool calls etc.). */
  agentActionJson?: unknown;
  /** Mark the outbound row as the result of a debounced batch. */
  wasBatched?: boolean;
  batchSize?: number;
  /** Inject a logger; otherwise silent. */
  log?: Logger;
  /** Override the Twilio client (DI for tests). */
  client?: TwilioClient;
  /** Cap the cost-tracking call's idempotency on retries; tests use this. */
  now?: () => Date;
}

export interface TwoPhaseSendResult {
  messageId: string;
  twilioSid: string;
}

/**
 * H4 two-phase send:
 *   Phase 1 — INSERT messages row with status='pending'. Tiny txn, no I/O.
 *   Phase 2 — Call Twilio outside the txn. If we crash here, the pending row
 *             is left for the recovery cron to retry. NEVER wrap step 2 in
 *             a DB transaction (per CLAUDE.md operational rule 5 / H4).
 *   Phase 3 — UPDATE row with sid + status='sent'.
 *
 * On Twilio error, status flips to 'failed' and the error is rethrown. The
 * recovery cron treats only status='pending' rows as retryable.
 */
export async function sendWhatsAppTwoPhase(
  db: Database,
  args: TwoPhaseSendArgs,
): Promise<TwoPhaseSendResult> {
  const env = getEnv();
  const client = args.client ?? getTwilioClient();
  const fromPhone = args.fromPhone ?? env.TWILIO_WHATSAPP_FROM;
  const toAddress = args.toPhone.startsWith("whatsapp:")
    ? args.toPhone
    : `whatsapp:${args.toPhone}`;

  // Resolve the unified content payload. Old call sites that pass `body`
  // directly still work. New ones pass `content`.
  const content: SendContent =
    args.content ??
    (args.body !== undefined
      ? { kind: "text", body: args.body }
      : (() => {
          throw new Error("sendWhatsAppTwoPhase: must pass `body` or `content`");
        })());

  // Body to STORE in the messages row. For text sends, that's the body
  // itself. For interactive sends, the rendered snapshot. For media sends,
  // the caption (which is what WhatsApp shows above the attachment).
  const bodyForStorage =
    content.kind === "text"
      ? content.body
      : content.kind === "interactive"
        ? content.bodySnapshot
        : content.body;

  // Phase 1: insert pending row. The id will also serve as our app-side
  // idempotency token surfaced via Twilio's StatusCallback later.
  const interactiveActions =
    content.kind === "interactive" && content.actions ? content.actions : null;

  const mediaUrlsForStorage = content.kind === "media" ? [content.mediaUrl] : null;
  const mediaFilenameForStorage = content.kind === "media" ? (content.mediaFilename ?? null) : null;

  const [inserted] = await db
    .insert(messages)
    .values({
      conversationId: args.conversationId,
      direction: "outbound",
      body: bodyForStorage,
      status: "pending",
      groundedListingIds: args.groundedListingIds ?? [],
      agentActionJson: args.agentActionJson as never,
      wasBatched: args.wasBatched ?? false,
      batchSize: args.batchSize,
      interactiveActions,
      mediaUrls: mediaUrlsForStorage,
      mediaFilename: mediaFilenameForStorage,
    })
    .returning({ id: messages.id });

  if (!inserted) {
    throw new Error("failed to insert pending outbound row");
  }
  const messageId = inserted.id;

  // Phase 2: call Twilio OUTSIDE the txn. A crash here leaves a pending row
  // for the recovery cron to retry. A success returns the Twilio SID.
  let twilioSid: string;

  // CHAT_DEV_MODE: short-circuit the actual Twilio API call so the browser
  // chat UI can render the agent's reply without sending real WhatsApp
  // traffic. The DB row still gets a synthetic sid + status='sent', so all
  // downstream logic (post-checks, history, dashboard) sees it as a normal
  // outbound. Production never sets this env var.
  if (process.env.CHAT_DEV_MODE === "1") {
    twilioSid = `chat-dev-out-${messageId}`;
    await db
      .update(messages)
      .set({ status: "sent", twilioSid })
      .where(sql`${messages.id} = ${messageId}`);
    args.log?.info("twilio send skipped (CHAT_DEV_MODE)", { message_id: messageId });
    return { messageId, twilioSid };
  }

  try {
    // Build the Twilio create() params. For text sends → body. For
    // interactive sends → contentSid + contentVariables (JSON-stringified
    // per Twilio SDK requirement).
    const baseParams = { from: fromPhone, to: toAddress };
    let params:
      | (typeof baseParams & { body: string })
      | (typeof baseParams & { contentSid: string; contentVariables?: string })
      | (typeof baseParams & { body: string; mediaUrl: string[] });
    if (content.kind === "text") {
      params = { ...baseParams, body: content.body };
    } else if (content.kind === "interactive") {
      params = {
        ...baseParams,
        contentSid: content.contentSid,
        ...(content.contentVariables
          ? { contentVariables: JSON.stringify(content.contentVariables) }
          : {}),
      };
    } else {
      // kind === "media": Twilio fetches mediaUrl at send time and forwards
      // it as a WhatsApp attachment. body becomes the caption shown above
      // the file in WhatsApp.
      params = {
        ...baseParams,
        body: content.body,
        mediaUrl: [content.mediaUrl],
      };
    }
    const result = await client.messages.create(params);
    twilioSid = result.sid;
  } catch (err) {
    args.log?.error("twilio send failed", {
      message_id: messageId,
      kind: content.kind,
      err: err instanceof Error ? err.message : String(err),
    });
    await db.update(messages).set({ status: "failed" }).where(sql`${messages.id} = ${messageId}`);
    throw err;
  }

  // Phase 3: record the SID and mark sent.
  await db
    .update(messages)
    .set({ status: "sent", twilioSid })
    .where(sql`${messages.id} = ${messageId}`);

  args.log?.info("twilio send ok", {
    message_id: messageId,
    twilio_sid: twilioSid,
    kind: content.kind,
  });
  return { messageId, twilioSid };
}

export interface RecoverPendingArgs {
  /** How old (in ms) a pending row must be to be eligible for retry. Default 60_000. */
  staleAfterMs?: number;
  /** Max rows to retry in one pass (avoid storms after long outages). Default 50. */
  batchSize?: number;
  log?: Logger;
  client?: TwilioClient;
}

export interface RecoverPendingResult {
  inspected: number;
  recovered: number;
  failed: number;
}

/**
 * H4 recovery cron: re-attempts any outbound message stuck in status='pending'
 * for more than `staleAfterMs`. Only the body, conversation_id, twilio_sid,
 * and to-phone (looked up via the conversation's lead) are needed. We accept
 * the rare risk of duplicate delivery if Twilio actually accepted the original
 * send before our connection died — this is documented in CLAUDE.md as the
 * pilot 1 tradeoff (the 60s grace window keeps it small).
 */
export async function recoverPendingOutbound(
  db: Database,
  args: RecoverPendingArgs = {},
): Promise<RecoverPendingResult> {
  const staleAfterMs = args.staleAfterMs ?? 60_000;
  const batchSize = args.batchSize ?? 50;
  const client = args.client ?? getTwilioClient();
  const env = getEnv();

  const stale = (await db.execute<{
    id: string;
    body: string;
    phone: string;
  }>(
    sql`
      SELECT m.id, m.body, l.phone
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN leads l ON l.id = c.lead_id
      WHERE m.direction = 'outbound'
        AND m.status = 'pending'
        AND m.sent_at < now() - (${staleAfterMs}::int * interval '1 millisecond')
      ORDER BY m.sent_at ASC
      LIMIT ${batchSize}
    `,
  )) as unknown as Array<{ id: string; body: string; phone: string }>;

  let recovered = 0;
  let failed = 0;
  for (const row of stale) {
    const toAddress = row.phone.startsWith("whatsapp:") ? row.phone : `whatsapp:${row.phone}`;
    try {
      const result = await client.messages.create({
        from: env.TWILIO_WHATSAPP_FROM,
        to: toAddress,
        body: row.body,
      });
      await db
        .update(messages)
        .set({ status: "sent", twilioSid: result.sid })
        .where(sql`${messages.id} = ${row.id}`);
      recovered += 1;
      args.log?.info("recovery sent", { message_id: row.id, twilio_sid: result.sid });
    } catch (err) {
      await db.update(messages).set({ status: "failed" }).where(sql`${messages.id} = ${row.id}`);
      failed += 1;
      args.log?.error("recovery failed", {
        message_id: row.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { inspected: stale.length, recovered, failed };
}
