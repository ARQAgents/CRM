// Spaced video retries (full-draft preview and the cut's own video) and the on-disk queue of alerts Telegram could not take (incident 2026-12-12: 15 min outage).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { world, tickAt, at } from "./helpers/gate-world.mjs";

const THREE = ["a", "a", "a", "r"];
async function toAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); }
const decideAll = async (w, acts, hhmm) => { w.clock.set(hhmm); for (const [i, a] of acts.entries()) if (a) await w.decide(w.make(), i, a); await w.make().tick(); };
const calls = (w) => w.fk.calls.filter((c) => c.method === "sendVideo").length;
const alerts = (w) => w.sent().filter((t) => t.startsWith("ALERT:"));
const queueFile = (w) => join(w.dataDir, "alert-queue.json");

test("an outage does not eat the tries: the video arrives on a later spaced try, with no alert", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.fk.failVideo = 2; w.finishRender(0);
    await tickAt(w, "05:04"); assert.equal(calls(w), 1); assert.equal(w.day().render.video_failures, 1); assert.equal(w.day().render.video_next_at, at("05:06"));
    await tickAt(w, "05:06"); assert.equal(calls(w), 2); assert.equal(w.day().render.video_next_at, at("05:11"));
    await tickAt(w, "05:11"); assert.equal(calls(w), 3);
    assert.ok(w.day().render.video, "delivered on the third, spaced try"); assert.equal(w.fk.videos.length, 1); assert.equal(alerts(w).length, 0);
  } finally { await w.close(); }
});

test("no retry before next_try_at, however many ticks run; one alert at the 3rd failure and one at the give-up (8 tries)", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.fk.failVideo = 99; w.finishRender(0);
    await tickAt(w, "05:04"); await tickAt(w, "05:04:30"); await tickAt(w, "05:05:59"); assert.equal(calls(w), 1, "not before 05:06");
    for (const t of ["05:06", "05:11"]) await tickAt(w, t);
    assert.equal(w.day().render.video_failures, 3); assert.equal(alerts(w).length, 1); assert.match(alerts(w)[0], /3 times.*Still retrying: next try at 05:21 PHT/);
    for (const t of ["05:21", "05:41", "06:11", "06:41", "07:11"]) await tickAt(w, t); // 20, 30, 30, 30, 30 min gaps
    assert.equal(w.day().render.video_failures, 8); assert.equal(alerts(w).length, 2); assert.match(alerts(w)[1], /gave up sending the video of the full draft after 8 tries/);
    await tickAt(w, "07:41"); await tickAt(w, "08:41"); assert.equal(calls(w), 8, "given up: no 9th try"); assert.equal(alerts(w).length, 2);
    assert.equal(w.day().render.video, undefined, "a video that never arrived is never a watched video");
  } finally { await w.close(); }
});

test("retries stop when the day moves on (cut approved): the preview video is not sent into a closed review", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.fk.failVideo = 99; w.finishRender(0);
    await tickAt(w, "05:04"); assert.equal(calls(w), 1);
    await decideAll(w, THREE, "05:05"); assert.notEqual(w.day().phase, "AWAITING_APPROVAL");
    await tickAt(w, "05:30"); await tickAt(w, "06:30");
    assert.equal(calls(w), 1, "no further preview upload once the day left review"); assert.equal(alerts(w).length, 0);
  } finally { await w.close(); }
});

test("an alert Telegram cannot take is queued on disk, survives a restart and is redelivered with the delayed prefix", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.fk.failVideo = 2; w.finishRender(0);
    await tickAt(w, "05:04"); await tickAt(w, "05:06");
    w.fk.failNext = 1000; await tickAt(w, "05:11"); // the 3rd failure alerts into a dead Telegram
    assert.equal(alerts(w).length, 0); assert.ok(existsSync(queueFile(w)));
    const q = JSON.parse(readFileSync(queueFile(w), "utf8")); assert.equal(q.length, 1); assert.match(q[0].text, /could not be sent 3 times/);
    w.fk.failNext = 0; w.fk.failVideo = 0;
    await tickAt(w, "05:11:20"); assert.equal(alerts(w).length, 0, "backoff: not due yet");
    await tickAt(w, "05:13"); // a brand-new gate (restart) reads the queue from disk
    assert.equal(alerts(w).length, 1); assert.match(alerts(w)[0], /^ALERT: \(delayed, first raised 05:11 PHT\) the video of the full draft could not be sent 3 times/);
    assert.deepEqual(JSON.parse(readFileSync(queueFile(w), "utf8")), []);
    await tickAt(w, "05:30"); assert.equal(alerts(w).length, 1, "delivered once");
  } finally { await w.close(); }
});

test("the cut's own video retries spaced and publishing is unaffected", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    await decideAll(w, THREE, "05:10"); w.finishRender(0);
    w.fk.failVideo = 2; await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED"); const when = w.day().publish.when_ms; assert.equal(when, at("05:40") + 12 * 60e3);
    assert.equal(w.day().cut.video_failures, 1); assert.equal(w.day().cut.video_next_at, at("05:42"));
    const n0 = calls(w);
    await tickAt(w, "05:41"); assert.equal(calls(w), n0, "not before next_try_at");
    await tickAt(w, "05:42"); assert.equal(w.day().cut.video_failures, 2);
    await tickAt(w, "05:47");
    assert.ok(w.day().cut.video, "delivered on a later try"); assert.equal(w.fk.videos.at(-1).caption, "The video that will post.");
    assert.equal(w.day().publish.when_ms, when, "post time never moved"); assert.equal(w.day().phase, "SCHEDULED");
    await tickAt(w, "05:48"); assert.equal(calls(w), n0 + 2, "no resend once delivered");
  } finally { await w.close(); }
});

