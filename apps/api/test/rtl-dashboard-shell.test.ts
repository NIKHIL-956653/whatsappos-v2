import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { currentLocale, operatorLocaleMiddleware } from "../src/lib/i18n-hono";

/**
 * dashboard.ts reads the operator locale through AsyncLocalStorage instead of
 * threading a parameter through 55 render-function signatures. These tests
 * pin the seam: the middleware scopes the locale to the request, and code
 * outside a request sees "en".
 */
describe("operatorLocaleMiddleware + currentLocale (Phase 7)", () => {
  const app = new Hono();
  app.use("*", operatorLocaleMiddleware);
  app.get("/probe", (c) => c.text(currentLocale()));

  it("defaults to en and respects ?lang / cookie inside the request", async () => {
    expect(await (await app.request("/probe")).text()).toBe("en");
    expect(await (await app.request("/probe?lang=ar")).text()).toBe("ar");
    expect(
      await (await app.request("/probe", { headers: { cookie: "wos_locale=ar" } })).text(),
    ).toBe("ar");
  });

  it("persists a ?lang override to the cookie", async () => {
    const res = await app.request("/probe?lang=ar");
    expect(res.headers.get("set-cookie")).toContain("wos_locale=ar");
  });

  it("outside any request, currentLocale falls back to en", () => {
    expect(currentLocale()).toBe("en");
  });

  it("two concurrent requests keep their own locale", async () => {
    const [resA, resB] = await Promise.all([
      Promise.resolve(app.request("/probe?lang=ar")),
      Promise.resolve(app.request("/probe")),
    ]);
    expect(await resA.text()).toBe("ar");
    expect(await resB.text()).toBe("en");
  });
});
