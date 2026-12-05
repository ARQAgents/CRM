import { readFileSync } from "node:fs";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { fetchLimited } from "./http.mjs";
import { stripHtml } from "./text.mjs";

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text", trimValues: true, isArray: (n) => ["item", "entry", "link", "category"].includes(n) });

// Strip publisher boilerplate that would fake relevance signals ("appeared first on Newsbytes.PH", "MANILA, Philippines -").
export const cleanSummary = (s) => s.replace(/\s*The post .{0,200}? appeared first on .{0,80}$/i, "").replace(/\s*appeared first on .{0,80}$/i, "").replace(/^\s*[A-Z][A-Za-z .]{2,25},\s*(Philippines|PH)\s*[–—-]\s*/, "").trim();

const txt = (v) => (v == null ? "" : Array.isArray(v) ? txt(v[0]) : typeof v === "object" ? txt(v["#text"]) : String(v));

function itemLink(it) {
  const links = it.link ?? [];
  for (const l of links) {
    if (typeof l === "string") { if (l.trim()) return l.trim(); continue; }
    if (l?.["@_href"] && (!l["@_rel"] || l["@_rel"] === "alternate")) return l["@_href"];
  }
  const g = it.guid;
  const gs = txt(g);
  return /^https?:\/\//.test(gs) ? gs : "";
}

// Parse RSS/Atom XML into lean items. Items outside [now-maxAgeMs, now+2h] or without a parseable date are dropped before any heavy work.
export function parseFeed(xml, source, { now, maxAgeMs }) {
  const doc = parser.parse(xml);
  const raw = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? doc?.["rdf:RDF"]?.item ?? [];
  const stats = { total: raw.length, undated: 0, out_of_window: 0 };
  const items = [];
  for (const it of raw) {
    const t = Date.parse(txt(it.pubDate) || txt(it.published) || txt(it["dc:date"]) || txt(it.updated));
    if (Number.isNaN(t)) { stats.undated++; continue; }
    if (t < now - maxAgeMs || t > now + 2 * 3600e3) { stats.out_of_window++; continue; }
    const url = itemLink(it);
    const title = stripHtml(txt(it.title));
    if (!url || !title) continue;
    const content = txt(it["content:encoded"]) || (it.content ? txt(it.content) : "");
    items.push({
      source: source.id, outlet: source.outlet, region: source.region, tier: source.tier, gate: source.gate,
      title, url, published: t,
      summary: cleanSummary(stripHtml(txt(it.description) || txt(it.summary) || content)).slice(0, 1500),
      content: content.slice(0, 200_000),
    });
  }
  return { items, stats };
}

export async function loadFeed(source, { now, maxAgeMs, fetchImpl, baseDir }) {
  const t0 = Date.now();
  const res = { id: source.id, region: source.region, ok: false, items: [], ms: 0 };
  try {
    let xml;
    if (source.url.startsWith("file:")) xml = readFileSync(join(baseDir, source.url.slice(5)), "utf8");
    else {
      const r = await fetchLimited(source.url, { fetchImpl, timeoutMs: 20000, maxBytes: 15_000_000 });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      xml = r.text;
    }
    const { items, stats } = parseFeed(xml, source, { now, maxAgeMs });
    if (stats.total === 0) throw new Error("0 items");
    Object.assign(res, { ok: true, items, ...stats, in_window: items.length });
  } catch (e) { res.error = String(e.message ?? e).slice(0, 200); }
  res.ms = Date.now() - t0;
  return res;
}

// Run loaders with bounded concurrency.
export async function loadAll(sources, opts, concurrency = 6) {
  const out = new Array(sources.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, sources.length) }, async () => {
    while (next < sources.length) { const i = next++; out[i] = await loadFeed(sources[i], opts); }
  }));
  return out;
}
