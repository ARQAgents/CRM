import { fetchLimited } from "./net.mjs";
import { norm, entities, intersectSize } from "./text.mjs";
import { hits } from "./score.mjs";
import { matchTitle, modelKey } from "./releases.mjs";

// Tip feed: ranking hints from The AI Daily Brief's machine endpoints. NEVER a source: nugget text is matched in memory and
// dropped; only nugget ids and edition dates ever leave this module. Config: config/tips.json.

const realDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const dayNum = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400e3);
const cap = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");

async function getJson(url, { tc, net, robots, maxBytes }) {
  const r = await fetchLimited(url, { net, domains: tc.domains, kind: "json", timeoutMs: Math.min(8000, tc.timeout_ms), maxBytes: maxBytes + 1, retries: 0, sameHost: true, allow: (u) => robots.allowed(u, tc.domains) });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  if (Buffer.byteLength(r.text) > maxBytes) throw new Error("over size cap");
  try { return JSON.parse(r.text); } catch { throw new Error("bad JSON"); }
}

// agent.json -> editions dated within [date - max_edition_age_days, date], newest first, at most max_editions.
export function pickEditions(agent, { date, tc }) {
  const list = Array.isArray(agent) ? agent : agent?.editions;
  if (!Array.isArray(list)) throw new Error("agent.json: no editions list");
  const today = dayNum(date);
  const dates = [...new Set(list.map((e) => e?.date).filter((d) => realDate(d) && today - dayNum(d) <= tc.max_edition_age_days && dayNum(d) <= today))];
  return dates.sort().reverse().slice(0, tc.max_editions);
}

// One edition -> tips. Takes and unknown types are skipped; every string is capped; nothing but ids/dates/matchers is kept.
export function parseEdition(ed, { edition_date, tc, rx, stop }) {
  if (!ed || !Array.isArray(ed.nuggets)) throw new Error(`edition ${edition_date}: no nuggets array`);
  const items = [], releases = [];
  let seen = 0, used = 0;
  ed.nuggets.slice(0, tc.max_nuggets).forEach((n, i) => {
    if (!n || typeof n !== "object" || !tc.types.includes(n.type)) return;
    seen++;
    const headline = cap(n.headline, tc.max_string), attribution = cap(n.attribution, tc.max_string);
    if (!headline) return;
    const nugget_id = `${edition_date}#${i}`; // the site's own id is never kept
    const base = { nugget_id, edition_date };
    const text = norm(`${headline}. ${attribution}`);
    let any = false;
    for (const p of tc.people) {
      if (hits(text, p.names).length) { items.push({ ...base, kind: "person", person: p.id, names: p.names }); any = true; }
    }
    const ents = new Set([...entities(headline, stop)].filter((e) => !tc.topic_ignore.includes(e)));
    if (ents.size >= tc.topic_min_entities) { items.push({ ...base, kind: "topic", ents }); any = true; }
    if (tc.release_categories.includes(n.category) && matchTitle(headline, rx)) {
      const key = modelKey(headline, rx);
      if (key) { releases.push({ ...base, key }); any = true; }
    }
    if (any) used++;
  });
  return { items, releases, seen, used };
}

// Never throws. Resolves to null when the tip feed is off; otherwise {items, releases, stats}.
export async function loadTips({ tc, net, robots, date, rx, stop, log }) {
  if (!tc?.enabled) return null;
  const stats = { editions: [], nuggets_seen: 0, nuggets_used: 0, errors: [] };
  const out = { items: [], releases: [], stats };
  let closed = false; // set when the race ends: the returned object is final, a late fetch cannot touch it or the log
  const work = async () => {
    const agent = await getJson(`${tc.base}/agent.json`, { tc, net, robots, maxBytes: tc.max_agent_bytes });
    for (const edition_date of pickEditions(agent, { date, tc })) {
      try { // one bad edition does not discard the others
        const ed = await getJson(`${tc.base}/e/${edition_date}.json`, { tc, net, robots, maxBytes: tc.max_edition_bytes });
        const r = parseEdition(ed, { edition_date, tc, rx, stop });
        if (closed) return;
        out.items.push(...r.items); out.releases.push(...r.releases);
        stats.editions.push(edition_date); stats.nuggets_seen += r.seen; stats.nuggets_used += r.used;
      } catch (e) { if (!closed) stats.errors.push(`${edition_date}: ${String(e.message ?? e).slice(0, 120)}`); }
    }
  };
  let timer;
  try {
    await Promise.race([work(), new Promise((_, no) => { timer = setTimeout(() => no(new Error("timed out")), tc.timeout_ms); timer.unref?.(); })]);
  } catch (e) { stats.errors.push(String(e.message ?? e).slice(0, 120)); } finally { closed = true; clearTimeout(timer); }
  if (stats.errors.length) log?.warn(`tip feed: ${stats.errors.join("; ")} (continuing${out.items.length || out.releases.length ? " with what was read" : " without tips"})`);
  return out;
}

// Boost matching global clusters (already scored, not dropped). One boost per cluster, at most max_boosted clusters per run, never
// above max_boost. Mutates score/breakdown and sets c.tip = {kind, nugget_id, edition_date}. Returns the boosted clusters.
export function applyTips(clusters, tips, tc) {
  if (!tips?.items.length) return [];
  const boosted = [];
  for (const c of [...clusters].sort((a, b) => b.score - a.score)) {
    if (boosted.length >= tc.max_boosted) break;
    if (c.region !== "global" || c.drop || c.breakdown?.hype < 0) continue; // hype-penalised clusters get no tip boost
    const text = norm(c.members.map((m) => `${m.title}. ${m.summary ?? ""}`).join(" "));
    const ents = new Set(c.members.flatMap((m) => [...m.ents]));
    let best = null;
    for (const t of tips.items) {
      const b = t.kind === "person" ? (hits(text, t.names).length ? tc.person_boost : 0) : (intersectSize(t.ents, ents) >= tc.topic_min_entities ? tc.topic_boost : 0);
      if (b > (best?.boost ?? 0)) best = { boost: Math.min(b, tc.max_boost), t };
    }
    if (!best) continue;
    c.score = Math.min(100, c.score + best.boost);
    c.breakdown = { ...c.breakdown, tip: best.boost };
    c.tip = { kind: best.t.kind, nugget_id: best.t.nugget_id, edition_date: best.t.edition_date };
    boosted.push(c);
  }
  return boosted;
}
