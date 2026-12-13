// One review round: the full draft renders while the founder reviews, the last story decision cuts and renders by itself.
// Branches of the last decision, undo, story change, and the closed loop for render failures (retry once, /rerender, clear messages).
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync, mkdirSync, truncateSync, existsSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { loadGateCfg } from "./helpers/gate-cfg.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";
import { readApprovals, approvalsPath } from "../src/gate/approvals.mjs";
import { saveDay, dayPath, newDay, DAY_TRANSITIONS } from "../src/gate/state.mjs";
import { decide } from "../src/gate/decide.mjs";
import { assertSchedule, isoManila } from "../src/gate/time.mjs";
import { createTg } from "../src/gate/tg.mjs";
import { HELP } from "../src/gate/cards.mjs";

const D2 = "2026-12-08";
const renders = (w) => w.runner.started.filter((s) => s.kind === "render");
const alive = (w, i) => w.runner.status(renders(w)[i].pid).alive;
const events = (w, name) => readApprovals(approvalsPath(w.root, w.cfg.channel, D)).filter((r) => r.event === name);
const logFile = (w) => join(w.root, "logs", `render-${D}.log`);
const writeLog = (w, text) => { mkdirSync(join(w.root, "logs"), { recursive: true }); writeFileSync(logFile(w), text); };
const stage = (w, dir) => join(w.outRoot, D, dir, "render");
const put = (w, dir, name, content) => { const f = join(stage(w, dir), name); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, typeof content === "string" ? content : JSON.stringify(content)); };
async function toAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); }
const decideAll = async (w, acts, hhmm = "05:10") => { w.clock.set(hhmm); for (const [i, a] of acts.entries()) if (a) await w.decide(w.make(), i, a); await w.make().tick(); };
const ALL = ["a", "a", "a", "a"], THREE = ["a", "a", "a", "r"];
const lastAnswer = (w) => w.fk.answers.at(-1).text;
// a day that ends RENDER_FAILED through a failed check (exit 3: no automatic retry)
async function failedDay(w, summary = "text_box_overflow in story 2 (#s2-fv) \"₱500B\": shrink the figure") {
  await toAwaiting(w); await decideAll(w, THREE);
  put(w, "cut", "check-failed.json", { summary });
  w.finishRender(3); await tickAt(w, "05:11"); await tickAt(w, "05:12");
}

// ---------- A: the preview render ----------

test("A: the full draft renders from the moment the cards go out; the caption preview follows the cards; the video goes out when it is done, once", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    assert.equal(renders(w).length, 1);
    const r = w.day().render;
    assert.equal(r.dir, "full"); assert.ok(r.cut_sha);
    assert.deepEqual(renders(w)[0].args.cutDir, join(w.outRoot, D, "full"), "its own folder: the cut folder is untouched");
    assert.ok(w.sent().at(-1).startsWith("CAPTION PREVIEW"), "after the story cards and the digest");
    assert.equal(w.fk.videos.length, 0, "no video until it is rendered");
    w.finishRender(0); await tickAt(w, "05:05"); await tickAt(w, "05:06");
    assert.equal(w.fk.videos.length, 1, "sent once, not on every tick");
    const v = w.day().render;
    assert.equal(v.video.mp4_sha, v.mp4_sha); assert.ok(v.video.msg_id);
    assert.match(w.fk.videos[0].caption, /^Full draft for 2026-12-07, 4 stories\./);
    assert.ok(w.fk.videos[0].video.bytes > 0 && w.fk.videos[0].video.filename.endsWith(".mp4"));
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
  } finally { await w.close(); }
});

test("A: a day cannot start a render while another day's render is alive; the cards still go out", async () => {
  const cfg = loadGateCfg();
  const d = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), tg: { request_sent_at: 1 } };
  assert.equal(decide({ ...d, phase: "DRAFTED" }, at("05:03"), cfg, {}).do, "start_full");
  assert.equal(decide({ ...d, phase: "DRAFTED" }, at("05:03"), cfg, { otherRendering: true }).do, "send_cards");
  assert.equal(decide({ ...d, phase: "AWAITING_APPROVAL", stories: [{ status: "PENDING" }] }, at("05:03"), cfg, { otherRendering: true }).do, "noop");
});

test("A: the preview render is bound by the same timeout (p95 + safety); a hung one is killed and the founder is told", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await tickAt(w, "05:40"); assert.equal(alive(w, 0), true, "40 min is inside p95 30 + safety 10 from 05:03");
    await tickAt(w, "05:44"); await tickAt(w, "05:45");
    assert.equal(alive(w, 0), false);
    assert.match(w.sent().at(-1), /^The video of the full draft failed to render: render exit 124: timed out after 40 min\./);
    assert.equal(renders(w).length, 1, "a timeout is not retried: it would only burn the same time again");
  } finally { await w.close(); }
});

// ---------- C: the last decision ----------

// the voice is 60 s long: the video plays for 62.4 s, so a decision counts from 78 s (62.4 + 15, rounded up) after it was delivered
const VOICE = { duration: 60, captions: [] };
async function deliveredPreview(w, extra = {}) { // preview finished and delivered at 05:05
  await toAwaiting(w);
  put(w, "full", "assets/voice.captions.json", VOICE);
  w.finishRender(0); await tickAt(w, "05:05");
  assert.equal(w.fk.videos.length, 1); assert.equal(w.day().render.video.min_s, 78);
  return extra;
}

test("C1: every story approved >= video length + 15 s after the video was delivered -> that exact video posts 5 minutes after the upload, /hold works; no second render; cut_auto logs the facts", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w);
    const mp4 = w.day().render.mp4_sha;
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(renders(w).length, 1, "the render that was delivered is the one that posts");
    assert.equal(w.day().cut.preview, true); assert.equal(w.day().render.mp4_sha, mp4);
    assert.equal(w.day().publish.when_ms, at("05:10") + 5 * 60e3);
    assert.equal(w.fp.posts[0].when, isoManila(at("05:15")));
    assert.ok(w.sent().some((t) => t === "Posting the full-draft video. Uploading; it will post at about 05:20. /hold to stop."), w.sent().join("|"));
    assert.ok(w.sent().some((t) => t.startsWith("Scheduled for 05:15. /hold until 05:14.")), "the /hold hint is always shown");
    assert.equal(w.fk.videos.length, 1, "the video is not sent again");
    const [ca] = events(w, "cut_auto");
    assert.equal(ca.cut_sha, w.day().cut.cut_sha); assert.equal(ca.mp4_sha256, mp4); assert.equal(ca.approver_telegram_id, null);
    assert.equal(ca.caption_sha256, w.day().cut.caption_sha); assert.equal(ca.gate_version, "0.2.0");
    assert.equal(ca.video_delivered_at, isoManila(at("05:05"))); assert.equal(ca.last_decision_at, isoManila(at("05:10")));
    assert.match(ca.reason, /^every story approved; video delivered 2026-12-07T05:05:00\+08:00, last decision 2026-12-07T05:10:00\+08:00; >= 78 s after delivery; lead 5 min$/);
    const sch = events(w, "scheduled")[0]; // the record of the post: the same file, caption, times
    assert.deepEqual([sch.cut_sha, sch.mp4_sha256, sch.caption_sha256, sch.scheduled_for, sch.video_delivered_at, sch.last_decision_at], [ca.cut_sha, mp4, ca.caption_sha256, isoManila(at("05:15")), ca.video_delivered_at, ca.last_decision_at]);
    assert.equal(w.fp.uploads.size, 1);
    assert.ok(existsSync(join(w.outRoot, D, "cut", `arq-daily-ai-news-${D}.mp4`)), "the video moved under the cut it posts for");
  } finally { await w.close(); }
});

