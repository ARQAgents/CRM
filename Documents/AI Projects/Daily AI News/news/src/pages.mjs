// Sources with no RSS: "page" sources (listing page -> article links) and "lead" sources (aggregator feeds whose outbound
// links are re-attributed to the real publisher). Every URL here is untrusted: same guarded fetch, domain allowlist and
// robots.txt check as everything else, hard caps on fetch counts. An item without a date from the article itself is dropped.
import { fetchLimited, checkUrl, hostMatches } from "./net.mjs";
import { walk, stripHtml } from "./html.mjs";
import { decodeEntities } from "./text.mjs";
import { parseDate, loadFeed } from "./feeds.mjs";
import { canonicalize, cleanUrl } from "./url.mjs";
import { makeRobots } from "./robots.mjs";

export const DEFAULT_MAX_ITEMS = 8;
export const LEAD_MAX_CANDIDATES = 15; // lead-derived article fetches (= max lead-derived items) per run
export const LEAD_PER_ITEM = 5;
export const LEAD_MAX_PAGES = 8; // lead item pages fetched because the feed carried no usable links
const CONCURRENCY = 4;
const NOT_MAIN = new Set(["nav", "footer", "header", "aside", "form", "script", "style", "noscript", "template", "svg", "button", "select"]);

const attr = (attrs, name) => {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3]) : "";
};

async function mapLimit(list, fn, n = CONCURRENCY) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i]); } }));
  return out;
}

// <a href> links: [{url (absolute, no #fragment), text, main}] in document order. main = inside <article>/<main>, outside nav/footer/etc.
export function extractLinks(html, base) {
  const out = [];
  let skip = 0, main = 0, cur = null;
  const end = () => { if (cur) { out.push({ url: cur.url, text: stripHtml(cur.text.join("")), main: cur.main }); cur = null; } };
  walk(String(html), {
    text(t) { if (cur) cur.text.push(t); },
    open(name, attrs, selfClosing) {
      if (selfClosing) return;
      if (name === "a") {
        end();
        try { const u = new URL(attr(attrs, "href").trim(), base); u.hash = ""; if (/^https?:$/.test(u.protocol)) cur = { url: u.href, text: [], main: main > 0 && skip === 0 }; } catch { /* unusable href */ }
      } else if (NOT_MAIN.has(name)) skip++;
      else if (name === "article" || name === "main") main++;
    },
    close(name) {
      if (name === "a") end();
      else if (NOT_MAIN.has(name)) skip = Math.max(0, skip - 1);
      else if (name === "article" || name === "main") main = Math.max(0, main - 1);
    },
  });
  end();
  return out;
}

const ldDate = (raw) => {
  const find = (n, d) => {
    if (d > 8 || !n || typeof n !== "object") return null;
    if (typeof n.datePublished === "string") return n.datePublished;
    for (const v of Array.isArray(n) ? n : Object.values(n)) { const r = find(v, d + 1); if (r) return r; }
    return null;
  };
  try { return find(JSON.parse(raw), 0); } catch { return null; }
};

// Title, description and publish date of one article page. published = NaN when the page carries no date (we never guess).
// Date order: article:published_time, JSON-LD datePublished, first <time datetime>.
export function articleMeta(html, tz = "+00:00") {
  let title = "", inTitle = false, titleDone = false, og = "", desc = "", metaDate = "", timeDate = "";
  const ld = [];
  walk(String(html), {
    text(t) { if (inTitle) title += t; },
    script(name, attrs, content) { if (name === "script" && /ld\+json/i.test(attrs)) ld.push(content); },
    open(name, attrs) {
      if (name === "meta") {
        const k = (attr(attrs, "property") || attr(attrs, "name")).toLowerCase(), v = attr(attrs, "content");
        if (k === "og:title") og ||= v;
        else if (k === "og:description" || k === "description") desc ||= v;
        else if (k === "article:published_time" || k === "og:article:published_time") metaDate ||= v;
      } else if (name === "time") timeDate ||= attr(attrs, "datetime");
      else if (name === "title" && !titleDone) inTitle = true;
    },
    close(name) { if (name === "title" && inTitle) { inTitle = false; titleDone = true; } },
  });
  const cands = [metaDate, ...ld.map(ldDate), timeDate].filter((s) => /^\d{4}-\d{2}-\d{2}/.test(s ?? "")); // ISO 8601 only: the legacy Date parser turns junk into a date
  const published = cands.map((s) => parseDate(s, tz)).find((t) => !Number.isNaN(t)) ?? NaN;
  return { title: stripHtml(og || title).slice(0, 300), summary: stripHtml(desc).slice(0, 1500), published };
}

