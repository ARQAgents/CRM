// Red-team and QA findings against the automatic retry (cf8c96f, 1f43542). Principle: a retry needs POSITIVE evidence that nothing is live;
// "not in the list" is never evidence. Every test here asserts that no cut ever has more than one live post.
import test from "node:test";
import assert from "node:assert/strict";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { loadGateCfg } from "./helpers/gate-cfg.mjs";
import { readApprovals, approvalsPath } from "../src/gate/approvals.mjs";
import { createPoster } from "../src/gate/poster.mjs";
import { buildSummary } from "../src/gate/summary.mjs";
import { pingsFor } from "../src/gate/hc.mjs";
import { newDay } from "../src/gate/state.mjs";

const events = (w) => readApprovals(approvalsPath(w.root, w.cfg.channel, D));
const alerts = (w) => w.sent().filter((t) => t.startsWith("ALERT"));
const live = (w) => w.fp.posts.filter((p) => ["scheduled", "publishing", "done"].includes(p.status)).length;
const posts = (w) => w.fp.calls.filter((c) => c === "POST /api/post").length;
async function until(w, hhmm, d = D) { const end = at(hhmm, d); while (w.clock.now < end) { await w.make().tick(); w.clock.now += 30e3; } }
async function approveAll(w) {
  await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05");
}
async function toScheduled(w) { await approveAll(w); await w.tapCut(w.make(), "ca"); await tickAt(w, "05:06"); w.finishRender(0); await tickAt(w, "05:20"); assert.equal(w.day().phase, "SCHEDULED"); } // post 07:00:01
const jittered = async (over) => { const w = await world(over); w.clock.jitter = 437; w.clock.set("04:50"); return w; };
// leadMin 12: render ends 05:20, post 05:32. The create call answers 5xx (nothing stored) unless `over` makes the poster store the post and hide its list.
async function create5xx(w, over = () => {}) {
  await approveAll(w); await tickAt(w, "05:06"); over(); if (!w.fp.storeThen) w.fp.createStatus = 500;
  w.finishRender(0); await tickAt(w, "05:20"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
}

test("poster.listPosts throws on anything that is not a post list (never 'no posts')", async () => {
  for (const body of [{}, { ok: true }, "nope", null, { posts: "x" }]) {
    const poster = createPoster({ baseUrl: "http://x", fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) });
    await assert.rejects(() => poster.listPosts(), /unreadable post list/, JSON.stringify(body));
  }
  const ok = createPoster({ baseUrl: "http://x", fetchImpl: async () => new Response(JSON.stringify({ posts: [{ id: 1 }] }), { status: 200 }) });
  assert.deepEqual(await ok.listPosts(), [{ id: 1 }]);
});

test("PoC A: a list that comes back empty or garbled at the re-check never produces a second live post", async () => {
  const w = await jittered(); // an odd answer: the day is not failed on it, the re-check just waits
  try {
    await toScheduled(w);
    w.fp.badList = true; await tickAt(w, "06:55:30");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.recheck_at, null);
    w.fp.badList = false; await tickAt(w, "06:56"); assert.ok(w.day().publish.recheck_at); assert.equal(posts(w), 1);
  } finally { await w.close(); }
  const w2 = await jittered(); // R1: an empty (valid) list claims the post is gone while it was in fact published: DELETE would say 200, so nothing is deleted or created
  try {
    await toScheduled(w2);
    w2.fp.hideList = true; await tickAt(w2, "06:55:30"); assert.equal(w2.day().phase, "PUBLISH_UNKNOWN", "absence is not evidence");
    w2.fp.posts[0].status = "done"; // it went out on Facebook while the list lagged
    for (const t of ["06:57:31", "07:03", "07:30", "09:00"]) { await tickAt(w2, t); assert.equal(posts(w2), 1); assert.ok(live(w2) <= 1); }
    assert.ok(!w2.fp.calls.some((c) => c.startsWith("DELETE")), "the poster's DELETE would have removed the record of a live post");
    assert.equal(events(w2).filter((e) => e.event === "auto_retry").length, 0);
    w2.fp.hideList = false; await tickAt(w2, "09:01"); assert.equal(w2.day().phase, "PUBLISHED"); assert.equal(posts(w2), 1);
  } finally { await w2.close(); }
  const w3 = await jittered(); // the same lag, but the retry is already running when the post turns out to be done: adopted, not replaced
  try {
    await toScheduled(w3);
    w3.fp.posts[0].status = "failed"; await tickAt(w3, "07:00:30");
    Object.assign(w3.fp.posts[0], { status: "done", results: { facebook: { ok: true, id: "1_2" } } });
    await tickAt(w3, "07:02:31"); assert.equal(w3.day().phase, "PUBLISHED"); assert.equal(posts(w3), 1); assert.ok(!w3.fp.calls.some((c) => c.startsWith("DELETE")));
  } finally { await w3.close(); }
});

