// QA / red-team follow-ups on the no-cutoff gate: day routing across midnight, post lead time, /skip safety, stale approvals, UPDATE label.
import test from "node:test";
import assert from "node:assert/strict";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { saveDay, newDay, dayPath } from "../src/gate/state.mjs";
import { decide } from "../src/gate/decide.mjs";
import { assertSchedule, isoManila } from "../src/gate/time.mjs";
import { pingsFor } from "../src/gate/hc.mjs";
import { loadGateCfg } from "./helpers/gate-cfg.mjs";

const D2 = "2026-12-08";
const plant = (w, date, phase, extra = {}) => saveDay(dayPath(w.root, w.cfg.channel, date), { ...newDay({ date, channel: w.cfg.channel, lang: w.cfg.lang }), phase, finalized: true, ...extra });
const unknown = (when = `${D}T23:45:00+08:00`) => ({ publish: { when_ms: Date.parse(when), post_id: "p1" }, render: { mp4_sha: "x" } });
const renders = (w) => w.runner.started.filter((s) => s.kind === "render");
async function toAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); }
async function approve(w, hhmm) {
  w.clock.set(hhmm);
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r");
  await w.make().tick();
  assert.equal(w.day().phase, "RENDERING"); // no cut tap any more: the last decision cuts and renders
}

test("1. /confirm-published and /retry reach yesterday after midnight and after 04:55", async () => {
  let w = await world();
  try { // /confirm-published at 00:20 D+1 (today's day does not exist yet)
    plant(w, D, "PUBLISH_UNKNOWN", unknown());
    w.clock.set("00:20", D2); await w.text(w.make(), "/confirm-published");
    assert.equal(w.day(D).phase, "PUBLISHED");
  } finally { await w.close(); }
  w = await world();
  try { // ... and at 05:30 D+1, with today's day already running
    plant(w, D, "PUBLISH_UNKNOWN", unknown());
    plant(w, D2, "AWAITING_APPROVAL", { finalized: false });
    w.clock.set("05:30", D2); await w.text(w.make(), "/confirm-not-published");
    assert.equal(w.day(D).phase, "PUBLISH_FAILED"); assert.equal(w.day(D2).phase, "AWAITING_APPROVAL");
  } finally { await w.close(); }
  w = await world();
  try { // /retry at 00:05 D+1, inside the retry window of a 23:50 post time
    plant(w, D, "PUBLISH_FAILED", { publish: { when_ms: Date.parse(`${D}T23:50:00+08:00`), post_id: null }, render: { mp4_sha: "x" } });
    w.clock.set("00:05", D2); await w.text(w.make(), "/retry");
    assert.equal(w.day(D).phase, "RENDERED"); assert.equal(w.day(D).publish.retry_when, at("00:10", D2));
  } finally { await w.close(); }
  w = await world();
  try { // outside the retry window it is not routed to yesterday (and says so)
    plant(w, D, "PUBLISH_FAILED", { publish: { when_ms: Date.parse(`${D}T23:50:00+08:00`), post_id: null }, render: { mp4_sha: "x" } });
    w.clock.set("00:25", D2); await w.text(w.make(), "/retry");
    assert.equal(w.day(D).phase, "PUBLISH_FAILED"); assert.match(w.sent().at(-1), /No failed publish|Retry window/);
  } finally { await w.close(); }
});

test("1. both days qualify: the founder must name the date; with the date only that day moves", async () => {
  const w = await world();
  try {
    plant(w, D, "PUBLISH_UNKNOWN", unknown());
    plant(w, D2, "PUBLISH_UNKNOWN", unknown(`${D2}T05:50:00+08:00`));
    w.clock.set("06:00", D2); await w.text(w.make(), "/confirm-published");
    assert.equal(w.day(D).phase, "PUBLISH_UNKNOWN"); assert.equal(w.day(D2).phase, "PUBLISH_UNKNOWN");
    assert.match(w.sent().at(-1), new RegExp(`Both ${D} and ${D2}.*/confirm-published YYYY-MM-DD`));
    await w.text(w.make(), `/confirm-published ${D}`);
    assert.equal(w.day(D).phase, "PUBLISHED"); assert.equal(w.day(D2).phase, "PUBLISH_UNKNOWN");
  } finally { await w.close(); }
});

