import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";

const html = readFileSync(join(import.meta.dir, "status.html"), "utf8");

export const statusRoute = new Hono();

statusRoute.get("/status", (c) => c.html(html));
