// JSON-LD article body, listing-page sources, lead-only sources, robots. Local fixtures only, no network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { extractCandidates, pickText, fetchArticle } from "../src/article.mjs";
import { articleMeta, extractLinks, loadPage, expandLeads, hostsOf, LEAD_MAX_CANDIDATES, LEAD_PER_ITEM } from "../src/pages.mjs";
import { parseRobots, pathAllowed, makeRobots } from "../src/robots.mjs";
import { parseDate } from "../src/feeds.mjs";
import { cleanUrl } from "../src/url.mjs";
import { main } from "../src/cli.mjs";
import { startFakeOllama } from "./helpers/fake-ollama.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const NOW = Date.parse("2026-12-10T06:00:00Z"), WEEK = 7 * 86400e3;
const BODY = "Acme AI today launched Agent Builder, a no-code tool for building customer support agents. It costs $20 per month for each workspace and is available from December 10. More than 50,000 small businesses joined the waitlist during the beta, the company said.\nThe tool connects to WhatsApp, Messenger and email without writing any code, and setup took under an hour for early customers, according to the company.";
const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

// url -> html | {status, text, type, location}; unknown = 404. Records every requested URL.
function fakeNet(map, { delay = 0 } = {}) {
  const calls = [];
  let inflight = 0;
  const net = {
    calls, maxInflight: 0,
    resolve: async () => ["93.184.216.34"],
    transport: async (url) => {
      calls.push(url);
      inflight++; net.maxInflight = Math.max(net.maxInflight, inflight);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      inflight--;
      const v = typeof map === "function" ? map(url) : map[url];
      if (v === undefined) return { status: 404, headers: {}, text: "" };
      const o = typeof v === "string" ? { status: 200, text: v } : v;
      return { status: o.status ?? 200, headers: { "content-type": o.type ?? "text/html", ...(o.location ? { location: o.location } : {}) }, text: o.text ?? "" };
    },
  };
  return net;
}
const page = (date, title = "T", extra = "") => `<html><head>${title ? `<title>${title}</title>` : ""}${date ? `<meta property="article:published_time" content="${date}">` : ""}${extra}</head><body><p>x</p></body></html>`;
const PLAIN = (u) => ({ type: "text/plain", text: u });

// ---------------------------------------------------------------- 1. JSON-LD articleBody (off unless allowed; own-page node only)
const BARE = (head) => `<html><head>${head}</head><body><nav><p>Home | Sections | Subscribe to our newsletter for daily updates</p></nav><div>no paragraphs here</div></body></html>`;
const URL1 = "https://cnbc.test/a", LD_ON = { allowLd: true, url: URL1 };
const own = (extra = {}) => ({ "@type": "NewsArticle", url: URL1, headline: "Acme launches Agent Builder", articleBody: BODY, ...extra });

test("jsonld: off by default, even when the page has no visible text", () => {
  assert.deepEqual(extractCandidates(BARE(ld(own()))).candidates, []);
});

test("jsonld: allowed source, own-page node inside @graph or an array is used as the last resort", () => {
  for (const blob of [{ "@graph": [{ "@type": "WebSite" }, own()] }, [{ "@type": "Organization" }, own()], own()]) {
    const best = pickText(extractCandidates(BARE(ld(blob)), "", LD_ON).candidates);
    assert.equal(best.via, "ld");
    assert.match(best.text, /Agent Builder/);
    assert.match(best.text, /\n\n/);
  }
});

test("jsonld: a node for another page is refused; the page's own node wins over a longer foreign one; headline match works without url", () => {
  const foreign = { "@type": "NewsArticle", url: "https://cnbc.test/other", headline: "Something else entirely", articleBody: "Foreign body that is much longer. ".repeat(30) };
  assert.deepEqual(extractCandidates(BARE(ld(foreign)), "", LD_ON).candidates, []);
  const both = pickText(extractCandidates(BARE(ld({ "@graph": [foreign, own()] })), "", LD_ON).candidates);
  assert.match(both.text, /Agent Builder/);
  assert.doesNotMatch(both.text, /Foreign body/);
  const byTitle = extractCandidates(`<html><head><title>Acme launches Agent Builder | CNBC</title>${ld({ "@type": "NewsArticle", headline: "Acme launches Agent Builder", articleBody: BODY })}</head><body></body></html>`, "", { allowLd: true, url: "https://cnbc.test/moved" });
  assert.equal(byTitle.candidates[0].via, "ld");
  assert.deepEqual(extractCandidates(BARE(ld({ "@type": "Product", url: URL1, articleBody: BODY })), "", LD_ON).candidates, []);
});

test("jsonld: never used when the page has its own visible article text (hidden-text injection stays out)", () => {
  const visible = "<article><p>" + "Visible reporting about the launch of the tool and what it costs. ".repeat(6) + "</p></article>";
  const { candidates } = extractCandidates(`<html><head>${ld(own({ articleBody: BODY + " HIDDEN-LD" }))}</head><body>${visible}</body></html>`, "", LD_ON);
  assert.ok(candidates.length && candidates.every((c) => c.via !== "ld"));
});