test("2. the post time is set AFTER the upload with the real lead (12 min), whatever the upload took; /hold has that lead", async () => {
  for (const uploadMin of [0.2, 4, 9]) {
    const w = await world({ leadMin: 12 });
    try {
      await toAwaiting(w); await approve(w, "05:10"); await tickAt(w, "05:10:30");
      w.fp.onUpload = () => { w.clock.now += uploadMin * 60e3; }; // a slow upload moves the clock
      w.finishRender(0); await tickAt(w, "05:40");
      assert.equal(w.day().phase, "SCHEDULED");
      const doneAt = at("05:40") + uploadMin * 60e3;
      assert.equal(w.day().publish.when_ms, doneAt + 12 * 60e3);
      assert.equal(w.fp.posts[0].when, isoManila(doneAt + 12 * 60e3));
      assert.ok(w.day().publish.when_ms - w.clock.now >= 10 * 60e3, "at least 10 minutes between scheduling and the post");
      const msgs = w.sent(); // a cut that is not the delivered video: the notice, and its own video (sent in the background)
      assert.ok(msgs.some((t) => t === "Render done. Uploading; it will post at about 05:57. /hold to stop."), msgs.join("|"));
      assert.ok(w.fk.videos.some((v) => v.caption === "The video that will post."), w.fk.videos.map((v) => v.caption).join("|"));
      const sch = msgs.find((t) => t.startsWith("Scheduled for ")); assert.ok(sch.includes(". /hold until "), sch);
      await w.text(w.make(), "/hold"); // the founder still has time
      assert.equal(w.day().phase, "HELD"); assert.equal(w.fp.posts.length, 0);
    } finally { await w.close(); }
  }
});

test("2. config: lead under 10 minutes is refused at startup", () => {
  const cfg = loadGateCfg();
  assert.doesNotThrow(() => assertSchedule(cfg));
  assert.throws(() => assertSchedule({ ...cfg, publish: { lead_min: 9 } }), /lead_min must be at least 10/);
});

test("2. /hold while the video is rendered but no post exists yet stops the day; once the create call was reached it asks to check the Page", async () => {
  const w = await world({ leadMin: 12 });
  try {
    plant(w, D, "RENDERED", { finalized: false, render: { mp4_sha: "x" }, publish: { upload_file: "f.mp4", notified_at: 1 } });
    w.clock.set("05:41"); await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER");
    plant(w, D, "RENDERED", { finalized: false, render: { mp4_sha: "x" }, publish: { upload_file: "f.mp4", intent_at: 1 } });
    await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "RENDERED"); assert.match(w.sent().at(-1), /may already exist/);
  } finally { await w.close(); }
});

test("3. /skip while RENDERING kills the render child; the next day's render waits only for a render that is really alive", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await approve(w, "05:10"); await tickAt(w, "05:10:30");
    assert.equal(w.day().phase, "RENDERING");
    const pid = w.day().render.pid;
    assert.equal(w.runner.status(pid).alive, true);
    await w.text(w.make(), "/skip");
    assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER"); assert.equal(w.runner.status(pid).alive, false, "child killed");
  } finally { await w.close(); }
  const w2 = await world();
  try {
    const attempts = () => w2.logs.filter((e) => e.evt === "action_failed" && e.action === "start_render" && e.date === D2).length;
    const { pid } = w2.runner.start("render", { date: D });
    plant(w2, D, "RENDERING", { finalized: false, render: { pid, started_at: at("23:58:30"), exit: null, restarts: 0, mp4_sha: null } });
    plant(w2, D2, "CUT_APPROVED", { finalized: false, cut: { approved_at: at("00:10", D2) } });
    await tickAt(w2, "00:20", D2);
    assert.equal(attempts(), 0, "a live render holds the next one back");
    w2.runner.kill(pid); // the child is gone but the day still says RENDERING
    await tickAt(w2, "00:21", D2);
    assert.ok(attempts() > 0, "a dead render does not block the next day");
  } finally { await w2.close(); }
});

test("4. /skip is refused in RENDERED once the create call was reached; a late RENDERED with that intent is PUBLISH_UNKNOWN, not FAILED", async () => {
  const w = await world();
  try {
    plant(w, D, "RENDERED", { finalized: false, render: { mp4_sha: "x" }, publish: { intent_at: at("05:40"), when_ms: at("05:52"), post_id: null } });
    w.clock.set("05:45"); await w.text(w.make(), "/skip");
    assert.equal(w.day().phase, "RENDERED"); assert.match(w.sent().at(-1), /may already exist.*\/takedown/);
    plant(w, D, "RENDERED", { finalized: false, render: { mp4_sha: "x" }, publish: { upload_file: "f.mp4" } });
    await w.text(w.make(), "/skip"); assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER");
  } finally { await w.close(); }
  const cfg = loadGateCfg();
  const R = (publish, extra = {}) => ({ ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "RENDERED", phase_started_at: at("05:40"), render: { mp4_sha: "x" }, publish, ...extra });
  assert.equal(decide(R({ intent_at: 1, when_ms: at("05:52"), post_id: null }), at("06:30"), cfg).to, "PUBLISH_UNKNOWN");
  assert.equal(decide(R({ when_ms: at("05:52"), post_id: null }), at("06:30"), cfg).to, "PUBLISH_FAILED"); // never reached the create call
  assert.equal(decide(R({ upload_file: "f" }), at("06:30"), cfg).to, "PUBLISH_FAILED"); // upload never finished: bounded from the render
  assert.equal(decide(R({ upload_file: "f" }), at("05:50"), cfg).do, "schedule_publish");
});

