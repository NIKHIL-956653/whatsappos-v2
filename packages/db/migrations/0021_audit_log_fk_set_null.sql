-- 0021: align audit_log FKs with the declared schema (schema.ts documents
-- ON DELETE SET NULL: "an audit row outlives its target"). Migration 0000
-- created both constraints with NO ACTION — drift that surfaced when the
-- erasure-request eval cases became the first writers of audit rows and the
-- harness could no longer delete-and-reseed their leads.
ALTER TABLE audit_log
  DROP CONSTRAINT audit_log_target_lead_id_leads_id_fk,
  ADD CONSTRAINT audit_log_target_lead_id_leads_id_fk
    FOREIGN KEY (target_lead_id) REFERENCES leads(id) ON DELETE SET NULL;

ALTER TABLE audit_log
  DROP CONSTRAINT audit_log_target_conversation_id_conversations_id_fk,
  ADD CONSTRAINT audit_log_target_conversation_id_conversations_id_fk
    FOREIGN KEY (target_conversation_id) REFERENCES conversations(id) ON DELETE SET NULL;
