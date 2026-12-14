// Optional outside draft: a JSON file written ahead of the run (for example by a scheduled Claude task).
// Enabled ONLY when <data-dir>/draft-source.json exists. The draft is untrusted input: Haiku's writing call is replaced by the
// draft's lines, and every other gate (article fetch, code verifier, fact-check, copy, allegation, ledger) runs as usual.
// Any problem returns {used:false, reason} and the normal Haiku pipeline runs instead.
import { readFileSync, existsSync, statSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fetchArticle, makeWindow, MIN_USABLE_CHARS } from "./article.mjs";
import { articleMeta } from "./pages.mjs";
import { checkUrl, fetchLimited, hostMatches } from "./net.mjs";
import { enrich, ledgerItem, matchesLedger, titleNorm } from "./cluster.mjs";
import { readLedger, seenRows } from "./ledger.mjs";
import { sanitize, norm } from "./text.mjs";
import { detectWire } from "./wire.mjs";
import { splitSentences } from "./llm/haiku-prompts.mjs";
import { processStoryHaiku } from "./haiku.mjs";
import { writeStage } from "./write.mjs";
import { writeJson } from "./gather.mjs";
import { ExitError, EXIT } from "./exit-codes.mjs";

const MAX_BYTES = 200_000;
const H = 3600e3;

export function readDraftConfig(dataDir, log) {
  const p = join(dataDir, "draft-source.json");
  if (!existsSync(p)) return null;
  try {
    const c = JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
    if (typeof c.dir !== "string" || !c.dir) throw new Error('"dir" is missing');
    return { dir: c.dir, maxAgeHours: Number(c.max_age_hours) > 0 ? Number(c.max_age_hours) : 8, minStories: Number.isInteger(c.min_stories) ? Math.min(6, Math.max(3, c.min_stories)) : 5 };
  } catch (e) { log.warn(`draft-source.json ignored: ${e.message}`); return null; }
}

const str = (v, max) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);

