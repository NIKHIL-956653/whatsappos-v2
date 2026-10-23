import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { DashboardEnv } from "../src/lib/auth-middleware";
import { createDashboardMeRoute } from "../src/routes/dashboard-me";

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

const agentUser = {
  userId: "u1",
  email: "agent@demo.ae",
  brokerageId: "b1",
  brokerageSlug: "demo",
  brokerageName: "Demo Brokerage",
  role: "agent",
} as never;

function appWith(rows: {
  agent?: unknown[];
  leads?: unknown[];
  viewings?: unknown[];
}): Hono<DashboardEnv> {
  let call = 0;
  // Queries run in order: linked agent, then (if linked) leads, viewings.
  // biome-ignore lint/suspicious/noExplicitAny: stub
  const db: any = {
    execute: vi.fn(async () => {
      call += 1;
      if (call === 1) return rows.agent ?? [];
      if (call === 2) return rows.leads ?? [];
      return rows.viewings ?? [];
    }),
  };
  const app = new Hono<DashboardEnv>();
  app.use("*", async (c, next) => {
    c.set("user", agentUser);
    await next();
  });
  app.route("/", createDashboardMeRoute({ db, log }));
  return app;
}

const linkedAgentRow = {
  id: "a1",
  name: "Fatima Khan",
  email: "agent@demo.ae",
  languages: ["ar"],
  active: true,
};
const leadRow = {
  id: "l1",
  phone: "+971500000001",
  name: "Omar",
  qualification_status: "qualified",
  area_preference: "Dubai Marina",
  bedrooms: "2",
  budget_max: "2700000",
  last_message_at: new Date().toISOString(),
  escalated: false,
};

describe("dashboard /me — RTL / i18n (Phase 7)", () => {
  it("renders Arabic RTL with localized chrome, status labels and AED", async () => {
    const app = appWith({ agent: [linkedAgentRow], leads: [leadRow], viewings: [] });
    const res = await app.request("/dashboard/demo/me?lang=ar");
    const body = await res.text();
    expect(body).toContain('dir="rtl"');
    expect(body).toContain('lang="ar"');
    expect(body).toContain("عملائي المحتملون"); // "My leads"
    expect(body).toContain("مؤهل"); // qualified status label
    expect(body).toContain("درهم"); // AED in Arabic
    // The phone number is bidi-isolated so it can't reorder in RTL.
    expect(body).toContain("⁨+971500000001⁩");
  });

  it("renders English LTR by default with English labels", async () => {
    const app = appWith({ agent: [linkedAgentRow], leads: [leadRow], viewings: [] });
    const body = await (await app.request("/dashboard/demo/me")).text();
    expect(body).toContain('dir="ltr"');
    expect(body).toContain("My leads");
    expect(body).toContain("AED 2,700,000");
  });

  it("localizes the not-linked notice with the email isolated", async () => {
    const app = appWith({ agent: [] });
    const body = await (await app.request("/dashboard/demo/me?lang=ar")).text();
    expect(body).toContain("الحساب غير مرتبط");
    expect(body).toContain("⁨agent@demo.ae⁩");
  });
});