test("C1: a fast last decision (before video length + 15 s) takes the 12-minute path with /hold, and says so in the log", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w);
    await decideAll(w, ALL, "05:06"); // 60 s after delivery: the video is 62 s long
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().cut.preview, false);
    assert.equal(w.day().publish.when_ms, at("05:06") + 12 * 60e3);
    assert.match(events(w, "cut_auto")[0].reason, /< 78 s after delivery.*lead 12 min$/);
    assert.equal(events(w, "cut_auto")[0].mp4_sha256, w.day().render.mp4_sha, "the file is the same, only the lead differs");
    assert.equal(w.fk.videos.length, 2, "the video is sent again with the notice");
    // exactly at the limit counts: 78 s
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w2);
    w2.clock.now = at("05:05") + 78e3 - 1; for (const i of [0, 1, 2, 3]) await w2.decide(w2.make(), i, "a"); await w2.make().tick();
    assert.equal(w2.day().cut.preview, false, "77.999 s: not yet");
  } finally { await w2.close(); }
  const w3 = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w3);
    w3.clock.now = at("05:05") + 78e3; for (const i of [0, 1, 2, 3]) await w3.decide(w3.make(), i, "a"); await w3.make().tick();
    assert.equal(w3.day().cut.preview, true, "78 s: counts");
  } finally { await w3.close(); }
});

test("C1: /hold works at T-90 s on the 5-minute path (not at T-30 s); the 12-minute path keeps its 2-minute limit", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w); await decideAll(w, ALL, "05:10");
    assert.equal(w.day().publish.when_ms, at("05:15"));
    w.clock.set("05:13:30"); await w.text(w.make(), "/hold"); // T-90 s
    assert.equal(w.day().phase, "HELD"); assert.equal(w.fp.posts.length, 0, "the scheduled post was deleted");
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w2); await decideAll(w2, ALL, "05:10");
    w2.clock.set("05:14:30"); await w2.text(w2.make(), "/hold"); // T-30 s
    assert.equal(w2.day().phase, "SCHEDULED"); assert.match(w2.sent().at(-1), /Too late to cancel safely: the post goes live within 1 minute/);
  } finally { await w2.close(); }
  const w3 = await world({ leadMin: 12 });
  try {
    await toAwaiting(w3); await decideAll(w3, THREE, "05:10"); w3.finishRender(0); await tickAt(w3, "05:20");
    assert.equal(w3.day().publish.when_ms, at("05:32"));
    w3.clock.set("05:30:30"); await w3.text(w3.make(), "/hold"); // T-90 s, but not the preview path
    assert.equal(w3.day().phase, "SCHEDULED"); assert.match(w3.sent().at(-1), /within 2 minutes/);
  } finally { await w3.close(); }
});

test("C1/14: a red story in the cut ALWAYS takes the 12-minute path, even with the video delivered and a slow decision", async () => {
  const w = await world({ leadMin: 12, specs: [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }] });
  try {
    await deliveredPreview(w);
    w.clock.set("05:07"); await w.decide(w.make(), 0, "rq");
    w.clock.set("05:08"); await w.text(w.make(), `APPROVE RED ${w.day().stories[0].sid6}`); // 3 min after delivery: allowed
    assert.equal(w.day().stories[0].status, "APPROVED");
    await decideAll(w, [null, "a", "a", "a"], "05:12");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().cut.preview, false);
    assert.equal(w.day().publish.when_ms, at("05:12") + 12 * 60e3);
    assert.match(events(w, "cut_auto")[0].reason, /red story in the cut.*lead 12 min$/);
  } finally { await w.close(); }
});

test("14: the typed APPROVE RED waits for the video (still rendering / delivered < length + 15 s ago); a video that never arrives does not block it", async () => {
  const red = [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }];
  const w = await world({ leadMin: 12, specs: red });
  try {
    await toAwaiting(w); put(w, "full", "assets/voice.captions.json", VOICE);
    await w.decide(w.make(), 0, "rq"); const sid = w.day().stories[0].sid6;
    await w.text(w.make(), `APPROVE RED ${sid}`);
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w.sent().at(-1), /still rendering/);
    w.finishRender(0); await tickAt(w, "05:04"); // delivered 05:04
    w.clock.set("05:05"); await w.text(w.make(), `APPROVE RED ${sid}`); // 60 s after
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w.sent().at(-1), /opens 18 s from now/);
    assert.equal(events(w, "red_confirm_typed").at(-1).result, "video_first");
    w.clock.set("05:05:19"); await w.text(w.make(), `APPROVE RED ${sid}`);
    assert.equal(w.day().stories[0].status, "APPROVED");
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12, specs: red });
  try { // the preview render fails: no video will arrive, the typed approval works as before and the post is on the 12-minute path
    await toAwaiting(w2); w2.finishRender(3); await tickAt(w2, "05:04");
    assert.ok(w2.day().render.failed);
    await w2.decide(w2.make(), 0, "rq"); await w2.text(w2.make(), `APPROVE RED ${w2.day().stories[0].sid6}`);
    assert.equal(w2.day().stories[0].status, "APPROVED");
  } finally { await w2.close(); }
  const w3 = await world({ leadMin: 12, specs: red });
  try { // failed uploads: the typed approval stays closed while tries are left (the video may still arrive) and opens once the gate GIVES UP (8 tries)
    await toAwaiting(w3); w3.fk.failVideo = 99; w3.finishRender(0);
    for (const t of ["05:04", "05:06", "05:11"]) await tickAt(w3, t); // spaced tries: 2 min, then 5 min after the previous failure
    assert.equal(w3.day().render.video_failures, 3); assert.ok(w3.sent().some((t) => t.startsWith("ALERT: the video of the full draft could not be sent 3 times")));
    await w3.decide(w3.make(), 0, "rq"); await w3.text(w3.make(), `APPROVE RED ${w3.day().stories[0].sid6}`);
    assert.equal(w3.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w3.sent().at(-1), /has not reached you yet/);
    for (const t of ["05:21", "05:41", "06:11", "06:41", "07:11"]) await tickAt(w3, t);
    assert.equal(w3.day().render.video_failures, 8);
    await w3.decide(w3.make(), 0, "rq"); await w3.text(w3.make(), `APPROVE RED ${w3.day().stories[0].sid6}`); // (the first wait lapsed meanwhile)
    assert.equal(w3.day().stories[0].status, "APPROVED");
    await decideAll(w3, [null, "a", "a", "a"], "07:20");
    assert.equal(w3.day().cut.preview, false); assert.match(events(w3, "cut_auto")[0].reason, /no video delivered.*lead 12 min$/);
  } finally { await w3.close(); }
});

test("C1: the video on disk must still be the one the founder watched (mp4_sha bound), else nothing posts", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    writeFileSync(join(w.outRoot, D, "full", `arq-daily-ai-news-${D}.mp4`), "swapped after the founder watched it");
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.match(w.day().reason, /preview video changed on disk/);
    assert.equal(w.fp.postCount, 0);
  } finally { await w.close(); }
});