// Returns {file, stories:[...]} or throws with a short reason.
export function loadDraft({ dir, date, now, maxAgeHours }) {
  const file = join(dir, `arq-draft-${date}.json`);
  if (!existsSync(file)) throw new Error(`no draft file for ${date}`);
  if (statSync(file).size > MAX_BYTES) throw new Error("draft file is too large");
  let d;
  try { d = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { throw new Error("draft is not valid JSON"); }
  if (d?.date !== date) throw new Error(`draft is dated ${String(d?.date).slice(0, 20)}, not ${date}`);
  const made = Date.parse(d.generated_at);
  if (Number.isNaN(made) || now - made > maxAgeHours * H || made - now > H) throw new Error("draft is stale or has no valid generated_at");
  if (!Array.isArray(d.stories)) throw new Error("draft has no stories");
  const stories = d.stories.slice(0, 10).map((s) => ({
    url: str(s?.url, 500), tag: str(s?.tag, 40), headline: str(s?.headline, 200), script: str(s?.script, 900), why: str(s?.why, 200), release: s?.release === true,
  })).filter((s) => s.url && s.headline && s.script && s.why);
  if (!stories.length) throw new Error("draft has no complete stories");
  return { file, stories };
}

// Cite ids = the source sentences sharing the most words with the line. The checker still judges the line against the whole article.
const words = (s) => new Set(norm(s).match(/\p{N}+|\p{L}{4,}/gu) ?? []);
export function citeFor(line, ss, k = 2) {
  const want = words(line);
  const ranked = ss.map((s, i) => ({ i, n: [...words(s)].filter((w) => want.has(w)).length })).sort((a, b) => b.n - a.n || a.i - b.i);
  return ranked.slice(0, k).filter((r, j) => j === 0 || r.n > 1).map((r) => `S${r.i + 1}`);
}

// Same split as the source sentences, but a short sentence is never thrown away.
const draftSentences = (s) => s.replace(/\s+/g, " ").split(/(?<=[.!?]["”’)]?)\s+(?=["“‘(]?[A-Z0-9])/).map((x) => x.trim()).filter(Boolean);

async function toCandidate(s, i, { cfg, net, date, now, ledgerItems }) {
  const sources = cfg.sources.sources.filter((x) => x.enabled && x.role !== "lead" && !["hn", "techmeme"].includes(x.id));
  let host;
  try { host = checkUrl(s.url).hostname.toLowerCase(); } catch { throw new Error("bad url"); }
  const src = sources.find((x) => hostMatches(host, x.domains ?? []));
  if (!src) throw new Error(`outlet not in sources.json (${host})`);
  const art = await fetchArticle(s.url, { net, domains: src.domains, allowLd: src.allow_ld_body === true });
  if (!(art.status === "ok" || (art.status === "thin" && art.text.length >= MIN_USABLE_CHARS))) throw new Error(`article not readable (${art.reason ?? art.status})`);
  // title and date come from the page itself, never from the draft
  const page = await fetchLimited(s.url, { net, domains: src.domains, kind: "article", retries: 1 });
  const meta = articleMeta(page.text, src.tz);
  if (!meta.title) throw new Error("page has no title");
  if (Number.isNaN(meta.published)) throw new Error("page has no publish date");
  if (now - meta.published > cfg.scoring.backfill_days * 24 * H) throw new Error("article is too old");
  const it = enrich({ source: src.id, outlet: src.outlet, url: s.url, title: meta.title, summary: meta.summary, published: meta.published, tier: src.tier, region: src.region }, new Set(cfg.stoplist.stop));
  if (matchesLedger(it, ledgerItems)) throw new Error("already covered in an earlier episode");
  const primary = { outlet: src.outlet, url: s.url, title: meta.title, summary: meta.summary.slice(0, 600), tier: src.tier, published: new Date(meta.published).toISOString(), via: art.via ?? null };
  const cand = {
    id: `d${i}-${randomBytes(4).toString("hex")}`, region: src.region, score: 100 - i, actionable: true, tier: src.tier, newest: meta.published, topic: null, single_source: true,
    primary, fetched_at: new Date().toISOString(), members: [{ ...primary, wire: detectWire(meta.summary, src.outlet) }], text_status: art.status, window_text: makeWindow(art.text),
    ledger: { canonical_urls: [it.canon].filter(Boolean), title_norm: titleNorm(meta.title), entities: [...it.ents].slice(0, 30), numbers: [...it.nums].slice(0, 20), outlets: [src.outlet] },
    ...(s.release && src.region === "global" ? { release: true } : {}),
  };
  return cand;
}

// processStoryHaiku with its FIRST writing call answered by the draft. Later writing calls (line repair, regenerate) go to Haiku.
export const draftStory = (byId, haikuHelped) => async (c, opts) => {
  const d = byId.get(c.id);
  if (!sanitize(d.script).toLowerCase().includes(sanitize(c.primary.outlet).toLowerCase())) return { ok: false, reason: "draft_no_attribution", detail: {} };
  const ss = splitSentences(c.window_text);
  let used = false;
  const llm = {
    ...opts.llm,
    parse: async (req) => {
      if (req.kind !== "write") return opts.llm.parse(req);
      if (used) { haikuHelped.add(c.id); return opts.llm.parse(req); }
      used = true;
      return {
        tag: opts.cfg.templates.tags.includes(d.tag) ? d.tag : "BUSINESS NEWS",
        headline: d.headline,
        sentences: draftSentences(d.script).map((text) => ({ text, cite: citeFor(text, ss) })),
        why: { text: d.why, cite: citeFor(d.why, ss, 1) },
      };
    },
  };
  return processStoryHaiku(c, { ...opts, llm });
};

export async function tryDraft({ cfg, args, log, paths, llm, net, draftCfg }) {
  try {
    const { file, stories } = loadDraft({ dir: draftCfg.dir, date: args.date, now: args.now, maxAgeHours: draftCfg.maxAgeHours });
    const stop = new Set(cfg.stoplist.stop);
    const ledgerItems = seenRows(readLedger(paths.ledger, log), args.date, { excludeDate: args.force ? args.date : null }).map((r) => ledgerItem(r, stop));
    const byId = new Map(), shortlist = [], release_pool = [];
    for (const [i, s] of stories.entries()) {
      try {
        const c = await toCandidate(s, i, { cfg, net, date: args.date, now: args.now, ledgerItems });
        byId.set(c.id, s);
        (c.release && args.n >= 6 && !release_pool.length ? release_pool : shortlist).push(c);
      } catch (e) { log.warn(`draft story ${i + 1} skipped: ${e.message}`); }
    }
    const have = shortlist.length + release_pool.length;
    if (have < draftCfg.minStories) throw new Error(`only ${have} usable draft stories (need ${draftCfg.minStories})`);
    mkdirSync(paths.outDir, { recursive: true });
    const run_id = `${args.date}-${randomBytes(3).toString("hex")}`;
    writeJson(join(paths.outDir, "gather.json"), { run_id, date: args.date, now: new Date(args.now).toISOString(), source: "draft", shortlist, reserves: [], release_pool });
    const haikuHelped = new Set();
    const r = await writeStage({ cfg, args, log, paths, llm, storyFn: draftStory(byId, haikuHelped), minStories: draftCfg.minStories });
    r.meta.draft = { file, haiku_rewrote: r.meta.stories.map((s) => s.id).filter((id) => haikuHelped.has(id)) };
    writeJson(join(paths.outDir, "episode.meta.json"), r.meta);
    return { used: true, ...r };
  } catch (e) {
    if (e instanceof ExitError && e.code === EXIT.SPEND_CAP) throw e;
    rmSync(join(paths.outDir, "gather.json"), { force: true });
    return { used: false, reason: e.message };
  }
}
