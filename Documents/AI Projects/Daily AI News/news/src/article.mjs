import { fetchLimited } from "./http.mjs";
import { stripHtml, decodeEntities } from "./text.mjs";

export const WINDOW_CHARS = 3500;
const OK_CHARS = 600;
export const MIN_USABLE_CHARS = 300;
const BLOCK_STATUS = new Set([401, 402, 403, 429]);

const paras = (html) => [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => stripHtml(m[1]));
const dropChrome = (html) => html.replace(/<(nav|footer|aside|form|header|script|style|noscript|figure)\b[\s\S]*?<\/\1>/gi, " ");

function walkLd(node, found) {
  if (Array.isArray(node)) return node.forEach((n) => walkLd(n, found));
  if (!node || typeof node !== "object") return;
  if (typeof node.articleBody === "string") found.body.push(node.articleBody);
  const free = node.isAccessibleForFree;
  if (free === false || (typeof free === "string" && free.toLowerCase() === "false")) found.paywalled = true;
  for (const v of Object.values(node)) if (v && typeof v === "object") walkLd(v, found);
}

// Candidate texts from one page, in preference order. Returns {paywalled, candidates:[{via,text}]}.
export function extractCandidates(html, rssContent = "") {
  const found = { body: [], paywalled: false };
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walkLd(JSON.parse(decodeEntities(m[1]).trim()), found); } catch { /* malformed JSON-LD: ignore */ }
  }
  const out = [];
  const add = (via, parts) => { const text = parts.filter((p) => p.length >= 40).join("\n\n"); if (text) out.push({ via, text }); };
  if (found.body.length) add("jsonld", [stripHtml(found.body.join(" "))]);
  if (rssContent) add("rss", paras(rssContent).length ? paras(rssContent) : [stripHtml(rssContent)]);
  const clean = dropChrome(html);
  const article = clean.match(/<article\b[\s\S]*?<\/article>/i);
  if (article) add("article", paras(article[0]));
  add("p", paras(clean).filter((p) => p.length >= 60));
  return { paywalled: found.paywalled, candidates: out };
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

async function fetchPage(url, { fetchImpl, rssContent = "", timeoutMs = 10000 } = {}) {
  let r;
  try { r = await fetchLimited(url, { fetchImpl, timeoutMs, maxBytes: 1_000_000, retries: 1 }); }
  catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { status: timeout ? "blocked" : "error", reason: timeout ? "timeout" : String(e.message ?? e).slice(0, 100), text: "" };
  }
  if (BLOCK_STATUS.has(r.status)) return { status: "blocked", reason: `HTTP ${r.status}`, text: "" };
  if (r.status !== 200) return { status: "error", reason: `HTTP ${r.status}`, text: "" };
  const { paywalled, candidates } = extractCandidates(r.text, rssContent);
  if (paywalled) return { status: "blocked", reason: "isAccessibleForFree:false", text: "" };
  const best = pickText(candidates);
  if (!best) return { status: "thin", reason: "no_text", text: "" };
  return { status: best.text.length >= OK_CHARS ? "ok" : "thin", via: best.via, text: best.text };
}