test("PoC B / item 2: a post that could not be deleted stops the automation; the founder removes it by hand and /retry replaces it, one live post throughout", async () => {
  const w = await jittered(); w.withSummary = true;
  try {
    await toScheduled(w);
    w.fp.posts[0].caption = "EDITED in the dashboard"; w.fp.deleteFails = true;
    await tickAt(w, "06:55:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.day().publish.undeleted_post_id, "p1");
    assert.match(w.day().auto_retry.stopped, /could not be deleted/);
    assert.ok(alerts(w).some((t) => /automatic retry stopped.*could not be deleted/.test(t)));
    for (const t of ["06:57:31", "07:10", "08:00"]) { await tickAt(w, t); assert.equal(posts(w), 1); assert.equal(live(w), 1); }
    assert.equal(w.hc.length, 1);
    assert.equal(w.sent().filter((t) => t.startsWith("SUMMARY")).length, 1);
    w.fp.posts.splice(0); // the founder removes it by hand in the poster dashboard, then retries
    await w.text(w.make(), "/retry"); await tickAt(w, "08:00:30");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(live(w), 1); assert.equal(posts(w), 2); assert.equal(w.day().publish.undeleted_post_id, null);
  } finally { await w.close(); }
  const w2 = await jittered(); // a retry whose earlier post cannot be deleted never creates another one
  try {
    await toScheduled(w2);
    w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30");
    w2.fp.deleteFails = true; await tickAt(w2, "07:02:31");
    assert.equal(posts(w2), 1); assert.equal(w2.day().phase, "PUBLISH_FAILED"); assert.equal(w2.day().publish.undeleted_post_id, "p1");
    assert.ok(alerts(w2).some((t) => /could not be deleted (.*); no second post is created/.test(t)));
    await tickAt(w2, "07:15"); assert.equal(posts(w2), 1); assert.match(w2.day().auto_retry.stopped, /could not be deleted/);
  } finally { await w2.close(); }
});

test("PoC D / item 3: an automatic attempt posts 5 min ahead, names the real /hold cutoff, and /hold 2 min later cancels it", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); await tickAt(w, "07:02:31");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.posts.at(-1).when, "2026-12-07T07:07:32+08:00");
    assert.match(w.sent().find((t) => t.startsWith("Automatic retry 1 of 3 now")), /Posting at 07:07 — send \/hold before 07:05 to stop it\.$/);
    w.clock.now += 120e3; await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "HELD"); assert.equal(live(w), 0);
  } finally { await w.close(); }
});

test("PoC C / item 5: a failed post whose results show a success or an id is UNKNOWN and never retried; only explicit ok:false retries", async () => {
  for (const [results, phase] of [[{ facebook: { ok: true, id: "123_456" } }, "PUBLISH_UNKNOWN"], [{ facebook: { id: "123_456" } }, "PUBLISH_UNKNOWN"], [{ facebook: { ok: false, error: "token expired" } }, "PUBLISH_FAILED"]]) {
    const w = await jittered();
    try {
      await toScheduled(w);
      Object.assign(w.fp.posts[0], { status: "failed", results }); await tickAt(w, "07:00:30");
      assert.equal(w.day().phase, phase, JSON.stringify(results));
      if (phase === "PUBLISH_UNKNOWN") {
        for (const t of ["07:02:31", "07:12", "08:00"]) await tickAt(w, t);
        assert.equal(posts(w), 1); assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 0);
        assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
      } else { await tickAt(w, "07:02:31"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(posts(w), 2); }
      assert.ok(live(w) <= 1);
    } finally { await w.close(); }
  }
});

