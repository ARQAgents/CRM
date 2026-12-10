// QA (queenie) extra checks for the Phase 2 gate. Each test encodes the spec/architecture expectation; a failing test is a bug.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { dayPath } from "../src/gate/state.mjs";

const states = (w) => Object.fromEntries(w.ledger().map((r) => [r.id, r.state]));
const dayFile = (w) => dayPath(w.root, w.cfg.channel, D);
const draftFile = (w, name) => join(w.outRoot, D, name);

async function until(w, hhmm) {
  const end = at(hhmm);
  while (w.clock.now < end) { const g = w.make(); await g.tick(); w.clock.now += 30e3; }
}

// Drive a normal day to SCHEDULED: 3 approved, 1 rejected, cut confirmed, render ok.
async function driveToScheduled(w) {
  await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05");
  await w.tapCut(w.make(), "ca"); await tickAt(w, "05:06");
  w.finishRender(0); await tickAt(w, "05:20");
  assert.equal(w.day().phase, "SCHEDULED");
}

// QA-A: approval binds to story_sha (headline/script/why/figure) only. episode.meta.json is read at cut time but never
// hashed against what the cards showed, so a change after the cards go out passes silently.
test("QA-A: episode.meta.json changed after cards were sent (private name flipped on) must invalidate the draft, not build a cut", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    const meta = JSON.parse(readFileSync(draftFile(w, "episode.meta.json"), "utf8"));
    meta.stories[0].named = [{ name: "Juan Dela Cruz", kind: "person", public: false }];
    writeFileSync(draftFile(w, "episode.meta.json"), JSON.stringify(meta, null, 2));
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r");
    await tickAt(w, "05:05");
    assert.notEqual(w.day().phase, "CUT_PROPOSED", "a cut was built from a meta file the approver never saw");
  } finally { await w.close(); }
});

test("QA-A2: sources/<id>.json (archive) changed after cards were sent must invalidate the draft", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    const id0 = w.day().stories[0].id;
    writeFileSync(join(w.outRoot, D, "sources", `${id0}.json`), JSON.stringify({ id: id0, sha256: "f".repeat(64) }));
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r");
    await tickAt(w, "05:05");
    assert.notEqual(w.day().phase, "CUT_PROPOSED", "archive changed on disk since the card was sent; approval should not stand");
  } finally { await w.close(); }
});

// QA-B: /takedown on a SCHEDULED day sets TAKEN_DOWN (terminal) but never cancels the poster's scheduled post.
test("QA-B: /takedown on a SCHEDULED day must cancel the scheduled poster post", async () => {
  const w = await world();
  try {
    await driveToScheduled(w);
    assert.equal(w.fp.posts.length, 1);
    await w.text(w.make(), `/takedown ${D} complaint`);
    assert.equal(w.day().phase, "TAKEN_DOWN");
    assert.ok(w.fp.posts.every((p) => p.status !== "scheduled"), `scheduled post still on the poster after takedown: ${JSON.stringify(w.fp.posts.map((p) => [p.id, p.status]))}`);
  } finally { await w.close(); }
});

// QA-C: /retry at 07:29 schedules the new post 2 minutes out (07:31), after the 07:30 hard stop.
test("QA-C: /retry near the end of the retry window must not schedule a post past it", async () => {
  const w = await world();
  try {
    await driveToScheduled(w);
    w.fp.posts[0].status = "failed";
    await tickAt(w, "07:00:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED");
    w.clock.set("12:59:00"); // the retry window is 6 h from the original post time (07:00)
    await w.text(w.make(), "/retry");
    const rw = w.day().publish.retry_when;
    assert.ok(rw == null || rw <= at("13:00:00"), `retry scheduled for ${rw && new Date(rw).toISOString()} (after the hard stop)`);
  } finally { await w.close(); }
});

// QA-D: spec "poster failure -> alert at 07:02". pollPost swallows poster errors until the 07:30 hard stop.
test("QA-D: poster unreachable after the scheduled post time alerts within 2 minutes", async () => {
  const w = await world();
  try {
    await driveToScheduled(w);
    const before = w.sent().length;
    w.fp.down = true;
    await tickAt(w, "07:02");
    assert.ok(w.sent().length > before, "no Telegram alert for a poster outage at 07:02");
  } finally { await w.close(); }
});

// QA-E: takedown with no gate state derives story ids from the day state only; the ledger is not blocked.
test("QA-E: /takedown with no gate state still marks the day's stories taken_down in the ledger", async () => {
  const w = await world();
  try {
    await driveToScheduled(w);
    rmSync(dayFile(w)); rmSync(`${dayFile(w)}.bak`, { force: true });
    assert.equal(w.day(), null);
    await w.text(w.make(), `/takedown ${D} complaint`);
    const st = states(w);
    assert.ok(w.draft.allIds.some((id) => st[id] === "taken_down"), `no ledger row taken_down: ${JSON.stringify(st)}`);
  } finally { await w.close(); }
});

// QA-F: bin/gate.mjs default --root. Raw source must not contain an unescaped D:\Server inside a JS string.
test("QA-F: bin/gate.mjs default --root is a correctly escaped Windows path", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "bin", "gate.mjs"), "utf8");
  const BS = String.fromCharCode(92);
  assert.ok(!src.includes(`default: "D:${BS}Server`), "default root is an unescaped JS string: backslash-S becomes S, backslash-n becomes a newline");
});
