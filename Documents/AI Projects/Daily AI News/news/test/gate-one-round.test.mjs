// One review round: the full draft renders while the founder reviews, the last story decision cuts and renders by itself.
// Branches of the last decision, undo, story change, and the closed loop for render failures (retry once, /rerender, clear messages).
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync, mkdirSync, truncateSync, existsSync } from "node:fs";
import { join } from "node:path";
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
const put = (w, dir, name, content) => { mkdirSync(stage(w, dir), { recursive: true }); writeFileSync(join(stage(w, dir), name), typeof content === "string" ? content : JSON.stringify(content)); };
async function toAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); }
const decideAll = async (w, acts, hhmm = "05:10") => { w.clock.set(hhmm); for (const [i, a] of acts.entries()) await w.decide(w.make(), i, a); await w.make().tick(); };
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

test("C1: every story approved and the video was delivered -> that exact video posts 2 minutes after the upload; no second render; the gate logs cut_auto with both hashes", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w); w.finishRender(0); await tickAt(w, "05:05");
    assert.equal(w.fk.videos.length, 1);
    const mp4 = w.day().render.mp4_sha;
    await decideAll(w, ALL, "05:10");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(renders(w).length, 1, "the render the founder watched is the one that posts");
    assert.equal(w.day().cut.preview, true); assert.equal(w.day().render.mp4_sha, mp4);
    assert.equal(w.day().publish.when_ms, at("05:10") + 2 * 60e3);
    assert.equal(w.fp.posts[0].when, isoManila(at("05:12")));
    assert.ok(w.sent().some((t) => t.startsWith("Approved video. Uploading; it will post at about 05:17.") && !t.includes("/hold")), w.sent().join("|"));
    assert.equal(w.fk.videos.length, 1, "the video is not sent again");
    const [ca] = events(w, "cut_auto");
    assert.equal(ca.cut_sha, w.day().cut.cut_sha); assert.equal(ca.mp4_sha256, mp4); assert.equal(ca.approver_telegram_id, null);
    assert.ok(existsSync(join(w.outRoot, D, "cut", `arq-daily-ai-news-${D}.mp4`)), "the video moved under the cut it posts for");
  } finally { await w.close(); }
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
    assert.equal(w.fk.videos.length, 2);
    assert.match(w.fk.videos[1].caption, /^Render done\. Uploading; it will post at about 05:57\. \/hold to stop\. \(auto-fixed text size: #s2-fv 241->218px\)$/);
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
    assert.match(events(w, "cut_auto")[0].reason, /not delivered yet/);
    w.finishRender(0); await tickAt(w, "05:40");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.when_ms, at("05:40") + 12 * 60e3);
    assert.equal(w.fk.videos.length, 1); assert.match(w.fk.videos[0].caption, /^Render done\. Uploading; it will post at about 05:57\. \/hold to stop\./);
  } finally { await w.close(); }
});

test("C4: fewer than min_approved -> the day is skipped as before (Skip day / Undo card), no cut, the preview render is stopped", async () => {
  const w = await world({ leadMin: 12 });
  try {
    await toAwaiting(w);
    await decideAll(w, ["a", "a", "r", "r"], "05:10");
    assert.equal(w.day().phase, "CUT_PROPOSED"); assert.equal(w.day().cut.skip, true);
    assert.equal(alive(w, 0), false); assert.equal(w.day().render, null);
    await w.tapCut(w.make(), "cx");
    assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER"); assert.equal(renders(w).length, 1);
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
    assert.equal(renders(w).length, 2, "one automatic retry"); assert.equal(w.day().render.retries, 1);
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
  assert.equal(R({ exit: 1, retries: 1 }, at("05:20")).do, "fail");
  assert.equal(R({ exit: 1 }, at("23:59:59")).do, "fail", "the day is over");
  assert.equal(R({ exit: 1 }, at("12:00")).do, "fail", "approval older than render.max_age_h: not trusted to render again by itself");
  assert.equal(R({ exit: 1, retries: 1 }, at("05:20")).reason, "render exit 1");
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

test("config: publish.lead_after_preview_min must be at least 1 and lead_min stays at least 10", () => {
  const cfg = loadGateCfg();
  assert.equal(cfg.publish.lead_after_preview_min, 2); assert.doesNotThrow(() => assertSchedule(cfg));
  assert.throws(() => assertSchedule({ ...cfg, publish: { ...cfg.publish, lead_after_preview_min: 0 } }), /lead_after_preview_min/);
  assert.throws(() => assertSchedule({ ...cfg, publish: { ...cfg.publish, lead_min: 9 } }), /lead_min/);
});
