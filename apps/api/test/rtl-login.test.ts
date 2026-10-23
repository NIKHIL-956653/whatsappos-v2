import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLoginRoute } from "../src/routes/login";

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
// GET /login never touches the db; a bare stub suffices.
// biome-ignore lint/suspicious/noExplicitAny: stub
const db: any = {};

describe("login page — RTL / i18n (Phase 7)", () => {
  const route = createLoginRoute({ db, log });

  it("renders LTR English by default", async () => {
    const res = await route.request("/login");
    const body = await res.text();
    expect(body).toContain('lang="en"');
    expect(body).toContain('dir="ltr"');
    expect(body).toContain(">Sign in</h1>");
  });

  it("?lang=ar flips lang/dir, localizes the form, and persists the cookie", async () => {
    const res = await route.request("/login?lang=ar");
    const body = await res.text();
    expect(body).toContain('lang="ar"');
    expect(body).toContain('dir="rtl"');
    expect(body).toContain("تسجيل الدخول");
    expect(res.headers.get("set-cookie")).toContain("wos_locale=ar");
  });

  it("remembers the cookie on later requests without ?lang", async () => {
    const res = await route.request("/login", { headers: { cookie: "wos_locale=ar" } });
    const body = await res.text();
    expect(body).toContain('dir="rtl"');
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("renders error keys localized, legacy error text verbatim", async () => {
    const keyed = await (
      await route.request("/login?lang=ar&error=login.errWrongCredentials")
    ).text();
    expect(keyed).toContain("غير صحيح");
    const legacy = await (await route.request("/login?error=Something%20odd")).text();
    expect(legacy).toContain("Something odd");
  });

  it("email/password fields stay LTR inside the RTL page", async () => {
    const body = await (await route.request("/login?lang=ar")).text();
    expect(body.match(/<input id="email"[^>]*/)?.[0] ?? "no-input").toContain('dir="ltr"');
    expect(body.match(/<input id="password"[^>]*/)?.[0] ?? "no-input").toContain('dir="ltr"');
  });
});

describe("converted surfaces use logical CSS only", () => {
  // Grows as pages convert. A physical direction property in a converted
  // file means the page breaks in one of the two directions.
  const CONVERTED = [
    "src/lib/layout.ts",
    "src/routes/login.ts",
    "src/routes/dashboard-me.ts",
    "src/routes/dashboard-members.ts",
    "src/routes/dashboard.ts",
  ];
  const BANNED = [
    "margin-left",
    "margin-right",
    "padding-left",
    "padding-right",
    "border-left",
    "border-right",
    "text-align: left",
    "text-align: right",
    'lang="en">',
  ];

  it.each(CONVERTED)("%s has no physical-direction CSS", (rel) => {
    const src = readFileSync(join(__dirname, "..", rel), "utf8");
    for (const banned of BANNED) {
      expect(src.includes(banned), `${rel} contains "${banned}"`).toBe(false);
    }
  });
});
