import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAll } from "./feeds.mjs";
import { loadSource, expandLeads } from "./pages.mjs";
import { makeRobots } from "./robots.mjs";
import { openPageDates } from "./page-dates.mjs";
import { canonicalize } from "./url.mjs";
import { enrich, cluster, ledgerItem, matchesLedger, titleNorm } from "./cluster.mjs";
import { passesGate, scoreCluster, isMajorRelease, isRoundup, themeOf } from "./score.mjs";
import { fetchArticle, makeWindow, MIN_USABLE_CHARS } from "./article.mjs";
import { entities, stripOutlet } from "./text.mjs";
import { readLedger, seenRows } from "./ledger.mjs";
import { rankCmp } from "./select.mjs";
import { ExitError, EXIT } from "./exit-codes.mjs";
import { detectWire } from "./wire.mjs";
import { loadTips, applyTips } from "./tips.mjs";
import { compileRelease, detectReleases, entryCluster, planQueue, readBacklog, writeBacklog } from "./releases.mjs";

const H = 3600e3;
const sha = (s) => createHash("sha1").update(s).digest("hex").slice(0, 10);
const iso = (t) => new Date(t).toISOString();

export function writeJson(path, obj) { writeFileSync(path, JSON.stringify(obj, null, 2)); }

// Items -> scored, ledger-filtered clusters for one freshness window.
// tips (optional): tip-feed hints that boost a cluster already built from our own feeds, after every drop gate above has run.
export function buildCandidates(items, { now, windowMs, cfg, ledgerItems, tips = null }) {
  const stop = new Set(cfg.stoplist.stop);
  const drops = { gate: 0, ledger: 0, tier3_only: 0, below_floor: 0, no_relevance: 0, roundup: 0 };
  const samples = [];
  // Major model releases from top-tier sources get a longer freshness window than ordinary stories.
  const mr = cfg.scoring.major_release;
  const mrMs = mr?.enabled ? Math.max(windowMs, mr.window_hours * 3600e3) : windowMs;
  const fresh = items.filter((i) => i.published >= now - windowMs || (i.published >= now - mrMs && isMajorRelease(i, cfg.scoring, cfg.releases)));
  const passed = [];
  for (const it of fresh) {
    if (isRoundup(it, cfg.scoring)) { drops.roundup++; if (samples.length < 40) samples.push({ title: it.title, source: it.source, reason: "roundup" }); continue; }
    const g = passesGate(it, cfg.topics);
    if (g.ok) passed.push(it);
    else { drops.gate++; if (samples.length < 40) samples.push({ title: it.title, source: it.source, reason: g.reason }); }
  }
  const clusters = [];
  for (const members of cluster(passed, cfg.scoring.cluster_max)) {
    if (members.some((m) => matchesLedger(m, ledgerItems))) { drops.ledger++; continue; }
    const real = members.filter((m) => m.tier < 3);
    if (!real.length) { drops.tier3_only++; continue; }
    const region = real.some((m) => m.region === "ph") ? "ph" : "global";
    const s = scoreCluster(members, { now, windowMs, scoring: cfg.scoring, topics: cfg.topics, region });
    const major = region === "global" && members.some((m) => isMajorRelease(m, cfg.scoring, cfg.releases));
    if (major) {
      // release news is exempt from the business-term floor and gets a rank bonus (hype stays penalised: another member may be a rumor)
      s.score = Math.min(100, s.score + mr.score_bonus);
      s.breakdown.major_release = mr.score_bonus;
    } else if (s.breakdown.relevance < (cfg.scoring.min_relevance ?? 1)) s.drop = "no_business_relevance";
    const lead = [...real].sort((a, b) => a.tier - b.tier || b.published - a.published)[0];
    const titleEnts = [...entities(stripOutlet(lead.title), stop)];
    clusters.push({ region, members, lead, ...s, tier: Math.min(...members.map((m) => m.tier)), newest: Math.max(...members.map((m) => m.published)), topic: titleEnts[0] ?? null });
  }
  for (const c of clusters) c.id = sha(c.lead.canon ?? c.lead.url);
  const boosted = applyTips(clusters, tips, cfg.tips);
  const noRel = clusters.filter((c) => c.drop);
  const kept = clusters.filter((c) => !c.drop && c.score >= cfg.scoring.min_score);
  drops.no_relevance = noRel.length;
  drops.below_floor = clusters.length - kept.length - noRel.length;
  return { clusters: kept.sort(rankCmp), all: clusters, boosted, drops, samples, fresh: fresh.length, passed: passed.length };
}