test("5. an approval older than render.max_age_h is asked for again, never rendered or posted by itself", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await approve(w, "05:10"); // the gate then goes down and its render child dies without an exit record
    const before = renders(w).length, d0 = w.day();
    saveDay(dayPath(w.root, w.cfg.channel, D), { ...d0, render: { ...d0.render, pid: 99999 } });
    await tickAt(w, "12:00");
    assert.equal(w.day().phase, "CUT_PROPOSED"); assert.equal(renders(w).length, before);
    const msg = w.fk.sent.find((m) => m.text.startsWith("Approved at")).text;
    assert.ok(msg.startsWith("Approved at 05:10, now 12:00: still post?"), msg.slice(0, 80));
    await tickAt(w, "12:30"); assert.equal(renders(w).length, before, "nothing without the new tap");
    await w.tapCut(w.make(), "ca"); await tickAt(w, "12:31");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, before + 1);
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 });
  try { // unanswered: the normal 23:59:59 expiry still closes the day
    await toAwaiting(w2); await approve(w2, "05:10"); const e0 = w2.day(); saveDay(dayPath(w2.root, w2.cfg.channel, D), { ...e0, render: { ...e0.render, pid: 99999 } }); const before2 = renders(w2).length; await tickAt(w2, "12:00");
    await tickAt(w2, "23:59:58"); assert.equal(w2.day().phase, "CUT_PROPOSED");
    await tickAt(w2, "23:59:59"); assert.equal(w2.day().phase, "EXPIRED"); assert.equal(renders(w2).length, before2);
  } finally { await w2.close(); }
  const w3 = await world({ leadMin: 12 });
  try { // 5 h 50 min is still fresh
    await toAwaiting(w3); await approve(w3, "05:10"); const f0 = w3.day(); saveDay(dayPath(w3.root, w3.cfg.channel, D), { ...f0, phase: "CUT_APPROVED", render: null }); // a gate that was down since the approval
    await tickAt(w3, "11:00");
    assert.equal(w3.day().phase, "RENDERING");
  } finally { await w3.close(); }
});

test("6. a reopened day reports its final outcome as an UPDATE after the one SUMMARY", async () => {
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    await toAwaiting(w); await approve(w, "05:10"); await tickAt(w, "05:10:30");
    w.finishRender(0); await tickAt(w, "05:40"); // scheduled 05:52
    w.fp.posts[0].status = "failed"; await tickAt(w, "05:53");
    assert.equal(w.day().phase, "PUBLISH_FAILED");
    await w.text(w.make(), "/hold"); assert.equal(w.day().auto_retry.stopped, "the founder sent /hold"); // the founder stops the automatic retry: the day closes as NOT POSTED, one SUMMARY
    await tickAt(w, "05:53:10");
    await w.text(w.make(), "/retry"); assert.equal(w.day().phase, "RENDERED");
    await tickAt(w, "05:53:30"); assert.equal(w.day().phase, "SCHEDULED");
    w.fp.posts.at(-1).status = "done"; w.fp.posts.at(-1).results = { facebook: { id: "1_2" } };
    await tickAt(w, "05:59"); assert.equal(w.day().phase, "PUBLISHED");
    await tickAt(w, "06:00");
    assert.deepEqual(w.sent().filter((t) => t.startsWith("SUMMARY") || t.startsWith("UPDATE")).map((t) => t.split(" Approver log:")[0]), [`SUMMARY ${D}: PUBLISH_FAILED`, `UPDATE ${D}: PUBLISHED`]);
  } finally { await w.close(); }
});

test("7. the dry-run PUBLISH healthcheck still pings, and says nothing was posted", () => {
  const day = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "HELD", reason: "dry-run-day: nothing was posted", preflight: { ok: true }, draft: {}, tg: { request_sent_at: 1 } };
  const p = pingsFor(day, { dryRun: true });
  assert.deepEqual(p.map((x) => [x.name, x.ok]), [["PUBLISH", true]]);
  assert.match(p[0].msg, /dry-run: nothing posted/);
});
