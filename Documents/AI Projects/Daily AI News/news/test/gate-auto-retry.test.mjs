// A failed publish closes its own loop (incident 2026-12-10): automatic retries, loud escalation, the watchdog, POSTED / NOT POSTED.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { readApprovals, approvalsPath } from "../src/gate/approvals.mjs";
import { saveDay, dayPath } from "../src/gate/state.mjs";
import { buildSummary } from "../src/gate/summary.mjs";
import { pingsFor } from "../src/gate/hc.mjs";
import { newDay } from "../src/gate/state.mjs";

const D2 = "2026-12-08";
const events = (w, d = D) => readApprovals(approvalsPath(w.root, w.cfg.channel, d));
const alerts = (w) => w.sent().filter((t) => t.startsWith("ALERT"));
const dayFile = (w, d = D) => dayPath(w.root, w.cfg.channel, d);
async function until(w, hhmm, d = D) { const end = at(hhmm, d); while (w.clock.now < end) { await w.make().tick(); w.clock.now += 30e3; } }
async function toScheduled(w) { // 3 approved, 1 rejected; the render ends 05:20, the post is at 07:00:01 (leadMin 100)
  await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05");
  await w.tapCut(w.make(), "ca"); await tickAt(w, "05:06"); w.finishRender(0); await tickAt(w, "05:20");
  assert.equal(w.day().phase, "SCHEDULED");
}
async function lateScheduled(w) { // approved at 22:50, rendered at 22:58, uploaded at 23:00, the post at 23:12
  await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
  w.clock.set("22:50");
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r"); await tickAt(w, "22:51"); await tickAt(w, "22:52");
  w.finishRender(0); await tickAt(w, "23:00");
}
const jittered = async (over) => { const w = await world(over); w.clock.jitter = 437; w.clock.set("04:50"); return w; };

test("re-check mismatch -> the gate retries by itself at +2 min, posts once more, and the day ends PUBLISHED (clock jitter 437 ms)", async () => {
  const w = await jittered(); w.withSummary = true;
  try {
    await toScheduled(w);
    assert.equal(w.day().auto_retry, undefined);
    w.fp.posts[0].caption = "somebody edited this in the poster dashboard"; // the 2026-12-10 shape: the re-check deletes its own post
    await tickAt(w, "06:55:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.day().reason, /re-check mismatch \(caption\)/);
    assert.equal(w.fp.posts.length, 0); assert.equal(w.fp.postCount, 1);
    const failMsg = w.sent().at(-1);
    assert.match(failMsg, /^PUBLISH FAILED 2026-12-07: .*caption.*Automatic retry 1 of 3 at 06:57\. \/hold stops it\./);
    assert.equal(w.day().auto_retry.attempts, 0);
    await tickAt(w, "06:56"); assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.fp.postCount, 1, "not before +2 min");
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 0, "no summary while a retry is pending");
    assert.deepEqual(w.hc, [], "no healthchecks /fail while a retry may still post the day");
    await tickAt(w, "06:57:31");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 2); assert.equal(w.day().auto_retry.attempts, 1);
    assert.equal(w.fp.posts[0].when, "2026-12-07T06:59:32+08:00"); // whole seconds, 2 min after the attempt
    assert.ok(w.sent().some((t) => /^Automatic retry 1 of 3 now/.test(t)));
    const ar = events(w).filter((e) => e.event === "auto_retry");
    assert.equal(ar.length, 1); assert.match(ar[0].reason, /^attempt 1 of 3, answering: pre-publish re-check mismatch \(caption\)/);
    assert.equal(ar[0].cut_sha, w.day().cut.cut_sha); assert.equal(ar[0].approver_telegram_id, null);
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { ok: true, id: "1_2" } };
    await tickAt(w, "07:00"); assert.equal(w.day().phase, "PUBLISHED");
    await tickAt(w, "07:01");
    assert.ok(w.sent().some((t) => t.startsWith("PUBLISHED 2026-12-07")));
    assert.equal(w.fp.postCount, 2, "exactly one retry, no duplicate");
  } finally { await w.close(); }
});