// Walk a region's ranked clusters, fetching article text, until shortlist+reserves are filled.
async function shortlistRegion(ranked, { want, maxFetch, net, log, domainsOf, allowLdOf }) {
  const out = [], dropped = [];
  let tried = 0;
  for (const c of ranked) {
    if (out.length >= want || tried >= maxFetch) break;
    tried++;
    const cands = c.members.filter((m) => m.tier < 3).sort((a, b) => a.tier - b.tier || b.published - a.published);
    let best = null;
    for (const m of cands) {
      const art = await fetchArticle(m.url, { net, domains: domainsOf(m.source), rssContent: m.content, allowLd: allowLdOf(m.source), sameHost: m.leadDerived === true });
      if (art.status === "ok") { best = { m, art }; break; }
      if (art.status === "thin" && art.text.length >= MIN_USABLE_CHARS && (!best || art.text.length > best.art.text.length)) best = { m, art };
    }
    if (!best) { dropped.push({ id: c.id, title: c.lead.title, reason: "no_source_text" }); log.info(`no source text: ${c.lead.title}`); continue; }
    out.push({ c, primary: best.m, art: best.art });
  }
  return { out, dropped };
}

// summary (RSS description) is an independent channel for the writer's entity cross-check; wire = a wire credit seen in it (counts as one source)
// Lead story only: a second outlet's excerpt from the same cluster (same fetch rules as the primary: source domains, size/redirect caps).
// Shorter window than the primary; null when no other tier 1-2 outlet has usable text. A failure never fails the run.
const SECOND_CHARS = 1800;
async function fetchSecond({ c, primary }, { net, domainsOf, allowLdOf, log }) {
  const cands = c.members.filter((m) => m.tier < 3 && m.outlet !== primary.outlet && m.url !== primary.url).sort((a, b) => a.tier - b.tier || b.published - a.published).slice(0, 2);
  for (const m of cands) {
    try {
      const art = await fetchArticle(m.url, { net, domains: domainsOf(m.source), rssContent: m.content, allowLd: allowLdOf(m.source), sameHost: m.leadDerived === true });
      if ((art.status === "ok" || art.status === "thin") && art.text.length >= MIN_USABLE_CHARS) return { outlet: m.outlet, url: m.url, title: m.title, text: makeWindow(art.text, SECOND_CHARS) };
    } catch (e) { log.warn(`second source skipped (${m.outlet}): ${e.message}`); }
  }
  return null;
}

const memberOut = (m) => ({ outlet: m.outlet, url: m.url, title: m.title, summary: (m.summary ?? "").slice(0, 600), tier: m.tier, published: iso(m.published), wire: detectWire(m.summary ?? "", m.outlet) });

