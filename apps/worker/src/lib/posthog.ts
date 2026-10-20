import { type Logger, getEnv } from "@whatsappos/shared";
import { PostHog } from "posthog-node";

let cached: PostHog | undefined;

export function getPostHog(): PostHog | null {
  const env = getEnv();
  if (!env.POSTHOG_API_KEY) return null;
  if (!cached) {
    cached = new PostHog(env.POSTHOG_API_KEY, {
      host: env.POSTHOG_HOST,
      flushAt: 5,
      flushInterval: 10_000,
    });
  }
  return cached;
}

export function resetPostHog(): void {
  cached = undefined;
}

/**
 * Product events — NEVER include PII (no phone numbers, no message bodies,
 * no names). Only IDs, brokerage, conversation, and structured outcome
 * categories. distinctId is always the brokerage_id for pilot 1, since
 * we're single-tenant per project and don't want per-lead distinct profiles
 * sprayed into PostHog.
 */
export interface CaptureEventArgs {
  brokerageId: string;
  event:
    | "lead_qualified"
    | "viewing_proposed"
    | "viewing_confirmed"
    | "viewing_rejected"
    | "viewing_cancelled"
    | "outage_started"
    | "outage_recovered"
    | "cap_hit"
    | "escalation"
    | "spam_filtered"
    | "stop_received"
    | "follow_up_sent"
    | "listing_status_notified"
    | "daily_report_sent";
  properties?: Record<string, unknown>;
  log?: Logger;
}

export function captureEvent(args: CaptureEventArgs): void {
  const client = getPostHog();
  if (!client) {
    args.log?.debug("posthog not configured; skipping capture", { event: args.event });
    return;
  }
  try {
    client.capture({
      distinctId: args.brokerageId,
      event: args.event,
      properties: args.properties,
    });
  } catch (err) {
    args.log?.warn("posthog capture failed", {
      event: args.event,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function shutdownPostHog(): Promise<void> {
  if (cached) {
    await cached.shutdown();
    cached = undefined;
  }
}