test("C2: some rejected, enough approved -> the subset is cut and rendered by itself; post = upload done + 12 min with /hold, and the new video comes with the notice", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    await decideAll(w, THREE, "05:10");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, 2);
    assert.equal(w.day().render.dir, "cut"); assert.equal(w.day().cut.preview, false); assert.equal(w.day().cut.full_match, false);
    assert.equal(existsSync(join(w.outRoot, D, "full", `arq-daily-ai-news-${D}.mp4`)), false, "the full-draft video is discarded");
    put(w, "cut", "heal.json", { fixes: [{ selector: "#s2-fv", from: 241, to: 218 }] });
    w.finishRender(0); await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.when_ms, at("05:40") + 12 * 60e3);
    assert.ok(w.sent().includes("Render done. Uploading; it will post at about 05:57. /hold to stop. (auto-fixed text size: #s2-fv 241->218px)"));
    assert.equal(w.fk.videos.length, 2); assert.equal(w.fk.videos[1].caption, "The video that will post. (auto-fixed text size: #s2-fv 241->218px)");
    const ca = events(w, "cut_auto").at(-1);
    assert.match(ca.reason, /3 of 4 approved/); assert.equal(ca.mp4_sha256, null);
  } finally { await w.close(); }
});

test("C2: the subset render is not started while the preview is still going: the preview is stopped, the cut renders", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, THREE, "05:10");
    assert.equal(alive(w, 0), false, "the preview is killed (it shows a story that will not post)");
    assert.equal(alive(w, 1), true);
  } finally { await w.close(); }
});

test("C3: every story approved but the video was not delivered yet -> wait for that render; post = upload done + 12 min with /hold; the video comes with the notice", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, 1, "the render already running is adopted, not restarted");
    assert.equal(w.day().cut.preview, false);
    assert.match(events(w, "cut_auto")[0].reason, /no video delivered; lead 12 min$/);
    w.finishRender(0); await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.when_ms, at("05:40") + 12 * 60e3);
    assert.ok(w.sent().includes("Render done. Uploading; it will post at about 05:57. /hold to stop."));
    assert.equal(w.fk.videos.length, 1); assert.equal(w.fk.videos[0].caption, "The video that will post.");
  } finally { await w.close(); }
});

test("C4: fewer than min_approved -> the day is closed as skipped with a final message (no card, no reminders), the preview render is stopped", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, ["a", "a", "r", "r"], "05:10");
    assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER"); assert.equal(w.day().reason, "only 2 approved, 3 needed");
    assert.equal(alive(w, 0), false); assert.equal(w.day().render, null); assert.equal(renders(w).length, 1);
    assert.equal(events(w, "skipped").length, 1);
  } finally { await w.close(); }
});

// ---------- D: undo ----------

test("D: undo after the gate cut (render running) goes back to deciding: a render made for the cut stops, the preview keeps going, the day can be re-decided", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, THREE, "05:10");
    assert.equal(w.day().render.dir, "cut");
    await w.decide(w.make(), 0, "u");
    assert.equal(w.day().phase, "AWAITING_APPROVAL"); assert.equal(w.day().stories[0].status, "PENDING");
    assert.equal(alive(w, 1), false, "the subset render is killed"); assert.equal(w.day().render, null); assert.equal(w.day().cut.void, true);
    await tickAt(w, "05:11");
    assert.equal(renders(w).length, 3, "a new preview of the full draft starts"); assert.equal(w.day().render.dir, "full");
    await w.decide(w.make(), 0, "a"); await tickAt(w, "05:12");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(w.day().render.dir, "cut", "re-decided: cut again");
  } finally { await w.close(); }
});

test("D: undo while the preview IS the render of the cut (all approved) leaves that render running; no restart", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "RENDERING");
    const pid = w.day().render.pid;
    await w.decide(w.make(), 3, "u");
    assert.equal(w.day().phase, "AWAITING_APPROVAL"); assert.equal(w.runner.status(pid).alive, true); assert.equal(w.day().render.pid, pid);
    await tickAt(w, "05:11"); assert.equal(renders(w).length, 1);
  } finally { await w.close(); }
});

test("D: undo after the preview video was promoted but before the upload: back to deciding, the preview (and its delivered video) stays valid; after the upload only /hold", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    w.fp.down = true; await decideAll(w, ALL, "05:10"); // the poster is unreachable: stuck in RENDERED before the upload
    assert.equal(w.day().phase, "RENDERED"); assert.equal(w.day().publish.upload_file ?? null, null);
    await w.decide(w.make(), 2, "u");
    assert.equal(w.day().phase, "AWAITING_APPROVAL"); assert.equal(w.day().publish, null);
    assert.equal(w.day().render.dir, "full"); assert.ok(w.day().render.video, "the delivered video is still the founder's reference");
    w.fp.down = false;
    await w.decide(w.make(), 2, "a"); await w.make().tick();
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().cut.preview, true); assert.equal(renders(w).length, 1);
    await w.decide(w.make(), 2, "u"); // after the upload
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(lastAnswer(w), "Decisions are closed for today");
    await w.text(w.make(), "/hold"); // the brake that remains
    assert.equal(w.day().phase === "HELD" || w.day().phase === "SCHEDULED", true);
  } finally { await w.close(); }
});

test("D: once the upload started, undo is refused with a pointer to /hold", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    const d = w.day();
    saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, phase: "RENDERED", render: { ...d.render, exit: 0, mp4_sha: "x" }, publish: { upload_file: "f.mp4", notified_at: 1 } });
    await w.decide(w.make(), 0, "u");
    assert.equal(w.day().phase, "RENDERED"); assert.equal(lastAnswer(w), "Already uploading: use /hold to stop the post");
  } finally { await w.close(); }
});

// ---------- E: story change / draft change ----------

test("E: the draft changed on disk after the cards -> the day closes safely and every render stops", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    appendFileSync(join(w.outRoot, D, "sources.txt"), "tampered\n");
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "EXPIRED"); assert.match(w.day().reason, /draft invalid/);
    assert.equal(alive(w, 0), false);
    assert.equal(w.fp.postCount, 0);
  } finally { await w.close(); }
});

test("E: the end of the day stops a render nobody can approve any more", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await tickAt(w, "23:59:59");
    assert.equal(w.day().phase, "EXPIRED"); assert.equal(alive(w, 0), false);
  } finally { await w.close(); }
});

// ---------- F: the closed loop for failures ----------

test("F: a failing preview is retried once by itself; the second failure tells the founder what failed, while they are still reviewing", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    writeLog(w, "voice 3/10\r\n\u001b[31mError: ffmpeg not found at C:\\Users\\ACER\\tools\\ffmpeg.exe\u001b[0m\nexiting\n");
    w.finishRender(1); await tickAt(w, "05:05");
    assert.equal(renders(w).length, 2, "one automatic retry"); assert.equal(w.day().auto_retries, 1);
    assert.ok(!w.sent().some((t) => t.startsWith("The video of the full draft failed")), "nothing to tell yet");
    w.finishRender(1); await tickAt(w, "05:06"); await tickAt(w, "05:07");
    assert.equal(renders(w).length, 2, "exactly one retry");
    const msg = w.sent().at(-1);
    assert.match(msg, /^The video of the full draft failed to render: render exit 1: Error: ffmpeg not found at ffmpeg\.exe\. /);
    assert.ok(msg.includes("Reply /rerender to try again."), msg); assert.ok(!msg.includes("C:\\"), "no full paths");
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    assert.equal(w.sent().filter((t) => t.startsWith("The video of the full draft failed")).length, 1, "told once");
  } finally { await w.close(); }
});

