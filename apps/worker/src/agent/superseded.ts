import { type Database, sql } from "@whatsappos/db";

/**
 * True when the lead sent another message after `messageId` in this
 * conversation. A draft written for `messageId` never saw it, so sending the
 * draft would answer a stale state — and the newer message's own job would
 * then be skipped as "already replied to", leaving it unanswered.
 */
export async function hasNewerInbound(
  db: Database,
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const rows = (await db.execute<{ newer: boolean }>(
    sql`
      SELECT EXISTS (
        SELECT 1
        FROM messages newer
        INNER JOIN messages self ON self.id = ${messageId}::uuid
        WHERE newer.conversation_id = ${conversationId}::uuid
          AND newer.direction = 'inbound'
          AND newer.sent_at > self.sent_at
      ) AS newer
    `,
  )) as unknown as Array<{ newer: boolean }>;
  return rows[0]?.newer === true;
}