export async function gather({ cfg, args, net, log, paths, fixturesDir }) {
  const t0 = Date.now();
  const { now, date } = args;
  const sc = cfg.scoring;
  const sources = cfg.sources.sources;
  const enabled = sources.filter((s) => s.enabled);
  const allowLdOf = (id) => sources.find((s) => s.id === id)?.allow_ld_body === true;
  const domainsOf = (id) => sources.find((s) => s.id === id)?.domains ?? null;
  const run_id = `${date}-${randomBytes(3).toString("hex")}`;
  mkdirSync(paths.outDir, { recursive: true });

  const maxAgeMs = sc.backfill_days * 24 * H;
  const robots = makeRobots(net);
  // listing-page dates are remembered between runs (data/page-dates.json); --dry-run reads that file but never writes it
  const dates = openPageDates(paths.pageDates, { now, readOnly: args.dryRun });
  const feedResults = await loadAll(enabled, { now, maxAgeMs, net, baseDir: fixturesDir, robots, dates }, 6, loadSource);
  try { dates.save(); } catch (e) { log.warn(`page-dates cache not saved: ${e.message}`); }
  const leadIds = new Set(enabled.filter((s) => s.role === "lead").map((s) => s.id));
  const feeds = feedResults.map(({ items, ...r }) => r);
  const working = (r) => feedResults.filter((f) => f.ok && f.region === r && !leadIds.has(f.id)).length;
  const min = cfg.sources.min_working_per_region;
  const runLog = { run_id, date, now: iso(now), feeds, disabled_feeds: sources.filter((s) => !s.enabled).map((s) => ({ id: s.id, reason: s.reason })), working: { global: working("global"), ph: working("ph") } };
  for (const f of feeds) if (!f.ok) log.warn(`feed failed: ${f.id}: ${f.error}`);
  for (const f of feeds) if (f.truncated) log.warn(`listing truncated at the 1 MB fetch cap: ${f.id}`);
  if (working("global") < min || working("ph") < min) {
    writeJson(join(paths.outDir, "run.log.json"), { ...runLog, error: "feeds_below_min" });
    throw new ExitError(EXIT.FEEDS_BELOW_MIN, `too few working feeds (global ${working("global")}, ph ${working("ph")}, need ${min} each)`);
  }

  const stop = new Set(cfg.stoplist.stop);
  const seen = new Map();
  for (const r of feedResults) if (!leadIds.has(r.id)) for (const it of r.items) { const k = `${it.source}|${it.url}`; if (!seen.has(k)) seen.set(k, enrich(it, stop)); }
  // lead sources are never stories or outlets: only the publisher links they point to become candidates
  const leadRes = feedResults.filter((r) => leadIds.has(r.id) && r.ok).map((r) => ({ ...r, source: sources.find((s) => s.id === r.id) }));
  let leadStats = null;
  if (leadRes.length) {
    const seenCanon = new Set([...seen.values()].map((i) => canonicalize(i.url)));
    const led = await expandLeads(leadRes, { sources, seenCanon, now, maxAgeMs, net, robots, log });
    leadStats = led.stats;
    for (const it of led.items) { const k = `${it.source}|${it.url}`; if (!seen.has(k)) seen.set(k, enrich(it, stop)); }
  }
  const items = [...seen.values()];

  // ledger: drafted/published within 30 days block a story; --force lets this date's own drafted rows through
  const ledgerRows = seenRows(readLedger(paths.ledger, log), date, { excludeDate: args.force ? date : null });
  const ledgerItems = ledgerRows.map((r) => ledgerItem(r, stop));

  // tip feed: a ranking hint only; any failure inside is logged and the run goes on without tips
  let tips = null;
  try { tips = await loadTips({ tc: cfg.tips, net, robots, date, rx: compileRelease(cfg.releases, sc), stop, log }); } catch (e) { log.warn(`tip feed skipped: ${e.message}`); }
  const run = (windowMs) => buildCandidates(items, { now, windowMs, cfg, ledgerItems, tips });
  let windowMs = sc.window_hours * H;
  let res = run(windowMs), backfilled = false;
  if (res.clusters.filter((c) => c.region === "global").length < sc.min_global_for_no_backfill) {
    windowMs = sc.backfill_days * 24 * H; backfilled = true;
    log.warn(`backfill: <${sc.min_global_for_no_backfill} global candidates in ${sc.window_hours}h, widened to ${sc.backfill_days} days`);
    res = run(windowMs);
  }

  const per = sc.shortlist_per_region, want = per + sc.reserves_per_region;
  // Model-release slot (episodes of 6): release clusters leave the regular pool; the queue = backlog (oldest first) + today's finds.
  const rc = cfg.releases;
  const relOn = rc?.enabled === true && args.n >= 6;
  let relQueue = [];
  const strictDomains = (id) => sources.find((s) => s.id === id)?.domains ?? []; // unknown source: no domain allowed
  if (relOn) {
    const rx = compileRelease(rc, sc);
    try {
      const fresh = detectReleases(res.all.filter((c) => c.region === "global"), { rx, rc, date, tips, minScore: sc.min_score });
      const backlog = readBacklog(paths.releaseBacklog, log, { dryRun: args.dryRun, today: date });
      relQueue = planQueue({ backlog, fresh, ledgerRows, ledgerItems, date, rc, rx, stop, log, sources });
      if (!args.dryRun) { try { writeBacklog(paths.releaseBacklog, relQueue); } catch (e) { log.warn(`release backlog not saved: ${e.message}`); } }
      log.info(`releases: ${fresh.length} fresh, queue ${relQueue.length}`);
    } catch (e) { log.warn(`release slot disabled for this run (${e.message}); a regular reserve fills it`); relQueue = []; }
  }
  const seconds = new Map(); // fetched entry -> second-source excerpt (lead candidates only)
  const toStory = (x) => {
    const { c, primary, art } = x;
    const text = makeWindow(art.text);
    return {
      id: c.id, region: c.region, score: c.score, breakdown: c.breakdown, actionable: c.actionable,
      tier: c.tier, newest: c.newest, topic: c.topic, theme: themeOf(c.lead.title, c.members.map((m) => m.summary ?? "").join(" "), sc),
      ...(seconds.has(x) ? { second: seconds.get(x) } : {}), single_source: new Set(c.members.filter((m) => m.tier < 3).map((m) => m.outlet)).size < 2,
      primary: { outlet: primary.outlet, url: primary.url, title: primary.title, summary: (primary.summary ?? "").slice(0, 600), tier: primary.tier, published: iso(primary.published), via: art.via ?? null },
      fetched_at: new Date().toISOString(),
      members: c.members.map(memberOut),
      text_status: art.status, window_text: text,
      ledger: { canonical_urls: [...new Set(c.members.map((m) => m.canon).filter(Boolean))], title_norm: titleNorm(primary.title), entities: [...new Set(c.members.flatMap((m) => [...m.ents]))].slice(0, 30), numbers: [...new Set(c.members.flatMap((m) => [...m.nums]))].slice(0, 20), outlets: [...new Set(c.members.map((m) => m.outlet))] },
    };
  };
  // release pool: the first queue entries whose article text can be fetched (same fetch as any story); the write stage verifies them in order
  const releaseRaw = [];
  const relDropped = [];
  const poolIds = new Set(), poolCanons = new Set(); // only entries that really made the pool leave the regular pool
  const relConfirmed = relOn ? relQueue.filter((e) => e.tip).length : 0;
  if (relOn) {
    let tried = 0;
    for (const e of relQueue) {
      if (releaseRaw.length >= 3 || tried >= rc.max_fetch) break;
      tried++;
      let r;
      try { r = await shortlistRegion([entryCluster(e, stop)], { want: 1, maxFetch: 1, net, log, domainsOf: strictDomains, allowLdOf }); } catch (err) { log.warn(`release candidate ${e.id} skipped: ${err.message}`); continue; }
      if (r.out.length) { releaseRaw.push(r.out[0]); poolIds.add(e.id); for (const m of e.members) { const k = canonicalize(m.url); if (k) poolCanons.add(k); } } else relDropped.push(...r.dropped);
    }
  }

  const byRegion = (r) => res.clusters.filter((c) => c.region === r && !poolIds.has(c.id) && !(r === "global" && c.members.some((m) => m.canon && poolCanons.has(m.canon))));
  const [g, p] = await Promise.all(["global", "ph"].map((r) => shortlistRegion(byRegion(r), { want, maxFetch: sc.max_fetch_per_region, net, log, domainsOf, allowLdOf })));

  // lead candidates: the top-ranked global stories (release pool included) get a second outlet's excerpt; the write stage picks the lead among them
  const leadCands = [...g.out, ...releaseRaw].sort((a, b) => rankCmp(a.c, b.c)).slice(0, sc.lead_second_max ?? 3);
  if (args.n >= 6) for (const x of leadCands) { const sec = await fetchSecond(x, { net, domainsOf: x.c.id && poolIds.has(x.c.id) ? strictDomains : domainsOf, allowLdOf, log }); if (sec) seconds.set(x, sec); }
  const releasePool = releaseRaw.map((x) => ({ ...toStory(x), release: true }));

  const shortlist = [], reserves = [];
  for (const side of [g.out, p.out]) side.forEach((x, i) => (i < per ? shortlist : reserves).push(toStory(x)));


  const chosen = new Set([...shortlist, ...reserves].map((s) => s.id));
  const noText = new Set([...g.dropped, ...p.dropped].map((d) => d.id));
  const candidates = res.all.sort(rankCmp).map((c) => ({
    id: c.id, region: c.region, score: c.score, breakdown: c.breakdown, ...(c.tip ? { tip: c.tip } : {}), title: c.lead.title,
    members: c.members.map((m) => ({ outlet: m.outlet, tier: m.tier, url: m.url, title: m.title })),
    status: shortlist.some((s) => s.id === c.id) ? "shortlist" : chosen.has(c.id) ? "reserve" : noText.has(c.id) ? "no_source_text" : c.drop ? c.drop : c.score < sc.min_score ? "below_floor" : "unfetched",
  }));

  const text_status = { ok: 0, thin: 0 };
  for (const s of [...shortlist, ...reserves]) text_status[s.text_status]++;
  const gatherOut = { run_id, date, now: iso(now), window: { hours: Math.round(windowMs / H), backfilled }, shortlist, reserves, ...(relOn ? { release_pool: releasePool } : {}) };
  writeJson(join(paths.outDir, "gather.json"), gatherOut);
  writeJson(join(paths.outDir, "candidates.json"), candidates);
  const summary = {
    items_in_window_or_backfill: items.length, fresh: res.fresh, passed_gate: res.passed, clusters: res.all.length + res.drops.ledger + res.drops.tier3_only, drops: res.drops, gate_drop_samples: res.samples,
    candidates: { global: byRegion("global").length, ph: byRegion("ph").length }, shortlist: shortlist.length, reserves: reserves.length,
    article_fetch: { ...text_status, no_source_text: g.dropped.length + p.dropped.length },
    ...(relOn ? { releases: { queue: relQueue.length, pool: releasePool.length, no_source_text: relDropped.length } } : {}), ...(tips ? { tips: { ...tips.stats, boosts_applied: res.boosted.length, boosted: res.boosted.map((c) => ({ id: c.id, boost: c.breakdown.tip, ...c.tip })), release_confirmations: relConfirmed } } : {}), leads: leadStats, backfilled, ms: Date.now() - t0,
  };
  writeJson(join(paths.outDir, "run.log.json"), { ...runLog, gather: summary, warnings: log.warnings });
  return { gather: gatherOut, summary, feeds };
}
