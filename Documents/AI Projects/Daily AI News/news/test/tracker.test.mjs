import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, csv } from "../bin/tracker.mjs";

test("tracker: one row per story with decision, cut and posted flags; draft missing is tolerated", () => {
  const root = mkdtempSync(join(tmpdir(), "trk-"));
  mkdirSync(join(root, "gate", "arq-en"), { recursive: true });
  const day = { date: "2026-12-01", phase: "PUBLISHED", cut: { approved_ids: ["a"] }, publish: { post_id: "p1" }, stories: [
    { id: "a", sid6: "aaaaaa", status: "APPROVED", decided_at: Date.UTC(2026, 11, 1, 0, 0) },
    { id: "b", sid6: "bbbbbb", status: "REJECTED", is_red: true },
    { id: "c", sid6: "cccccc", status: "REJECTED_TIMEOUT" }] };
  writeFileSync(join(root, "gate", "arq-en", "2026-12-01.json"), JSON.stringify(day));
  writeFileSync(join(root, "gate", ".lock"), "123"); // the daemon lock file sits next to the channel folders
  const { stories, days } = collect(root);
  assert.deepEqual(stories.map((s) => [s.sid6, s.decision, s.in_cut, s.posted, s.red]), [["aaaaaa", "approved", "yes", "yes", ""], ["bbbbbb", "rejected", "", "", "yes"], ["cccccc", "timed out", "", "", ""]]);
  assert.equal(stories[0].decided_pht, "2026-12-01 08:00");
  assert.deepEqual([days[0].approved, days[0].rejected, days[0].timed_out, days[0].posted, days[0].post_id], [1, 1, 1, "yes", "p1"]);
});

test("tracker csv: Excel BOM, quotes commas/quotes/newlines", () => {
  const out = csv(["a", "b"], [{ a: 'x, "y"', b: "line\nbreak" }]);
  assert.ok(out.startsWith("﻿a,b\r\n"));
  assert.ok(out.includes('"x, ""y""","line\nbreak"'));
});

test("tracker: Facebook link from the publish result; a manual post (data/manual-posts.json) counts as posted", () => {
  const root = mkdtempSync(join(tmpdir(), "trk-"));
  mkdirSync(join(root, "gate", "arq-en"), { recursive: true }); mkdirSync(join(root, "data"));
  const st = [{ id: "a", sid6: "aaaaaa", status: "APPROVED" }];
  writeFileSync(join(root, "gate", "arq-en", "2026-12-08.json"), JSON.stringify({ date: "2026-12-08", phase: "RENDER_FAILED", cut: { approved_ids: ["a"] }, stories: st }));
  writeFileSync(join(root, "gate", "arq-en", "2026-12-10.json"), JSON.stringify({ date: "2026-12-10", phase: "PUBLISHED", cut: { approved_ids: ["a"] }, publish: { post_id: "p", result: { facebook: { ok: true, id: "222" } } }, stories: st }));
  writeFileSync(join(root, "data", "manual-posts.json"), "﻿" + JSON.stringify({ "2026-12-08": { facebook_id: "111" } })); // with a BOM, as PowerShell writes it
  const { stories, days } = collect(root);
  assert.deepEqual(days.map((d) => [d.date, d.posted, d.facebook_url]), [["2026-12-08", "yes (manual)", "https://www.facebook.com/watch/?v=111"], ["2026-12-10", "yes", "https://www.facebook.com/watch/?v=222"]]);
  assert.deepEqual(stories.map((s) => s.posted), ["yes", "yes"]);
});