test("F: a failed HyperFrames check (exit 3) is not retried and names the story, the text and the hint", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    put(w, "full", "check-failed.json", { summary: "text_box_overflow in story 2 (#s2-fv) \"₱500B\": Shorten the text or reduce font-size" });
    w.finishRender(3); await tickAt(w, "05:05");
    assert.equal(renders(w).length, 1);
    assert.match(w.sent().at(-1), /render exit 3: check failed: text_box_overflow in story 2 \(#s2-fv\) "₱500B": Shorten the text or reduce font-size\./);
  } finally { await w.close(); }
});

test("F: a heal is mentioned in one line next to the video", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    put(w, "full", "heal.json", { fixes: [{ selector: "#s2-fv", from: 241, to: 218 }] });
    w.finishRender(0); await tickAt(w, "05:05");
    assert.match(w.fk.videos[0].caption, /\(auto-fixed text size: #s2-fv 241->218px\)/);
  } finally { await w.close(); }
});

test("F: /rerender during review restarts a failed preview; at most 2 a day; refused when nothing failed", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await w.text(w.make(), "/rerender"); assert.equal(w.sent().at(-1), "No failed render to retry.");
    for (const n of [1, 2]) {
      put(w, "full", "check-failed.json", { summary: "text_box_overflow in story 1" });
      w.finishRender(3); await tickAt(w, `05:0${4 + n}`);
      assert.ok(w.day().render.failed, "failed and told");
      const before = renders(w).length;
      await w.text(w.make(), "/rerender"); await tickAt(w, `05:0${6 + n}`);
      assert.equal(w.day().rerenders, n); assert.equal(renders(w).length, before + 1); assert.ok(!w.day().render.failed);
    }
    put(w, "full", "check-failed.json", { summary: "text_box_overflow in story 1" });
    w.finishRender(3); await tickAt(w, "05:20");
    await w.text(w.make(), "/rerender");
    assert.equal(w.sent().at(-1), "Already re-rendered 2 times today. Not trying again.");
    assert.ok(w.day().render.failed);
    assert.ok(!w.sent().filter((t) => t.startsWith("The video of the full draft failed")).at(-1).includes("/rerender"), "no hint once the cap is used");
  } finally { await w.close(); }
});

test("F: the cut's render fails twice -> RENDER_FAILED with what failed and how to retry; /rerender renders the same cut again, logged in the approver log", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE);
    writeLog(w, "starting\n\u001b[31mError: cannot open C:\\Users\\ACER\\out\\cut\\render\\index.html\u001b[0m\n");
    w.finishRender(1); await tickAt(w, "05:11");
    assert.equal(renders(w).length, 3, "preview + cut + the one automatic retry"); assert.equal(w.day().phase, "RENDERING");
    w.finishRender(1); await tickAt(w, "05:12"); await tickAt(w, "05:13");
    assert.equal(w.day().phase, "RENDER_FAILED");
    assert.equal(w.day().reason, "render exit 1: Error: cannot open index.html");
    const final = w.sent().find((t) => t.startsWith("No publish today: render failed"));
    assert.ok(final.startsWith("No publish today: render failed (render exit 1: Error: cannot open index.html). Reply /rerender to try again."), final);
    await w.text(w.make(), "/rerender");
    assert.equal(w.day().phase, "CUT_APPROVED"); assert.equal(w.day().rerenders, 1); assert.equal(w.day().finalized, false);
    await tickAt(w, "05:14");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, 4);
    const [rr] = events(w, "rerender");
    assert.equal(rr.cut_sha, w.day().cut.cut_sha); assert.match(rr.reason, /1 of 2/); assert.equal(rr.approver_telegram_id, 4242, "an approver action, not the gate's own line");
    w.finishRender(0); await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED");
  } finally { await w.close(); }
});

test("F: /rerender rules: wrong phase, changed cut, after midnight, cap of 2", async () => {
  // wrong phase
  let w = await world({ leadMin: 12 });
  try { await toAwaiting(w); await decideAll(w, THREE); await w.text(w.make(), "/rerender"); assert.equal(w.sent().at(-1), "No failed render to retry."); assert.equal(w.day().phase, "RENDERING"); } finally { await w.close(); }
  // the cut was edited after approval
  w = await world({ leadMin: 12 });
  try {
    await failedDay(w);
    appendFileSync(join(w.outRoot, D, "cut", "caption.txt"), "BUY CRYPTO\n");
    await w.text(w.make(), "/rerender");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(w.sent().at(-1), "Not re-rendering: the cut files changed since approval");
    assert.equal(events(w, "rerender").length, 0);
  } finally { await w.close(); }
  // an approval row that no longer matches
  w = await world({ leadMin: 12 });
  try {
    await failedDay(w);
    const d = w.day(); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, stories: d.stories.map((s, i) => (i === 0 ? { ...s, status: "REJECTED" } : s)) });
    await w.text(w.make(), "/rerender");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.match(w.sent().at(-1), /^Not re-rendering: /);
  } finally { await w.close(); }
  // after 23:59:59 of the gate day, also with the date given
  w = await world({ leadMin: 12 });
  try {
    await failedDay(w);
    w.clock.set("00:10", D2); await w.text(w.make(), "/rerender");
    assert.match(w.sent().at(-1), /^Too late: the gate day is over/); assert.equal(w.day().phase, "RENDER_FAILED");
    await w.text(w.make(), `/rerender ${D}`); assert.match(w.sent().at(-1), /^Too late/);
  } finally { await w.close(); }
  // the third manual re-render of a day
  w = await world({ leadMin: 12 });
  try {
    await failedDay(w);
    const d = w.day(); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, rerenders: 2 });
    await w.text(w.make(), "/rerender");
    assert.equal(w.sent().at(-1), "Already re-rendered 2 times today. Not trying again."); assert.equal(w.day().phase, "RENDER_FAILED");
    assert.ok(w.sent().find((t) => t.startsWith("No publish today: render failed")).includes("Reply /rerender"), "the first message (before the cap) offered it");
  } finally { await w.close(); }
});

test("F: /rerender names the day when both yesterday and today are failed; /rerender is in /help and RENDER_FAILED stays closed otherwise", async () => {
  assert.ok(HELP.includes("/rerender"));
  assert.deepEqual(DAY_TRANSITIONS.RENDER_FAILED, ["CUT_APPROVED"]);
  const w = await world({ leadMin: 12 });
  try {
    const mk = (date) => saveDay(dayPath(w.root, w.cfg.channel, date), { ...newDay({ date, channel: w.cfg.channel, lang: "en" }), phase: "RENDER_FAILED", finalized: true, reason: "render exit 1" });
    mk(D); mk(D2);
    w.clock.set("06:00", D2); await w.text(w.make(), "/rerender");
    assert.match(w.sent().at(-1), /^Both 2026-12-07 and 2026-12-08 are waiting/);
  } finally { await w.close(); }
});

