import { readFileSync } from "node:fs";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { fetchLimited, checkUrl } from "./net.mjs";
import { stripHtml } from "./html.mjs";
import { decodeEntities } from "./text.mjs";

export const MAX_ITEMS = 500;
const MAX_DESC = 20_000;

// DTD entities are never expanded (no billion-laughs, no XXE); the five XML entities and numeric refs are decoded by us.
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text", trimValues: true, processEntities: false, isArray: (n) => ["item", "entry", "link", "category"].includes(n) });

// Strip publisher boilerplate that would fake relevance signals ("appeared first on Newsbytes.PH", "MANILA, Philippines -").
export const cleanSummary = (s) => s.replace(/\s*The post .{0,200}? appeared first on .{0,80}$/i, "").replace(/\s*appeared first on .{0,80}$/i, "").replace(/^\s*[A-Z][A-Za-z .]{2,25},\s*(Philippines|PH)\s*[–—-]\s*/, "").trim();

const txt = (v) => (v == null ? "" : Array.isArray(v) ? txt(v[0]) : typeof v === "object" ? txt(v["#text"]) : String(v));
const dec = (v) => decodeEntities(txt(v));

function itemLink(it) {
  const links = it.link ?? [];
  for (const l of links) {
    if (typeof l === "string") { if (l.trim()) return decodeEntities(l.trim()); continue; }
    if (l?.["@_href"] && (!l["@_rel"] || l["@_rel"] === "alternate")) return decodeEntities(l["@_href"]);
  }
  const gs = decodeEntities(txt(it.guid));
  return /^https?:\/\//.test(gs) ? gs : "";
}

// Dates with no zone are read in the source's own zone (tz: "+08:00" for PH outlets), never the server's.
export function parseDate(s, tz = "+00:00") {
  s = s.trim().replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-]\d{2})$/, "$1:00"); // ISO offset without minutes (+08)
  if (!s) return NaN;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|[ECMP][SD]T|PHT))\s*$/i.test(s);
  if (!hasZone) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += `T00:00:00${tz}`;
    else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = `${s.replace(" ", "T")}${tz}`;
    else s += ` ${tz.replace(":", "")}`;
  }
  return Date.parse(s);
}

// Parse RSS/Atom XML into lean items. Items outside [now-maxAgeMs, now+2h], without a parseable date, with an unusable
// link, or (for non-aggregator sources) pointing off the source's own domains are dropped before any heavy work.
export function parseFeed(xml, source, { now, maxAgeMs }) {
  const doc = parser.parse(xml);
  const all = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? doc?.["rdf:RDF"]?.item ?? [];
  const raw = all.slice(0, MAX_ITEMS);
  const stats = { total: all.length, undated: 0, out_of_window: 0, bad_link: 0, off_domain: 0 };
  const items = [];
  for (const it of raw) {
    const t = parseDate(txt(it.pubDate) || txt(it.published) || txt(it["dc:date"]) || txt(it.updated), source.tz);
    if (Number.isNaN(t)) { stats.undated++; continue; }
    if (t < now - maxAgeMs || t > now + 2 * 3600e3) { stats.out_of_window++; continue; }
    const url = itemLink(it);
    // only public http(s) links on port 80/443; non-aggregator items must also stay on the source's own domains
    try { checkUrl(url, { domains: source.tier < 3 ? source.domains : null }); }
    catch (e) { if (/outside allowed domains/.test(e.message)) stats.off_domain++; else stats.bad_link++; continue; }
    const title = stripHtml(dec(it.title));
    if (!title) continue;
    const content = dec(it["content:encoded"]) || (it.content ? dec(it.content) : "");
    items.push({
      source: source.id, outlet: source.outlet, region: source.region, tier: source.tier, gate: source.gate,
      title, url, published: t,
      summary: cleanSummary(stripHtml((dec(it.description) || dec(it.summary) || content).slice(0, MAX_DESC))).slice(0, 1500),
      content: content.slice(0, 200_000),
    });
  }
  return { items, stats };
}

export async function loadFeed(source, { now, maxAgeMs, net, baseDir }) {
  const t0 = Date.now();
  const res = { id: source.id, region: source.region, ok: false, items: [], ms: 0 };
  try {
    let xml;
    if (source.url.startsWith("file:")) xml = readFileSync(join(baseDir, source.url.slice(5)), "utf8");
    else {
      const r = await fetchLimited(source.url, { net, domains: source.feed_domains ?? source.domains, kind: "feed", timeoutMs: 20000, maxBytes: 8_000_000 });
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
export async function loadAll(sources, opts, concurrency = 6, load = loadFeed) {
  const out = new Array(sources.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, sources.length) }, async () => {
    while (next < sources.length) { const i = next++; out[i] = await load(sources[i], opts); }
  }));
  return out;
}