test("a cut video that keeps failing never blocks the post: it publishes on time, retries stop at the post time", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    await decideAll(w, THREE, "05:10"); w.finishRender(0);
    w.fk.failVideo = 99; await tickAt(w, "05:40"); const when = w.day().publish.when_ms;
    await tickAt(w, "05:42"); await tickAt(w, "05:47"); assert.equal(w.day().cut.video_failures, 3);
    assert.equal(alerts(w).filter((t) => /video of the cut/.test(t)).length, 1);
    const n = calls(w); await tickAt(w, "05:55"); assert.equal(calls(w), n, "past the post time: no more cut video tries");
    assert.equal(w.day().publish.when_ms, when);
  } finally { await w.close(); }
});

// ---------- QA round: red approval, hopeless errors, alert queue hardening ----------
const seedQ = (w, entries) => writeFileSync(queueFile(w), typeof entries === "string" ? entries : JSON.stringify(entries));
const qNow = (w) => JSON.parse(readFileSync(queueFile(w), "utf8"));
const delayed = (w) => w.sent().filter((t) => t.startsWith("ALERT: (delayed"));

test("hopeless errors (Telegram 4xx) give up at once with ONE alert, for the full-draft video and the cut video", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0);
    w.fk.rejectVideo = true; // see below: a 400 on sendVideo
    await tickAt(w, "05:04");
    assert.equal(w.day().render.video_failures, 8); assert.equal(calls(w), 1); assert.equal(alerts(w).length, 1); assert.match(alerts(w)[0], /will not be retried/);
    await tickAt(w, "06:30"); assert.equal(calls(w), 1); assert.equal(alerts(w).length, 1);
    await decideAll(w, THREE, "06:40"); w.finishRender(0); await tickAt(w, "07:10");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().cut.video_failures, 8); assert.equal(calls(w), 2);
    assert.equal(alerts(w).length, 2); assert.match(alerts(w)[1], /video of the cut.*will not be retried.*not affected/);
  } finally { await w.close(); }
});

test("alert redelivery runs in the background, with a single attempt, one flush at a time, intent saved before the send", async () => {
  const w = await world({ leadMin: 12 });
  try {
    w.clock.set("05:30"); seedQ(w, [{ text: "x happened", first_at: at("05:20"), next_at: at("05:25"), tries: 0 }]);
    w.fk.sendDelay = 200; const g = w.make();
    await g.rawTick(); await g.rawTick(); // the tick does not wait for the redelivery, and a second tick starts no second flush
    assert.equal(delayed(w).length, 0, "still in flight");
    assert.ok(qNow(w)[0].next_at >= at("05:30") + 30 * 60e3, "next_at pushed 30 min before the send");
    await g.drain(); assert.equal(delayed(w).length, 1); assert.equal(w.fk.calls.filter((c) => c.method === "sendMessage" && String(c.params.text).startsWith("ALERT: (delayed")).length, 1); assert.deepEqual(qNow(w), []);
    // a failing probe is ONE attempt (not tg's 3 tries) and the next probe waits 5 min
    seedQ(w, [{ text: "y happened", first_at: at("05:20"), next_at: at("05:25"), tries: 0 }]); w.fk.sendDelay = 0; w.fk.failNext = 100;
    const before = w.fk.calls.filter((c) => c.method === "sendMessage" && String(c.params.text).startsWith("ALERT: (delayed")).length;
    await w.make().tick(); assert.equal(w.fk.calls.filter((c) => c.method === "sendMessage" && String(c.params.text).startsWith("ALERT: (delayed")).length - before, 1, "single attempt");
    assert.equal(qNow(w)[0].tries, 1); assert.ok(qNow(w)[0].next_at > at("05:30"));
  } finally { await w.close(); }
});

test("redelivery drops an entry Telegram refuses (4xx) and one older than 48 h, with a log line", async () => {
  const w = await world({ leadMin: 12 });
  try {
    w.clock.set("05:30");
    seedQ(w, [{ text: "refused", first_at: at("05:20"), next_at: at("05:25"), tries: 0 }]); w.fk.rejectSend = "chat not found";
    await w.make().tick(); assert.deepEqual(qNow(w), []); assert.ok(w.logs.some((e) => e.evt === "alert_dropped" && /refused it \(400\)/.test(e.why)));
    w.fk.rejectSend = null; w.logs.length = 0;
    seedQ(w, [{ text: "ancient", first_at: at("05:30") - 49 * 3600e3, next_at: at("05:25"), tries: 3 }]);
    await w.make().tick(); assert.deepEqual(qNow(w), []); assert.equal(delayed(w).length, 0); assert.ok(w.logs.some((e) => e.evt === "alert_dropped" && e.why === "older than 48 h"));
  } finally { await w.close(); }
});

test("a malformed queue entry cannot kill the queue; a corrupt file is logged and set aside; the prefix carries the date when raised on another day", async () => {
  const w = await world({ leadMin: 12 });
  try {
    w.clock.set("05:30");
    seedQ(w, [null, "junk", { text: 5, next_at: 1 }, { text: "no time" }, { text: "good one", first_at: at("22:15", "2026-12-06"), next_at: at("05:25"), tries: "x" }]);
    await w.make().tick();
    assert.equal(delayed(w).length, 1); assert.equal(delayed(w)[0], "ALERT: (delayed, first raised Dec 6 22:15 PHT) good one");
    seedQ(w, "{not json"); await w.make().tick();
    assert.ok(w.logs.some((e) => e.evt === "alert_queue_corrupt")); assert.ok(existsSync(`${queueFile(w)}.corrupt`));
    w.fk.failNext = 100; await tickAt(w, "05:40"); // the queue still works after the corrupt file was replaced
    w.fk.failVideo = 99; w.fk.failNext = 0;
  } finally { await w.close(); }
});
