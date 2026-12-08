// No approval cutoff, no fixed publish slot: render starts at the approval, the post goes out publish.lead_min after the upload, the only expiry is 23:59:59.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { approvalsPath } from "../src/gate/approvals.mjs";
import { saveDay, newDay, dayPath } from "../src/gate/state.mjs";
import { isoManila } from "../src/gate/time.mjs";

const D2 = "2026-12-08";
const reminders = (w) => w.sent().filter((t) => t.startsWith("Reminder"));
const renders = (w) => w.runner.started.filter((s) => s.kind === "render");
async function toAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); assert.equal(w.day().phase, "AWAITING_APPROVAL"); }
// founder approves 3, rejects 1 at `hhmm`: no cut tap any more, the gate cuts and renders by itself at the last decision
async function approve(w, hhmm) {
  w.clock.set(hhmm);
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r");
  await w.make().tick();
  assert.equal(w.day().phase, "RENDERING");
}

test("approve at 05:10 -> render starts at once -> post is scheduled render-done + lead (05:52), not held to a fixed slot", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await approve(w, "05:10");
    await tickAt(w, "05:10:30");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, 2, "the preview of the full draft (killed: a story was rejected) and the cut");
    assert.equal(w.day().render.started_at, at("05:10"));
    w.finishRender(0); await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(w.fp.posts[0].when, isoManila(at("05:52"))); assert.equal(w.day().publish.when_ms, at("05:52"));
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { id: "1_2" } };
    await tickAt(w, "05:52:30");
    assert.equal(w.day().phase, "PUBLISHED");
  } finally { await w.close(); }
});

test("approve at 09:30 -> reminders only while pending -> render at once -> post at upload done + lead; summary right at the published state", async () => {
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    await toAwaiting(w);
    await tickAt(w, "06:30"); assert.equal(reminders(w).length, 1);
    await tickAt(w, "06:31"); assert.equal(reminders(w).length, 1, "once");
    await tickAt(w, "09:00"); assert.equal(reminders(w).length, 2);
    await approve(w, "09:30");
    await tickAt(w, "09:30:30"); assert.equal(w.day().phase, "RENDERING");
    assert.equal(w.day().render.started_at, at("09:30"), "no wait for any clock time");
    w.finishRender(0); await tickAt(w, "10:10");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.posts[0].when, isoManila(at("10:22")));
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 0, "no summary before the day is over");
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { id: "1_2" } };
    await tickAt(w, "10:23");
    assert.equal(w.day().phase, "PUBLISHED"); assert.equal(w.day().finalized, true);
    assert.deepEqual(w.sent().filter((t) => t.startsWith("SUMMARY")).map((t) => t.split(" Approver log:")[0]), [`SUMMARY ${D}: PUBLISHED`]); // not at a fixed 07:30
    for (const t of ["12:00", "17:00", "21:00", "23:00", "23:59:58"]) await tickAt(w, t);
    assert.equal(reminders(w).length, 2, "no reminder once everything is decided");
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 1, "once");
  } finally { await w.close(); }
});

test("approve at 23:58 -> render and publish run past midnight; the next day's run neither collides nor corrupts it", async () => {
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    await toAwaiting(w);
    await approve(w, "23:58");
    await tickAt(w, "23:58:30"); assert.equal(w.day().phase, "RENDERING");
    await tickAt(w, "23:59:59"); assert.equal(w.day().phase, "RENDERING", "expiry is about approval only: a render in progress is not touched");
    w.finishRender(0); await tickAt(w, "00:30", D2);
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(w.fp.posts[0].when, "2026-12-08T00:42:00+08:00"); // after midnight, no slot, no cutoff
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { id: "9_9" } };
    await tickAt(w, "00:43", D2);
    assert.equal(w.day().phase, "PUBLISHED"); assert.equal(w.day().finalized, true);
    assert.deepEqual(w.sent().filter((t) => t.startsWith("SUMMARY")).map((t) => t.split(" Approver log:")[0]), [`SUMMARY ${D}: PUBLISHED`]);
    const snap = JSON.stringify(w.day()), logD = readFileSync(approvalsPath(w.root, w.cfg.channel, D), "utf8");

    // the next gate day runs on its own state, out dir, run records and approver log
    await tickAt(w, "04:55", D2); await tickAt(w, "05:00", D2);
    assert.equal(w.day(D2).phase, "GATHERING");
    w.finishPipeline(0, D2); await tickAt(w, "05:03", D2);
    assert.equal(w.day(D2).phase, "AWAITING_APPROVAL");
    assert.equal(JSON.stringify(w.day()), snap, "the previous day's state is untouched");
    assert.equal(readFileSync(approvalsPath(w.root, w.cfg.channel, D), "utf8"), logD);
    assert.ok(existsSync(approvalsPath(w.root, w.cfg.channel, D2)));
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 1);
    // yesterday's finished day does not capture today's founder taps
    const s0 = w.day(D2).stories[0];
    await w.tap(w.make(), `v1:a:${s0.sid6}:${s0.story_sha.slice(0, 6)}:${s0.nonce}`, s0.card_msg_ids.b);
    assert.equal(w.day(D2).stories[0].status, "APPROVED");
  } finally { await w.close(); }
});

test("the next day's render waits while the previous day is still rendering (one render at a time on the machine)", async () => {
  const w = await world({ leadMin: 12 });
  try {
    const cfg = w.cfg;
    const { pid } = w.runner.start("render", { date: D }); // a render child from before midnight, still alive
    saveDay(dayPath(w.root, cfg.channel, D), { ...newDay({ date: D, channel: cfg.channel, lang: "en" }), phase: "RENDERING", render: { pid, started_at: at("23:58:30"), exit: null, restarts: 0, mp4_sha: null } });
    saveDay(dayPath(w.root, cfg.channel, D2), { ...newDay({ date: D2, channel: cfg.channel, lang: "en" }), phase: "CUT_APPROVED" });
    await tickAt(w, "00:20", D2);
    assert.equal(w.day(D).phase, "RENDERING"); assert.equal(w.day(D2).phase, "CUT_APPROVED");
    assert.equal(renders(w).length, 1, "no second render while one is running");
  } finally { await w.close(); }
});

test("a post made before a crash is adopted when the saved post time has already passed (no duplicate post)", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await approve(w, "05:10"); await tickAt(w, "05:10:30");
    w.finishRender(0); w.failPoster = "after_create";
    await tickAt(w, "05:40"); // POST succeeded, the response was lost
    assert.equal(w.fp.postCount, 1); assert.equal(w.day().phase, "RENDERED");
    await tickAt(w, "05:53"); // the saved 05:52 has passed
    assert.equal(w.fp.postCount, 1, "adopted, not duplicated");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.when_ms, at("05:52")); assert.equal(w.day().publish.adopted, true);
  } finally { await w.close(); }
});

test("unconfirmed post: PUBLISH_UNKNOWN only publish_grace_min after its own scheduled time", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await approve(w, "09:30"); await tickAt(w, "09:30:30");
    w.finishRender(0); await tickAt(w, "10:10"); // scheduled 10:22
    await tickAt(w, "10:51"); assert.equal(w.day().phase, "SCHEDULED");
    await tickAt(w, "10:53"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); assert.match(w.day().reason, /grace period/);
  } finally { await w.close(); }
});