test("paywall: isAccessibleForFree:false blocks (also as a schema.org URL, truncated, or nested deeper than we walk); ld text never overrides", async () => {
  assert.equal(extractCandidates(BARE(ld(own({ isAccessibleForFree: false })))).paywalled, true);
  assert.equal(extractCandidates(BARE(`<script type="application/ld+json">{"isAccessibleForFree":"http://schema.org/False","articleBody":"x</script>`)).paywalled, true); // truncated blob
  let deep = { isAccessibleForFree: false };
  for (let i = 0; i < 100; i++) deep = { a: deep };
  assert.equal(extractCandidates(BARE(ld(deep))).paywalled, true);
  let deepFree = "x";
  for (let i = 0; i < 100; i++) deepFree = { a: deepFree };
  assert.equal(extractCandidates(BARE(ld(deepFree))).paywalled, true); // too deep to vouch for = closed
  assert.equal(extractCandidates(BARE(ld({ a: { isAccessibleForFree: true } }))).paywalled, false);
  const html = BARE(ld(own({ isAccessibleForFree: false })));
  const r = await fetchArticle(URL1, { net: fakeNet({ [URL1]: html }), domains: ["cnbc.test"], allowLd: true });
  assert.equal(r.status, "blocked");
});

test("jsonld: fetchArticle uses ld only for an allowed source; a 403 stays blocked", async () => {
  const net = fakeNet({ [URL1]: BARE(ld(own({ articleBody: BODY + "\n" + BODY }))), "https://cnbc.test/no": { status: 403 } });
  const on = await fetchArticle(URL1, { net, domains: ["cnbc.test"], allowLd: true });
  assert.deepEqual([on.via, on.status], ["ld", "ok"]);
  assert.equal((await fetchArticle(URL1, { net, domains: ["cnbc.test"] })).status, "thin");
  assert.equal((await fetchArticle("https://cnbc.test/no", { net, domains: ["cnbc.test"], allowLd: true })).status, "blocked");
});

test("html cap: article paragraphs 600 KB into the page (CNBC) are still read", () => {
  const html = `<html><head></head><body><div>${"<span>filler</span>".repeat(32_000)}</div><div class="ArticleBody"><p>${"Congress should strengthen export controls on AI chips, the vice president said. ".repeat(10)}</p></div></body></html>`;
  assert.ok(html.length > 600_000);
  assert.equal(pickText(extractCandidates(html).candidates)?.via, "p");
});

// ---------------------------------------------------------------- 2. article metadata + links
test("articleMeta: date from meta, then the Article node itself (not nested refs), then <time> inside <article>; og:title wins", () => {
  assert.equal(articleMeta(page("2026-12-09T10:00:00Z", "A")).published, Date.parse("2026-12-09T10:00:00Z"));
  const g = `<html><head><title>Plain</title>${ld({ "@graph": [{ "@type": "Organization", datePublished: "2020-01-01" }, { "@type": "NewsArticle", datePublished: "2026-12-08T01:00:00+08:00" }] })}</head></html>`;
  assert.equal(articleMeta(g).published, Date.parse("2026-12-07T17:00:00Z"));
  // isBasedOn: an older article nested inside the real one is not the page's date
  const nested = `<head>${ld({ "@type": "NewsArticle", isBasedOn: { "@type": "Article", datePublished: "2019-01-01" } })}</head>`;
  assert.ok(Number.isNaN(articleMeta(nested).published));
  assert.equal(articleMeta(`<body><article><time datetime="2026-12-06">Dec 6</time></article></body>`).published, Date.parse("2026-12-06T00:00:00Z"));
  // <time> in nav / aside / hidden / outside the article never counts
  for (const w of ['<nav><time datetime="2026-12-06"></time></nav>', '<aside><time datetime="2026-12-06"></time></aside>', '<article><div hidden><time datetime="2026-12-06"></time></div></article>', '<div><time datetime="2026-12-06"></time></div>']) assert.ok(Number.isNaN(articleMeta(`<body>${w}</body>`).published), w);
  assert.ok(Number.isNaN(articleMeta(page("", "No date")).published));
  assert.ok(Number.isNaN(articleMeta(page("last tuesday")).published));
  assert.equal(articleMeta(`<head><title>Tab</title><meta property="og:title" content="Real &amp; true"></head>`).title, "Real & true");
  assert.equal(articleMeta(page("2026-12-09T10:00:00+08", "Offset")).published, Date.parse("2026-12-09T02:00:00Z"));
});

test("parseDate accepts an ISO offset without minutes (+08) but leaves plain dates alone", () => {
  assert.equal(parseDate("2026-12-09T10:00:00+08"), Date.parse("2026-12-09T02:00:00Z"));
  assert.equal(parseDate("2026-12-09T10:00+08"), Date.parse("2026-12-09T02:00:00Z"));
  assert.equal(parseDate("2026-12-09"), Date.parse("2026-12-09T00:00:00Z"));
});

test("extractLinks: absolute, fragment-free, anchor text; main marks article content; hidden, href-less and fragment-only links skipped", () => {
  const html = `<nav><a href="/news/nav-item">Nav</a></nav><article><a href="/news/a#top">Story <b>A</b></a></article><a href="mailto:x@y.z">m</a><a href="javascript:void(0)">j</a>
    <a name="anchor">no href</a><a href="">empty</a><a href="#frag">frag</a><div hidden><a href="/news/h1">h</a></div><a href="/news/h2" style="display:none">h</a><span aria-hidden="true"><a href="/news/h3">h</a></span><a href="/news/visible">v</a>`;
  const l = extractLinks(html, "https://x.test/news");
  assert.deepEqual(l.map((x) => [x.url, x.text, x.main]), [["https://x.test/news/nav-item", "Nav", false], ["https://x.test/news/a", "Story A", true], ["https://x.test/news/visible", "v", false]]);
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
  assert.equal(pathAllowed(r, "/x/a.php"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow: /"), "/anything"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow:"), "/anything"), true);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow: /a*b*c"), "/axxbxxcxx"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow: /a*b*c$"), "/axxbxxcxx"), true);
});

