import { fetchLimited } from "./net.mjs";
import { extractBlocks } from "./html.mjs";
import { stripHtml } from "./html.mjs";

export const WINDOW_CHARS = 3500;
const OK_CHARS = 600;
export const MIN_USABLE_CHARS = 300;
const BLOCK_STATUS = new Set([401, 402, 403, 429]);

function paywalled(ld) {
  const walk = (node) => {
    if (Array.isArray(node)) return node.some(walk);
    if (!node || typeof node !== "object") return false;
    const free = node.isAccessibleForFree;
    if (free === false || (typeof free === "string" && free.toLowerCase() === "false")) return true;
    return Object.values(node).some((v) => v && typeof v === "object" && walk(v));
  };
  return ld.some((raw) => { try { return walk(JSON.parse(raw)); } catch { return false; } });
}

// Candidate texts from one page, visible text only, in preference order. Returns {paywalled, candidates:[{via,text}]}.
// JSON-LD articleBody is NEVER used as text: it is invisible to readers, so an attacker can put anything in it.
// It is only read for the isAccessibleForFree paywall flag.
export function extractCandidates(html, rssContent = "") {
  const { paras, ld } = extractBlocks(html);
  const out = [];
  const add = (via, parts) => { const text = parts.filter((p) => p.length >= 40).join("\n\n"); if (text) out.push({ via, text }); };
  add("article", paras.filter((p) => p.inArticle).map((p) => p.text));
  if (rssContent) {
    const rp = extractBlocks(rssContent).paras.map((p) => p.text);
    add("rss", rp.length ? rp : [stripHtml(rssContent)]);
  }
  add("p", paras.map((p) => p.text).filter((t) => t.length >= 60));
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

async function fetchPage(url, { net, domains, rssContent = "", timeoutMs = 10000 } = {}) {
  let r;
  try { r = await fetchLimited(url, { net, domains, kind: "article", timeoutMs, maxBytes: 1_000_000, retries: 1 }); }
  catch (e) {
    if (e.rejected) return { status: "error", reason: `rejected: ${e.message}`, text: "" };
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { status: timeout ? "blocked" : "error", reason: timeout ? "timeout" : String(e.message ?? e).slice(0, 100), text: "" };
  }
  if (BLOCK_STATUS.has(r.status)) return { status: "blocked", reason: `HTTP ${r.status}`, text: "" };
  if (r.status !== 200) return { status: "error", reason: `HTTP ${r.status}`, text: "" };
  const { paywalled: pw, candidates } = extractCandidates(r.text, rssContent);
  if (pw) return { status: "blocked", reason: "isAccessibleForFree:false", text: "" };
  const best = pickText(candidates);
  if (!best) return { status: "thin", reason: "no_text", text: "" };
  return { status: best.text.length >= OK_CHARS ? "ok" : "thin", via: best.via, text: best.text };
}
