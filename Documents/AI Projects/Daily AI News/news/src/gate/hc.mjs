import { oneLine } from "./text.mjs";

// healthchecks.io pings. One URL per check in .env (HC_URL_PREFLIGHT, _DRAFT, _REQUEST, _PUBLISH, _ALIVE); a missing URL turns that check off.
// A deliberately skipped day is a SUCCESS ping whose body starts "skip:", so "skipped on purpose" and "broken" look different on the dashboard.
// The URL is a secret (it is the credential): it is never logged and never part of an error message.
export const HC_NAMES = ["PREFLIGHT", "DRAFT", "REQUEST", "PUBLISH", "ALIVE"];

export function createHc({ env, fetchImpl = globalThis.fetch, timeoutMs = 10e3, log = () => {} }) {
  const urls = Object.fromEntries(HC_NAMES.map((n) => [n, env[`HC_URL_${n}`] || null]));
  return {
    configured: HC_NAMES.filter((n) => urls[n]),
    async ping(name, { ok = true, msg = "" } = {}) {
      const url = urls[name];
      if (!url) return false;
      try {
        const res = await fetchImpl(ok ? url : `${url.replace(/\/+$/, "")}/fail`, { method: "POST", body: oneLine(msg, 200), signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return true;
      } catch (e) { log({ evt: "hc_failed", name, ok, reason: e?.name === "TimeoutError" ? "timeout" : String(e?.message ?? "error").replace(/https?:\/\/\S+/g, "[url]").slice(0, 60) }); return false; }
    },
  };
}

// Which pings a phase change calls for. Pure. An unreached check gets a "skip:<why>" success when the day ended on purpose,
// a /fail when it ended broken, so every check hears something every day.
const CHAIN = ["PREFLIGHT", "DRAFT", "REQUEST", "PUBLISH"];
const ON_PURPOSE = { SKIPPED_BY_FOUNDER: "founder", EXPIRED: "expired", HELD: "held" };
const BROKEN = ["SKIPPED_PREFLIGHT", "SKIPPED_PIPELINE", "SKIPPED_MISSED_START", "RENDER_FAILED", "PUBLISH_FAILED", "PUBLISH_UNKNOWN"];
export function pingsFor(day, { dryRun = false } = {}) {
  const reached = { PREFLIGHT: !!day.preflight?.ok, DRAFT: !!day.draft, REQUEST: !!day.tg?.request_sent_at, PUBLISH: day.phase === "PUBLISHED" };
  const rest = () => CHAIN.filter((n) => !reached[n]);
  const why = oneLine(day.reason ?? day.phase, 120);
  switch (day.phase) {
    case "DRAFTED": return [{ name: "DRAFT", ok: true, msg: `drafted ${day.date}` }];
    case "AWAITING_APPROVAL": return [{ name: "REQUEST", ok: true, msg: `cards sent ${day.date}` }];
    case "PUBLISHED": return [{ name: "PUBLISH", ok: true, msg: `published ${day.date}` }];
    case "HELD":
      if (dryRun && String(day.reason).startsWith("dry-run")) return [{ name: "PUBLISH", ok: true, msg: `dry-run: nothing posted (${day.date})` }];
  }
  if (ON_PURPOSE[day.phase]) return rest().map((name) => ({ name, ok: true, msg: `skip:${ON_PURPOSE[day.phase]}` }));
  // PUBLISH_FAILED / PUBLISH_UNKNOWN: the gate pings PUBLISH /fail itself, exactly once per day, at the moment the day needs the founder (day.hc_fail_sent); the other checks are not affected.
  if (BROKEN.includes(day.phase)) return rest().filter((name) => !(["PUBLISH_FAILED", "PUBLISH_UNKNOWN"].includes(day.phase) && name === "PUBLISH")).map((name) => ({ name, ok: false, msg: `${day.phase}: ${why}` }));
  return [];
}
