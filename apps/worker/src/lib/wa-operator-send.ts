import type { Logger } from "@whatsappos/shared";
import { getEnv } from "@whatsappos/shared";
import { type TwilioClient, getTwilioClient } from "./twilio";

/**
 * Operator-facing WhatsApp send. Day 4 of the Slack → WhatsApp transition
 * (locked design decision #8).
 *
 * Unlike sendWhatsAppTwoPhase (the H4 lead-outbound pattern that writes a
 * pending row → calls Twilio → updates the row), operator notifications
 * are fire-and-forget:
 *
 *   - No "conversation" exists between us and an agent/broker — they're
 *     operators, not leads. Forcing a synthetic conversation row would
 *     also pollute the dashboard's leads grid with non-customers.
 *   - The H4 recovery cron's value is replay safety for paying customer
 *     messages. Operator notifications can be retried by re-tapping the
 *     source action (re-confirming the viewing, re-running the cost
 *     calc, etc.). If we lose one, the system continues working.
 *
 * Errors are logged + an empty twilioSid is returned. Callers should
 * treat that as "send failed but DB state already updated" and decide
 * whether to retry inline or audit-log.
 *
 * See ARCHITECTURE.md § Notification routing.
 */

export interface SendOperatorTemplateArgs {
  toPhone: string;
  contentSid: string;
  contentVariables?: Record<string, string>;
  log?: Logger;
  client?: TwilioClient;
}

export interface SendOperatorTemplateResult {
  /** Twilio MessageSid on success, empty string on failure. */
  twilioSid: string;
  /** Set when send failed; null on success. */
  error: string | null;
}

export async function sendOperatorTemplate(
  args: SendOperatorTemplateArgs,
): Promise<SendOperatorTemplateResult> {
  const env = getEnv();
  const client = args.client ?? getTwilioClient();
  const toAddress = args.toPhone.startsWith("whatsapp:")
    ? args.toPhone
    : `whatsapp:${args.toPhone}`;
  try {
    const result = await client.messages.create({
      from: env.TWILIO_WHATSAPP_FROM,
      to: toAddress,
      contentSid: args.contentSid,
      contentVariables: args.contentVariables ? JSON.stringify(args.contentVariables) : undefined,
    } as Parameters<TwilioClient["messages"]["create"]>[0]);
    if (!result.sid) {
      throw new Error("twilio messages.create returned no sid");
    }
    args.log?.info("operator template sent", {
      to: args.toPhone,
      content_sid: args.contentSid,
      twilio_sid: result.sid,
    });
    return { twilioSid: result.sid, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    args.log?.warn("operator template send failed", {
      to: args.toPhone,
      content_sid: args.contentSid,
      err: message,
    });
    return { twilioSid: "", error: message };
  }
}
