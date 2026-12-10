// JSON-LD article body, listing-page sources, lead-only sources. Local fixtures only, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { extractCandidates, pickText, fetchArticle } from "../src/article.mjs";
import { articleMeta, extractLinks, loadPage, expandLeads, LEAD_MAX_CANDIDATES, LEAD_PER_ITEM } from "../src/pages.mjs";
import { parseRobots, pathAllowed, makeRobots } from "../src/robots.mjs";
import { cleanUrl } from "../src/url.mjs";
import { main } from "../src/cli.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const NOW = Date.parse("2026-12-10T06:00:00Z"), WEEK = 7 * 86400e3;
const BODY = "Acme AI today launched Agent Builder, a no-code tool for building customer support agents. It costs $20 per month for each workspace and is available from December 10. More than 50,000 small businesses joined the waitlist during the beta, the company said.\nThe tool connects to WhatsApp, Messenger and email without writing any code, and setup took under an hour for early customers, according to the company.";
const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

// url -> html | {status, text, type}; unknown = 404. Records every requested URL.
function fakeNet(map) {
  const calls = [];
  return {
    calls,
    resolve: async () => ["93.184.216.34"],
    transport: async (url) => {
      calls.push(url);
      const v = map[url];
      if (v === undefined) return { status: 404, headers: {}, text: "" };
      const o = typeof v === "string" ? { status: 200, text: v } : v;
      return { status: o.status ?? 200, headers: { "content-type": o.type ?? "text/html" }, text: o.text ?? "" };
    },
  };
}
const page = (date, title = "T", extra = "") => `<html><head><title>${title}</title>${date ? `<meta property="article:published_time" content="${date}">` : ""}${extra}</head><body><p>x</p></body></html>`;

// ---------------------------------------------------------------- 1. JSON-LD articleBody
const BARE = (head) => `<html><head>${head}</head><body><nav><p>Home | Sections | Subscribe to our newsletter for daily updates</p></nav><div>no paragraphs here</div></body></html>`;

test("jsonld: articleBody inside @graph becomes the candidate when the page has no visible text", () => {
  const html = BARE(ld({ "@context": "https://schema.org", "@graph": [{ "@type": "WebSite", name: "x" }, { "@type": ["NewsArticle"], headline: "h", articleBody: BODY }] }));
  const { paywalled, candidates } = extractCandidates(html);
  assert.equal(paywalled, false);
  const best = pickText(candidates);
  assert.equal(best.via, "ld");
  assert.match(best.text, /Agent Builder/);
  assert.match(best.text, /\n\n/); // newline-separated body -> paragraphs
});

test("jsonld: top-level array and plain Article are read; non-article types are not", () => {
  assert.equal(pickText(extractCandidates(BARE(ld([{ "@type": "Organization" }, { "@type": "Article", articleBody: BODY }]))).candidates)?.via, "ld");
  assert.equal(pickText(extractCandidates(BARE(ld({ "@type": "Product", articleBody: BODY }))).candidates), null);
});

test("jsonld: never used when the page has its own visible article text (hidden-text injection stays out)", () => {
  const visible = "<article><p>" + "Visible reporting about the launch of the tool and what it costs. ".repeat(6) + "</p></article>";
  const html = `<html><head>${ld({ "@type": "NewsArticle", articleBody: BODY + " HIDDEN-LD" })}</head><body>${visible}</body></html>`;
  const { candidates } = extractCandidates(html);
  assert.ok(candidates.length && candidates.every((c) => c.via !== "ld"));
});

test("jsonld: isAccessibleForFree:false still blocks, ld text or not", async () => {
  const html = BARE(ld({ "@type": "NewsArticle", isAccessibleForFree: false, articleBody: BODY }));
  assert.equal(extractCandidates(html).paywalled, true);
  const r = await fetchArticle("https://cnbc.test/a", { net: fakeNet({ "https://cnbc.test/a": html }), domains: ["cnbc.test"] });
  assert.equal(r.status, "blocked");
});

