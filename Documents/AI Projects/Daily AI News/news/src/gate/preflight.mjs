import { statfsSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSpend, totalUsd, periodEntries } from "../spend.mjs";
import { manilaDate } from "./time.mjs";
import { oneLine, redactErr } from "./text.mjs";

const DAY = 864e5;

// Facebook token health, asked of the poster (the gate holds no Facebook credentials). -> {state: ok|bad|unknown, detail, expiresAt}
// 1) GET /api/health/facebook (docs/poster-health.patch). 2) if the poster has no such route (404), the token block of GET /api/status.
// A poster that offers neither is "unknown": not the same as broken, but the gate will not publish blind.
export async function fbTokenHealth(poster, pageId, now = Date.now()) {
  const verdict = (valid, expiresMs, via) => {
    if (valid == null) return { state: "unknown", detail: `Facebook could not be asked (${via})` };
    if (!valid) return { state: "bad", detail: `Facebook says the Page token is invalid or expired (${via})` };
    return { state: "ok", detail: `token valid (${via})`, expiresAt: expiresMs || null }; // null = never expires
  };
  try {
    const d = await poster.health(pageId);
    if (d && typeof d.ok === "boolean") return d.unknown ? verdict(null, null, "health endpoint") : verdict(d.ok, d.expires_at ? Date.parse(d.expires_at) : null, "health endpoint");
    return { state: "unknown", detail: "poster health answer has no ok field" };
  } catch (e) {
    if (e.status !== 404) return { state: "unknown", detail: `poster health call failed: ${redactErr(e.message)}` };
  }
  try {
    const st = await poster.status();
    const t = (pageId && Array.isArray(st?.pages) ? st.pages.find((p) => p.id === pageId)?.token : null) ?? st?.fbToken;
    if (t && typeof t.valid === "boolean") return verdict(t.valid, t.expires ? t.expires * 1000 : null, "poster /api/status");
  } catch { /* handled below */ }
  return { state: "unknown", detail: "the poster has no token-health endpoint (apply docs/poster-health.patch)" };
}

const nearestExisting = (p) => { let d = p; while (!existsSync(d) && dirname(d) !== d) d = dirname(d); return d; };

// Everything that must be true before the 05:00 pipeline run. One result: {ok, detail, warnings, checks}.
// fail = skip the day. warn = alert and carry on (only: an unknown token in --dry-run-day, a token that expires soon).
export function createPreflight({ cfg, poster, tg, outRoot, dataDir, env = {}, llm, dryRunDay = false, clock = Date.now, statfs = statfsSync }) {
  const pf = { min_free_gb: 10, token_warn_days: 7, ...cfg.preflight };
  const checks = {
    async poster() { await poster.status(); return ["ok", "poster answers"]; },
    async facebook() {
      const r = await fbTokenHealth(poster, cfg.poster.page_id, clock());
      if (r.state === "bad") return ["fail", r.detail];
      if (r.state === "unknown") return [dryRunDay ? "warn" : "fail", `Facebook token health unknown: ${r.detail}${dryRunDay ? " (dry-run-day: continuing)" : ""}`];
      if (r.expiresAt && r.expiresAt - clock() < pf.token_warn_days * DAY) return [r.expiresAt <= clock() ? "fail" : "warn", `Facebook Page token expires ${new Date(r.expiresAt).toISOString().slice(0, 10)}`];
      return ["ok", r.detail];
    },
    async telegram() { const me = await tg.call("getMe"); if (!me?.is_bot) throw new Error("getMe did not return a bot"); return ["ok", "telegram reachable"]; },
    async disk() {
      const s = statfs(nearestExisting(outRoot));
      const free = Number(s.bavail) * Number(s.bsize);
      return free >= pf.min_free_gb * 1e9 ? ["ok", `${(free / 1e9).toFixed(1)} GB free`] : ["fail", `only ${(free / 1e9).toFixed(1)} GB free, need ${pf.min_free_gb}`];
    },
    async spend() {
      const a = llm.anthropic, cap = a.cap_php / a.php_per_usd;
      const total = totalUsd(periodEntries(readSpend(join(dataDir, "llm-spend.json")).entries, manilaDate(Date.now()), a.cap_period)); // an unreadable ledger throws: fail closed
      const need = a.preflight_reserve_usd ?? a.run_cap_usd, per = a.cap_period === "month" ? " this month" : "";
      return cap - total >= need ? ["ok", `spend $${total.toFixed(4)}${per} of $${cap.toFixed(2)}`] : ["fail", `spend headroom${per} $${(cap - total).toFixed(4)} is below one run ($${need}); cap $${cap.toFixed(2)}`];
    },
    async tools() {
      const miss = [];
      if (!env.ANTHROPIC_API_KEY) miss.push("ANTHROPIC_API_KEY not set");
      if (!env.KOKORO_CACHE) miss.push("KOKORO_CACHE not set");
      else if (!existsSync(env.KOKORO_CACHE) || !statSync(env.KOKORO_CACHE).isDirectory()) miss.push("KOKORO_CACHE folder does not exist");
      return miss.length ? ["fail", miss.join(", ")] : ["ok", "keys and model cache present"];
    },
  };
  return async function preflight() {
    const results = await Promise.all(Object.entries(checks).map(async ([name, fn]) => {
      try { const [level, detail] = await fn(); return { name, level, detail: oneLine(detail, 200) }; } catch (e) { return { name, level: "fail", detail: oneLine(redactErr(e?.message ?? e), 200) }; }
    }));
    const failed = results.filter((r) => r.level === "fail");
    return { ok: failed.length === 0, detail: failed.map((r) => `${r.name}: ${r.detail}`).join("; ") || null, warnings: results.filter((r) => r.level === "warn").map((r) => `${r.name}: ${r.detail}`), checks: results };
  };
}