test("F: a failed check is final for the day's automatic loop: exit 3 and exit 124 are never retried, others once, and only before 23:59:59 with a fresh approval", () => {
  const cfg = loadGateCfg();
  const R = (render, now, over = {}) => decide({ ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "RENDERING", cut: { approved_at: at("05:10") }, render: { started_at: at("05:10"), restarts: 0, ...render }, ...over }, now, cfg, {});
  assert.equal(R({ exit: 1 }, at("05:20")).do, "retry_render");
  assert.equal(R({ exit: 137 }, at("05:20")).do, "retry_render");
  for (const exit of [3, 124]) assert.equal(R({ exit }, at("05:20")).do, "fail", `exit ${exit}`);
  assert.equal(R({ exit: 1 }, at("05:20"), { auto_retries: 1 }).do, "fail");
  assert.equal(R({ exit: 1 }, at("23:59:59")).do, "fail", "the day is over");
  assert.equal(R({ exit: 1 }, at("12:00")).do, "fail", "approval older than render.max_age_h: not trusted to render again by itself");
  assert.equal(R({ exit: 1 }, at("05:20"), { auto_retries: 1 }).reason, "render exit 1");
});

// ---------- state machine details ----------

test("max_age_h applies to an approval whose render is not done; a finished render approved late is fine", () => {
  const cfg = loadGateCfg();
  const full = { dir: "full", cut_sha: "c1", exit: 0, restarts: 0 };
  const day = (render) => ({ ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "CUT_APPROVED", cut: { cut_sha: "c1", approved_at: at("05:10") }, render });
  assert.equal(decide(day({ ...full, mp4_sha: "m" }), at("20:00"), cfg, {}).do, "mark_rendered", "done render: no staleness");
  assert.equal(decide(day({ ...full, exit: null }), at("20:00"), cfg, {}).do, "reconfirm_cut", "unfinished: asked again");
  assert.equal(decide(day(null), at("20:00"), cfg, {}).do, "reconfirm_cut");
  assert.equal(decide(day({ ...full, exit: null }), at("05:30"), cfg, { renderAlive: true }).do, "adopt_render");
  assert.equal(decide(day({ ...full, failed: { reason: "render exit 3: check failed" } }), at("05:30"), cfg, {}).reason, "render exit 3: check failed");
  assert.equal(decide(day({ ...full, cut_sha: "other", exit: null }), at("05:30"), cfg, { otherRendering: true }).do, "noop", "a preview of another cut is not this cut's render: one render at a time");
  assert.equal(decide(day(null), at("05:30"), cfg, {}).do, "start_render");
});

test("transitions: undo can go back to deciding from the render phases, nothing else reopens RENDER_FAILED", () => {
  for (const p of ["CUT_APPROVED", "RENDERING", "RENDERED"]) assert.ok(DAY_TRANSITIONS[p].includes("AWAITING_APPROVAL"), p);
  assert.ok(DAY_TRANSITIONS.AWAITING_APPROVAL.includes("CUT_APPROVED"));
  assert.ok(!DAY_TRANSITIONS.SCHEDULED.includes("AWAITING_APPROVAL"));
});

// ---------- tg.sendVideo, config ----------

test("sendVideo: multipart, token never in an error, a file over 50 MB is refused before any upload", async () => {
  const token = "123456789:AAFakeTokenFakeTokenFakeToken_1";
  const dir = tmpDir(), file = join(dir, "v.mp4"); writeFileSync(file, "bytes");
  let seen;
  const ok = createTg({ token, fetchImpl: async (url, init) => { seen = { url, init }; return { json: async () => ({ ok: true, result: { message_id: 7, date: 1 } }) }; } });
  const r = await ok.sendVideo(42, file, { caption: "c" });
  assert.equal(r.last, 7); assert.ok(seen.init.body instanceof FormData); assert.equal(seen.init.body.get("chat_id"), "42"); assert.ok(seen.init.signal, "has a timeout");
  const boom = createTg({ token, tries: 1, fetchImpl: async (url) => { throw new Error(`connect failed to ${url}`); } });
  await assert.rejects(() => boom.sendVideo(42, file), (e) => !e.message.includes(token) && /sendVideo failed/.test(e.message) && !e.cause);
  const big = join(dir, "big.mp4"); writeFileSync(big, ""); truncateSync(big, 51 * 1024 * 1024);
  let called = false;
  await assert.rejects(() => createTg({ token, fetchImpl: async () => { called = true; } }).sendVideo(42, big), /50 MB/); assert.equal(called, false);
});

test("config: publish.lead_after_preview_min (default 5) must be at least 2 and lead_min stays at least 10", () => {
  const cfg = loadGateCfg();
  assert.equal(cfg.publish.lead_after_preview_min, 5); assert.doesNotThrow(() => assertSchedule(cfg));
  assert.throws(() => assertSchedule({ ...cfg, publish: { ...cfg.publish, lead_after_preview_min: 1 } }), /lead_after_preview_min/);
  assert.throws(() => assertSchedule({ ...cfg, publish: { ...cfg.publish, lead_min: 9 } }), /lead_min/);
});

// ---------- review fixes ----------

test("2: a 4xx answer to the create call is a definite refusal -> PUBLISH_FAILED and /retry works; a 5xx may hide a post -> never FAILED", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    w.fp.createStatus = 400; w.finishRender(0); await tickAt(w, "05:20");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.day().reason, /^the poster refused the post \(poster POST \/api\/post -> 400 .*\); nothing was created$/);
    assert.equal(w.fp.postCount, 0); assert.ok(w.sent().some((t) => t.startsWith("PUBLISH FAILED") && t.includes("Automatic retry 1 of 3")));
    w.fp.createStatus = 0; await w.text(w.make(), "/retry"); assert.equal(w.day().phase, "RENDERED");
    await tickAt(w, "05:21"); assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.postCount, 1);
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 });
  try {
    await toAwaiting(w2); await decideAll(w2, THREE, "05:10");
    w2.fp.createStatus = 500; w2.finishRender(0); await tickAt(w2, "05:20");
    const creates = () => w2.fp.calls.filter((c) => c === "POST /api/post").length;
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN", "a server error proves nothing: the post may exist; the poster does not list it, so the founder decides"); assert.equal(creates(), 1);
    for (const t of ["05:20:30", "05:21"]) await tickAt(w2, t); // inside the first 2 minutes the poster's empty list proves nothing yet
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN"); assert.equal(creates(), 1, "no second POST on later ticks");
    w2.fp.createStatus = 0; await w2.text(w2.make(), "/retry"); assert.match(w2.sent().at(-1), /Not retrying: the outcome is unconfirmed/);
    await w2.text(w2.make(), "/confirm-not-published"); assert.equal(w2.day().phase, "PUBLISH_FAILED");
    await w2.text(w2.make(), "/retry"); await tickAt(w2, "05:21:30");
    assert.equal(w2.day().phase, "SCHEDULED"); assert.equal(creates(), 2, "only after the founder said it does not exist");
  } finally { await w2.close(); }
});

