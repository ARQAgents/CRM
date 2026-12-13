import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { enrich, matchesLedger } from "./cluster.mjs";
import { checkUrl } from "./net.mjs";
import { stripOutlet } from "./text.mjs";
import { rankCmp } from "./select.mjs";

// Dedicated "Model release" slot: detection, the persistent backlog, and queue planning. All lists live in config/releases.json.

export const compileRelease = (rc, scoring) => ({
  verbs: rc.verbs.map((s) => new RegExp(s, "i")),
  families: rc.families.map((s) => new RegExp(s)), // case-sensitive on purpose (Nova, Phi, Command...)
  familiesI: rc.families.map((s) => new RegExp(s, "i")), // ledger titles are lowercased
  exclude: [...rc.exclude, ...(scoring?.hype_terms ?? [])].map((s) => new RegExp(s, "i")),
});

const FILLER = new Set(["is", "the", "a", "an", "and", "from", "for", "with", "now", "new", "by", "to", "in", "on", "its", "as", "at", "of", "model", "models", "today", "this", "that", "week", "model"]);

export function matchTitle(title, rx) {
  const t = stripOutlet(String(title ?? ""));
  return rx.verbs.some((r) => r.test(t)) && rx.families.some((r) => r.test(t)) && !rx.exclude.some((r) => r.test(t));
}

// "claude opus 5", "gpt 55": family + up to 3 following tokens, up to the first verb or filler word. null = no usable name.
export function modelKey(title, rx, ci = false) {
  const t = stripOutlet(String(title ?? ""));
  let best = null;
  for (const r of ci ? rx.familiesI : rx.families) { const m = r.exec(t); if (m && (!best || m.index < best.index)) best = m; }
  if (!best) return null;
  const toks = t.slice(best.index + best[0].length).toLowerCase().replace(/(\d)\.(?=\d)/g, "$1").match(/[a-z0-9]+/g) ?? [];
  const name = [];
  for (const w of toks) { if (name.length >= 3 || FILLER.has(w) || rx.verbs.some((r) => r.test(w))) break; name.push(w); }
  const fam = best[0].toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return name.length || /\d/.test(fam) ? [fam, ...name].join(" ") : null;
}
export const sameKey = (a, b) => !!a && !!b && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));

// A tip that names the same model as a title-matching member. null = no confirmation.
export function confirmRelease(members, tips, rx) {
  if (!tips?.releases.length) return null;
  for (const m of members) {
    const k = modelKey(m.title, rx);
    const t = k && tips.releases.find((r) => r.key === k); // exact model name: "gpt 6" never confirms "gpt 6 mini"
    if (t) return { nugget_id: t.nugget_id, edition_date: t.edition_date };
  }
  return null;
}

const KEEP = ["source", "outlet", "url", "title", "summary", "tier", "region", "published", "gate", "leadDerived"];
const slim = (m) => { const o = {}; for (const k of KEEP) if (m[k] !== undefined) o[k] = m[k]; if (m.content) o.content = String(m.content).slice(0, 5000); return o; };

// Fresh global clusters (tips: optional tip-feed confirmations, see tips.mjs) -> release candidates, best first: [{c, key, entry}]
export function detectReleases(clusters, { rx, rc, date, tips = null, minScore = 0 }) {
  const out = [];
  for (const c of clusters) {
    if (c.region !== "global") continue;
    const q = c.members.filter((m) => m.tier < 3 && matchTitle(m.title, rx)).sort((a, b) => a.tier - b.tier || b.published - a.published);
    if (!q.length) continue;
    const lab = q.some((m) => m.tier === 1 && rc.lab_sources.includes(m.source)); // the lab's own title must match
    const outlets = new Set(q.filter((m) => m.tier <= 2).map((m) => m.outlet));
    const tip = !lab && outlets.size < 2 ? (c.drop || c.score < minScore ? null : confirmRelease(q, tips, rx)) : null; // one tier<=2 outlet + a tip naming the same model
    if (!lab && outlets.size < 2 && !tip) continue;
    const key = modelKey(q[0].title, rx);
    out.push({ c, key, entry: { id: c.id, ...(tip ? { tip } : {}), key, queued: date, topic: c.topic ?? null, score: c.score, breakdown: c.breakdown, actionable: !!c.actionable, members: c.members.filter((m) => m.tier < 3).map(slim) } });
  }
  return out.sort((a, b) => rankCmp(a.c, b.c));
}

// stored entry -> the cluster-shaped object gather's story builder expects
export function entryCluster(entry, stop) {
  const members = entry.members.map((m) => enrich(m, stop));
  const lead = [...members].sort((a, b) => a.tier - b.tier || b.published - a.published)[0];
  return { id: entry.id, region: "global", members, lead, score: entry.score ?? 0, breakdown: entry.breakdown ?? {}, actionable: entry.actionable, tier: members.reduce((lo, m) => Math.min(lo, m.tier), 9), newest: members.reduce((hi, m) => Math.max(hi, m.published), 0), topic: entry.topic ?? null };
}

const realDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const dayNum = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400e3);
const str = (v, max) => typeof v === "string" && v.length <= max;
const validMember = (m) => !!m && typeof m === "object" && str(m.url, 2000) && m.url !== "" && str(m.title, 400) && str(m.outlet, 200) && str(m.source, 100) && (m.summary == null || str(m.summary, 1000)) && (m.content == null || str(m.content, 5000)) && Number.isFinite(m.tier) && Number.isFinite(m.published);
// tip = {nugget_id, edition_date} and nothing else; anything malformed is dropped (the entry itself stays)
const cleanTip = (t) => (t && typeof t === "object" && str(t.nugget_id, 40) && t.nugget_id !== "" && realDate(t.edition_date) ? { nugget_id: t.nugget_id, edition_date: t.edition_date } : undefined);
const withTip = (e) => { const { tip, ...rest } = e; const t = cleanTip(tip); return t ? { ...rest, tip: t } : rest; };
export const MAX_BACKLOG_BYTES = 2e6;
// today (optional): an entry queued after tomorrow is a corrupt/forged date
export const validEntry = (e, today = null) => !!e && typeof e === "object" && str(e.id, 100) && e.id !== "" && (e.key == null || str(e.key, 200)) && realDate(e.queued) && (!today || dayNum(e.queued) <= dayNum(today) + 1) && Array.isArray(e.members) && e.members.length > 0 && e.members.length <= 10 && e.members.every(validMember);

// Re-check a stored entry against the CURRENT sources config: unknown/disabled source, tier change or off-domain URL = member dropped;
// outlet/tier/gate/region always come from config. null = nothing left.
export function sanitizeEntry(e, sources) {
  const members = [];
  for (const m of e.members) {
    const s = sources.find((x) => x.id === m.source && x.enabled);
    if (!s || s.tier !== m.tier || s.tier >= 3 || s.region !== "global") continue;
    try { checkUrl(m.url, { domains: s.domains }); } catch { continue; }
    members.push({ ...m, outlet: s.outlet, tier: s.tier, gate: s.gate, region: s.region });
  }
  return members.length ? withTip({ ...e, members }) : null;
}

// Never throws: a missing file is empty, an unparseable one is renamed to .corrupt and treated as empty, bad entries are skipped.
export function readBacklog(path, log, { dryRun = false, today = null } = {}) {
  if (!existsSync(path)) return [];
  try {
    if (statSync(path).size > MAX_BACKLOG_BYTES) throw new Error("file over 2 MB");
    const j = JSON.parse(readFileSync(path, "utf8"));
    if (!j || !Array.isArray(j.entries)) throw new Error("no entries array");
    return j.entries.filter((e, i) => validEntry(e, today) || (log?.warn(`release backlog: skipped invalid entry ${i + 1}`), false)).map(withTip);
  } catch (e) {
    if (!dryRun) { try { renameSync(path, `${path}.corrupt`); } catch { /* leave it */ } }
    log?.warn(`release backlog unreadable (${e.message}); ${dryRun ? "ignored (dry run)" : `moved to ${path}.corrupt`} and starting empty`);
    return [];
  }
}

export function writeBacklog(path, entries) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2));
  renameSync(tmp, path);
}

// Drop these ids (written into a draft, or failed verification). Never throws.
export function removeFromBacklog(path, ids, log) {
  try {
    const set = new Set(ids);
    const cur = readBacklog(path, log);
    const next = cur.filter((e) => !set.has(e.id));
    if (next.length !== cur.length) writeBacklog(path, next);
  } catch (e) { log?.warn(`release backlog not updated: ${e.message}`); }
}

// Backlog (oldest first) + fresh finds -> the ordered queue for today's slot. Expired, already-in-ledger and duplicate entries are dropped.
const oldest = (e) => e.members.reduce((lo, m) => Math.min(lo, m.published), Infinity);
export function planQueue({ backlog, fresh, ledgerRows, ledgerItems, date, rc, rx, stop, log, sources = null }) {
  const ledgerKeys = ledgerRows.map((r) => modelKey(r.title_norm, rx, true)).filter(Boolean);
  const seenIds = new Set(), seenCanon = new Set(), keys = [];
  const queue = [];
  const sorted = [...backlog].sort((a, b) => a.queued.localeCompare(b.queued) || oldest(a) - oldest(b));
  for (const e0 of [...sorted, ...fresh.map((f) => f.entry)]) {
    const fromBacklog = backlog.includes(e0);
    const e = sources ? sanitizeEntry(e0, sources) : e0;
    if (!e) { log?.info(`release backlog: dropped ${e0.id} (source no longer valid)`); continue; }
    const canons = e.members.map((m) => enrich(m, stop)).map((m) => m.canon).filter(Boolean);
    const why = dayNum(date) - dayNum(e.queued) > rc.expire_days ? "expired"
      : e.members.some((m) => matchesLedger(enrich(m, stop), ledgerItems)) || ledgerKeys.some((k) => sameKey(k, e.key)) ? "in_ledger"
      : seenIds.has(e.id) || canons.some((c) => seenCanon.has(c)) || keys.some((k) => sameKey(k, e.key)) ? "duplicate" : null;
    if (why) { if (fromBacklog) log?.info(`release backlog: dropped ${e.id} (${why})`); continue; }
    seenIds.add(e.id); canons.forEach((c) => seenCanon.add(c)); if (e.key) keys.push(e.key);
    queue.push(e);
  }
  return queue;
}