const itemFor = (s, { title, url, published, summary = "" }) => ({ source: s.id, outlet: s.outlet, region: s.region, tier: s.tier, gate: s.gate, title, url, published, summary, content: "" });
const inWindow = (t, now, maxAgeMs) => t >= now - maxAgeMs && t <= now + 2 * 3600e3;

// GET one HTML page under robots + domain rules. null = not allowed or not a 200.
async function getHtml(url, { net, domains, robots, timeoutMs = 10000, maxBytes = 1_000_000 }) {
  if (!(await robots.allowed(url, domains))) return null;
  const r = await fetchLimited(url, { net, domains, kind: "article", timeoutMs, maxBytes });
  return r.status === 200 ? r.text : null;
}

// Fetch an article page and read its date. -> {item} | {drop: "failed"|"undated"|"out_of_window"|"no_title"}
async function datedItem(source, url, fallbackTitle, { now, maxAgeMs, net, robots }) {
  let html;
  try { html = await getHtml(url, { net, domains: source.domains, robots }); } catch { return { drop: "failed" }; }
  if (html == null) return { drop: "failed" };
  const m = articleMeta(html, source.tz);
  if (Number.isNaN(m.published)) return { drop: "undated" };
  if (!inWindow(m.published, now, maxAgeMs)) return { drop: "out_of_window" };
  const title = m.title || fallbackTitle;
  if (!title) return { drop: "no_title" };
  return { item: itemFor(source, { title, url, published: m.published, summary: m.summary }) };
}

const tally = (results) => { const s = {}; for (const r of results) if (r.drop) s[r.drop] = (s[r.drop] ?? 0) + 1; return s; };

// Listing page -> same result shape as loadFeed.
export async function loadPage(source, { now, maxAgeMs, net, robots = makeRobots(net) }) {
  const t0 = Date.now();
  const res = { id: source.id, region: source.region, ok: false, items: [], ms: 0 };
  try {
    const html = await getHtml(source.url, { net, domains: source.domains, robots, timeoutMs: 20000, maxBytes: 1_500_000 });
    if (html == null) throw new Error("listing not fetchable (robots or HTTP status)");
    const pat = new RegExp(source.link_pattern);
    const best = new Map(); // canonical url -> {url, text}; the longest anchor text wins (image links have none)
    for (const l of extractLinks(html, source.url)) {
      let u;
      try { u = checkUrl(l.url, { domains: source.domains }); } catch { continue; }
      if (!pat.test(u.pathname)) continue;
      const k = canonicalize(l.url);
      if (!best.has(k) || l.text.length > best.get(k).text.length) best.set(k, { url: l.url, text: l.text });
    }
    // Walk the links in page order until max_items dated articles were seen. Category/tag links match the pattern too and carry
    // no date, so up to 2x max_items fetches are allowed to find them.
    const queue = [...best.values()], limit = source.max_items ?? DEFAULT_MAX_ITEMS;
    if (!queue.length) throw new Error("0 items");
    const items = [], drops = {};
    let dated = 0, tried = 0;
    while (queue.length && dated < limit && tried < 2 * limit) {
      const batch = queue.splice(0, Math.min(CONCURRENCY, 2 * limit - tried));
      tried += batch.length;
      for (const r of await Promise.all(batch.map((l) => datedItem(source, l.url, l.text.slice(0, 300), { now, maxAgeMs, net, robots })))) {
        if (r.item) { items.push(r.item); dated++; } else { drops[r.drop] = (drops[r.drop] ?? 0) + 1; if (r.drop === "out_of_window") dated++; }
      }
    }
    Object.assign(res, { ok: true, items, total: tried, undated: drops.undated ?? 0, out_of_window: drops.out_of_window ?? 0, failed: drops.failed ?? 0, in_window: items.length });
  } catch (e) { res.error = String(e.message ?? e).slice(0, 200); }
  res.ms = Date.now() - t0;
  return res;
}