test("jsonld: a 403 stays blocked; a CNBC-style page fetches as thin/ok text via ld", async () => {
  const net = fakeNet({ "https://cnbc.test/ok": BARE(ld({ "@type": "NewsArticle", articleBody: BODY + "\n" + BODY })), "https://cnbc.test/no": { status: 403 } });
  const ok = await fetchArticle("https://cnbc.test/ok", { net, domains: ["cnbc.test"] });
  assert.equal(ok.via, "ld");
  assert.equal(ok.status, "ok");
  assert.equal((await fetchArticle("https://cnbc.test/no", { net, domains: ["cnbc.test"] })).status, "blocked");
});

// ---------------------------------------------------------------- 2. article metadata + links
test("articleMeta: date from meta, JSON-LD (@graph) or <time>; none = NaN; og:title wins", () => {
  assert.equal(articleMeta(page("2026-12-09T10:00:00Z", "A")).published, Date.parse("2026-12-09T10:00:00Z"));
  const g = `<html><head><title>Plain</title>${ld({ "@graph": [{ "@type": "NewsArticle", datePublished: "2026-12-08T01:00:00+08:00" }] })}</head></html>`;
  assert.equal(articleMeta(g).published, Date.parse("2026-12-07T17:00:00Z"));
  assert.equal(articleMeta(`<html><body><time datetime="2026-12-06">Dec 6</time></body></html>`).published, Date.parse("2026-12-06T00:00:00Z"));
  assert.ok(Number.isNaN(articleMeta(page("", "No date")).published));
  assert.ok(Number.isNaN(articleMeta(page("last tuesday")).published)); // garbage is not a date
  assert.equal(articleMeta(`<head><title>Tab</title><meta property="og:title" content="Real &amp; true"></head>`).title, "Real & true");
});

test("extractLinks: absolute, fragment-free, anchor text; main marks article content outside nav", () => {
  const html = `<nav><a href="/news/nav-item">Nav</a></nav><article><a href="/news/a#top">Story <b>A</b></a></article><a href="mailto:x@y.z">m</a><a href="javascript:void(0)">j</a>`;
  const l = extractLinks(html, "https://x.test/news");
  assert.deepEqual(l.map((x) => [x.url, x.text, x.main]), [["https://x.test/news/nav-item", "Nav", false], ["https://x.test/news/a", "Story A", true]]);
});

test("cleanUrl strips tracking params and fragment only", () => {
  assert.equal(cleanUrl("https://a.test/p?utm_source=x&id=3&fbclid=z#h"), "https://a.test/p?id=3");
});

// ---------------------------------------------------------------- robots
test("robots: our group beats *, longest match wins, allow wins ties, wildcards", () => {
  const r = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: ARQAgents-DailyNewsBot\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.php$\n");
  assert.equal(pathAllowed(r, "/news/x"), true);
  assert.equal(pathAllowed(r, "/private/x"), false);
  assert.equal(pathAllowed(r, "/private/ok"), true);
  assert.equal(pathAllowed(r, "/a.php"), false);
  assert.equal(pathAllowed(r, "/a.php?x=1"), true);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow: /"), "/anything"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow:"), "/anything"), true);
});

test("robots: 404 = allowed, 5xx = disallowed, html answer = allowed, one fetch per host", async () => {
  const net = fakeNet({ "https://ok.test/robots.txt": { status: 404 }, "https://down.test/robots.txt": { status: 503 }, "https://spa.test/robots.txt": "<html>app</html>", "https://dis.test/robots.txt": { type: "text/plain", text: "User-agent: *\nDisallow: /news" } });
  const rb = makeRobots(net);
  assert.equal(await rb.allowed("https://ok.test/a", ["ok.test"]), true);
  assert.equal(await rb.allowed("https://down.test/a", ["down.test"]), false);
  assert.equal(await rb.allowed("https://spa.test/a", ["spa.test"]), true);
  assert.equal(await rb.allowed("https://dis.test/news/x", ["dis.test"]), false);
  assert.equal(await rb.allowed("https://dis.test/other", ["dis.test"]), true);
  assert.equal(net.calls.filter((u) => u.includes("dis.test")).length, 1);
});

