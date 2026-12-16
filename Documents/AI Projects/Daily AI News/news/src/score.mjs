import { norm, stripOutlet } from "./text.mjs";

const reCache = new Map();
// Term -> regex on normalized text. Trailing "*" = prefix match.
function termRe(term) {
  let re = reCache.get(term);
  if (!re) {
    const pre = term.endsWith("*"), t = norm(term.replace(/\*$/, "")).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(String.raw`(?<![\p{L}\p{N}])` + t + (pre ? "" : String.raw`(?![\p{L}\p{N}])`), "u");
    reCache.set(term, re);
  }
  return re;
}
export const hits = (normText, terms) => terms.filter((t) => termRe(t).test(normText));

const famCache = new WeakMap();
// Big model release from a top-tier AI source: tier <= max_tier, global, title (outlet suffix stripped) has a release word and a
// named model family (config/releases.json families, so the slot detector and this one agree), and no hype/rumor/lawsuit pattern.
export function isMajorRelease(item, scoring, releases) {
  const mr = scoring.major_release;
  if (!mr?.enabled || !releases?.families || item.region !== "global" || item.tier > mr.max_tier) return false;
  const title = stripOutlet(String(item.title ?? ""));
  if (scoring.hype_terms.some((p) => new RegExp(p, "i").test(norm(title)))) return false;
  let fams = famCache.get(releases);
  if (!fams) famCache.set(releases, fams = releases.families.map((f) => new RegExp(f))); // case-sensitive, as in the release slot
  return hits(norm(title), mr.release_terms).length > 0 && fams.some((r) => r.test(title));
}

// Item-level relevance gate. gate: none | ai | ph.
export function passesGate(item, topics) {
  if (item.gate === "none") return { ok: true };
  const text = norm(`${item.title}. ${item.summary ?? ""}`);
  const ai = hits(text, topics.ai_terms);
  if (item.gate === "ai") return ai.length ? { ok: true } : { ok: false, reason: "no_ai_terms" };
  const anchor = hits(text, topics.anchors).length > 0;
  const cats = new Set();
  for (const [c, terms] of Object.entries(topics.categories)) if (hits(text, terms).length) cats.add(c);
  const catHits = Object.values(topics.categories).flatMap((terms) => hits(text, terms));
  if (!anchor) return { ok: false, reason: "no_ph_anchor" };
  if (!ai.length && new Set(catHits).size < 2) return { ok: false, reason: "weak_ph_topic" };
  if (!ai.length && hits(text, topics.exclude).length) return { ok: false, reason: "excluded_topic" };
  return { ok: true };
}

// Deterministic 0-100 score for a cluster (members already enriched).
export function scoreCluster(members, { now, windowMs, scoring, topics, region }) {
  const text = norm(members.map((m) => `${m.title}. ${m.summary ?? ""}`).join(" "));
  const titles = norm(members.map((m) => m.title).join(" "));
  const w = scoring.weights;
  // ai_terms only gate; business relevance counts business terms (+ PH topic categories for PH stories)
  const terms = region === "ph" ? [...scoring.business_terms, ...Object.values(topics.categories).flat()] : scoring.business_terms;
  const relevance = Math.min(w.relevance, hits(text, [...new Set(terms)]).length * scoring.relevance_per_hit);
  const newest = Math.max(...members.map((m) => m.published));
  const recency = Math.round(w.recency * Math.max(0, 1 - (now - newest) / windowMs));
  const outlets = Math.max(1, new Set(members.filter((m) => m.tier < 3).map((m) => m.outlet)).size); // aggregators do not corroborate
  const corroboration = scoring.corroboration_points[Math.min(outlets, 3)];
  const bestTier = Math.min(...members.map((m) => m.tier));
  const tier = scoring.tier_points[bestTier];
  const nums = new Set(members.flatMap((m) => [...m.nums]));
  const concreteness = Math.min(w.concreteness, (nums.size ? 4 : 0) + ([...nums].some((n) => /[A-Z%]/.test(n)) ? 3 : 0) + (members[0].ents.size >= 2 ? 3 : 0));
  const hype = scoring.hype_terms.some((p) => new RegExp(p, "i").test(titles)) ? scoring.hype_penalty : 0;
  const breakdown = { relevance, recency, corroboration, tier, concreteness, hype: -hype };
  const actionable = hits(norm(members.map((m) => m.title).join(" ")), scoring.actionable_terms).length > 0;
  return { score: Math.max(0, relevance + recency + corroboration + tier + concreteness - hype), breakdown, actionable };
}