test("three failed attempts -> ALERT every 60 min (restart before every tick keeps the count and the schedule) -> NOT POSTED at the end of the 6 h window, hc /fail once", async () => {
  const w = await jittered(); w.withSummary = true;
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); // poster: missed
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.sent().at(-1), /poster reports failed.*Automatic retry 1 of 3 at 07:02/);
    w.fp.createStatus = 400; // every retry is refused by the poster
    await tickAt(w, "07:02:31"); assert.equal(w.day().phase, "PUBLISH_FAILED", "attempt 1 failed");
    assert.equal(w.day().auto_retry.attempts, 1); assert.match(w.sent().at(-1), /refused.*Automatic retry 2 of 3 at 07:12\. \/hold stops it/);
    await tickAt(w, "07:12:30"); assert.equal(w.day().auto_retry.attempts, 1, "attempt 2 is not early");
    await tickAt(w, "07:12:32"); assert.equal(w.day().auto_retry.attempts, 2); assert.match(w.sent().at(-1), /Automatic retry 3 of 3 at 07:42/);
    await tickAt(w, "07:42:33"); assert.equal(w.day().auto_retry.attempts, 3);
    assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 3);
    assert.match(alerts(w).at(-1), /NOT POSTED 2026-12-07: .*All 3 automatic retries failed\. Send \/retry to post it now, or \/hold to stop/);
    assert.equal(w.hc.length, 1); assert.deepEqual([w.hc[0].name, w.hc[0].ok], ["PUBLISH", false]);
    assert.equal(w.fp.postCount, 1, "nothing was posted by the refused attempts");
    const n0 = alerts(w).length;
    await tickAt(w, "08:30"); await tickAt(w, "08:42:30"); assert.equal(alerts(w).length, n0, "not again before 60 min");
    await tickAt(w, "08:43"); assert.equal(alerts(w).length, n0 + 1); assert.match(alerts(w).at(-1), /NOT POSTED 2026-12-07/);
    await tickAt(w, "09:44"); await tickAt(w, "10:45"); await tickAt(w, "11:46"); await tickAt(w, "12:47");
    assert.equal(alerts(w).length, n0 + 5, "one reminder per hour");
    assert.equal(w.day().finalized, false); assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 0);
    await tickAt(w, "13:00:30"); await tickAt(w, "13:01");
    assert.equal(w.day().auto_retry.stopped, "the 6 h window after the scheduled time is over");
    assert.match(w.sent().find((t) => t.startsWith("NOT POSTED 2026-12-07")), /Automatic retry stopped: the 6 h window/);
    assert.equal(w.day().finalized, true); assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 1);
    assert.equal(w.hc.length, 1, "/fail is sent once");
    await tickAt(w, "14:00"); assert.equal(alerts(w).length, n0 + 5, "silence after the final message");
  } finally { await w.close(); }
});

test("a live post for this cut found before the retry is adopted, never duplicated (scheduled and done)", async () => {
  for (const status of ["scheduled", "done"]) {
    const w = await jittered();
    try {
      await toScheduled(w);
      w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); assert.equal(w.day().phase, "PUBLISH_FAILED");
      Object.assign(w.fp.posts[0], { status, when: "2026-12-07T07:10:00+08:00" }); // it turns out the post is alive
      await tickAt(w, "07:02:31");
      assert.equal(w.fp.postCount, 1, "no new POST"); assert.equal(w.fp.calls.filter((c) => c === "POST /api/post").length, 1);
      if (status === "scheduled") {
        assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.post_id, w.fp.posts[0].id); assert.equal(w.day().publish.when_ms, at("07:10"));
        w.fp.posts[0].status = "done"; await tickAt(w, "07:11"); assert.equal(w.day().phase, "PUBLISHED");
      } else assert.equal(w.day().phase, "PUBLISHED");
      assert.equal(w.fp.postCount, 1);
      assert.ok(events(w).some((e) => e.event === "auto_retry" && /already exists on the poster; adopted, nothing posted again/.test(e.reason)));
    } finally { await w.close(); }
  }
});