test("3: Windows drive paths and UNC paths with spaces shrink to the file name in every error text", async () => {
  const { shortPaths, shortWinPaths, redactErr } = await import("../src/gate/text.mjs");
  const p = "C:\\Users\\ACER\\Documents\\AI Projects\\Daily AI News\\news\\out\\x.json";
  assert.equal(shortWinPaths(`ENOENT: cannot open '${p}' (code 2)`), "ENOENT: cannot open 'x.json' (code 2)");
  assert.equal(shortWinPaths(`failed at ${p}`), "failed at x.json");
  assert.equal(redactErr(`boom ${p}`), "boom x.json");
  assert.equal(shortWinPaths("see \\\\nas01\\share dir\\a b\\f.log"), "see f.log");
  assert.equal(shortWinPaths("fetch https://outlet.example/a/b failed; poster GET /api/posts -> 500"), "fetch https://outlet.example/a/b failed; poster GET /api/posts -> 500", "URLs and API paths stay");
  assert.equal(shortPaths("/home/a/b/c.mjs:3"), "c.mjs:3");
  assert.ok(!redactErr(p).includes("Users"));
});

test("3: an alert never carries a full path", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    const d = w.day(); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, render: { ...d.render, pid: 99999 }, cut: { cut_sha: "x" } });
    // an unreadable day file makes a step fail: its error reaches Telegram through redactErr
    for (const t of ["05:04", "05:05", "05:06"]) await tickAt(w, t);
    for (const t of w.sent()) assert.ok(!/[A-Za-z]:\\/.test(t), t.slice(0, 80));
  } finally { await w.close(); }
});

test("5: a video upload never blocks the gate: a tap and /status are answered while it is in flight; the result is applied afterwards", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); w.fk.videoDelay = 400;
    const g = w.make(); w.clock.set("05:05");
    const tick = g.rawTick();
    await new Promise((r) => setTimeout(r, 120)); // the upload is in flight
    assert.equal(w.fk.videos.length, 0);
    const t0 = Date.now(); await w.decide(g, 0, "a"); await w.text(g, "/status");
    assert.ok(Date.now() - t0 < 300, "answered without waiting for the upload");
    assert.equal(w.day().stories[0].status, "APPROVED");
    await tick; assert.equal(w.fk.videos.length, 0, "tick() returned while the upload was still going");
    await g.drain();
    assert.equal(w.fk.videos.length, 1); assert.ok(w.day().render.video.msg_id, "the result was applied after the upload");
    assert.equal(w.day().stories[0].status, "APPROVED", "the tap made in between survived the late write");
    await g.rawTick(); await g.drain(); assert.equal(w.fk.videos.length, 1, "never twice");
  } finally { await w.close(); }
  const { videoTimeoutMs } = await import("../src/gate/tg.mjs");
  assert.equal(videoTimeoutMs(1), 70e3); assert.equal(videoTimeoutMs(17 * 1048576), 230e3); assert.equal(videoTimeoutMs(48 * 1048576), 300e3, "capped");
  const dir = tmpDir(), f = join(dir, "v.mp4"); writeFileSync(f, "x");
  let calls = 0; const tg = createTg({ token: "123456789:AAFakeTokenFakeTokenFakeToken_1", fetchImpl: async () => { calls++; return { json: async () => ({ ok: false, error_code: 500, description: "x" }) }; }, sleep: async () => {} });
  await assert.rejects(() => tg.sendVideo(1, f)); assert.equal(calls, 1, "a single attempt");
});

test("6: the render log is read after the last run marker; '0 errors' lines are not failures; the runner writes the marker", async () => {
  const { lastLogLine, RUN_MARKER } = await import("../src/gate/renderinfo.mjs");
  const { createRunner } = await import("../src/gate/runner.mjs");
  const { EventEmitter } = await import("node:events");
  const { readFileSync } = await import("node:fs");
  const dir = tmpDir(), f = join(dir, "r.log");
  writeFileSync(f, `Error: the old run failed\n${RUN_MARKER} 2026-12-07T05:00:00Z\nchecking...\ncheck finished: 0 errors, 0 warnings\nFatal: ffmpeg crashed\nno errors left\n`);
  assert.equal(lastLogLine(f), "Fatal: ffmpeg crashed");
  writeFileSync(f, `Error: the old run failed\n${RUN_MARKER} 2026-12-07T05:00:00Z\nrendering\n0 errors\n`);
  assert.equal(lastLogLine(f), "0 errors", "the old run's error is not this run's (last line as a fallback)");
  assert.equal(lastLogLine(join(dir, "none.log")), null);
  const root = tmpDir();
  const runner = createRunner({ repoRoot: join(root, "app", "news"), root, outRoot: join(root, "out"), dataDir: join(root, "data"), spawnImpl: () => Object.assign(new EventEmitter(), { pid: 4242 }), srcEnv: { PATH: "x" } });
  runner.start("render", { date: D, cutDir: join(root, "out", D, "cut"), episodePath: "e.json" });
  runner.start("render", { date: D, cutDir: join(root, "out", D, "cut"), episodePath: "e.json" });
  assert.equal(readFileSync(join(root, "logs", `render-${D}.log`), "utf8").split(RUN_MARKER).length - 1, 2, "one marker per start");
});

test("7: /rerender clears the 5-minute path: a re-rendered video takes lead_min and is sent again", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await deliveredPreview(w);
    writeFileSync(join(w.outRoot, D, "full", `arq-daily-ai-news-${D}.mp4`), "swapped"); // the promote refuses: RENDER_FAILED with cut.preview set
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(w.day().cut.preview, true);
    await w.text(w.make(), "/rerender");
    assert.equal(w.day().phase, "CUT_APPROVED"); assert.equal(w.day().cut.preview, false); assert.equal(w.day().cut.preview_mp4_sha, null);
    await tickAt(w, "05:11"); assert.equal(renders(w).length, 2); assert.equal(w.day().render.dir, "cut");
    w.finishRender(0); await tickAt(w, "05:30");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.when_ms, at("05:30") + 12 * 60e3);
    assert.equal(w.fk.videos.length, 2, "the new video is sent");
  } finally { await w.close(); }
});

test("8: every story approved after the preview failed -> one fresh render (counted against the cap), not RENDER_FAILED; with the cap used, RENDER_FAILED", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); put(w, "full", "check-failed.json", { summary: "text_box_overflow in story 2" });
    w.finishRender(3); await tickAt(w, "05:04");
    assert.match(w.sent().at(-1), /^The video of the full draft failed to render: render exit 3: check failed: text_box_overflow in story 2\. You can keep deciding\. After your last decision the gate renders again by itself \(if you approve every story that counts as one \/rerender\)\. Reply \/rerender to try again\.$/);
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(w.day().render.dir, "cut"); assert.equal(renders(w).length, 2); assert.equal(w.day().rerenders, 1);
    assert.match(events(w, "rerender")[0].reason, /one fresh render \(1 of 2\)/);
    w.finishRender(0); await tickAt(w, "05:40"); assert.equal(w.day().phase, "SCHEDULED");
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 });
  try {
    await toAwaiting(w2); put(w2, "full", "check-failed.json", { summary: "text_box_overflow in story 2" });
    w2.finishRender(3); await tickAt(w2, "05:04");
    const d = w2.day(); saveDay(dayPath(w2.root, w2.cfg.channel, D), { ...d, rerenders: 2 });
    await decideAll(w2, ALL, "05:10"); await tickAt(w2, "05:11");
    assert.equal(w2.day().phase, "RENDER_FAILED"); assert.match(w2.day().reason, /^render exit 3: check failed/); assert.equal(renders(w2).length, 1);
  } finally { await w2.close(); }
});