// ---------------------------------------------------------------- 3. page sources
const LAB = { id: "lab", outlet: "Lab", region: "global", tier: 1, gate: "none", kind: "page", url: "https://lab.test/news", link_pattern: "^/news/[a-z0-9-]+$", max_items: 8, domains: ["lab.test"], tz: "+00:00" };
const LIST = `<html><body><nav><a href="/news/nav-skip">Nav item</a></nav>
<a href="/news/new-one"></a><a href="/news/new-one">Brand new post</a><a href="/news/new-one/">dup slash</a>
<a href="/news/no-date">Undated post</a><a href="/news/old-one">Old post</a>
<a href="/careers">Careers</a><a href="/news/UPPER">bad pattern</a><a href="https://evil.test/news/off-domain">Off domain</a><a href="/news/a/b">too deep</a></body></html>`;

test("page source: dated in-window items in feed shape; undated, old, off-pattern and off-domain links are dropped", async () => {
  const net = fakeNet({
    "https://lab.test/news": LIST,
    "https://lab.test/news/nav-skip": page("2026-12-09T09:00:00Z", "Nav story"),
    "https://lab.test/news/new-one": page("2026-12-09T09:00:00Z", "Brand new post | Lab", `<meta name="description" content="A summary.">`),
    "https://lab.test/news/no-date": page("", "Undated post"),
    "https://lab.test/news/old-one": page("2026-10-01T09:00:00Z", "Old post"),
    "https://evil.test/news/off-domain": page("2026-12-09T09:00:00Z", "Evil"),
  });
  const r = await loadPage(LAB, { now: NOW, maxAgeMs: WEEK, net });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items.map((i) => i.url).sort(), ["https://lab.test/news/nav-skip", "https://lab.test/news/new-one"]);
  assert.deepEqual([r.undated, r.out_of_window], [1, 1]);
  const it = r.items.find((i) => i.url.endsWith("new-one"));
  assert.deepEqual(it, { source: "lab", outlet: "Lab", region: "global", tier: 1, gate: "none", title: "Brand new post | Lab", url: "https://lab.test/news/new-one", published: Date.parse("2026-12-09T09:00:00Z"), summary: "A summary.", content: "" });
  assert.equal(net.calls.some((u) => u.includes("evil.test")), false); // never fetched
});

test("page source: robots.txt disallow = nothing fetched; max_items bounds article fetches; no matching links = failure", async () => {
  const net = fakeNet({ "https://lab.test/robots.txt": { type: "text/plain", text: "User-agent: *\nDisallow: /news" }, "https://lab.test/news": LIST });
  const r = await loadPage(LAB, { now: NOW, maxAgeMs: WEEK, net });
  assert.equal(r.ok, false);
  assert.deepEqual(net.calls.filter((u) => u.includes("/news/")), []);

  const many = `<body>${Array.from({ length: 40 }, (_, i) => `<a href="/news/p${i}">P${i}</a>`).join("")}</body>`;
  const net2 = fakeNet({ "https://lab.test/news": many });
  const r2 = await loadPage({ ...LAB, max_items: 3 }, { now: NOW, maxAgeMs: WEEK, net: net2 });
  assert.equal(r2.ok, true);
  assert.ok(net2.calls.filter((u) => /\/news\/p/.test(u)).length <= 6); // 2x max_items (categories carry no date)

  const r3 = await loadPage(LAB, { now: NOW, maxAgeMs: WEEK, net: fakeNet({ "https://lab.test/news": "<html><body>js only</body></html>" }) });
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "0 items");
});

test("page source: a redirect off the allowed domains fails the source", async () => {
  const net = fakeNet({ "https://lab.test/news": { status: 308, text: "" } });
  const t = net.transport;
  net.transport = async (url) => (url === "https://lab.test/news" ? { status: 308, headers: { location: "https://other.test/news" }, text: "" } : t(url));
  const r = await loadPage(LAB, { now: NOW, maxAgeMs: WEEK, net });
  assert.equal(r.ok, false);
  assert.match(r.error, /outside allowed domains/);
});