export const loadSource = (source, opts) => (source.kind === "page" ? loadPage(source, opts) : loadFeed(source, opts));

// Best enabled publisher source for a link's host (longest matching domain; config order on ties). null = not ours.
function targetFor(url, targets) {
  let host;
  try { host = checkUrl(url).hostname.toLowerCase(); } catch { return null; }
  let best = null, bestLen = 0;
  for (const t of targets) for (const d of t.domains) if (hostMatches(host, [d]) && d.length > bestLen) { best = t; bestLen = d.length; }
  return best;
}

// Lead feed items -> candidate items attributed to the publisher that owns each outbound link. The lead itself is never
// an item or an outlet. Links outside the enabled non-aggregator sources are dropped before any fetch.
export async function expandLeads(leadResults, { sources, seenCanon, now, maxAgeMs, net, robots = makeRobots(net), log }) {
  const targets = sources.filter((s) => s.enabled && s.role !== "lead" && s.tier < 3);
  const stats = { leads: leadResults.length, lead_items: 0, links_kept: 0, links_dropped: 0, pages_fetched: 0, fetched: 0, items: 0, drops: {} };
  const picked = new Map(); // canon -> {url, target, text}
  const keep = (links, lead, perItem) => {
    let n = 0;
    for (const l of links) {
      if (n >= perItem || picked.size >= LEAD_MAX_CANDIDATES) break;
      const t = targetFor(l.url, targets);
      const path = t && new URL(l.url).pathname;
      if (!t || path === "/" || hostMatches(new URL(l.url).hostname, lead.domains)) { stats.links_dropped++; continue; }
      const k = canonicalize(l.url);
      if (seenCanon.has(k) || picked.has(k)) continue;
      picked.set(k, { url: cleanUrl(l.url), target: t, text: l.text });
      n++;
    }
    return n;
  };
  for (const r of leadResults) {
    const lead = r.source;
    for (const it of [...r.items].sort((a, b) => b.published - a.published)) {
      if (picked.size >= LEAD_MAX_CANDIDATES) break;
      stats.lead_items++;
      const inFeed = extractLinks(it.content, it.url);
      keep(inFeed, lead, LEAD_PER_ITEM);
      if (!inFeed.some((l) => targetFor(l.url, targets)) && stats.pages_fetched < LEAD_MAX_PAGES) {
        stats.pages_fetched++;
        try {
          const html = await getHtml(it.url, { net, domains: lead.domains, robots });
          if (html != null) {
            const all = extractLinks(html, it.url);
            keep(all.some((l) => l.main) ? all.filter((l) => l.main) : all, lead, LEAD_PER_ITEM);
          }
        } catch { /* a lead page that will not load just yields nothing */ }
      }
    }
  }
  stats.links_kept = picked.size;
  const results = await mapLimit([...picked.values()], (c) => datedItem(c.target, c.url, c.text.slice(0, 300), { now, maxAgeMs, net, robots }));
  stats.fetched = results.length;
  stats.drops = tally(results);
  const items = results.filter((r) => r.item).map((r) => r.item);
  stats.items = items.length;
  log?.info(`leads: ${stats.lead_items} lead items, ${stats.pages_fetched} pages, ${stats.links_kept} links kept, ${stats.links_dropped} dropped, ${stats.items} dated items (${JSON.stringify(stats.drops)})`);
  return { items, stats };
}