test("10: at most ONE automatic retry per day in total, whatever /rerender did", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(1); await tickAt(w, "05:04"); // the preview is retried: the day's one automatic retry
    assert.equal(renders(w).length, 2); assert.equal(w.day().auto_retries, 1);
    await decideAll(w, THREE, "05:10"); assert.equal(renders(w).length, 3);
    w.finishRender(1); await tickAt(w, "05:11"); await tickAt(w, "05:12");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(renders(w).length, 3, "no second automatic retry");
    await w.text(w.make(), "/rerender"); await tickAt(w, "05:13"); assert.equal(renders(w).length, 4);
    w.finishRender(1); await tickAt(w, "05:14"); await tickAt(w, "05:15");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(renders(w).length, 4, "a manual re-render does not buy another automatic retry");
  } finally { await w.close(); }
});

test("11: the approved stories cannot be cut (buildCut throws) -> the founder is alerted at once and the day closes cleanly, nothing retried silently", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    w.templatesOverride = {}; // assemble() cannot build a caption/intro from these
    await decideAll(w, THREE, "05:10");
    assert.equal(w.day().phase, "EXPIRED"); assert.match(w.day().reason, /^draft invalid: the approved stories cannot be cut: /);
    assert.ok(w.sent().some((t) => t.startsWith("ALERT: draft invalid: the approved stories cannot be cut")), "alerted immediately");
    assert.equal(alive(w, 0), false); assert.equal(renders(w).length, 1);
  } finally { await w.close(); }
});

test("12: stale approval, integration: gate down past render.max_age_h -> the re-ask card, nothing renders before the tap, the tap starts the render", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    const d = w.day(); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, phase: "CUT_APPROVED", render: null }); // approved at 05:10, then the box went down before any render started
    const before = renders(w).length;
    await tickAt(w, "12:00");
    assert.equal(w.day().phase, "CUT_PROPOSED");
    const card = w.fk.sent.find((m) => m.text.startsWith("Approved at 05:10, now 12:00: still post?"));
    assert.ok(card && card.reply_markup.inline_keyboard[0][0].text === "Approve cut & render", "the card with the button");
    await tickAt(w, "12:30"); await tickAt(w, "13:00");
    assert.equal(renders(w).length, before, "nothing renders without the tap");
    await w.tapCut(w.make(), "ca"); await tickAt(w, "13:01");
    assert.equal(w.day().phase, "RENDERING"); assert.equal(renders(w).length, before + 1);
  } finally { await w.close(); }
});

test("13: a render that times out (exit 124) is not retried, and the message offers /rerender", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    await tickAt(w, "05:51"); await tickAt(w, "05:52"); // p95 30 + safety 10 from 05:10
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(w.day().reason, "render exit 124: timed out after 40 min");
    assert.equal(renders(w).length, 2, "no retry");
    assert.ok(w.sent().some((t) => t.startsWith("No publish today: render failed (render exit 124: timed out after 40 min). Reply /rerender to try again.")), w.sent().slice(-3).join("|"));
  } finally { await w.close(); }
});

test("15/16/17: the log and the Telegram texts state facts only (nothing claims the founder watched anything); the summary carries the log's final hash; the records hold the whole chain", async () => {
  const { verifyLog } = await import("../src/gate/approvals.mjs");
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    await deliveredPreview(w); await decideAll(w, ALL, "05:10");
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { id: "1_2" } };
    await tickAt(w, "05:16"); await tickAt(w, "05:17");
    assert.equal(w.day().phase, "PUBLISHED");
    const rows = readApprovals(approvalsPath(w.root, w.cfg.channel, D));
    for (const r of rows) assert.ok(!/watched|reviewed|\bsaw\b|\bseen\b/i.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 200));
    for (const t of w.sent()) assert.ok(!/watched|reviewed|\bsaw\b/i.test(t), t.slice(0, 120));
    for (const c of w.fk.videos) assert.ok(!/watched|reviewed|\bsaw\b/i.test(c.caption));
    assert.ok(!/watched|reviewed|\bsaw\b/i.test(JSON.stringify(w.day())), "state too");
    const sum = w.sent().find((t) => t.startsWith(`SUMMARY ${D}: PUBLISHED`));
    const v = verifyLog(approvalsPath(w.root, w.cfg.channel, D));
    assert.ok(sum.endsWith(`Approver log: ${v.lines} lines, final hash ${v.head}.`), sum);
    assert.match(v.head, /^[0-9a-f]{64}$/);
    // 17: one chain of facts for the cut
    const ca = rows.find((r) => r.event === "cut_auto"), sch = rows.find((r) => r.event === "scheduled");
    for (const f of ["cut_sha", "mp4_sha256", "caption_sha256", "gate_version", "video_delivered_at", "last_decision_at"]) assert.ok(ca[f], `cut_auto.${f}`);
    for (const f of ["cut_sha", "mp4_sha256", "caption_sha256", "gate_version", "video_delivered_at", "last_decision_at", "scheduled_for"]) assert.ok(sch[f], `scheduled.${f}`);
    assert.equal(sch.mp4_sha256, ca.mp4_sha256); assert.equal(sch.cut_sha, ca.cut_sha);
  } finally { await w.close(); }
});

// ---------- second review round ----------

test("2: an error in the background upload path never becomes an unhandled rejection; the founder is alerted and the gate keeps running", async () => {
  const seen = []; const onRej = (e) => seen.push(e); process.on("unhandledRejection", onRej);
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0);
    const log = approvalsPath(w.root, w.cfg.channel, D); // the approver log can no longer be written: applyVideo throws after recording the result
    renameSync(log, `${log}.moved`); mkdirSync(log);
    const g = w.make(); w.clock.set("05:05");
    await g.rawTick(); await g.drain(); await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(seen, [], "nothing unhandled");
    assert.ok(w.sent().some((t) => t.startsWith("ALERT: sending the video of the full draft failed")), "alerted");
    await g.rawTick(); await g.drain(); // still alive: the next tick runs
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
  } finally { process.off("unhandledRejection", onRej); await w.close(); }
});

test("3: the typed APPROVE RED is refused when this day has no preview render (another day's render holds the machine), unless the preview failed or its upload failed 3 times", async () => {
  const red = [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }];
  const w = await world({ leadMin: 12, specs: red });
  try {
    const yesterday = "2026-12-06", { pid } = w.runner.start("render", { date: yesterday });
    saveDay(dayPath(w.root, w.cfg.channel, yesterday), { ...newDay({ date: yesterday, channel: w.cfg.channel, lang: "en" }), phase: "RENDERING", render: { pid, started_at: at("04:30"), exit: null, restarts: 0, mp4_sha: null } });
    await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03");
    assert.equal(w.day().phase, "AWAITING_APPROVAL"); assert.equal(w.day().render, null, "no preview: the machine is busy");
    await w.decide(w.make(), 0, "rq"); await w.text(w.make(), `APPROVE RED ${w.day().stories[0].sid6}`);
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w.sent().at(-1), /has not started rendering yet/);
    const d = w.day(); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, render: { dir: "full", failed: { reason: "render exit 1", notified: true } } });
    await w.text(w.make(), `APPROVE RED ${w.day().stories[0].sid6}`);
    assert.equal(w.day().stories[0].status, "APPROVED", "a failed preview will not deliver a video");
  } finally { await w.close(); }
});