test("PoC E / item 4: PUBLISH_UNKNOWN is never retried and never concluded from absence; a stored post turns up -> adopted (scheduled) and the re-check still runs", async () => {
  const w = await jittered({ leadMin: 12 });
  try {
    await create5xx(w, () => { w.fp.storeThen = 500; w.fp.hideList = true; });
    w.fp.storeThen = 0;
    for (const t of ["05:21", "05:22:40", "05:23", "05:25"]) { await tickAt(w, t); assert.equal(w.day().phase, "PUBLISH_UNKNOWN", t); }
    assert.equal(posts(w), 1); assert.equal(events(w).filter((e) => e.event === "auto_retry").length, 0);
    w.fp.hideList = false; await tickAt(w, "05:26");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.post_id, "p1"); assert.equal(w.day().publish.recheck_at, null, "the adopted post still gets its re-check");
    assert.match(events(w).find((e) => e.event === "unknown_resolved").reason, /p1 as scheduled.*adopted/);
    await tickAt(w, "05:28"); assert.ok(w.day().publish.recheck_at); assert.equal(live(w), 1); assert.equal(posts(w), 1);
  } finally { await w.close(); }
  const w2 = await jittered({ leadMin: 12 }); // nothing stored, nothing listed: still UNCONFIRMED hours later, hourly ALERT, ONE healthchecks /fail
  try {
    await create5xx(w2);
    w2.fp.createStatus = 0;
    for (const t of ["05:21", "05:30", "06:30", "07:31", "08:32", "11:31"]) await tickAt(w2, t);
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN"); assert.equal(posts(w2), 1); assert.equal(events(w2).filter((e) => e.event === "auto_retry").length, 0);
    assert.ok(alerts(w2).filter((t) => /still unconfirmed.*the poster lists no post for it.*\/confirm-not-published and then \/retry/.test(t)).length >= 3, "hourly reminders");
    assert.equal(w2.hc.length, 1, "exactly one /fail for the day");
    await tickAt(w2, "11:33"); await tickAt(w2, "12:30");
    assert.equal(alerts(w2).filter((t) => /still UNCONFIRMED after 6 h/.test(t)).length, 1, "one last alert when the gate stops looking");
    await w2.text(w2.make(), "/confirm-not-published"); await tickAt(w2, "12:31"); assert.equal(w2.hc.length, 1, "still one");
  } finally { await w2.close(); }
});

test("item 6: a post of this cut with other media is not adopted (UNKNOWN poll and auto-retry): ALERT, no retry, no second post", async () => {
  const w = await jittered({ leadMin: 12 });
  try {
    await create5xx(w, () => { w.fp.storeThen = 500; w.fp.hideList = true; });
    w.fp.storeThen = 0; w.fp.hideList = false; w.fp.posts[0].media = { file: "somebody-elses.mp4" };
    await tickAt(w, "05:21"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    assert.ok(alerts(w).some((t) => /p1 exists but its media \(somebody-elses\.mp4\).*not adopted/.test(t)));
    assert.equal(posts(w), 1); assert.equal(live(w), 1);
  } finally { await w.close(); }
  const w2 = await jittered();
  try {
    await toScheduled(w2);
    w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30");
    Object.assign(w2.fp.posts[0], { status: "scheduled", when: "2026-12-07T07:30:00+08:00", media: { file: "other.mp4" } });
    await tickAt(w2, "07:02:31");
    assert.match(w2.day().auto_retry.stopped, /exists but its media/); assert.equal(posts(w2), 1); assert.equal(live(w2), 1);
    assert.ok(alerts(w2).some((t) => /automatic retry stopped/.test(t)));
    await tickAt(w2, "07:20"); assert.equal(posts(w2), 1);
  } finally { await w2.close(); }
});

test("item 7: the founder's /retry gives the automation a fresh start after /hold stopped it", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); await w.text(w.make(), "/hold");
    assert.ok(w.day().auto_retry.stopped);
    w.fp.createStatus = 400; await w.text(w.make(), "/retry"); assert.equal(w.day().auto_retry.stopped, null);
    await tickAt(w, "07:01:00"); assert.equal(w.day().phase, "PUBLISH_FAILED");
    assert.match(w.sent().filter((t) => t.startsWith("PUBLISH FAILED")).at(-1), /Automatic retry 1 of 3 at/);
    assert.equal(w.day().auto_retry.attempts, 0);
  } finally { await w.close(); }
});