test("/hold stops the automatic retry: nothing is posted, the day closes as NOT POSTED, healthchecks hear /fail, /retry still works", async () => {
  const w = await jittered(); w.withSummary = true;
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30");
    await w.text(w.make(), "/hold");
    assert.match(w.sent().at(-1), /Automatic retry stopped/); assert.equal(w.day().auto_retry.stopped, "the founder sent /hold");
    assert.ok(events(w).some((e) => e.event === "hold" && /stopped the automatic retry/.test(e.reason)));
    for (const t of ["07:02:31", "07:12", "07:45", "09:00"]) await tickAt(w, t);
    assert.equal(w.fp.postCount, 1); assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 0);
    assert.ok(w.sent().some((t) => /^NOT POSTED 2026-12-07.*Automatic retry stopped: the founder sent \/hold\. \/retry still posts it/.test(t)));
    assert.equal(w.hc.length, 1); assert.equal(w.hc[0].ok, false);
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 1);
    await w.text(w.make(), "/retry"); assert.equal(w.day().phase, "RENDERED"); await tickAt(w, "09:00:30"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 2);
  } finally { await w.close(); }
});

test("PUBLISH_UNKNOWN is never re-POSTed: the poster is polled, the founder is reminded hourly, a post that turns out done resolves the day", async () => {
  const w = await jittered(); // the poster goes quiet around the post time: the post may or may not have gone out
  try {
    await toScheduled(w);
    w.fp.down = true; await tickAt(w, "07:31"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    w.fp.down = false; await tickAt(w, "07:32"); assert.match(w.sent().at(-1), /MAY BE LIVE/);
    const n0 = alerts(w).length;
    for (const t of ["07:40", "08:00", "08:20"]) await tickAt(w, t);
    assert.equal(alerts(w).length, n0, "no reminder before 60 min");
    await tickAt(w, "08:32"); assert.equal(alerts(w).length, n0 + 1); assert.match(alerts(w).at(-1), /still unconfirmed for 2026-12-07: the poster lists p1 as scheduled, past its time/);
    await tickAt(w, "10:40"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    assert.equal(w.fp.postCount, 1); assert.equal(w.fp.calls.filter((c) => c === "POST /api/post").length, 1, "never a second POST");
    assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 0);
    w.fp.posts[0].status = "done"; await tickAt(w, "10:41");
    assert.equal(w.day().phase, "PUBLISHED"); assert.equal(w.fp.postCount, 1);
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 }); // a 5xx on the create call, the poster lists nothing
  try {
    await until(w2, "05:01"); w2.finishPipeline(0); await tickAt(w2, "05:03");
    for (const i of [0, 1, 2]) await w2.decide(w2.make(), i, "a");
    await w2.decide(w2.make(), 3, "r"); await tickAt(w2, "05:05");
    w2.fp.createStatus = 500; w2.finishRender(0); await tickAt(w2, "05:20");
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN");
    await tickAt(w2, "05:21"); assert.equal(w2.day().phase, "PUBLISH_UNKNOWN", "2 min have not passed");
    assert.equal(w2.fp.calls.filter((c) => c === "POST /api/post").length, 1);
  } finally { await w2.close(); }
});