test("robots: a short agent name is not a prefix match for us; the group naming us (or our -prefix) is", () => {
  assert.equal(pathAllowed(parseRobots("User-agent: a\nDisallow: /\n"), "/x"), true);
  assert.equal(pathAllowed(parseRobots("User-agent: bot\nDisallow: /\n"), "/x"), true);
  assert.equal(pathAllowed(parseRobots("User-agent: arqagents\nDisallow: /\n"), "/x"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: arqagents-dailynewsbot\nDisallow: /\n"), "/x"), false);
});

test("robots: CR-only and CRLF line endings parse", () => {
  assert.equal(pathAllowed(parseRobots("User-agent: *\rDisallow: /x\r"), "/x/y"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\r\nDisallow: /x\r\n"), "/x/y"), false);
});

test("robots: pathological wildcard patterns match in linear time (no regex backtracking)", () => {
  const r = parseRobots(`User-agent: *\nDisallow: /${"*a".repeat(8)}*b$\n`);
  const t0 = Date.now();
  assert.equal(pathAllowed(r, "/" + "a".repeat(1900)), true);
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
  assert.equal(pathAllowed(parseRobots("User-agent: *\nDisallow: /a\n"), "/a" + "x".repeat(2100)), false); // over-long path = refused
});

test("robots: more than 1000 rules or a pattern over 200 chars is not trusted (disallow-all)", () => {
  assert.equal(pathAllowed(parseRobots("User-agent: *\n" + Array.from({ length: 1001 }, (_, i) => `Disallow: /p${i}`).join("\n")), "/ok"), false);
  assert.equal(pathAllowed(parseRobots(`User-agent: *\nDisallow: /${"x".repeat(250)}\n`), "/ok"), false);
  assert.equal(pathAllowed(parseRobots("User-agent: *\n" + Array.from({ length: 1000 }, (_, i) => `Disallow: /p${i}`).join("\n")), "/ok"), true);
});

test("robots fetch: 404/410 allow; 401/403/429/5xx, html (WAF) answers and cross-host redirects disallow; one fetch per host", async () => {
  const net = fakeNet({
    "https://ok.test/robots.txt": { status: 404 }, "https://gone.test/robots.txt": { status: 410 }, "https://down.test/robots.txt": { status: 503 }, "https://limit.test/robots.txt": { status: 429 },
    "https://forbid.test/robots.txt": { status: 403 }, "https://spa.test/robots.txt": "<html>blocked by WAF</html>",
    "https://hop.test/robots.txt": { status: 301, location: "https://elsewhere.test/robots.txt" }, "https://elsewhere.test/robots.txt": PLAIN("User-agent: *\nAllow: /"),
    "https://dis.test/robots.txt": PLAIN("User-agent: *\nDisallow: /news"),
  });
  const rb = makeRobots(net, { retryMs: 0 });
  const ok = async (h, p = "/a") => rb.allowed(`https://${h}${p}`, [h]);
  assert.deepEqual(await Promise.all(["ok.test", "gone.test"].map((h) => ok(h))), [true, true]);
  assert.deepEqual(await Promise.all(["down.test", "limit.test", "forbid.test", "spa.test"].map((h) => ok(h))), [false, false, false, false]);
  assert.equal(await rb.allowed("https://hop.test/a", ["hop.test", "elsewhere.test"]), false);
  assert.equal(await ok("dis.test", "/news/x"), false);
  assert.equal(await ok("dis.test", "/other"), true);
  assert.equal(net.calls.filter((u) => u.includes("dis.test")).length, 1);
});

test("robots fetch: a transient failure is retried once before deny is cached", async () => {
  let n = 0;
  const net = fakeNet((u) => (u.endsWith("/robots.txt") ? (++n === 1 ? { status: 503 } : PLAIN("User-agent: *\nAllow: /")) : undefined));
  assert.equal(await makeRobots(net, { retryMs: 0 }).allowed("https://flaky.test/a", ["flaky.test"]), true);
  assert.equal(n, 2);
  let m = 0;
  const net2 = fakeNet((u) => (u.endsWith("/robots.txt") ? (++m, { status: 503 }) : undefined));
  assert.equal(await makeRobots(net2, { retryMs: 0 }).allowed("https://down.test/a", ["down.test"]), false);
  assert.equal(m, 2); // exactly one retry
});

// ---------------------------------------------------------------- 3. page sources
const LAB = { id: "lab", outlet: "Lab", region: "global", tier: 1, gate: "none", kind: "page", url: "https://lab.test/news", link_pattern: "^/news/[a-z0-9-]+$", max_items: 8, domains: ["lab.test"], tz: "+00:00" };
const LIST = `<html><body><nav><a href="/news/nav-skip">Nav item</a></nav>
<a href="/news/new-one"></a><a href="/news/new-one">Brand new post</a><a href="/news/new-one/">dup slash</a>
<a href="/news/no-date">Undated post</a><a href="/news/old-one">Old post</a>
<a href="/careers">Careers</a><a href="/news/UPPER">bad pattern</a><a href="https://evil.test/news/off-domain">Off domain</a><a href="/news/a/b">too deep</a></body></html>`;
const OPTS = { now: NOW, maxAgeMs: WEEK };

test("page source: dated in-window items in feed shape; undated, old, off-pattern and off-domain links are dropped", async () => {
  const net = fakeNet({
    "https://lab.test/news": LIST,
    "https://lab.test/news/nav-skip": page("2026-12-09T09:00:00Z", "Nav story"),
    "https://lab.test/news/new-one": page("2026-12-09T09:00:00Z", "Brand new post | Lab", `<meta name="description" content="A summary.">`),
    "https://lab.test/news/no-date": page("", "Undated post"),
    "https://lab.test/news/old-one": page("2026-10-01T09:00:00Z", "Old post"),
    "https://evil.test/news/off-domain": page("2026-12-09T09:00:00Z", "Evil"),
  });
  const r = await loadPage(LAB, { ...OPTS, net });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items.map((i) => i.url).sort(), ["https://lab.test/news/nav-skip", "https://lab.test/news/new-one"]);
  assert.deepEqual([r.undated, r.out_of_window], [1, 1]);
  const it = r.items.find((i) => i.url.endsWith("new-one"));
  assert.deepEqual(it, { source: "lab", outlet: "Lab", region: "global", tier: 1, gate: "none", title: "Brand new post | Lab", url: "https://lab.test/news/new-one", published: Date.parse("2026-12-09T09:00:00Z"), summary: "A summary.", content: "" });
  assert.equal(net.calls.some((u) => u.includes("evil.test")), false);
});

test("page source: an article with no og:title/<title> is dropped (anchor text is never the title); http links are ignored", async () => {
  const net = fakeNet({ "https://lab.test/news": `<a href="/news/untitled">Anchor words</a><a href="http://lab.test/news/plain-http">Plain</a>`, "https://lab.test/news/untitled": page("2026-12-09T09:00:00Z", ""), "http://lab.test/news/plain-http": page("2026-12-09T09:00:00Z", "Plain") });
  const r = await loadPage(LAB, { ...OPTS, net });
  assert.deepEqual(r.items, []);
  assert.equal(net.calls.some((u) => u.startsWith("http://")), false);
});

test("page source: trailing-slash links match the pattern and are counted when they do not", async () => {
  const net = fakeNet({ "https://lab.test/news": `<a href="/news/slashed/">S</a><a href="/news/UP/">U</a><a href="/other">O</a>`, "https://lab.test/news/slashed/": page("2026-12-09T09:00:00Z", "Slashed") });
  const r = await loadPage(LAB, { ...OPTS, net });
  assert.equal(r.items.length, 1);
  assert.equal(r.off_pattern, 2);
});

test("page source: a new post after many old ones in a non-chronological listing is still found (only in-window items count)", async () => {
  const olds = Array.from({ length: 8 }, (_, i) => `/news/old${i}`);
  const net = fakeNet({ "https://lab.test/news": [...olds, "/news/fresh"].map((p) => `<a href="${p}">x</a>`).join(""), ...Object.fromEntries(olds.map((p) => [`https://lab.test${p}`, page("2026-01-01T00:00:00Z", "old")])), "https://lab.test/news/fresh": page("2026-12-09T09:00:00Z", "Fresh") });
  const r = await loadPage({ ...LAB, max_items: 3 }, { ...OPTS, net });
  assert.deepEqual(r.items.map((i) => i.title), ["Fresh"]);
});

test("page source: never more than max_items items, and fetches stop at 3x max_items", async () => {
  const many = Array.from({ length: 40 }, (_, i) => `<a href="/news/p${i}">P${i}</a>`).join("");
  const net = fakeNet((u) => (u === "https://lab.test/news" ? many : /\/news\/p\d+$/.test(u) ? page("2026-12-09T09:00:00Z", "t") : undefined));
  const r = await loadPage({ ...LAB, max_items: 6 }, { ...OPTS, net });
  assert.equal(r.items.length, 6); // batches of 4 do not overshoot
  const net2 = fakeNet((u) => (u === "https://lab.test/news" ? many : /\/news\/p\d+$/.test(u) ? page("2026-01-01T00:00:00Z", "old") : undefined));
  const r2 = await loadPage({ ...LAB, max_items: 3 }, { ...OPTS, net: net2 });
  assert.deepEqual([r2.items.length, net2.calls.filter((u) => /\/news\/p/.test(u)).length], [0, 9]);
});

test("page source: robots disallow = nothing fetched; a same-host redirect into a disallowed path is not followed; no matching links = failure", async () => {
  const net = fakeNet({ "https://lab.test/robots.txt": PLAIN("User-agent: *\nDisallow: /news"), "https://lab.test/news": LIST });
  const r = await loadPage(LAB, { ...OPTS, net });
  assert.equal(r.ok, false);
  assert.deepEqual(net.calls.filter((u) => u.includes("/news/")), []);

  const net2 = fakeNet({ "https://lab.test/robots.txt": PLAIN("User-agent: *\nDisallow: /private"), "https://lab.test/news": `<a href="/news/sneaky">x</a>`, "https://lab.test/news/sneaky": { status: 302, location: "/private/page" }, "https://lab.test/private/page": page("2026-12-09T09:00:00Z", "Secret") });
  const r2 = await loadPage(LAB, { ...OPTS, net: net2 });
  assert.deepEqual(r2.items, []);

  const r3 = await loadPage(LAB, { ...OPTS, net: fakeNet({ "https://lab.test/news": "<html><body>js only</body></html>" }) });
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "0 items");
});

test("page source: relative links resolve against the post-redirect listing URL", async () => {
  const net = fakeNet({ "https://lab.test/news": { status: 301, location: "https://lab.test/news/" }, "https://lab.test/news/": `<a href="deep-post">x</a>`, "https://lab.test/news/deep-post": page("2026-12-09T09:00:00Z", "Deep") });
  const r = await loadPage({ ...LAB, link_pattern: "^/news/[a-z0-9-]+$" }, { ...OPTS, net });
  assert.deepEqual(r.items.map((i) => i.url), ["https://lab.test/news/deep-post"]);
});

test("page source: a redirect to another host fails the source; a listing over the fetch cap is flagged truncated", async () => {
  const net = fakeNet({ "https://lab.test/news": { status: 308, location: "https://other.test/news" } });
  const r = await loadPage(LAB, { ...OPTS, net });
  assert.equal(r.ok, false);
  assert.match(r.error, /outside allowed domains/);
  const big = `<a href="/news/a">a</a>` + " ".repeat(1_000_000);
  const r2 = await loadPage(LAB, { ...OPTS, net: fakeNet({ "https://lab.test/news": big, "https://lab.test/news/a": page("2026-12-09T09:00:00Z", "A") }) });
  assert.equal(r2.truncated, true);
});

test("page source: a URL date segment that disagrees with the page date by more than 2 days is dropped", async () => {
  const net = fakeNet({ "https://lab.test/news": `<a href="/news/2024/01/05/old-post">o</a><a href="/news/2026/12/08/ok-post">k</a>`, "https://lab.test/news/2024/01/05/old-post": page("2026-12-09T09:00:00Z", "Re-dated"), "https://lab.test/news/2026/12/08/ok-post": page("2026-12-09T09:00:00Z", "Fine") });
  const r = await loadPage({ ...LAB, link_pattern: "^/news/" }, { ...OPTS, net });
  assert.deepEqual(r.items.map((i) => i.title), ["Fine"]);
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
  const sources = opts.sources ?? SOURCES;
  return expandLeads([{ id: "lead", ok: true, items, source: sources.find((s) => s.id === "lead") }], { sources, seenCanon: new Set(), now: NOW, maxAgeMs: WEEK, net, ...opts }).then((r) => ({ ...r, net }));
};
const link = (u) => `<p><a href="${u}">x</a></p>`;

test("lead: links to enabled non-lead sources become items attributed to that source; the lead outlet never appears", async () => {
  const content = link("https://lab.test/blog/a?utm_source=lead&utm_medium=email") + link("https://www.press.test/2026/b");
  const { items, stats } = await run([leadItem(1, content)], { "https://lab.test/blog/a": page("2026-12-09T08:00:00Z", "Lab post A"), "https://www.press.test/2026/b": page("2026-12-08T08:00:00Z", "Press post B") });
  assert.deepEqual(items.map((i) => [i.source, i.outlet, i.tier, i.gate, i.title, i.url]), [
    ["lab", "Lab", 1, "none", "Lab post A", "https://lab.test/blog/a"], ["press", "Press", 2, "ai", "Press post B", "https://www.press.test/2026/b"],
  ]);
  assert.doesNotMatch(JSON.stringify(items), /Lead Letter|lead\.test|utm_/);
  assert.equal(stats.items, 2);
});

test("lead: only the source's exact hosts count - UGC/support/other subdomains of a source's domain are not credited to it", async () => {
  const bad = ["community.lab.test", "sites.lab.test", "techcommunity.lab.test", "answers.lab.test", "help.lab.test", "forum.lab.test", "support.lab.test", "cloud.lab.test", "news.lab.test", "lab.test.evil.test"].map((h) => `https://${h}/x`);
  const content = [...bad, "http://lab.test/plain", "https://lab.test/"].map(link).join("");
  const { items, net } = await run([leadItem(1, content)], {});
  assert.deepEqual(items, []);
  assert.deepEqual(net.calls.filter((u) => !u.includes("lead.test")), []); // not even fetched
});

test("lead: lead_hosts overrides the default host list; a host claimed by two sources belongs to neither; configured UGC hosts are still refused", async () => {
  const sources = [SRC("a", "A", ["x.test"], { lead_hosts: ["blog.x.test", "community.x.test"] }), SRC("b", "B", ["y.test"], { lead_hosts: ["shared.test"] }), SRC("c", "C", ["z.test"], { lead_hosts: ["shared.test"] }), SOURCES[4]];
  assert.deepEqual(hostsOf(sources[0]), ["blog.x.test"]);
  assert.deepEqual(hostsOf(SOURCES[0]), ["lab.test", "www.lab.test"]);
  const content = ["https://blog.x.test/p", "https://x.test/p", "https://community.x.test/p", "https://shared.test/p"].map(link).join("");
  const { items, net } = await run([leadItem(1, content)], { "https://blog.x.test/p": page("2026-12-09T08:00:00Z", "Blog P") }, { sources });
  assert.deepEqual(items.map((i) => [i.source, i.url]), [["a", "https://blog.x.test/p"]]);
  assert.equal(net.calls.some((u) => /shared\.test|community/.test(u)), false);
});

test("lead: non-source domains, disabled sources, aggregators, ports and bare homepages are dropped without a fetch", async () => {
  const content = ["https://evil.test/x", "https://off.test/x", "https://agg.test/x", "https://lab.test/", "http://127.0.0.1/x", "https://lab.test:8443/x"].map(link).join("");
  const { items, net } = await run([leadItem(1, content)], {});
  assert.deepEqual(items, []);
  assert.deepEqual(net.calls.filter((u) => !u.includes("lead.test")), []);
});

test("lead: an article with no title or no date is dropped, never titled from anchor text; out-of-window and already-fetched URLs are dropped", async () => {
  const content = ["https://lab.test/a", "https://lab.test/nodate", "https://lab.test/old", "https://lab.test/dup", "https://lab.test/notitle"].map((u) => `<p><a href="${u}">Anchor for ${u.slice(-7)}</a></p>`).join("");
  const map = { "https://lab.test/a": page("2026-12-09T08:00:00Z", "A"), "https://lab.test/nodate": page("", "No date"), "https://lab.test/old": page("2026-01-01T00:00:00Z", "Old"), "https://lab.test/dup": page("2026-12-09T08:00:00Z", "Dup"), "https://lab.test/notitle": page("2026-12-09T08:00:00Z", "") };
  const { items, stats, net } = await run([leadItem(1, content)], map, { seenCanon: new Set(["lab.test/dup"]) });
  assert.deepEqual(items.map((i) => i.title), ["A"]);
  assert.deepEqual(stats.drops, { undated: 1, out_of_window: 1, no_title: 1 });
  assert.equal(net.calls.includes("https://lab.test/dup"), false);
});

test("lead: a teaser-only item makes one page fetch and takes links from <article>, not nav/footer", async () => {
  const issue = `<html><body><nav>${link("https://press.test/nav")}</nav><article><p>Today</p>${link("https://lab.test/inside")}</article><footer>${link("https://press.test/foot")}</footer></body></html>`;
  const { items, stats, net } = await run([leadItem(1, "<p>Teaser only, read more on the site.</p>")], { "https://lead.test/issue-1": issue, "https://lab.test/inside": page("2026-12-09T08:00:00Z", "Inside") });
  assert.deepEqual(items.map((i) => i.url), ["https://lab.test/inside"]);
  assert.equal(stats.pages_fetched, 1);
  assert.equal(net.calls.filter((u) => u === "https://lead.test/issue-1").length, 1);
});

test("lead: lead page fetches run concurrently (4 at a time) and are capped", async () => {
  const items = Array.from({ length: 12 }, (_, n) => leadItem(n + 1, "<p>teaser</p>"));
  const net = fakeNet((u) => (u.startsWith("https://lead.test/issue-") ? `<article>${link(`https://lab.test/from-${u.split("-").pop()}`)}</article>` : u.startsWith("https://lab.test/from-") ? page("2026-12-09T08:00:00Z", "t") : undefined), { delay: 20 });
  const r = await expandLeads([{ id: "lead", ok: true, items, source: SOURCES[4] }], { sources: SOURCES, seenCanon: new Set(), now: NOW, maxAgeMs: WEEK, net });
  assert.equal(r.stats.pages_fetched, 8);
  assert.equal(r.items.length, 8);
  assert.ok(net.maxInflight >= 2 && net.maxInflight <= 4, `inflight ${net.maxInflight}`);
});

test("lead: a lead page disallowed by robots.txt yields nothing, and the lead's own links never count", async () => {
  const { items, net } = await run([leadItem(1, link("https://lead.test/other"))], { "https://lead.test/robots.txt": PLAIN("User-agent: *\nDisallow: /") });
  assert.deepEqual(items, []);
  assert.equal(net.calls.includes("https://lead.test/issue-1"), false);
});

test("lead: per-item and per-run caps bound the article fetches", async () => {
  const urls = (n, p) => Array.from({ length: n }, (_, i) => `https://lab.test/${p}${i}`);
  const dated = (u) => (/^https:\/\/lab\.test\/[yz]/.test(u) ? page("2026-12-09T08:00:00Z", "t") : undefined);
  const one = await run([leadItem(1, urls(50, "z").map(link).join(""))], dated.bind(null) && Object.fromEntries(urls(50, "z").map((u) => [u, page("2026-12-09T08:00:00Z", "t")])));
  assert.equal(one.net.calls.filter((u) => u.includes("/z")).length, LEAD_PER_ITEM);
  const items = Array.from({ length: 10 }, (_, n) => leadItem(n + 1, urls(LEAD_PER_ITEM, `y${n}-`).map(link).join("")));
  const many = await run(items, Object.fromEntries(items.flatMap((_, n) => urls(LEAD_PER_ITEM, `y${n}-`).map((u) => [u, page("2026-12-09T08:00:00Z", "t")]))));
  assert.equal(many.stats.fetched, LEAD_MAX_CANDIDATES);
  assert.equal(many.items.length, LEAD_MAX_CANDIDATES);
});

// ---------------------------------------------------------------- 5. through the real CLI (gather, then the whole write stage)
let fake;
before(async () => { fake = await startFakeOllama(); });
after(() => fake.close());

test("run: a lead source's outlet, domain and id appear in none of the outputs; its publisher link is a candidate credited to the publisher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lead-"));
  const fx = join(dir, "fx");
  cpSync(FIX, fx, { recursive: true });
  const s = JSON.parse(readFileSync(join(fx, "sources.json"), "utf8"));
  for (const x of s.sources) x.lead_hosts = x.id === "fx_lab" ? ["fixtures.test"] : ["unused.test"]; // every fixture source shares one host; only fx_lab speaks for it
  s.sources.push({ id: "fx_lead", outlet: "The Lead Letter", region: "global", tier: 3, gate: "none", role: "lead", url: "file:feeds/lead.xml", enabled: true, domains: ["lead.test"], tz: "+00:00" });
  writeFileSync(join(fx, "sources.json"), JSON.stringify(s));
  const html = (c) => `<![CDATA[${c}]]>`;
  writeFileSync(join(fx, "feeds", "lead.xml"), `<?xml version="1.0"?><rss version="2.0"><channel><title>lead</title>
    <item><title>Issue 1</title><link>https://lead.test/issue-1</link><pubDate>Sat, 05 Dec 2026 12:00:00 GMT</pubDate><content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/">${html('<a href="https://fixtures.test/articles/lead-a">Lead derived story</a> <a href="https://elsewhere.example/x">other</a>')}</content:encoded></item></channel></rss>`);
  writeFileSync(join(fx, "articles", "lead-a.html"), `<html><head><title>Lead derived story: Zephyr Robotics unveils a warehouse humanoid</title><meta property="article:published_time" content="2026-12-05T11:00:00Z"></head><body><article><p>Zephyr Robotics unveiled a warehouse humanoid robot on Friday and said it will ship to 40 logistics customers next year.</p></article></body></html>`);
  const out = join(dir, "out");
  const code = await main(["run", "--from-fixtures", "--now", "2026-12-05T21:00:00Z", "--date", "2026-12-06", "--fixtures-dir", fx, "--out-dir", out, "--data-dir", join(dir, "data")], { quiet: true, env: { OLLAMA_HOST: fake.host, NEWS_PROVIDER: "ollama" } });
  assert.equal(code, 0);
  const o = join(out, "2026-12-06");
  const cand = JSON.parse(readFileSync(join(o, "candidates.json"), "utf8"));
  const c = cand.find((x) => /Lead derived story/.test(x.title));
  assert.ok(c, "lead-derived candidate present: " + JSON.stringify(JSON.parse(readFileSync(join(o, "run.log.json"), "utf8")).gather?.leads ?? JSON.parse(readFileSync(join(o, "run.log.json"), "utf8")).warnings));
  assert.deepEqual(c.members.map((m) => m.outlet), ["Fixture Labs"]);
  const files = readdirSync(o, { recursive: true }).filter((f) => f !== "run.log.json" && statSync(join(o, f)).isFile()); // run.log.json is internal ops data and may name the feed id
  assert.ok(files.includes("sources.txt") && files.includes("caption.txt") && files.includes("episode.json"));
  const all = [...files.map((f) => readFileSync(join(o, f), "utf8")), readFileSync(join(dir, "data", "ledger.jsonl"), "utf8")].join("\n");
  assert.doesNotMatch(all, /Lead Letter|lead\.test|fx_lead|issue-1/);
  assert.equal(JSON.parse(readFileSync(join(o, "run.log.json"), "utf8")).gather.leads.items, 1);
});

test("page source: cards that start hidden (fade-in opacity:0) on the publisher's own listing are still read", async () => {
  const net = fakeNet({ "https://lab.test/news": `<div style="opacity:0"><a href="/news/faded">x</a></div>`, "https://lab.test/news/faded": page("2026-12-09T09:00:00Z", "Faded in") });
  assert.deepEqual((await loadPage(LAB, { ...OPTS, net })).items.map((i) => i.title), ["Faded in"]);
});

// ---------------------------------------------------------------- 6. final round: date cache, per-hop robots, robots normalization
import { openPageDates, MAX_PER_SOURCE } from "../src/page-dates.mjs";
import { fetchLimited } from "../src/net.mjs";

const starveNet = (olds, extra = {}) => fakeNet({
  "https://lab.test/news": [...olds.map((_, i) => `/news/old${i}`), "/news/fresh"].map((p) => `<a href="${p}">x</a>`).join(""),
  ...Object.fromEntries(olds.map((_, i) => [`https://lab.test/news/old${i}`, page("2026-01-01T00:00:00Z", "old")])), "https://lab.test/news/fresh": page("2026-12-09T09:00:00Z", "Fresh"), ...extra });

test("date cache: a fresh post behind more than 3x max_items old links is found by a later run, and only new links are fetched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pd-"));
  const file = join(dir, "state", "page-dates.json");
  const src = { ...LAB, max_items: 1 }; // 9 old + 1 fresh, 3 new fetches per run
  const net = starveNet(Array.from({ length: 9 }, (_, i) => i));
  const runOnce = async (n = net) => { const dates = openPageDates(file, { now: NOW }); const r = await loadPage(src, { ...OPTS, net: n, dates }); dates.save(); return r; };
  const seen = [];
  for (let i = 0; i < 4; i++) { const r = await runOnce(); seen.push([r.fetched, r.cached, r.items.length]); }
  assert.deepEqual(seen, [[3, 0, 0], [3, 3, 0], [3, 6, 0], [1, 9, 1]]); // run 4 reaches the fresh link
  const calls = net.calls.filter((u) => !u.endsWith("/robots.txt")).length;
  const again = await runOnce(); // everything is known: only the listing itself is fetched
  assert.deepEqual([again.fetched, again.cached, again.items.length], [0, 10, 1]);
  assert.equal(net.calls.filter((u) => !u.endsWith("/robots.txt")).length, calls + 1);
  assert.ok(JSON.parse(readFileSync(file, "utf8")).lab["https://lab.test/news/fresh"].d > 0);
});

