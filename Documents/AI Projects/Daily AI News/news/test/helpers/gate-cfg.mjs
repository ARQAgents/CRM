import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../../src/config.mjs";
export const loadGateCfg = (over = {}) => { const c = JSON.parse(readFileSync(join(ROOT, "config", "gate.json"), "utf8")); c.poster.page_id = "page123"; return { ...c, ...over }; };
export const D = "2026-12-07";
export const at = (hhmm, date = D) => Date.parse(`${date}T${hhmm}${hhmm.length === 5 ? ":00" : ""}+08:00`);
