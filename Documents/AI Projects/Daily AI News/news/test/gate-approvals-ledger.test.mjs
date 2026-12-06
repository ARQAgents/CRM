import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendApproval, verifyLog, GENESIS, sha256 } from "../src/gate/approvals.mjs";
import { readLedger, seenRows, markStory, markDate, validRow, commitEpisode, hasEpisodeRows } from "../src/ledger.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "gate-"));
const ap = { id: 777, name: "Founder" };
const ev = (p, event, n, extra = {}) => appendApproval(p, { event, now: Date.parse("2026-12-07T05:50:00+08:00") + n * 1000, approver: ap, gateVersion: "t", ...extra });

test("acc10: approver log is chained, has every required field, and any edit breaks verification", () => {
  const p = join(tmp(), "a", "2026-12-07.jsonl");
  assert.equal(verifyLog(p).ok, false);
  ev(p, "request_sent", 0, { draft_episode_sha: "d1" });
  ev(p, "approve", 1, { story_id: "6d0965afc4", text_sha256: "t1", archive_sha256: "a1", message_id: 5 });
  ev(p, "red_confirm_typed", 2, { story_id: "x", typed_text: "APPROVE RED 6d0965" });
  const last = ev(p, "cut_approved", 3, { cut_sha: "c1", draft_episode_sha: "d1" });
  const v = verifyLog(p);
  assert.deepEqual([v.ok, v.lines, v.head], [true, 4, last.head]);
  const raws = readFileSync(p, "utf8").trim().split("\n");
  const r1 = JSON.parse(raws[1]);
  assert.equal(r1.approver_telegram_id, 777); assert.equal(r1.ts_pht, "2026-12-07T05:50:01+08:00"); assert.equal(r1.ts_utc, "2026-12-06T21:50:01.000Z");
  for (const k of ["text_sha256", "archive_sha256", "story_id", "gate_version", "prev_hash", "event"]) assert.ok(k in r1, k);
  assert.equal(JSON.parse(raws[0]).prev_hash, GENESIS);
  assert.equal(JSON.parse(raws[2]).typed_text, "APPROVE RED 6d0965");
  assert.ok("draft_episode_sha" in r1 && "cut_sha" in r1); // two separate hashes

  const edit = (mut) => { const q = join(tmp(), "e.jsonl"); writeFileSync(q, mut(raws).join("\n") + "\n"); return verifyLog(q); };
  assert.deepEqual(edit((r) => r.map((l, i) => (i === 1 ? l.replace("approve", "reject") : l))), { ok: false, line: 3, reason: "prev_hash does not match the previous line" });
  assert.equal(edit((r) => r.filter((_, i) => i !== 1)).ok, false); // deleted line
  assert.equal(edit((r) => [r[1], r[0], r[2], r[3]]).ok, false); // reordered
  assert.equal(edit((r) => [...r, "{garbage"]).reason, "not valid JSON");
  assert.equal(edit((r) => r.slice(0, 3)).ok, true); // truncating the tail is invisible: why the head goes off-box
  assert.throws(() => ev(p, "bogus", 9), /unknown approval event/);
});

test("approver log: typed text is capped and survives odd characters", () => {
  const p = join(tmp(), "t.jsonl");
  ev(p, "red_confirm_typed", 0, { typed_text: `x"\n\u202e${"y".repeat(500)}` });
  assert.equal(JSON.parse(readFileSync(p, "utf8")).typed_text.length, 200);
  assert.equal(verifyLog(p).ok, true);
});

const row = (id, date, state, extra = {}) => ({ id, date, state, region: "global", title_norm: id, canonical_urls: [], entities: [], numbers: [], outlets: [], ...extra });
const write = (p, rows) => writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

test("ledger: old rows stay valid; blocked and taken_down count as seen for 30 days", () => {
  const p = join(tmp(), "ledger.jsonl");
  write(p, [row("a", "2026-12-01", "drafted"), row("b", "2026-12-01", "published"), row("c", "2026-12-01", "rejected"), row("d", "2026-12-01", "blocked"), row("e", "2026-12-01", "taken_down"), row("f", "2026-10-01", "blocked")]);
  const rows = readLedger(p);
  assert.equal(rows.length, 6);
  assert.ok(validRow(row("x", "2026-12-01", "blocked")) && validRow(row("x", "2026-12-01", "taken_down")) && !validRow(row("x", "2026-12-01", "weird")));
  assert.deepEqual(seenRows(rows, "2026-12-07").map((r) => r.id), ["a", "b", "d", "e"]); // c freed, f is >30d old
  assert.deepEqual(seenRows(rows, "2026-12-30").map((r) => r.id), ["a", "b", "d", "e"]);
  assert.deepEqual(seenRows(rows, "2027-01-05").map((r) => r.id), []);
  assert.equal(hasEpisodeRows(rows, "2026-12-01"), true);
});

test("ledger: markStory moves one row; markDate afterwards only touches what is left", () => {
  const p = join(tmp(), "ledger.jsonl");
  write(p, [row("a", "2026-12-07", "drafted"), row("b", "2026-12-07", "drafted"), row("c", "2026-12-07", "drafted"), row("z", "2026-12-06", "published")]);
  writeFileSync(p, readFileSync(p, "utf8") + "not json\n");
  assert.equal(markStory(p, "b", "blocked"), 1);
  assert.equal(markStory(p, "b", "blocked"), 0); // idempotent
  assert.equal(markStory(p, "c", "rejected"), 1);
  assert.equal(markDate(p, "2026-12-07", "published"), 1); // only "a" was still drafted
  const st = Object.fromEntries(readLedger(p).map((r) => [r.id, r.state]));
  assert.deepEqual(st, { a: "published", b: "blocked", c: "rejected", z: "published" });
  assert.equal(markStory(p, "a", "taken_down"), 1);
  assert.equal(markStory(p, "a", "rejected"), 0); // taken_down is final
  assert.equal(markStory(p, "z", "taken_down"), 1);
  assert.ok(readFileSync(p, "utf8").includes("not json")); // corrupt lines are carried over
  assert.throws(() => markStory(p, "a", "drafted"), /state must be/);
  commitEpisode(p, "2026-12-07", [row("n", "2026-12-07", "drafted")], { force: true });
  assert.equal(readLedger(p).find((r) => r.id === "b").state, "blocked"); // a forced re-run never frees a blocked story
});