test("DraftChanged / an unverifiable cut is never retried (checked again right before the attempt)", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30");
    assert.equal(w.day().auto_retry.attempts, 0); assert.ok(w.day().auto_retry.next_at);
    const ep = join(w.outRoot, D, "episode.json"); appendFileSync(ep, "\n "); // the draft is no longer what the cards showed
    await tickAt(w, "07:02:31");
    assert.match(w.day().auto_retry.stopped, /^the cut no longer verifies \(episode\.json changed on disk since the cards were sent\)/);
    assert.equal(w.day().auto_retry.attempts, 0); assert.equal(w.fp.postCount, 1);
    await tickAt(w, "07:12"); await tickAt(w, "07:45");
    assert.equal(w.fp.postCount, 1); assert.equal(w.day().phase, "PUBLISH_FAILED");
    assert.match(w.sent().find((t) => t.startsWith("NOT POSTED 2026-12-07")), /cut no longer verifies/);
    assert.equal(w.hc.length, 1); assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 0);
  } finally { await w.close(); }
  const w2 = await jittered(); // a changed video is caught at the moment the failure is noticed
  try {
    await toScheduled(w2);
    writeFileSync(join(w2.outRoot, D, "cut", `arq-daily-ai-news-${D}.mp4`), "not the approved video");
    w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30");
    assert.match(w2.day().auto_retry.stopped, /cut no longer verifies \(cut or video changed after approval/);
    await tickAt(w2, "07:05"); assert.equal(w2.fp.postCount, 1);
  } finally { await w2.close(); }
});

test("a failure just before midnight: the retry runs after midnight and posts; the new day's run is not disturbed", async () => {
  const w = await jittered({ leadMin: 12 });
  try {
    await lateScheduled(w); // post at 23:12, the 6 h window ends at 05:12
    assert.equal(w.day().phase, "SCHEDULED");
    w.fp.posts[0].status = "failed"; await tickAt(w, "23:59:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.sent().at(-1), /Automatic retry 1 of 3 at 2026-12-08 00:01/);
    await tickAt(w, "00:01:31", D2);
    assert.equal(w.day().phase, "SCHEDULED", "the retry ran at 00:01 of the next day"); assert.equal(w.fp.postCount, 2);
    assert.equal(w.day(D2), null, "yesterday's retry does not create today's day early");
    w.fp.posts.at(-1).status = "done"; await tickAt(w, "00:04", D2); assert.equal(w.day().phase, "PUBLISHED");
    // the next gate day runs as usual
    for (const t of ["04:55", "05:00"]) await tickAt(w, t, D2);
    w.finishPipeline(0, D2); await tickAt(w, "05:03", D2);
    assert.equal(w.day(D2).phase, "AWAITING_APPROVAL"); assert.equal(w.day().phase, "PUBLISHED");
  } finally { await w.close(); }

  const w2 = await jittered({ leadMin: 12 }); // the retries keep failing all night, into the next gate day, until the 6 h window ends (05:12)
  try {
    await lateScheduled(w2);
    w2.fp.posts[0].status = "failed"; w2.fp.createStatus = 400; await tickAt(w2, "23:59:30");
    for (const t of ["00:01:31", "00:11:31", "00:41:31", "01:45", "03:00"]) await tickAt(w2, t, D2);
    assert.equal(w2.day().auto_retry.attempts, 3); assert.ok(alerts(w2).length >= 2);
    for (const t of ["04:55", "05:00"]) await tickAt(w2, t, D2);
    assert.equal(w2.runner.started.filter((s) => s.kind === "pipeline").length, 2, "day 1 and day 2, one each");
    w2.finishPipeline(0, D2); await tickAt(w2, "05:03", D2);
    assert.equal(w2.day(D2).phase, "AWAITING_APPROVAL", "the new day goes on while yesterday is still being escalated");
    await tickAt(w2, "05:13", D2); await tickAt(w2, "05:14", D2);
    assert.equal(w2.day().finalized, true); assert.ok(w2.sent().some((t) => t.startsWith("NOT POSTED 2026-12-07")));
    assert.equal(w2.day(D2).phase, "AWAITING_APPROVAL");
    assert.deepEqual(w2.logs.filter((e) => e.evt === "action_failed"), []);
  } finally { await w2.close(); }
});

test("watchdog: an approved cut whose post time is 15+ min past in a final phase that is not PUBLISHED is alerted, repaired and retried", async () => {
  const w = await jittered(); w.withSummary = true;
  try {
    await toScheduled(w);
    const d0 = w.day(); // a state-machine bug: the day finalizes as something that has nothing to do with the approved, rendered, scheduled cut
    saveDay(dayFile(w), { ...d0, phase: "SKIPPED_PIPELINE", reason: "bug", finalized: true, summary_sent: 1 });
    w.fp.posts.splice(0); // and the scheduled post is gone
    await tickAt(w, "07:10"); assert.equal(w.day().phase, "SKIPPED_PIPELINE", "not stuck yet: the post time is less than 15 minutes ago");
    await tickAt(w, "07:20");
    assert.ok(w.logs.some((e) => e.evt === "watchdog_stuck" && e.date === D && e.repair === true));
    assert.match(alerts(w).at(-1), /watchdog: 2026-12-07 is SKIPPED_PIPELINE although its cut is approved.*Moved to PUBLISH_FAILED; retrying automatically/);
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.sent().at(-1), /Automatic retry 1 of 3 at 07:22/);
    assert.ok(events(w).some((e) => e.event === "state" && /SKIPPED_PIPELINE -> PUBLISH_FAILED \(watchdog repair\)/.test(e.reason)));
    await tickAt(w, "07:22"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 2);
    w.fp.posts[0].status = "done"; await tickAt(w, "07:25"); assert.equal(w.day().phase, "PUBLISHED");
    await tickAt(w, "07:30"); assert.equal(alerts(w).filter((t) => t.includes("watchdog:")).length, 1, "alerted once");
  } finally { await w.close(); }
  const w2 = await jittered(); // a scheduled post that never goes out and a poster that says nothing: alert once, no repair (a post may exist)
  try {
    await toScheduled(w2);
    await tickAt(w2, "07:20"); await tickAt(w2, "07:25");
    assert.equal(alerts(w2).filter((t) => t.includes("watchdog:")).length, 1); assert.equal(w2.day().phase, "SCHEDULED");
    assert.match(alerts(w2).find((t) => t.includes("watchdog:")), /is SCHEDULED although.* Check it\./);
  } finally { await w2.close(); }
  const w3 = await jittered(); // a day the founder cancelled is never "stuck"
  try {
    await toScheduled(w3);
    await w3.text(w3.make(), "/hold"); assert.equal(w3.day().phase, "HELD");
    await tickAt(w3, "07:30"); assert.equal(alerts(w3).filter((t) => t.includes("watchdog:")).length, 0);
  } finally { await w3.close(); }
});

