import { fetchLimited } from "./net.mjs";
import { extractBlocks } from "./html.mjs";
import { stripHtml } from "./html.mjs";
import { articleMeta } from "./pages.mjs";
import { canonicalize } from "./url.mjs";

export const WINDOW_CHARS = 3500;
const OK_CHARS = 600;
export const MIN_USABLE_CHARS = 300;
const BLOCK_STATUS = new Set([401, 402, 403, 429]);

const MAX_LD_DEPTH = 32;
const FREE_FALSE = /isAccessibleForFree"?\s*:\s*"?(?:https?:\/\/schema\.org\/)?false/i;

// Fails closed: a blob that says isAccessibleForFree:false anywhere (even truncated, even unparseable) blocks, and so does
// one nested deeper than we are willing to walk.
function paywalled(ld) {
  const walk = (node, d) => {
    if (d > MAX_LD_DEPTH) return true;
    if (Array.isArray(node)) return node.some((n) => walk(n, d + 1));
    if (!node || typeof node !== "object") return false;
    const free = node.isAccessibleForFree;
    if (free === false || (typeof free === "string" && /false$/i.test(free))) return true;
    return Object.values(node).some((v) => v && typeof v === "object" && walk(v, d + 1));
  };
  return ld.some((raw) => {
    if (FREE_FALSE.test(raw)) return true;
    try { return walk(JSON.parse(raw), 0); } catch (e) { return e instanceof RangeError; }
  });
}

// The articleBody of the page's own main-entity Article node (root, array member or @graph member): its url/mainEntityOfPage
// is this page's URL, or its headline is this page's title. Never "the longest body on the page".
const ARTICLE_TYPE = /Article|BlogPosting|Report/;
const normTitle = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function ldBody(ld, { url, html }) {
  const here = url && canonicalize(url);
  const title = normTitle(articleMeta(html).title);
  const ref = (v) => (typeof v === "string" ? v : v?.["@id"] ?? v?.url);
  for (const raw of ld) {
    let root;
    try { root = JSON.parse(raw); } catch { continue; }
    for (const g of [root].flat()) {
      for (const n of [g, ...(Array.isArray(g?.["@graph"]) ? g["@graph"] : [])]) {
        if (!n || typeof n !== "object" || typeof n.articleBody !== "string" || !ARTICLE_TYPE.test([n["@type"]].flat().join(" "))) continue;
        const refs = [n.url, ref(n.mainEntityOfPage)].filter((u) => typeof u === "string").map((u) => canonicalize(u));
        const head = typeof n.headline === "string" ? normTitle(n.headline) : "";
        if (!(here && refs.includes(here)) && !(head.length >= 10 && title.startsWith(head))) continue;
        return n.articleBody.slice(0, 100_000).split(/\n+/).map((p) => stripHtml(p)).filter((p) => p.length >= 40).join("\n\n");
      }
    }
  }
  return "";
}

// Candidate texts from one page, visible text only, in preference order. Returns {paywalled, candidates:[{via,text}]}.
// JSON-LD articleBody is invisible to readers, so an attacker can put anything in it. It is off unless the source sets
// allow_ld_body, and then a last resort: only when the visible page yields under MIN_USABLE_CHARS, only from the node that
// describes this very page. The isAccessibleForFree flag is read from the same blobs and always blocks.
export function extractCandidates(html, rssContent = "", { allowLd = false, url = "" } = {}) {
  const { paras, ld } = extractBlocks(html);
  const out = [];
  const add = (via, parts) => { const text = parts.filter((p) => p.length >= 40).join("\n\n"); if (text) out.push({ via, text }); };
  add("article", paras.filter((p) => p.inArticle).map((p) => p.text));
  if (rssContent) {
    const rp = extractBlocks(rssContent).paras.map((p) => p.text);
    add("rss", rp.length ? rp : [stripHtml(rssContent)]);
  }
  add("p", paras.map((p) => p.text).filter((t) => t.length >= 60));
  if (allowLd && !out.some((c) => c.via !== "rss" && c.text.length >= MIN_USABLE_CHARS)) {
    const body = ldBody(ld, { url, html });
    if (body.length >= MIN_USABLE_CHARS) out.push({ via: "ld", text: body });
  }
  return { paywalled: paywalled(ld), candidates: out };
}

export function pickText(candidates) {
  const good = candidates.find((c) => c.text.length >= OK_CHARS);
  if (good) return good;
  return [...candidates].sort((a, b) => b.text.length - a.text.length)[0] ?? null;
}

// First ~3500 chars, cut at a paragraph boundary (or sentence, if one paragraph is huge).
export function makeWindow(text, max = WINDOW_CHARS) {
  const out = [];
  let len = 0;
  for (const p of text.split(/\n\n+/)) {
    if (len + p.length + 2 > max) {
      if (!out.length) {
        const cut = p.slice(0, max);
        out.push(cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, 0) || max));
      }
      break;
    }
    out.push(p);
    len += p.length + 2;
  }
  return out.join("\n\n");
}

// Fetch one article. Never bypasses blocks/paywalls. status: ok | thin | blocked | error.
export async function fetchArticle(url, opts = {}) {
  const res = await fetchPage(url, opts);
  if (res.status === "ok" || !opts.rssContent || res.reason === "isAccessibleForFree:false") return res;
  // Page failed or was thin: the publisher's own feed body (content:encoded) is still legitimately ours to use.
  const rss = pickText(extractCandidates("", opts.rssContent).candidates);
  if (rss && rss.text.length > res.text.length && rss.text.length >= MIN_USABLE_CHARS) return { status: rss.text.length >= OK_CHARS ? "ok" : "thin", via: "rss", text: rss.text };
  return res;
}

async function fetchPage(url, { net, domains, rssContent = "", timeoutMs = 10000, allowLd = false, sameHost = false, allow = null } = {}) {
  let r;
  try { r = await fetchLimited(url, { net, domains, kind: "article", timeoutMs, maxBytes: 1_000_000, retries: 1, sameHost, allow }); }
  catch (e) {
    if (e.rejected) return { status: "error", reason: `rejected: ${e.message}`, text: "" };
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { status: timeout ? "blocked" : "error", reason: timeout ? "timeout" : String(e.message ?? e).slice(0, 100), text: "" };
  }
  if (BLOCK_STATUS.has(r.status)) return { status: "blocked", reason: `HTTP ${r.status}`, text: "" };
  if (r.status !== 200) return { status: "error", reason: `HTTP ${r.status}`, text: "" };
  const { paywalled: pw, candidates } = extractCandidates(r.text, rssContent, { allowLd, url });
  if (pw) return { status: "blocked", reason: "isAccessibleForFree:false", text: "" };
  const best = pickText(candidates);
  if (!best) return { status: "thin", reason: "no_text", text: "" };
  return { status: best.text.length >= OK_CHARS ? "ok" : "thin", via: best.via, text: best.text };
}