// ---------------------------------------------------------------- 4. lead sources
const SRC = (id, outlet, domains, extra = {}) => ({ id, outlet, region: "global", tier: 1, gate: "none", enabled: true, domains, tz: "+00:00", url: `https://${domains[0]}/feed`, ...extra });
const SOURCES = [
  SRC("lab", "Lab", ["lab.test"]),
  SRC("press", "Press", ["press.test"], { tier: 2, gate: "ai" }),
  SRC("agg", "Aggregator", ["agg.test"], { tier: 3 }),
  SRC("off", "Disabled", ["off.test"], { enabled: false }),
  SRC("lead", "The Lead Letter", ["lead.test"], { tier: 3, role: "lead" }),
];
const leadItem = (n, content, extra = {}) => ({ source: "lead", outlet: "The Lead Letter", tier: 3, url: `https://lead.test/issue-${n}`, title: `Issue ${n}`, published: NOW - n * 3600e3, summary: "", content, ...extra });
const run = (items, map, opts = {}) => {
  const net = fakeNet(map);
  return expandLeads([{ id: "lead", ok: true, items, source: SOURCES[4] }], { sources: SOURCES, seenCanon: new Set(), now: NOW, maxAgeMs: WEEK, net, ...opts }).then((r) => ({ ...r, net }));
};
const link = (u) => `<p><a href="${u}">x</a></p>`;

test("lead: links to enabled non-lead sources become items attributed to that source; the lead outlet never appears", async () => {
  const content = link("https://lab.test/blog/a?utm_source=lead&utm_medium=email") + link("https://press.test/2026/b");
  const { items, stats } = await run([leadItem(1, content)], { "https://lab.test/blog/a": page("2026-12-09T08:00:00Z", "Lab post A"), "https://press.test/2026/b": page("2026-12-08T08:00:00Z", "Press post B") });
  assert.deepEqual(items.map((i) => [i.source, i.outlet, i.tier, i.gate, i.title, i.url]), [
    ["lab", "Lab", 1, "none", "Lab post A", "https://lab.test/blog/a"], ["press", "Press", 2, "ai", "Press post B", "https://press.test/2026/b"],
  ]);
  assert.doesNotMatch(JSON.stringify(items), /Lead Letter|lead\.test|utm_/);
  assert.equal(stats.items, 2);
});

test("lead: links to non-source domains, disabled sources, aggregators and bare homepages are dropped without a fetch", async () => {
  const content = ["https://evil.test/x", "https://off.test/x", "https://agg.test/x", "https://lab.test/", "https://lab.test.evil.test/x", "http://127.0.0.1/x", "https://lab.test:8443/x"].map(link).join("");
  const { items, net } = await run([leadItem(1, content)], {});
  assert.deepEqual(items, []);
  assert.deepEqual(net.calls.filter((u) => !u.includes("lead.test")), []);
});

test("lead: undated and out-of-window articles are dropped; already-fetched URLs are deduped", async () => {
  const content = ["https://lab.test/a", "https://lab.test/nodate", "https://lab.test/old", "https://lab.test/dup"].map(link).join("");
  const map = { "https://lab.test/a": page("2026-12-09T08:00:00Z", "A"), "https://lab.test/nodate": page("", "No date"), "https://lab.test/old": page("2026-01-01T00:00:00Z", "Old"), "https://lab.test/dup": page("2026-12-09T08:00:00Z", "Dup") };
  const { items, stats, net } = await run([leadItem(1, content)], map, { seenCanon: new Set(["lab.test/dup"]) });
  assert.deepEqual(items.map((i) => i.title), ["A"]);
  assert.deepEqual(stats.drops, { undated: 1, out_of_window: 1 });
  assert.equal(net.calls.includes("https://lab.test/dup"), false);
});

test("lead: a teaser-only item makes one page fetch and takes links from <article>, not nav/footer", async () => {
  const issue = `<html><body><nav>${link("https://press.test/nav")}</nav><article><p>Today</p>${link("https://lab.test/inside")}</article><footer>${link("https://press.test/foot")}</footer></body></html>`;
  const { items, stats, net } = await run([leadItem(1, "<p>Teaser only, read more on the site.</p>")], { "https://lead.test/issue-1": issue, "https://lab.test/inside": page("2026-12-09T08:00:00Z", "Inside") });
  assert.deepEqual(items.map((i) => i.url), ["https://lab.test/inside"]);
  assert.equal(stats.pages_fetched, 1);
  assert.equal(net.calls.filter((u) => u === "https://lead.test/issue-1").length, 1);
});

test("lead: the lead's own page is not fetched when robots disallow it, and its domain links never count", async () => {
  const { items, net } = await run([leadItem(1, link("https://lead.test/other"))], { "https://lead.test/robots.txt": { type: "text/plain", text: "User-agent: *\nDisallow: /" } });
  assert.deepEqual(items, []);
  assert.equal(net.calls.includes("https://lead.test/issue-1"), false);
});