test("summary: an approved day says POSTED / NOT POSTED / UNCONFIRMED first; other days are unchanged; a failed publish pings no PUBLISH /fail by itself", () => {
  const sum = (day, o) => buildSummary(day, { spendPath: "nowhere.json", llm: { anthropic: { cap_php: 1, php_per_usd: 1 } } }, o);
  const base = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), cut: { approved_at: 1 }, stories: [] };
  assert.match(sum({ ...base, phase: "PUBLISHED" }), /^POSTED SUMMARY 2026-12-07: PUBLISHED/);
  assert.match(sum({ ...base, phase: "PUBLISH_FAILED", reason: "x" }), /^NOT POSTED SUMMARY 2026-12-07: PUBLISH_FAILED/);
  assert.match(sum({ ...base, phase: "HELD" }, { update: true }), /^NOT POSTED UPDATE 2026-12-07: HELD/);
  assert.match(sum({ ...base, phase: "PUBLISH_UNKNOWN" }), /^UNCONFIRMED SUMMARY/);
  assert.match(sum({ ...base, phase: "EXPIRED", cut: null }), /^SUMMARY 2026-12-07: EXPIRED/);
  const failed = { ...base, phase: "PUBLISH_FAILED", preflight: { ok: true }, draft: {}, tg: { request_sent_at: 1 } };
  assert.deepEqual(pingsFor(failed), []);
});

