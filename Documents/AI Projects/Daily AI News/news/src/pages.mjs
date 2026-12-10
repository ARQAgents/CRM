// Sources with no RSS: "page" sources (listing page -> article links) and "lead" sources (aggregator feeds whose outbound
// links are re-attributed to the real publisher). Every URL here is untrusted: same guarded fetch, domain allowlist and
// robots.txt check as everything else (no cross-host redirects), hard caps on fetch counts. An item without a date and a
// title read from the article page itself is dropped; we never guess either.
import { fetchLimited, checkUrl } from "./net.mjs";
import { walk, stripHtml, isHidden, HTML_CAP } from "./html.mjs";
import { decodeEntities } from "./text.mjs";
import { parseDate, loadFeed } from "./feeds.mjs";
import { canonicalize, cleanUrl } from "./url.mjs";
import { makeRobots } from "./robots.mjs";
import { openPageDates } from "./page-dates.mjs";

export const DEFAULT_MAX_ITEMS = 8;
export const LEAD_MAX_CANDIDATES = 15; // lead-derived article fetches (= max lead-derived items) per run
export const LEAD_PER_ITEM = 5;
export const LEAD_MAX_PAGES = 8; // lead item pages fetched because the feed carried no usable links
const CONCURRENCY = 4;
const FETCH_FACTOR = 3; // new (not yet cached) article fetches per run and source: 3x max_items
const DATE_SEGMENT_TOLERANCE = 2 * 86400e3;
const NOT_MAIN = new Set(["nav", "footer", "header", "aside", "form", "script", "style", "noscript", "template", "svg", "button", "select"]);
const VOID = new Set(["br", "img", "hr", "input", "meta", "link", "source", "wbr", "col", "area", "base", "embed", "param", "track"]);
const ARTICLE_TYPE = /Article|BlogPosting|Report/;
// user-content / support hosts are never a publisher voice, whatever the config says
const UGC_HOST = /^(forums?|community|techcommunity|help|answers|sites|support|discuss|groups)\./;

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

// Tracks where the walker is: hidden subtree, boilerplate (nav/footer/...), or inside <article>/<main>.
function tracker() {
  const st = [];
  let hid = 0, skip = 0, main = 0;
  return {
    open(name, attrs, selfClosing) {
      if (VOID.has(name) || selfClosing) return;
      const f = { name, hid: Number(isHidden(attrs)), skip: Number(NOT_MAIN.has(name)), main: Number(name === "article" || name === "main") };
      st.push(f); hid += f.hid; skip += f.skip; main += f.main;
    },
    close(name) {
      let k = st.length - 1;
      while (k >= 0 && st[k].name !== name) k--;
      if (k < 0) return;
      while (st.length > k) { const f = st.pop(); hid -= f.hid; skip -= f.skip; main -= f.main; }
    },
    get hidden() { return hid > 0; },
    get inMain() { return main > 0 && skip === 0 && hid === 0; },
  };
}

// <a href> links: [{url (absolute, no #fragment), text, main}] in document order. Hidden links are skipped.
// main = inside <article>/<main>, outside nav/footer/etc.
export function extractLinks(html, base, { skipHidden = true } = {}) {
  const out = [], t = tracker();
  let cur = null;
  const end = () => { if (cur) { out.push({ url: cur.url, text: stripHtml(cur.text.join("")), main: cur.main }); cur = null; } };
  walk(String(html).slice(0, HTML_CAP), {
    text(s) { if (cur) cur.text.push(s); },
    open(name, attrs, selfClosing) {
      if (name === "a") end();
      t.open(name, attrs, selfClosing);
      if (name !== "a" || selfClosing || (skipHidden && t.hidden)) return;
      const href = attr(attrs, "href").trim();
      if (!href || href.startsWith("#")) return;
      try { const u = new URL(href, base); u.hash = ""; if (/^https?:$/.test(u.protocol)) cur = { url: u.href, text: [], main: t.inMain }; } catch { /* unusable href */ }
    },
    close(name) { if (name === "a") end(); t.close(name); },
  });
  end();
  return out;
}