test("date cache: undated results are cached and re-checked after 7 days; transient failures are not cached; dry-run reads but never writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pd-"));
  const file = join(dir, "page-dates.json");
  const net = fakeNet({ "https://lab.test/news": `<a href="/news/nodate">n</a><a href="/news/down">d</a>`, "https://lab.test/news/nodate": page("", "No date"), "https://lab.test/news/down": { status: 503 } });
  let dates = openPageDates(file, { now: NOW });
  let r = await loadPage(LAB, { ...OPTS, net, dates });
  assert.deepEqual([r.undated, r.failed, r.fetched], [1, 1, 2]);
  assert.equal(dates.save(), true);
  const cached = JSON.parse(readFileSync(file, "utf8")).lab;
  assert.deepEqual(Object.keys(cached), ["https://lab.test/news/nodate"]);
  // next day: nodate is known, down is retried
  dates = openPageDates(file, { now: NOW + 86400e3 });
  r = await loadPage(LAB, { now: NOW + 86400e3, maxAgeMs: WEEK, net, dates });
  assert.deepEqual([r.cached, r.fetched, r.undated], [1, 1, 1]);
  // 8 days later the undated one is looked at again
  dates = openPageDates(file, { now: NOW + 8 * 86400e3 });
  r = await loadPage(LAB, { now: NOW + 8 * 86400e3, maxAgeMs: WEEK, net, dates });
  assert.deepEqual([r.cached, r.fetched], [0, 2]);
  // dry-run: reads the cache, writes nothing
  const before = readFileSync(file, "utf8");
  const ro = openPageDates(file, { now: NOW, readOnly: true });
  await loadPage(LAB, { ...OPTS, net: fakeNet({ "https://lab.test/news": `<a href="/news/z">z</a>`, "https://lab.test/news/z": page("2026-12-09T09:00:00Z", "Z") }), dates: ro });
  assert.equal(ro.save(), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("date cache: entries older than 60 days are pruned, each source is capped, a corrupt file starts empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "pd-"));
  const file = join(dir, "page-dates.json");
  const d = openPageDates(file, { now: NOW });
  d.set("s", "https://x.test/old", { c: NOW - 61 * 86400e3, d: 1, t: "o", s: "" });
  for (let i = 0; i < MAX_PER_SOURCE + 5; i++) d.set("s", `https://x.test/${i}`, { c: NOW - i * 1000, d: 1, t: "t", s: "" });
  d.save();
  const saved = JSON.parse(readFileSync(file, "utf8")).s;
  assert.equal(Object.keys(saved).length, MAX_PER_SOURCE);
  assert.equal(saved["https://x.test/old"], undefined);
  assert.equal(saved["https://x.test/0"].t, "t");
  writeFileSync(file, "{not json");
  assert.equal(openPageDates(file, { now: NOW }).get("s", "https://x.test/0"), null);
});