// ---- PUBLISH_UNKNOWN is settled by the poster's own record of what it accepted ----
const liveFor = (w) => w.fp.posts.filter((p) => ["scheduled", "publishing", "done"].includes(p.status)).length;
const posts5xx = async (w, over = () => {}) => { // a day whose create call answered 5xx; leadMin 12: render 05:20, post 05:32
  await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05");
  over(); if (!w.fp.storeThen) w.fp.createStatus = 500; w.finishRender(0); await tickAt(w, "05:20");
  assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
};

test("5xx on create, the poster holds no record -> after 2 min PUBLISH_FAILED (create was not accepted) -> auto-retry posts exactly once", async () => {
  const w = await world({ leadMin: 12 }); w.clock.jitter = 437;
  try {
    await posts5xx(w);
    w.fp.createStatus = 0;
    await tickAt(w, "05:21"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN", "not before 2 min");
    await tickAt(w, "05:22:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.day().reason, "create was not accepted by the poster");
    const u = events(w).find((e) => e.event === "unknown_resolved"); assert.ok(u); assert.match(u.reason, /holds no post with this caption/);
    assert.match(w.sent().at(-1), /Automatic retry 1 of 3 at 05:24/);
    assert.equal(w.fp.postCount, 0);
    await tickAt(w, "05:24:31"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 1); assert.equal(liveFor(w), 1);
    w.fp.posts[0].status = "done"; await tickAt(w, "05:30"); assert.equal(w.day().phase, "PUBLISHED"); assert.equal(liveFor(w), 1);
  } finally { await w.close(); }
});

test("5xx on create but the poster STORED the post (list hidden at first) -> adopted, no duplicate, ever", async () => {
  const w = await world({ leadMin: 12 }); w.clock.jitter = 437;
  try {
    await posts5xx(w, () => { w.fp.storeThen = 500; w.fp.hideList = true; });
    assert.equal(w.fp.postCount, 1); w.fp.hideList = false;
    await tickAt(w, "05:21"); // the record shows up
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.post_id, "p1");
    assert.equal(w.fp.calls.filter((c) => c === "POST /api/post").length, 1); assert.equal(liveFor(w), 1);
    assert.match(events(w).find((e) => e.event === "unknown_resolved").reason, /p1 as scheduled.*adopted/);
    await tickAt(w, "05:23"); await tickAt(w, "05:40"); assert.equal(liveFor(w), 1);
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 }); // the stored post failed at the poster -> FAILED -> auto-retry, still one live post
  try {
    await posts5xx(w2, () => { w2.fp.storeThen = 500; w2.fp.hideList = true; });
    w2.fp.hideList = false; w2.fp.storeThen = 0; w2.fp.createStatus = 0; w2.fp.posts[0].status = "failed";
    await tickAt(w2, "05:21"); assert.equal(w2.day().phase, "PUBLISH_FAILED"); assert.match(w2.day().reason, /poster reports failed/);
    await tickAt(w2, "05:23:01"); assert.equal(w2.day().phase, "SCHEDULED"); assert.equal(liveFor(w2), 1); assert.equal(w2.fp.postCount, 2);
  } finally { await w2.close(); }
});

test("poster unreachable for 3 polls: the day stays UNCONFIRMED and nothing is POSTed; when it is back the day resolves", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await posts5xx(w);
    w.fp.createStatus = 0; w.fp.down = true;
    for (const t of ["05:23", "05:24", "05:25"]) { await tickAt(w, t); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); }
    assert.equal(w.fp.calls.filter((c) => c === "POST /api/post").length, 1);
    w.fp.down = false; await tickAt(w, "05:26");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.day().reason, "create was not accepted by the poster");
    await tickAt(w, "05:28:01"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 1); assert.equal(liveFor(w), 1);
  } finally { await w.close(); }
});