// Nodes that may describe the page's article: the root, array members, and @graph members (no deeper).
function ldNodes(raw) {
  let root;
  try { root = JSON.parse(raw); } catch { return []; }
  const out = [];
  for (const n of [root].flat()) {
    if (!n || typeof n !== "object") continue;
    out.push(n);
    if (Array.isArray(n["@graph"])) out.push(...n["@graph"].filter((g) => g && typeof g === "object"));
  }
  return out.filter((n) => ARTICLE_TYPE.test([n["@type"]].flat().join(" ")));
}

// Title, description and publish date of one article page. published = NaN when the page carries no trustworthy date.
// Date order: article:published_time, datePublished on the Article node itself, first <time datetime> inside <article>/<main>.
export function articleMeta(html, tz = "+00:00") {
  let title = "", inTitle = false, titleDone = false, og = "", desc = "", metaDate = "", timeDate = "";
  const ld = [], t = tracker();
  walk(String(html).slice(0, HTML_CAP), {
    text(s) { if (inTitle) title += s; },
    script(name, attrs, content) { if (name === "script" && /ld\+json/i.test(attrs)) ld.push(content); },
    open(name, attrs, selfClosing) {
      if (name === "meta") {
        const k = (attr(attrs, "property") || attr(attrs, "name")).toLowerCase(), v = attr(attrs, "content");
        if (k === "og:title") og ||= v;
        else if (k === "og:description" || k === "description") desc ||= v;
        else if (k === "article:published_time" || k === "og:article:published_time") metaDate ||= v;
        return;
      }
      t.open(name, attrs, selfClosing);
      if (name === "time" && !timeDate && t.inMain) timeDate = attr(attrs, "datetime");
      else if (name === "title" && !titleDone) inTitle = true;
    },
    close(name) { t.close(name); if (name === "title" && inTitle) { inTitle = false; titleDone = true; } },
  });
  const ldDates = ld.flatMap(ldNodes).map((n) => n.datePublished).filter((d) => typeof d === "string");
  const cands = [metaDate, ...ldDates, timeDate].filter((s) => /^\d{4}-\d{2}-\d{2}/.test(s ?? "")); // ISO 8601 only: the legacy Date parser turns junk into a date
  const published = cands.map((s) => parseDate(s, tz)).find((x) => !Number.isNaN(x)) ?? NaN;
  return { title: stripHtml(og || title).slice(0, 300), summary: stripHtml(desc).slice(0, 1500), published };
}

// A y/m/d segment in the URL path that disagrees with the page's date by more than 2 days = a re-dated old post.
const urlDateMismatch = (url, published) => {
  const m = new URL(url).pathname.match(/\/(20\d\d)[/-](\d\d)[/-](\d\d)(?=[/.-]|$)/);
  return !!m && Math.abs(Date.UTC(+m[1], +m[2] - 1, +m[3]) - Math.floor(published / 86400e3) * 86400e3) > DATE_SEGMENT_TOLERANCE;
};

const itemFor = (s, { title, url, published, summary = "" }) => ({ source: s.id, outlet: s.outlet, region: s.region, tier: s.tier, gate: s.gate, title, url, published, summary, content: "" });
const inWindow = (t, now, maxAgeMs) => t >= now - maxAgeMs && t <= now + 2 * 3600e3;

// Exact hosts a source speaks for. lead_hosts if configured, else its feed/listing host and the www variant.
export function hostsOf(source) {
  const base = (new URL(source.url).hostname || source.domains[0]).toLowerCase().replace(/^www\./, ""); // file: fixture feeds have no host
  return (source.lead_hosts ?? [base, `www.${base}`]).map((h) => h.toLowerCase()).filter((h) => !UGC_HOST.test(h));
}

// GET one HTML page under robots + domain rules, never leaving the host. robots.txt is asked before every hop (a disallowed
// target is never requested). null = not a 200. Returns {text, url (after same-host redirects), truncated}.
async function getHtml(url, { net, domains, robots, timeoutMs = 10000, maxBytes = HTML_CAP }) {
  const r = await fetchLimited(url, { net, domains, kind: "article", timeoutMs, maxBytes, sameHost: true, allow: (u) => robots.allowed(u, domains) });
  if (r.status !== 200) return null;
  return { text: r.text, url: r.url, truncated: Buffer.byteLength(r.text) >= maxBytes };
}