test("4: a restart after a crash and a later exit 1 share the day's single automatic re-run: RENDER_FAILED, no retry", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    const d = w.day(); w.runner.kill(d.render.pid); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, render: { ...d.render, pid: 99999 } }); // the child died without an exit record
    await tickAt(w, "05:12");
    assert.equal(renders(w).length, 3, "restarted once"); assert.equal(w.day().auto_retries, 1);
    w.finishRender(1); await tickAt(w, "05:13"); await tickAt(w, "05:14");
    assert.equal(w.day().phase, "RENDER_FAILED"); assert.equal(renders(w).length, 3, "no retry after the restart");
  } finally { await w.close(); }
  const w2 = await world({ leadMin: 12 }); // and the other way round
  try {
    await toAwaiting(w2); await decideAll(w2, THREE, "05:10");
    w2.finishRender(1); await tickAt(w2, "05:11"); assert.equal(w2.day().auto_retries, 1);
    const d = w2.day(); saveDay(dayPath(w2.root, w2.cfg.channel, D), { ...d, render: { ...d.render, pid: 99999 } });
    await tickAt(w2, "05:12"); await tickAt(w2, "05:13");
    assert.equal(w2.day().phase, "RENDER_FAILED"); assert.equal(w2.day().reason, "render died twice");
  } finally { await w2.close(); }
});

test("5: a day closed before any decision has no approver log: the summary says 0 lines, not DAMAGED", async () => {
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    saveDay(dayPath(w.root, w.cfg.channel, D), { ...newDay({ date: D, channel: w.cfg.channel, lang: "en" }), phase: "SKIPPED_PREFLIGHT", reason: "preflight failed: poster down", finalized: true }); // no decision was ever logged
    await tickAt(w, "05:10");
    const sum = w.sent().find((t) => t.startsWith(`SUMMARY ${D}`));
    assert.ok(sum && sum.endsWith("Approver log: 0 lines."), sum); assert.ok(!sum.includes("DAMAGED"));
  } finally { await w.close(); }
});

test("6: a second sendVideo cannot start until the first one's result is recorded", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); w.fk.videoDelay = 250; w.clock.set("05:05");
    const g = w.make(), g2 = w.make();
    await g.rawTick(); await new Promise((r) => setTimeout(r, 60));
    await g.rawTick(); await g.rawTick(); // the upload is in flight: nothing new starts
    await g.drain();
    assert.equal(w.fk.videos.length, 1);
    void g2;
  } finally { await w.close(); }
});

test("8: the delivery time in the red-approval reply is in PHT", async () => {
  const red = [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }];
  const w = await world({ leadMin: 12, specs: red });
  try {
    await toAwaiting(w); put(w, "full", "assets/voice.captions.json", VOICE); w.finishRender(0); await tickAt(w, "05:04");
    await w.decide(w.make(), 0, "rq"); w.clock.set("05:05"); await w.text(w.make(), `APPROVE RED ${w.day().stories[0].sid6}`);
    assert.match(w.sent().at(-1), /^The video of the full draft was delivered at 05:04:00 PHT\./);
  } finally { await w.close(); }
});

// ---------- final check ----------

test("summary: a missing approver log is 'DAMAGED (missing)' once decisions were logged; '0 lines' only for a day that never got to a decision", async () => {
  const { rmSync } = await import("node:fs");
  const w = await world({ leadMin: 12 }); w.withSummary = true;
  try {
    await toAwaiting(w); await decideAll(w, ["a", "a", "r", "r"], "05:10"); // closes the day: two decisions are in the log
    const log = approvalsPath(w.root, w.cfg.channel, D);
    assert.ok(existsSync(log));
    const d = w.day(); rmSync(log); saveDay(dayPath(w.root, w.cfg.channel, D), { ...d, summary_sent: null, finalized: true });
    await tickAt(w, "05:11");
    const sum = w.sent().filter((t) => t.startsWith(`SUMMARY ${D}`)).at(-1);
    assert.ok(sum.endsWith("Approver log DAMAGED (missing)."), sum); assert.ok(!sum.includes("0 lines"));
  } finally { await w.close(); }
  for (const phase of ["SKIPPED_PREFLIGHT", "SKIPPED_MISSED_START", "SKIPPED_PIPELINE"]) {
    const w2 = await world({ leadMin: 12 }); w2.withSummary = true;
    try {
      saveDay(dayPath(w2.root, w2.cfg.channel, D), { ...newDay({ date: D, channel: w2.cfg.channel, lang: "en" }), phase, reason: "x", finalized: true });
      await tickAt(w2, "05:10");
      assert.ok(w2.sent().find((t) => t.startsWith(`SUMMARY ${D}`)).endsWith("Approver log: 0 lines."), phase);
    } finally { await w2.close(); }
  }
  const w3 = await world({ leadMin: 12 }); w3.withSummary = true; // a skipped day that DID get a decision is not 'never decided'
  try {
    await toAwaiting(w3); await w3.decide(w3.make(), 0, "a");
    const d = w3.day(); saveDay(dayPath(w3.root, w3.cfg.channel, D), { ...d, phase: "SKIPPED_PIPELINE", finalized: true });
    rmSync(approvalsPath(w3.root, w3.cfg.channel, D)); await tickAt(w3, "05:11");
    assert.ok(w3.sent().filter((t) => t.startsWith(`SUMMARY ${D}`)).at(-1).endsWith("Approver log DAMAGED (missing)."));
  } finally { await w3.close(); }
});

test("a post adopted after a lost response is flagged adopted, and a throwing logger cannot cause an unhandled rejection", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); await decideAll(w, THREE, "05:10");
    w.failPoster = "after_create"; w.finishRender(0); await tickAt(w, "05:20");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.adopted, true); assert.ok(w.day().publish.adopted_after_error);
  } finally { await w.close(); }
  const seen = []; const onRej = (e) => seen.push(e); process.on("unhandledRejection", onRej);
  const w2 = await world({ leadMin: 12 });
  try {
    await toAwaiting(w2); w2.finishRender(0);
    const log = approvalsPath(w2.root, w2.cfg.channel, D); renameSync(log, `${log}.moved`); mkdirSync(log); // applyVideo throws ...
    const g = w2.make(); w2.clock.set("05:05");
    w2.logs = { push() { throw new Error("the logger broke"); }, filter: () => [] }; // ... and so does the logger the failure report uses
    await g.rawTick(); await g.drain(); await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(seen, [], "nothing unhandled");
    assert.ok(w2.sent().some((t) => t.startsWith("ALERT: sending the video of the full draft failed")), "the founder still hears about it");
  } finally { process.off("unhandledRejection", onRej); await w2.close(); }
});

test("2026-12-10: a real clock (ms past the second) — the 5-minute path posts; the re-check does not delete the gate's own post", async () => {
  const w = await world({ leadMin: 12 });
  try {
    w.clock.jitter = 437;
    await deliveredPreview(w);
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(w.day().publish.when_ms % 1000, 0, "the post time is whole seconds, as the poster keeps it");
    for (const t of ["05:11", "05:12", "05:13", "05:14"]) await tickAt(w, t);
    assert.equal(w.day().phase, "SCHEDULED", w.day().phase_reason ?? "");
    assert.equal(w.fp.posts.length, 1); assert.equal(w.fp.posts[0].status, "scheduled", "the post is still there");
  } finally { await w.close(); }
});