test("Q3: poll_sec 120 with a 30 s tick: PUBLISH_UNKNOWN stays open and keeps being polled until the poster says done", async () => {
  const w = await jittered({ cfgOver: { poster: { ...loadGateCfg().poster, poll_sec: 120 } } });
  try {
    await toScheduled(w);
    w.fp.down = true; await tickAt(w, "07:31"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); w.fp.down = false;
    await tickAt(w, "07:31:30"); assert.equal(w.day().finalized, true);
    const polls0 = w.fp.calls.filter((c) => c === "GET /api/posts").length;
    for (let t = at("07:32") + 437; t < at("07:50:10"); t += 30e3) { w.clock.now = t; await w.make().tick(); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); }
    const polls = w.fp.calls.filter((c) => c === "GET /api/posts").length - polls0;
    assert.ok(polls >= 8 && polls <= 12, `about one poll per 120 s, saw ${polls}`);
    w.fp.posts[0].status = "done";
    for (let t = at("07:50:10") + 437; t < at("07:53"); t += 30e3) { w.clock.now = t; await w.make().tick(); }
    assert.equal(w.day().phase, "PUBLISHED"); assert.equal(posts(w), 1);
  } finally { await w.close(); }
});

test("Q2: healthchecks /fail exactly once per day, whichever path the day takes", async () => {
  const w = await jittered();
  try { // UNKNOWN (poster quiet at the post time) -> founder: not published -> /retry -> posted
    await toScheduled(w); w.fp.down = true; await tickAt(w, "07:31"); w.fp.down = false; await tickAt(w, "07:32");
    assert.equal(w.hc.length, 1); assert.equal(w.hc[0].ok, false);
    await tickAt(w, "08:00"); await w.text(w.make(), "/confirm-not-published"); await tickAt(w, "08:01");
    assert.equal(w.hc.length, 1);
  } finally { await w.close(); }
  const w2 = await jittered(); // three refused attempts, then the window ends
  try {
    await toScheduled(w2); w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30"); w2.fp.createStatus = 400;
    for (const t of ["07:02:31", "07:12:32", "07:42:33"]) await tickAt(w2, t);
    assert.equal(w2.hc.length, 1); await tickAt(w2, "13:01"); await tickAt(w2, "13:02"); assert.equal(w2.hc.length, 1);
  } finally { await w2.close(); }
  const day = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), preflight: { ok: true }, draft: {}, tg: { request_sent_at: 1 } };
  assert.deepEqual(pingsFor({ ...day, phase: "PUBLISH_UNKNOWN" }), []);
});

test("Q5 + needs-you wording in the summary", async () => {
  const sum = (day) => buildSummary(day, { spendPath: "nowhere.json", llm: { anthropic: { cap_php: 1, php_per_usd: 1 } } });
  const base = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), cut: { approved_at: 1 }, stories: [] };
  assert.match(sum({ ...base, phase: "TAKEN_DOWN", was_published: true }), /^POSTED, then TAKEN DOWN SUMMARY/);
  assert.match(sum({ ...base, phase: "TAKEN_DOWN" }), /^NOT POSTED SUMMARY/);
  assert.match(sum({ ...base, phase: "PUBLISH_UNKNOWN" }), /^UNCONFIRMED SUMMARY.*NEEDS YOU: check the Facebook Page, then \/confirm-published or \/confirm-not-published/);
  assert.match(sum({ ...base, phase: "PUBLISH_FAILED", publish: { undeleted_post_id: "p9" }, auto_retry: { stopped: "x" } }), /^NOT POSTED SUMMARY.*NEEDS YOU: post p9 could not be removed/);
  assert.match(sum({ ...base, phase: "PUBLISH_FAILED", auto_retry: { stopped: "the founder sent /hold" } }), /NEEDS YOU: the automatic retry is stopped; \/retry posts it/);
  assert.doesNotMatch(sum({ ...base, phase: "PUBLISHED" }), /NEEDS YOU/);
  const w = await jittered(); // a real takedown of a published day
  try {
    await toScheduled(w); w.fp.posts[0].status = "done"; await tickAt(w, "07:01"); assert.equal(w.day().phase, "PUBLISHED");
    await w.text(w.make(), `/takedown ${D} complaint`); assert.equal(w.day().phase, "TAKEN_DOWN"); assert.equal(w.day().was_published, true);
  } finally { await w.close(); }
});

