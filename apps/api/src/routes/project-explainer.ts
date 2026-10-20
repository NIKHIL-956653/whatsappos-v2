import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";

const html = readFileSync(join(import.meta.dir, "project-explainer.html"), "utf8");

export const projectExplainerRoute = new Hono();

projectExplainerRoute.get("/status/project-explainer", (c) => c.html(html));