// Fetch an article page and read its title and date. null = could not be fetched (not cacheable, may be transient).
async function readArticle(source, url, { net, robots }) {
  let page;
  try { page = await getHtml(url, { net, domains: source.domains, robots }); } catch { return null; }
  if (page == null) return null;
  return articleMeta(page.text, source.tz);
}

// What a read article is worth: {item} | {drop: undated|out_of_window|date_mismatch|no_title}
function judge(source, url, m, { now, maxAgeMs }) {
  if (Number.isNaN(m.published)) return { drop: "undated" };
  if (!inWindow(m.published, now, maxAgeMs)) return { drop: "out_of_window" };
  if (urlDateMismatch(url, m.published)) return { drop: "date_mismatch" };
  if (!m.title) return { drop: "no_title" };
  return { item: itemFor(source, { title: m.title, url, published: m.published, summary: m.summary }) };
}

async function datedItem(source, url, ctx) {
  const m = await readArticle(source, url, ctx);
  return m ? judge(source, url, m, ctx) : { drop: "failed" };
}

const tally = (results) => { const s = {}; for (const r of results) if (r.drop) s[r.drop] = (s[r.drop] ?? 0) + 1; return s; };

// Listing page -> same result shape as loadFeed.
export async function loadPage(source, { now, maxAgeMs, net, robots = makeRobots(net), dates = openPageDates(null, { now }) }) {
  const t0 = Date.now();
  const res = { id: source.id, region: source.region, ok: false, items: [], ms: 0 };
  try {
    const list = await getHtml(source.url, { net, domains: source.domains, robots, timeoutMs: 20000 });
    if (list == null) throw new Error("listing not fetchable (HTTP status)");
    if (list.truncated) res.truncated = true;
    const pat = new RegExp(source.link_pattern), hosts = new Set(hostsOf(source));
    const best = new Map(); // canonical url -> link; first occurrence wins
    let off_pattern = 0;
    for (const l of extractLinks(list.text, list.url, { skipHidden: false })) { // the publisher's own listing: animated cards often start at opacity:0
      let u;
      try { u = checkUrl(l.url, { domains: source.domains }); } catch { continue; }
      if (u.protocol !== "https:" || !hosts.has(u.hostname)) continue;
      if (!pat.test(u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname)) { off_pattern++; continue; } // /news/x/ = /news/x
      const k = canonicalize(l.url);
      if (!best.has(k)) best.set(k, l);
    }
    const links = [...best.values()], limit = source.max_items ?? DEFAULT_MAX_ITEMS;
    if (!links.length) throw new Error("0 items");
    // Links we already know (dates cached from earlier runs) cost nothing. Unknown ones are fetched, at most FETCH_FACTOR x
    // max_items per run, so a listing of any order is fully dated after a few runs and later runs fetch only what is new.
    const recs = new Map(), todo = [];
    for (const l of links) { const e = dates.get(source.id, l.url); if (e) recs.set(l.url, { published: e.d ?? NaN, title: e.t ?? "", summary: e.s ?? "" }); else todo.push(l); }
    const fetched = todo.slice(0, FETCH_FACTOR * limit);
    let failed = 0;
    for (let i = 0; i < fetched.length; i += CONCURRENCY) {
      const batch = fetched.slice(i, i + CONCURRENCY);
      const got = await Promise.all(batch.map((l) => readArticle(source, l.url, { net, robots })));
      got.forEach((m, j) => {
        if (!m) { failed++; return; }
        recs.set(batch[j].url, m);
        dates.set(source.id, batch[j].url, { c: now, d: Number.isNaN(m.published) ? null : m.published, t: m.title, s: m.summary });
      });
    }
    const drops = {}, items = [];
    for (const l of links) {
      const m = recs.get(l.url);
      if (!m) continue;
      const r = judge(source, l.url, m, { now, maxAgeMs });
      if (r.item) items.push(r.item); else drops[r.drop] = (drops[r.drop] ?? 0) + 1;
    }
    items.sort((a, b) => b.published - a.published);
    Object.assign(res, {
      ok: true, items: items.slice(0, limit), total: links.length, cached: links.length - todo.length, fetched: fetched.length, unchecked: todo.length - fetched.length, failed, off_pattern,
      undated: drops.undated ?? 0, out_of_window: drops.out_of_window ?? 0, date_mismatch: drops.date_mismatch ?? 0, no_title: drops.no_title ?? 0, in_window: Math.min(items.length, limit),
    });
  } catch (e) { res.error = String(e.message ?? e).slice(0, 200); }
  res.ms = Date.now() - t0;
  return res;
}