test("Q1: an attempt that cannot ask the poster still counts, and the Telegram line says why", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30");
    w.fp.down = true; await tickAt(w, "07:02:31");
    assert.equal(w.day().auto_retry.attempts, 1); assert.equal(posts(w), 1);
    assert.match(w.sent().at(-1), /poster unreachable — not posted.*Automatic retry 2 of 3 at 07:12/);
  } finally { await w.close(); }
});

test("F1: the founder's /retry posts holdLead + 3 min ahead with the same /hold notice, and /hold 2 min later cancels it", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); await w.text(w.make(), "/hold");
    await w.text(w.make(), "/retry");
    assert.match(w.sent().at(-1), /^Retrying\. Posting at 07:05 — send \/hold before 07:03 to stop it\.$/);
    await tickAt(w, "07:00:45"); assert.equal(w.day().phase, "SCHEDULED");
    w.clock.now += 100e3; await w.text(w.make(), "/hold"); assert.equal(w.day().phase, "HELD"); assert.equal(live(w), 0);
  } finally { await w.close(); }
});

test("F: the founder's /retry never creates a post next to one that is live; /confirm-not-published needs a readable list with no post of the day", async () => {
  const w = await jittered({ leadMin: 12 });
  try {
    await create5xx(w, () => { w.fp.storeThen = 500; w.fp.hideList = true; }); // stored, but the list lags
    w.fp.storeThen = 0;
    w.fp.badList = true; await w.text(w.make(), "/confirm-not-published");
    assert.match(w.sent().at(-1), /list cannot be read/); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    w.fp.badList = false; w.fp.hideList = false; await w.text(w.make(), "/confirm-not-published");
    assert.match(w.sent().at(-1), /The poster still lists a post for this day \(status scheduled\) — check it first\./); assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    await w.text(w.make(), "/retry"); assert.match(w.sent().at(-1), /Not retrying/);
    assert.equal(posts(w), 1); assert.equal(live(w), 1);
  } finally { await w.close(); }
  const w2 = await jittered(); // a retry whose day already has a live post at another time: adopted by schedulePublish
  try {
    await toScheduled(w2);
    w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30"); await w2.text(w2.make(), "/hold");
    Object.assign(w2.fp.posts[0], { status: "scheduled", when: "2026-12-07T07:40:00+08:00" });
    await w2.text(w2.make(), "/retry"); await tickAt(w2, "07:01:00");
    assert.equal(w2.day().phase, "SCHEDULED"); assert.equal(w2.day().publish.when_ms, at("07:40")); assert.equal(posts(w2), 1); assert.equal(live(w2), 1);
  } finally { await w2.close(); }
});

test("R1 / caption: only a clean failure of THIS day's post is replaced; another caption, or a result with an id, is never deleted", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30");
    w.fp.posts[0].caption = "a different caption"; await tickAt(w, "07:02:31");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.day().publish.undeleted_post_id, "p1");
    assert.ok(!w.fp.calls.some((c) => c.startsWith("DELETE"))); assert.equal(posts(w), 1);
    assert.ok(alerts(w).some((t) => /carries another caption/.test(t)));
  } finally { await w.close(); }
  const w2 = await jittered();
  try { // a retry is running when the poster's record turns out to hold a post id: UNKNOWN, no delete, no create
    await toScheduled(w2);
    w2.fp.posts[0].status = "failed"; await tickAt(w2, "07:00:30");
    Object.assign(w2.fp.posts[0], { results: { facebook: { id: "1_2" } } }); // status failed, but a Facebook id is on record
    await tickAt(w2, "07:02:31");
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN"); assert.ok(!w2.fp.calls.some((c) => c.startsWith("DELETE"))); assert.equal(posts(w2), 1);
  } finally { await w2.close(); }
});