test("robots is asked before every hop: a redirect into a disallowed path is never requested", async () => {
  const net = fakeNet({ "https://lab.test/robots.txt": PLAIN("User-agent: *\nDisallow: /private"), "https://lab.test/news/x": { status: 302, location: "/private/p" }, "https://lab.test/private/p": "secret" });
  const robots = makeRobots(net, { retryMs: 0 });
  await assert.rejects(fetchLimited("https://lab.test/news/x", { net, domains: ["lab.test"], sameHost: true, allow: (u) => robots.allowed(u, ["lab.test"]) }), /disallowed by robots/);
  assert.equal(net.calls.includes("https://lab.test/private/p"), false);
});

test("page source: date_mismatch and no_title drops are counted in the result", async () => {
  const net = fakeNet({ "https://lab.test/news": `<a href="/news/2024/01/05/a">a</a><a href="/news/untitled">u</a>`, "https://lab.test/news/2024/01/05/a": page("2026-12-09T09:00:00Z", "Re-dated"), "https://lab.test/news/untitled": page("2026-12-09T09:00:00Z", "") });
  const r = await loadPage({ ...LAB, link_pattern: "^/news/" }, { ...OPTS, net });
  assert.deepEqual([r.date_mismatch, r.no_title, r.items.length], [1, 1, 0]);
});

