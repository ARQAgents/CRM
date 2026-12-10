#!/usr/bin/env node
// Approval tracker (read-only): node bin/tracker.mjs --root D:/Server/news-gate [--out dir]
// Joins each gate day (gate/<channel>/<date>.json) with its draft (out/<date>/) and writes
//   tracker/stories.csv  one row per story offered: decision, region, outlet, link, headline, flags
//   tracker/days.csv     one row per day: outcome and counts
//   tracker/summary.md   approval rates by region and outlet
// Never writes anywhere else; never touches gate state.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadDraft } from "../src/gate/draft.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const ROOT = resolve(arg("--root", "."));
const OUT = resolve(arg("--out", join(ROOT, "tracker")));
const pht = (ms) => (ms ? new Date(ms + 8 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : "");
const csvCell = (v) => { const s = v == null ? "" : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (cols, rows) => "\uFEFF" + [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
const DECISION = { APPROVED: "approved", REJECTED: "rejected", REJECTED_TIMEOUT: "timed out", PENDING: "pending", RED_CONFIRM_WAIT: "pending (red)" };

// FB link of a post: the gate's publish result, else a manual post recorded in data/manual-posts.json
// ({"2026-12-08": {"facebook_id": "...", "note": "..."}}) for days posted outside the gate.
const fbUrl = (id) => (id ? `https://www.facebook.com/watch/?v=${id}` : "");
function manualPosts(root) { try { return JSON.parse(readFileSync(join(root, "data", "manual-posts.json"), "utf8").replace(/^﻿/, "")); /* Windows editors add a BOM */ } catch { return {}; } }

export function collect(root) {
  const stories = [], days = [];
  const manual = manualPosts(root);
  const gateDir = join(root, "gate");
  for (const channel of existsSync(gateDir) ? readdirSync(gateDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []) {
    for (const f of readdirSync(join(gateDir, channel)).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()) {
      const day = JSON.parse(readFileSync(join(gateDir, channel, f), "utf8"));
      let draft = null;
      try { draft = loadDraft(join(root, "out", day.date)); } catch { /* draft purged or unreadable: decisions still listed */ }
      const inCut = new Set(day.cut?.approved_ids ?? []);
      const man = manual[day.date] ?? null;
      const published = day.phase === "PUBLISHED" || !!man;
      const fbId = day.publish?.result?.facebook?.id ?? man?.facebook_id ?? "";
      const ss = day.stories ?? [];
      for (const s of ss) {
        const sv = draft?.svs.find((x) => x.id === s.id);
        stories.push({
          date: day.date, channel, sid6: s.sid6, decision: DECISION[s.status] ?? s.status, decided_pht: pht(s.decided_at),
          in_cut: inCut.has(s.id) ? "yes" : "", posted: published && inCut.has(s.id) ? "yes" : "",
          region: sv?.ep.region ?? "", outlet: sv?.links[0]?.outlet ?? "", link: sv?.meta.url ?? sv?.links[0]?.url ?? "",
          headline: sv?.ep.headline ?? "(draft not on disk)", why: sv?.ep.why ?? "",
          red: s.is_red ? "yes" : "", private_name: s.is_private ? "yes" : "",
          review_flag: sv?.meta.review_flag ? "yes" : "", copy_overlap: sv?.meta.copy_overlap?.max_run ?? "",
        });
      }
      const n = (st) => ss.filter((s) => s.status === st).length;
      days.push({ date: day.date, channel, outcome: day.phase, offered: ss.length, approved: n("APPROVED"), rejected: n("REJECTED"),
        timed_out: n("REJECTED_TIMEOUT"), in_cut: inCut.size, posted: published ? (man && day.phase !== "PUBLISHED" ? "yes (manual)" : "yes") : "", facebook_url: fbUrl(fbId), post_id: day.publish?.post_id ?? day.publish?.id ?? "" });
    }
  }
  return { stories, days };
}

function summary({ stories, days }) {
  const rate = (rows) => { const d = rows.filter((r) => ["approved", "rejected", "timed out"].includes(r.decision)); const a = d.filter((r) => r.decision === "approved").length; return `${a}/${d.length}${d.length ? ` (${Math.round((100 * a) / d.length)}%)` : ""}`; };
  const group = (key) => Object.entries(stories.reduce((m, r) => ((m[r[key] || "?"] ??= []).push(r), m), {})).sort((a, b) => b[1].length - a[1].length);
  const L = [`# Daily AI News approval tracker`, "", `Days: ${days.length} | posted: ${days.filter((d) => d.posted).length} | stories offered: ${stories.length} | approved: ${rate(stories)}`, ""];
  L.push("## By region", "| region | approved / decided |", "|---|---|", ...group("region").map(([k, r]) => `| ${k} | ${rate(r)} |`), "");
  L.push("## By outlet", "| outlet | approved / decided |", "|---|---|", ...group("outlet").map(([k, r]) => `| ${k} | ${rate(r)} |`), "");
  L.push("## Days", "| date | outcome | approved | rejected | timed out | posted | link |", "|---|---|---|---|---|---|---|", ...days.map((d) => `| ${d.date} | ${d.outcome} | ${d.approved} | ${d.rejected} | ${d.timed_out} | ${d.posted || "no"} | ${d.facebook_url ? `[open](${d.facebook_url})` : ""} |`), "");
  return L.join("\n");
}

export { csv };
if (/tracker\.mjs$/.test(process.argv[1] ?? "")) {
  const data = collect(ROOT);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "stories.csv"), csv(["date", "channel", "sid6", "decision", "decided_pht", "in_cut", "posted", "region", "outlet", "headline", "link", "why", "red", "private_name", "review_flag", "copy_overlap"], data.stories));
  writeFileSync(join(OUT, "days.csv"), csv(["date", "channel", "outcome", "offered", "approved", "rejected", "timed_out", "in_cut", "posted", "facebook_url", "post_id"], data.days));
  writeFileSync(join(OUT, "summary.md"), summary(data));
  console.log(`tracker: ${data.days.length} days, ${data.stories.length} stories -> ${OUT}`);
}
