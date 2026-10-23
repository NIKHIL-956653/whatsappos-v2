import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { DashboardEnv } from "../src/lib/auth-middleware";
import { createDashboardMembersRoute } from "../src/routes/dashboard-members";

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

const adminUser = {
  userId: "u1",
  email: "admin@demo.ae",
  brokerageId: "b1",
  brokerageSlug: "demo",
  brokerageName: "Demo Brokerage",
  role: "admin",
} as never;

function appWith(memberRows: unknown[]): Hono<DashboardEnv> {
  // listBrokerageMembers runs one query; empty page needs nothing else.
  // biome-ignore lint/suspicious/noExplicitAny: stub
  const db: any = { execute: vi.fn(async () => memberRows) };
  const app = new Hono<DashboardEnv>();
  app.use("*", async (c, next) => {
    c.set("user", adminUser);
    await next();
  });
  app.route("/", createDashboardMembersRoute({ db, log }));
  return app;
}

describe("dashboard members — RTL / i18n (Phase 7)", () => {
  it("renders Arabic RTL with localized invite form", async () => {
    const app = appWith([]);
    const body = await (await app.request("/dashboard/demo/members?lang=ar")).text();
    expect(body).toContain('dir="rtl"');
    expect(body).toContain("دعوة عضو"); // Invite a member
    expect(body).toContain("إرسال الدعوة"); // Send invite
    expect(body).toContain("لا أعضاء بعد"); // empty state
  });

  it("renders English LTR by default", async () => {
    const app = appWith([]);
    const body = await (await app.request("/dashboard/demo/members")).text();
    expect(body).toContain('dir="ltr"');
    expect(body).toContain("Invite a member");
  });

  it("flash messages from POST redirects arrive localized", async () => {
    const app = appWith([]);
    const res = await app.request("/dashboard/demo/members", {
      method: "POST",
      body: new URLSearchParams({ email: "not-an-email", role: "agent" }),
      headers: { cookie: "wos_locale=ar" },
    });
    expect(res.status).toBe(303);
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain(
      "أدخل بريداً إلكترونياً صحيحاً",
    );
  });
});