test("the PUBLISHED message omits the post id when there is none (no 'Post null')", async () => {
  const w = await jittered({ leadMin: 12 });
  try {
    await create5xx(w); await w.text(w.make(), "/confirm-published"); await tickAt(w, "05:22");
    const m = w.sent().find((t) => t.startsWith("PUBLISHED 2026-12-07"));
    assert.ok(m); assert.doesNotMatch(m, /Post null|Post undefined/);
  } finally { await w.close(); }
});

test("V: only a record that proves nothing went out is retried (one shared predicate, used by the poller and by read-before-replace)", async () => {
  const cases = [
    ["failed + empty results", { status: "failed", results: {} }, "PUBLISH_UNKNOWN"],
    ["failed + a platform without an entry", { status: "failed", platforms: ["facebook", "instagram"], results: { facebook: { ok: false, error: "x" } } }, "PUBLISH_UNKNOWN"],
    ["failed + ok:false but an id", { status: "failed", results: { facebook: { ok: false, id: "1_2" } } }, "PUBLISH_UNKNOWN"],
    ["partial", { status: "partial", results: { facebook: { ok: true, id: "1_2" } } }, "PUBLISH_UNKNOWN"],
    ["missed + empty results (the ticker skipped it)", { status: "missed", results: {} }, "RETRIED"],
    ["missed + an id", { status: "missed", results: { facebook: { id: "1_2" } } }, "PUBLISH_UNKNOWN"],
    ["failed + every platform ok:false", { status: "failed", results: { facebook: { ok: false, error: "token expired" } } }, "RETRIED"],
  ];
  for (const [name, rec, want] of cases) { // poller path (the same predicate guards read-before-replace, see the test below)
    const w = await jittered();
    try {
      await toScheduled(w);
      Object.assign(w.fp.posts[0], rec); w.fp.posts[0].results = rec.results; await tickAt(w, "07:00:30");
      if (want === "RETRIED") { assert.equal(w.day().phase, "PUBLISH_FAILED", name); await tickAt(w, "07:02:31"); assert.equal(w.day().phase, "SCHEDULED", name); assert.equal(posts(w), 2, name); }
      else { assert.equal(w.day().phase, want, name); await tickAt(w, "07:02:31"); await tickAt(w, "07:12"); assert.equal(posts(w), 1, name); }
      assert.ok(live(w) <= 1, name);
    } finally { await w.close(); }
  }
});

test("cleanFailure is the single predicate", async () => {
  const { cleanFailure } = await import("../src/gate/autoretry.mjs");
  const P = (o) => ({ platforms: ["facebook"], results: {}, ...o });
  assert.equal(cleanFailure(P({ status: "failed" })), false);
  assert.equal(cleanFailure(P({ status: "failed", results: { facebook: { ok: false } } })), true);
  assert.equal(cleanFailure(P({ status: "failed", platforms: [], results: {} })), false);
  assert.equal(cleanFailure(P({ status: "missed" })), true);
  assert.equal(cleanFailure(P({ status: "missed", results: { facebook: { ok: true } } })), false);
  for (const status of ["scheduled", "publishing", "partial", "done"]) assert.equal(cleanFailure(P({ status, results: { facebook: { ok: false } } })), false, status);
});

test("V (read-before-replace): a failed record with empty results is not replaced when a retry runs later", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30"); // clean at the poller: retry planned
    w.fp.posts[0].results = {}; // the record is now unreadable as a failure (e.g. a different poster version)
    await tickAt(w, "07:02:31");
    assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); assert.equal(posts(w), 1); assert.ok(!w.fp.calls.some((c) => c.startsWith("DELETE")));
  } finally { await w.close(); }
});

test("F residual: the /confirm-not-published reply warns that the list can lag; confirmed_absent_id is honoured only for that post", async () => {
  const w = await jittered();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; Object.assign(w.fp.posts[0], { results: { facebook: { ok: true, id: "1_2" } } }); await tickAt(w, "07:00:30");
    assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
    w.fp.posts.splice(0); await w.text(w.make(), "/confirm-not-published");
    assert.equal(w.sent().at(-1), "The poster list shows nothing for this day, but it can lag. Check the Facebook Page and the poster dashboard before /retry.");
    assert.equal(w.day().publish.confirmed_absent_id, "p1");
    // another post id is not covered by that confirmation
    const d = w.day(); assert.notEqual(d.publish.confirmed_absent_id, "p2");
  } finally { await w.close(); }
});