test("robots: percent-escapes are compared normalized (unreserved decoded, hex upper-cased) in pattern and path", () => {
  const r = parseRobots("User-agent: *\nDisallow: /priv%61te\nDisallow: /a%2fb\n");
  assert.equal(pathAllowed(r, "/private/x"), false);
  assert.equal(pathAllowed(r, "/priv%61te/x"), false);
  assert.equal(pathAllowed(r, "/a%2Fb"), false);
  assert.equal(pathAllowed(r, "/a%2fb"), false);
  assert.equal(pathAllowed(r, "/a/b"), true);
});

test("robots: the rule cap applies only to the group that applies to us", () => {
  const big = "User-agent: otherbot\n" + Array.from({ length: 1500 }, (_, i) => `Disallow: /p${i}`).join("\n");
  assert.equal(pathAllowed(parseRobots(`${big}\n\nUser-agent: *\nDisallow: /private\n`), "/ok"), true);
  assert.equal(pathAllowed(parseRobots(`${big}\n\nUser-agent: *\nDisallow: /private\n`), "/private/x"), false);
  assert.equal(pathAllowed(parseRobots(big.replace("otherbot", "*")), "/ok"), false);
});

test("lead-derived items are flagged so their article fetch stays on one host", async () => {
  const { items } = await run([leadItem(1, link("https://lab.test/blog/a"))], { "https://lab.test/blog/a": page("2026-12-09T08:00:00Z", "A") });
  assert.equal(items[0].leadDerived, true);
  const net = fakeNet({ "https://lab.test/a": { status: 302, location: "https://other.test/a" } });
  assert.equal((await fetchArticle("https://lab.test/a", { net, domains: ["lab.test", "other.test"], sameHost: true })).status, "error");
});
