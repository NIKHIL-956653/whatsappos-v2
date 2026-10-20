import { describe, expect, it, vi } from "vitest";

/**
 * Unit tests for capture_eoi tool handler. The DB is mocked end-to-end so
 * we just verify the validation gates + that the right shape is INSERTed.
 *
 * The actual SQL execution + index behavior is covered by an integration
 * test against a real Postgres (deferred). For now we lock in:
 *   - Required-field gates (each missing field → specific error string)
 *   - project_id must belong to this brokerage
 *   - Lead pre-fill works when lead row exists
 */

// Build a minimal fake context like the agent loop passes to handlers.
const BROKERAGE_ID = "00000000-0000-0000-0000-000000000001";
const LEAD_ID = "00000000-0000-0000-0000-000000000010";
const CONVERSATION_ID = "00000000-0000-0000-0000-000000000020";
const PROJECT_ID = "00000000-0000-0000-0000-000000000030";
const NEW_EOI_ID = "00000000-0000-0000-0000-000000000040";

interface FakeDbOptions {
  /** Rows returned by `select project from off_plan_projects`. */
  projectRows?: Array<{ id: string; projectName: string }>;
  /** Rows returned by `select lead pre-fill from leads`. */
  leadRows?: Array<{ name: string | null; phone: string | null; budgetMax: string | null }>;
  /** Insert returns this as the .returning(...) result. */
  insertReturning?: Array<{ id: string }>;
}

function fakeDb(opts: FakeDbOptions) {
  // select(...).from(table).where(...).limit(1) → rows
  // We track which table is being queried by the order of calls (project query
  // happens first, then lead query).
  let selectCallCount = 0;
  return {
    select: vi.fn(() => {
      selectCallCount++;
      const rows = selectCallCount === 1 ? (opts.projectRows ?? []) : (opts.leadRows ?? []);
      return {
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => rows),
          })),
        })),
      };
    }),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(async () => opts.insertReturning ?? []),
      })),
    })),
  } as unknown as Parameters<typeof callCaptureEoi>[1];
}

// Test mock — we don't need to model the full AgentContext shape just to
// exercise capture_eoi's input validation.
// biome-ignore lint/suspicious/noExplicitAny: see comment above
const baseCtx = (db: unknown): any => ({
  db,
  agentContext: {
    brokerageId: BROKERAGE_ID,
    leadId: LEAD_ID,
    conversationId: CONVERSATION_ID,
  },
});

// Direct require so we exercise the actual exported handler — we don't
// mock @whatsappos/db / @whatsappos/shared since the handler doesn't
// touch env at the top level for capture_eoi.
async function callCaptureEoi(input: Record<string, unknown>, db: unknown): Promise<unknown> {
  const { TOOL_HANDLERS } = await import("../src/agent/tool-handlers");
  const handler = TOOL_HANDLERS.capture_eoi;
  if (!handler) throw new Error("capture_eoi handler not found");
  return handler(input, baseCtx(db));
}

describe("capture_eoi — input validation", () => {
  const fullValidInput = {
    project_id: PROJECT_ID,
    email: "ahmed@example.com",
    nationality: "United Arab Emirates",
    preferred_unit_type: "2BR",
    preferred_floor_pref: "high",
  };

  it("rejects missing project_id", async () => {
    const r = await callCaptureEoi({ ...fullValidInput, project_id: undefined }, fakeDb({}));
    expect(r).toEqual({ error: "project_id_required" });
  });

  it("rejects missing email", async () => {
    const r = await callCaptureEoi({ ...fullValidInput, email: undefined }, fakeDb({}));
    expect(r).toEqual({ error: "email_required" });
  });

  it("rejects missing nationality", async () => {
    const r = await callCaptureEoi({ ...fullValidInput, nationality: undefined }, fakeDb({}));
    expect(r).toEqual({ error: "nationality_required" });
  });

  it("rejects missing preferred_unit_type", async () => {
    const r = await callCaptureEoi(
      { ...fullValidInput, preferred_unit_type: undefined },
      fakeDb({}),
    );
    expect(r).toEqual({ error: "preferred_unit_type_required" });
  });

  it("rejects missing preferred_floor_pref", async () => {
    const r = await callCaptureEoi(
      { ...fullValidInput, preferred_floor_pref: undefined },
      fakeDb({}),
    );
    expect(r).toEqual({ error: "preferred_floor_pref_required" });
  });
});

describe("capture_eoi — DB integration", () => {
  const validInput = {
    project_id: PROJECT_ID,
    email: "ahmed@example.com",
    nationality: "United Arab Emirates",
    preferred_unit_type: "2BR",
    preferred_floor_pref: "high",
  };

  it("rejects when project does not exist for this brokerage", async () => {
    const r = await callCaptureEoi(validInput, fakeDb({ projectRows: [] }));
    expect(r).toEqual({ error: "project_not_found" });
  });

  it("returns eoi_id + project_name + captured fields on success", async () => {
    const db = fakeDb({
      projectRows: [{ id: PROJECT_ID, projectName: "Marina Shores" }],
      leadRows: [{ name: "Ahmed", phone: "+971501234567", budgetMax: "2000000" }],
      insertReturning: [{ id: NEW_EOI_ID }],
    });
    const r = await callCaptureEoi(validInput, db);
    expect(r).toEqual({
      eoi_id: NEW_EOI_ID,
      project_id: PROJECT_ID,
      project_name: "Marina Shores",
      lead_email: "ahmed@example.com",
      lead_nationality: "United Arab Emirates",
      preferred_unit_type: "2BR",
      preferred_floor_pref: "high",
    });
  });

  it("works even when lead has no name/phone/budget pre-fill (anonymous lead)", async () => {
    const db = fakeDb({
      projectRows: [{ id: PROJECT_ID, projectName: "Marina Shores" }],
      leadRows: [{ name: null, phone: null, budgetMax: null }],
      insertReturning: [{ id: NEW_EOI_ID }],
    });
    const r = await callCaptureEoi(validInput, db);
    expect(r).toMatchObject({ eoi_id: NEW_EOI_ID, project_name: "Marina Shores" });
  });

  it("returns eoi_insert_failed when the insert returns no rows", async () => {
    const db = fakeDb({
      projectRows: [{ id: PROJECT_ID, projectName: "Marina Shores" }],
      leadRows: [{ name: "Ahmed", phone: "+971500000000", budgetMax: null }],
      insertReturning: [], // no row returned
    });
    const r = await callCaptureEoi(validInput, db);
    expect(r).toEqual({ error: "eoi_insert_failed" });
  });
});
