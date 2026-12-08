// Self-heal for `hyperframes check`: a layout overflow is the one failure that is safe to fix by shrinking the text, so it is
// fixed in the generated compositions (inside the build's own out dir) and checked again. Anything else is a real defect: fail.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve, sep, basename } from "node:path";

export const MAX_HEAL = 2;
const SAFETY = 0.95;       // land 5% inside the box, not on its edge
const MIN_RATIO = 0.5;     // a text that must shrink by more than half is a content problem, not a sizing one
const MAX_RATIO = 0.98;    // every heal shrinks by at least 2%
const SELECTOR = /^#[A-Za-z][\w-]*$/; // the selector goes into CSS: only a plain id is accepted
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const findings = (report) => ["lint", "runtime", "layout", "motion"].flatMap((stage) => (report?.[stage]?.findings ?? []).filter((x) => x?.severity === "error").map((x) => ({ ...x, stage })));

// Newest check report written at or after `since` (epoch ms), parsed; null if none.
export function newestReport(outDir, since = 0) {
  const dir = join(outDir, ".hyperframes", "artifacts", "checks");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => ({ p: join(dir, n), t: statSync(join(dir, n)).mtimeMs })).filter((x) => x.t >= since).sort((a, b) => b.t - a.t);
  for (const x of files) { try { return JSON.parse(readFileSync(x.p, "utf8")); } catch { /* half written: try the next */ } }
  return null;
}

// "compositions/s2.html" -> "story 2"
export function sceneLabel(sourceFile) {
  const n = basename(String(sourceFile ?? ""), ".html");
  return /^s\d+$/.test(n) ? `story ${n.slice(1)}` : n || "unknown scene";
}

// One line for the founder: the first error finding.
export function describeFailure(report) {
  const f = findings(report)[0];
  if (!f) return "check failed without a readable finding";
  const hint = String(f.fixHint ?? f.message ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  return `${f.code ?? "error"} in ${sceneLabel(f.sourceFile)}${f.selector ? ` (${f.selector})` : ""}${f.text ? ` "${String(f.text).slice(0, 40)}"` : ""}${hint ? `: ${hint}` : ""}`;
}

// The font size the composition currently gives `selector`: the last font-size declared for it (an earlier heal appends after the original).
export function currentSize(html, selector) {
  const all = [...html.matchAll(new RegExp(`${esc(selector)}\\s*\\{[^}]*?font-size:\\s*([\\d.]+)px`, "g"))];
  return all.length ? Number(all.at(-1)[1]) : null;
}

// Pure decision. {ok:true, fixes:[{file, selector, text, from, to}]} when EVERY error is a text_box_overflow we can fix, else {ok:false, why}.
// readHtml(absPath) -> html. Fixes for one selector are merged to the smallest ratio.
export function planHeal(report, outDir, readHtml = (p) => readFileSync(p, "utf8")) {
  const errs = findings(report);
  if (!errs.length) return { ok: false, why: "no error findings in the check report" };
  const compDir = resolve(outDir, "compositions") + sep;
  const by = new Map();
  for (const e of errs) {
    if (e.stage !== "layout" || e.code !== "text_box_overflow") return { ok: false, why: `${e.stage} ${e.code ?? "error"} cannot be healed` };
    if (typeof e.selector !== "string" || !SELECTOR.test(e.selector)) return { ok: false, why: "overflow finding has no plain #id selector" };
    const file = resolve(outDir, String(e.sourceFile ?? ""));
    if (!file.startsWith(compDir) || !file.endsWith(".html")) return { ok: false, why: "overflow is not inside the generated compositions" };
    const w = Number(e.rect?.width);
    if (!(w > 0)) return { ok: false, why: "overflow finding has no text width" };
    // Only a sideways overflow can be fixed by a smaller font: the amount it sticks out on the right or the left. Anything else
    // (bottom, none, negative, not a number) is refused, and a heal never enlarges text.
    const over = Math.max(Number(e.overflow?.right) || 0, Number(e.overflow?.left) || 0);
    if (!(over > 0)) return { ok: false, why: `${e.selector} does not overflow sideways: a smaller font would not fix it` };
    const raw = ((w - over) / w) * SAFETY;
    if (!(raw > 0 && raw < 1)) return { ok: false, why: `${e.selector} shrink ratio ${raw} is not below 1` };
    if (raw < MIN_RATIO) return { ok: false, why: `${e.selector} would have to shrink to ${Math.round(raw * 100)}%` };
    const ratio = Math.min(raw, MAX_RATIO);
    const k = `${file}|${e.selector}`, prev = by.get(k);
    if (!prev || ratio < prev.ratio) by.set(k, { file, selector: e.selector, text: String(e.text ?? "").slice(0, 60), ratio, sourceFile: e.sourceFile });
  }
  const fixes = [];
  for (const x of by.values()) {
    let html; try { html = readHtml(x.file); } catch { return { ok: false, why: `cannot read ${x.sourceFile}` }; }
    if (!html.includes("</style>")) return { ok: false, why: `${x.sourceFile} has no style block` };
    const from = currentSize(html, x.selector);
    // font size unknown: CSS zoom shrinks the text (and its layout box) without a transform, which the timelines animate
    fixes.push(from ? { file: x.file, selector: x.selector, text: x.text, from, to: Math.max(8, Math.floor(from * x.ratio)) } : { file: x.file, selector: x.selector, text: x.text, from: null, to: null, zoom: +x.ratio.toFixed(3) });
  }
  return { ok: true, fixes };
}

// Writes the override into the composition (the last </style>, so it wins over the original rule). Only files planHeal approved.
export function applyHeal(fixes) {
  for (const x of fixes) {
    const html = readFileSync(x.file, "utf8");
    const i = html.lastIndexOf("</style>");
    const rule = x.zoom ? `${x.selector}{zoom:${x.zoom} !important}` : `${x.selector}{font-size:${x.to}px !important}`;
    writeFileSync(x.file, `${html.slice(0, i)}    /* auto-heal */ ${rule}\n  ${html.slice(i)}`);
  }
}