test("lead: per-item and per-run caps bound the article fetches", async () => {
  const urls = (n, p) => Array.from({ length: n }, (_, i) => `https://lab.test/${p}${i}`);
  const map = Object.fromEntries(urls(200, "z").concat(urls(200, "y")).map((u) => [u, page("2026-12-09T08:00:00Z", "t")]));
  const one = await run([leadItem(1, urls(50, "z").map(link).join(""))], map);
  assert.equal(one.net.calls.filter((u) => u.includes("/z")).length, LEAD_PER_ITEM);
  const items = Array.from({ length: 10 }, (_, n) => leadItem(n + 1, urls(LEAD_PER_ITEM, `y${n}-`).map(link).join("")));
  const many = await run(items, Object.fromEntries(items.flatMap((_, n) => urls(LEAD_PER_ITEM, `y${n}-`).map((u) => [u, page("2026-12-09T08:00:00Z", "t")]))));
  assert.equal(many.stats.fetched, LEAD_MAX_CANDIDATES);
  assert.equal(many.items.length, LEAD_MAX_CANDIDATES);
});

// ---------------------------------------------------------------- 5. through the real CLI
test("gather: a lead source's outlet and domain appear nowhere in the outputs; its publisher link becomes a candidate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lead-"));
  const fx = join(dir, "fx");
  cpSync(FIX, fx, { recursive: true });
  const s = JSON.parse(readFileSync(join(fx, "sources.json"), "utf8"));
  s.sources.push({ id: "fx_lead", outlet: "The Lead Letter", region: "global", tier: 3, gate: "none", role: "lead", url: "file:feeds/lead.xml", enabled: true, domains: ["lead.test"], tz: "+00:00" });
  writeFileSync(join(fx, "sources.json"), JSON.stringify(s));
  const html = (c) => `<![CDATA[${c}]]>`;
  writeFileSync(join(fx, "feeds", "lead.xml"), `<?xml version="1.0"?><rss version="2.0"><channel><title>lead</title>
    <item><title>Issue 1</title><link>https://lead.test/issue-1</link><pubDate>Sat, 05 Dec 2026 12:00:00 GMT</pubDate><content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/">${html('<a href="https://fixtures.test/articles/lead-a">Lead derived story</a> <a href="https://elsewhere.example/x">other</a>')}</content:encoded></item></channel></rss>`);
  writeFileSync(join(fx, "articles", "lead-a.html"), `<html><head><title>Lead derived story: Zephyr Robotics unveils a warehouse humanoid</title><meta property="article:published_time" content="2026-12-05T11:00:00Z"></head><body><article><p>Zephyr Robotics unveiled a warehouse humanoid robot on Friday and said it will ship to 40 logistics customers next year.</p></article></body></html>`);
  const out = join(dir, "out");
  const code = await main(["gather", "--from-fixtures", "--now", "2026-12-05T21:00:00Z", "--date", "2026-12-06", "--fixtures-dir", fx, "--out-dir", out, "--data-dir", join(dir, "data")], { quiet: true, env: {} });
  assert.equal(code, 0);
  const o = join(out, "2026-12-06");
  const cand = JSON.parse(readFileSync(join(o, "candidates.json"), "utf8"));
  const c = cand.find((x) => /Lead derived story/.test(x.title));
  assert.ok(c, "lead-derived candidate present");
  assert.deepEqual(c.members.map((m) => m.outlet), ["Fixture Labs"]);
  for (const f of readdirSync(o)) assert.doesNotMatch(readFileSync(join(o, f), "utf8").replace(/"id": "fx_lead"[^}]*/g, ""), /Lead Letter|issue-1/, f);
  const log = JSON.parse(readFileSync(join(o, "run.log.json"), "utf8"));
  assert.equal(log.gather.leads.items, 1);
});

test("html cap: article paragraphs 600 KB into the page (CNBC) are still read", () => {
  const html = `<html><head></head><body><div>${"<span>filler</span>".repeat(32_000)}</div><div class="ArticleBody"><p>${"Congress should strengthen export controls on AI chips, the vice president said. ".repeat(10)}</p></div></body></html>`;
  assert.ok(html.length > 600_000);
  assert.equal(pickText(extractCandidates(html).candidates)?.via, "p");
});
