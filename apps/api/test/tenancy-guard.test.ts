import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type DashboardEnv, tenancyGuard } from "../src/lib/auth-middleware";

/**
 * Build a Hono app with a stubbed user context, the tenancyGuard
 * middleware, and a sentinel handler that echoes "ok" if the request
 * passes through.
 */
function buildApp(stubbedUser: { brokerageSlug: string } | null) {
  const app = new Hono<DashboardEnv>();
  app.use("/dashboard/*", async (c, next) => {
    if (stubbedUser) {
      c.set("user", stubbedUser as unknown as DashboardEnv["Variables"]["user"]);
    }
    await next();
  });
  app.use("/dashboard/*", tenancyGuard());
  app.all("/dashboard/*", (c) => c.text("ok"));
  return app;
}

describe("tenancyGuard", () => {
  it("allows the request when slug matches user's brokerageSlug", async () => {
    const app = buildApp({ brokerageSlug: "dubai-sky-realty" });
    const res = await app.request("/dashboard/dubai-sky-realty/agents");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("redirects when slug does not match user's brokerageSlug", async () => {
    const app = buildApp({ brokerageSlug: "dubai-sky-realty" });
    const res = await app.request("/dashboard/competitor-brokerage/listings/abc/edit");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/dashboard/dubai-sky-realty");
  });

  it("redirects on POST too (not just GET) — closes the write path", async () => {
    const app = buildApp({ brokerageSlug: "dubai-sky-realty" });
    const res = await app.request("/dashboard/competitor-brokerage/listings/abc", {
      method: "POST",
      body: new FormData(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/dashboard/dubai-sky-realty");
  });

  it("allows the bare /dashboard path through (no slug to verify)", async () => {
    const app = buildApp({ brokerageSlug: "dubai-sky-realty" });
    // Path "/dashboard" alone has no <slug> segment; guard passes it through
    // for the root handler in login.ts to redirect.
    const res = await app.request("/dashboard");
    // Hono returns 200 since our sentinel handler matches /dashboard/* (single
    // segment beyond /dashboard). The point is the guard does not 303.
    expect([200, 404]).toContain(res.status);
  });

  it("redirects to /login when c.var.user is missing (fail-closed)", async () => {
    const app = buildApp(null);
    const res = await app.request("/dashboard/anything/agents");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
  });

  it("handles URL-encoded slugs correctly", async () => {
    // Slugs containing non-URL-safe chars (e.g., spaces) get percent-encoded
    // in links and must decode to the same value the user record stores.
    const app = buildApp({ brokerageSlug: "acme realty" });
    const res = await app.request("/dashboard/acme%20realty/agents");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("does NOT leak which brokerages exist — same redirect for typo and real-other-brokerage", async () => {
    const app = buildApp({ brokerageSlug: "dubai-sky-realty" });
    const a = await app.request("/dashboard/totally-fake-slug-xyz/agents");
    const b = await app.request("/dashboard/competitor-real-brokerage/agents");
    expect(a.status).toBe(b.status);
    expect(a.headers.get("location")).toBe(b.headers.get("location"));
  });
});
