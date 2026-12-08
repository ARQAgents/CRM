// video/heal.mjs: the decision (pure) and the file edit, with fake check reports. No HyperFrames, no browser.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/gate-day.mjs";
import { planHeal, applyHeal, currentSize, describeFailure, sceneLabel, newestReport, MAX_HEAL } from "../../video/heal.mjs";

// the 2026-12-08 incident: "₱500B" at 241px, 64px wider than the 528px card
const overflow = (over = {}) => ({ code: "text_box_overflow", severity: "error", selector: "#s2-fv", containerSelector: "#s2-card", sourceFile: "compositions/s2.html", rect: { width: 592 }, containerRect: { width: 528 }, overflow: { right: 64 }, fixHint: "Shorten the text or reduce font-size", text: "₱500B", ...over });
const report = (layout = [overflow()], extra = {}) => ({ ok: false, lint: { ok: true, findings: [] }, runtime: { ok: true, findings: [] }, layout: { ok: false, errorCount: layout.length, findings: layout }, motion: { ok: true, findings: [] }, ...extra });
const comp = (size = 241) => `<template>\n  <style>\n    #s2-fv { font-family: x; font-size: ${size}px; line-height: .95; }\n  </style>\n  <div id="s2-fv">x</div>\n</template>\n`;
const project = (html = comp()) => { const out = tmpDir(); mkdirSync(join(out, "compositions"), { recursive: true }); writeFileSync(join(out, "compositions", "s2.html"), html); return out; };

test("heal: only a text_box_overflow in our compositions is healed, size from the CSS x room/width x 0.95", () => {
  const out = project();
  const p = planHeal(report(), out);
  assert.equal(p.ok, true);
  assert.equal(p.fixes.length, 1);
  const f = p.fixes[0];
  assert.equal(f.selector, "#s2-fv"); assert.equal(f.text, "₱500B"); assert.equal(f.from, 241);
  assert.equal(f.to, Math.floor(241 * ((592 - 64) / 592) * 0.95)); // 204
  assert.ok(f.to < 241 && f.to > 150);
});