export const loadSource = (source, opts) => (source.kind === "page" ? loadPage(source, opts) : loadFeed(source, opts));

// host -> the single source that speaks for it (a host claimed by two sources is ambiguous and belongs to neither).
function hostMap(targets) {
  const m = new Map();
  for (const t of targets) for (const h of hostsOf(t)) m.set(h, m.has(h) ? null : t);
  return m;
}
function targetFor(url, hosts) {
  try { const u = checkUrl(url); return u.protocol === "https:" ? hosts.get(u.hostname.toLowerCase()) ?? null : null; } catch { return null; }
}

// Lead feed items -> candidate items attributed to the publisher that owns each outbound link's exact host. The lead itself
// is never an item or an outlet. Links to any other host are dropped before any fetch.
export async function expandLeads(leadResults, { sources, seenCanon, now, maxAgeMs, net, robots = makeRobots(net), log }) {
  const targets = sources.filter((s) => s.enabled && s.role !== "lead" && s.tier < 3);
  const hosts = hostMap(targets);
  const stats = { leads: leadResults.length, lead_items: 0, links_kept: 0, links_dropped: 0, pages_fetched: 0, fetched: 0, items: 0, drops: {} };
  const picked = new Map(); // canon -> {url, target}
  const keep = (links, lead, perItem) => {
    let n = 0;
    for (const l of links) {
      if (n >= perItem || picked.size >= LEAD_MAX_CANDIDATES) break;
      const t = targetFor(l.url, hosts);
      if (!t || new URL(l.url).pathname === "/") { stats.links_dropped++; continue; }
      const k = canonicalize(l.url);
      if (seenCanon.has(k) || picked.has(k)) continue;
      picked.set(k, { url: cleanUrl(l.url), target: t });
      n++;
    }
    return n;
  };
  // items whose feed content has no publisher link get their page fetched (capped, concurrent)
  const needPage = [];
  for (const r of leadResults) {
    for (const it of [...r.items].sort((a, b) => b.published - a.published)) {
      if (picked.size >= LEAD_MAX_CANDIDATES) break;
      stats.lead_items++;
      const inFeed = extractLinks(it.content, it.url);
      keep(inFeed, r.source, LEAD_PER_ITEM);
      if (!inFeed.some((l) => targetFor(l.url, hosts)) && needPage.length < LEAD_MAX_PAGES) needPage.push({ it, lead: r.source });
    }
  }
  stats.pages_fetched = needPage.length;
  const pages = await mapLimit(needPage, async ({ it, lead }) => {
    try { return await getHtml(it.url, { net, domains: lead.domains, robots }); } catch { return null; } // a lead page that will not load just yields nothing
  });
  needPage.forEach(({ lead }, i) => {
    if (!pages[i]) return;
    const all = extractLinks(pages[i].text, pages[i].url);
    keep(all.some((l) => l.main) ? all.filter((l) => l.main) : all, lead, LEAD_PER_ITEM);
  });
  stats.links_kept = picked.size;
  const results = await mapLimit([...picked.values()], (c) => datedItem(c.target, c.url, { now, maxAgeMs, net, robots }));
  stats.fetched = results.length;
  stats.drops = tally(results);
  const items = results.filter((r) => r.item).map((r) => ({ ...r.item, leadDerived: true })); // the later article fetch stays on the item's host
  stats.items = items.length;
  log?.info(`leads: ${stats.lead_items} lead items, ${stats.pages_fetched} pages, ${stats.links_kept} links kept, ${stats.links_dropped} dropped, ${stats.items} dated items (${JSON.stringify(stats.drops)})`);
  return { items, stats };
}
