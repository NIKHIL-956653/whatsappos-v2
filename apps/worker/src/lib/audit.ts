import { type Database, auditLog } from "@whatsappos/db";

/**
 * audit_log event types from product-design.md §3:
 *   pii_deletion_requested, pii_deletion_approved, pii_deletion_executed,
 *   ai_paused, ai_resumed, daily_spend_cap_hit, per_conversation_cap_hit,
 *   manual_db_edit, broker_setting_change.
 *
 * delete_lead_pii writes its own audit row inside the RPC; the rest are
 * written here from TypeScript.
 */
export type AuditEventType =
  | "pii_deletion_requested"
  | "pii_deletion_approved"
  | "pii_deletion_executed"
  | "ai_paused"
  | "ai_resumed"
  | "daily_spend_cap_hit"
  | "per_conversation_cap_hit"
  | "manual_db_edit"
  | "broker_setting_change";

export interface AuditWriteArgs {
  brokerageId: string;
  eventType: AuditEventType;
  /** 'system' | slack_user_id | 'sai' | 'engineer' */
  actor: string;
  targetLeadId?: string | null;
  targetConversationId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function writeAudit(db: Database, args: AuditWriteArgs): Promise<void> {
  try {
    await db.insert(auditLog).values({
      brokerageId: args.brokerageId,
      eventType: args.eventType,
      actor: args.actor,
      targetLeadId: args.targetLeadId ?? null,
      targetConversationId: args.targetConversationId ?? null,
      metadata: (args.metadata ?? {}) as never,
    });
  } catch (err) {
    // Don't let audit failures crash the agent loop, but DO log them — a
    // silent audit insert was masking a real bug (cap hits were not being
    // recorded). If you see this in logs, the audit insert is broken.
    console.error(
      JSON.stringify({
        level: "error",
        msg: "writeAudit failed",
        event_type: args.eventType,
        brokerage_id: args.brokerageId,
        err: err instanceof Error ? err.message : String(err),
      }),
    );
    throw err;
  }
}