test("heal: applyHeal appends an !important override inside the composition and the recomputed size comes from that override", () => {
  const out = project();
  applyHeal(planHeal(report(), out).fixes);
  const html = readFileSync(join(out, "compositions", "s2.html"), "utf8");
  assert.match(html, /#s2-fv\{font-size:204px !important\}\n\s*<\/style>/);
  assert.equal(currentSize(html, "#s2-fv"), 204, "a second pass starts from the healed size");
  const again = planHeal(report([overflow({ rect: { width: 500 }, overflow: { right: 10 } })]), out);
  assert.equal(again.fixes[0].from, 204); assert.equal(again.fixes[0].to, Math.floor(204 * (490 / 500) * 0.95));
});

test("heal: any other error, in any stage, fails at once (nothing is guessed)", () => {
  const out = project();
  for (const r of [
    report([overflow(), overflow({ code: "text_overlap", selector: "#s2-hl" })]),
    report([overflow()], { lint: { ok: false, findings: [{ code: "missing_attr", severity: "error" }] } }),
    report([overflow()], { runtime: { ok: false, findings: [{ code: "js_error", severity: "error" }] } }),
    report([overflow()], { motion: { ok: false, findings: [{ code: "jank", severity: "error" }] } }),
    report([{ code: "clipped", severity: "error", selector: "#x", sourceFile: "compositions/s2.html" }]),
  ]) { const p = planHeal(r, out); assert.equal(p.ok, false); assert.match(p.why, /cannot be healed/); }
  // warnings do not count as errors
  assert.equal(planHeal(report([overflow(), { code: "text_overlap", severity: "warning", selector: "#a" }]), out).ok, true);
  assert.equal(planHeal(report([]), out).ok, false, "a failed check with no error finding is not healable");
  assert.equal(planHeal(null, out).ok, false);
});

test("heal: refuses what could escape or inject: path outside compositions, selector that is not a plain #id, absurd shrink", () => {
  const out = project();
  for (const bad of [overflow({ sourceFile: "../outside.html" }), overflow({ sourceFile: "index.html" }), overflow({ sourceFile: "/etc/x.html" }), overflow({ selector: "#a{}body{display:none}" }), overflow({ selector: ".cls" }), overflow({ selector: undefined })]) {
    assert.equal(planHeal(report([bad]), out).ok, false, JSON.stringify(bad.selector ?? bad.sourceFile));
  }
  assert.equal(planHeal(report([overflow({ overflow: { right: 400 } })]), out).ok, false, "would have to shrink below half");
  assert.equal(planHeal(report([overflow({ rect: {} })]), out).ok, false);
});

test("heal: font size unknown -> CSS zoom (no transform); two findings for one selector merge to the smaller", () => {
  const out = project("<template><style>\n.x{color:red}\n</style><div id=\"s2-fv\"></div></template>");
  const p = planHeal(report([overflow(), overflow({ overflow: { right: 100 } })]), out);
  assert.equal(p.ok, true); assert.equal(p.fixes.length, 1);
  assert.equal(p.fixes[0].from, null);
  assert.equal(p.fixes[0].zoom, +(((592 - 100) / 592) * 0.95).toFixed(3));
  applyHeal(p.fixes);
  assert.match(readFileSync(join(out, "compositions", "s2.html"), "utf8"), /#s2-fv\{zoom:0\.79 !important\}/);
  assert.equal(planHeal(report(), project("<template><div></div></template>")).ok, false, "no style block: nothing to put the override in");
});

test("heal: at most MAX_HEAL passes, and the failure line names the story, the text and the hint", () => {
  assert.equal(MAX_HEAL, 2);
  const line = describeFailure(report());
  assert.match(line, /^text_box_overflow in story 2 \(#s2-fv\) "₱500B": Shorten the text or reduce font-size$/);
  assert.equal(sceneLabel("compositions/s3.html"), "story 3"); assert.equal(sceneLabel("compositions/intro.html"), "intro");
  assert.match(describeFailure({ lint: { findings: [] } }), /without a readable finding/);
});

test("heal: newestReport reads the newest report written since the check started, ignores older ones", () => {
  const out = tmpDir(), dir = join(out, ".hyperframes", "artifacts", "checks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.json"), JSON.stringify({ n: "old" })); utimesSync(join(dir, "a.json"), 1000, 1000);
  assert.equal(newestReport(out, Date.now() - 5000), null, "a report from an earlier run is not this run's");
  writeFileSync(join(dir, "b.json"), JSON.stringify({ n: "new" }));
  writeFileSync(join(dir, "c.json"), "{torn");
  assert.equal(newestReport(out, Date.now() - 5000).n, "new", "a half-written report is skipped");
  assert.equal(newestReport(tmpDir(), 0), null);
});

test("heal PoC: only a sideways overflow is fixed; bottom-only, no figure, negative or absurd figures are refused (exit 3), a heal never enlarges", () => {
  const out = project();
  const refuse = (over, why) => { const p = planHeal(report([overflow({ overflow: over })]), out); assert.equal(p.ok, false, JSON.stringify(over)); assert.match(p.why, why, JSON.stringify(over)); };
  refuse({ bottom: 80 }, /does not overflow sideways/);                 // taller than its box: a smaller font is a guess
  refuse(undefined, /does not overflow sideways/);                      // no figure at all (the old code scaled by the container width)
  refuse({ right: 0 }, /does not overflow sideways/);
  refuse({ right: -50 }, /does not overflow sideways/);                 // negative: would enlarge the text
  refuse({ right: "wide" }, /does not overflow sideways/);
  refuse({ right: 9999 }, /^#s2-fv shrink ratio -|would have to shrink|not below 1/);
  // left overflow is as fixable as right overflow; the ratio never reaches 1
  const left = planHeal(report([overflow({ overflow: { left: 1 } })]), out);
  assert.equal(left.ok, true); assert.equal(left.fixes[0].to, Math.floor(241 * (591 / 592) * 0.95), "a 1 px overflow still shrinks the text (safety margin included)");
  for (const right of [1, 30, 64, 200, 290]) { const p = planHeal(report([overflow({ overflow: { right } })]), out); if (p.ok) assert.ok(p.fixes[0].to < p.fixes[0].from && p.fixes[0].to >= Math.floor(241 * 0.5), `right ${right}`); }
});
