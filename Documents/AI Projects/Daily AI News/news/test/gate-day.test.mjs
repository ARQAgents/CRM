import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { world, tickAt, ME, D, at, SPECS4 } from "./helpers/gate-world.mjs";
import { verifyLog, approvalsPath } from "../src/gate/approvals.mjs";
import { seenRows } from "../src/ledger.mjs";
import { ROOT } from "../src/config.mjs";

const states = (w) => Object.fromEntries(w.ledger().map((r) => [r.id, r.state]));
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

// Drive the clock 30 s at a time, restarting the gate on every step.
async function until(w, endHHMM, onStep = async () => {}) {
  const end = at(endHHMM);
  while (w.clock.now < end) { const g = w.make(); await onStep(g, w.clock.now); await g.tick(); w.clock.now += 30e3; }
}

test("acc 5,6,7,8,10,11,12,15: a full mocked day with a restart before every tick, then takedown", async () => {
  const w = await world();
  try {
    const seen = new Set();
    const phaseLog = [];
    let g;
    const step = async (hhmm) => { g = await tickAt(w, hhmm); const p = w.day()?.phase; if (p && phaseLog.at(-1) !== p) phaseLog.push(p); return p; };
    // 04:50-04:54 nothing happens
    await until(w, "04:55");
    assert.equal(w.day(), null);
    await until(w, "05:00");
    assert.equal(w.day().phase, "IDLE"); assert.equal(w.runner.started.length, 0);
    assert.equal(await step("05:00"), "GATHERING");
    assert.equal(w.runner.started.length, 1);
    assert.deepEqual(w.runner.started[0].args.lang, "en"); // --lang always comes from config
    for (const t of ["05:01", "05:02"]) await step(t);
    assert.equal(w.runner.started.length, 1, "restart while gathering must not run the pipeline again");
    w.finishPipeline(0);
    assert.equal(await step("05:03"), "AWAITING_APPROVAL"); // cards go out as soon as DRAFTED
    const afterCards = w.sent().length;
    assert.equal(afterCards, 4 * 2 + 2); // 4 x (card + evidence) + dropped digest + caption preview
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 1, "the preview render of the full draft starts with the cards");
    await until(w, "05:10");
    assert.equal(w.sent().length, afterCards, "restarts must not resend cards");
    const log0 = approvalsPath(w.root, w.cfg.channel, D);
    assert.equal(verifyLog(log0).ok, true);

    // founder: approve 0,1,2, reject 3
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r");
    assert.deepEqual(w.day().stories.map((s) => s.status), ["APPROVED", "APPROVED", "APPROVED", "REJECTED"]);
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    assert.equal(await step("05:12"), "RENDERING"); // the last decision cuts and renders by itself: no cut tap
    const nSent = w.fk.sent.length;
    await until(w, "05:15"); assert.equal(w.fk.sent.length, nSent, "nothing is sent twice");
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 2, "preview (killed, a story was rejected) + the cut"); // acc 7
    assert.equal(await step("05:16"), "RENDERING");
    const cutDir = join(w.outRoot, D, "cut");
    const cutEp = JSON.parse(readFileSync(join(cutDir, "episode.json"), "utf8"));
    assert.equal(cutEp.stories.length, 3);
    for (const t of ["05:17", "05:18"]) await step(t);
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 2, "live render is not started twice by restarts");
    w.finishRender(0);
    await step("05:20");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(w.fp.postCount, 1);
    const post = w.fp.posts[0];
    assert.deepEqual(post.platforms, ["facebook"]);
    assert.equal(post.when, "2026-12-07T07:00:00+08:00");
    assert.equal(post.caption, readFileSync(join(cutDir, "caption.txt"), "utf8")); // the approved caption, byte for byte
    assert.equal(post.page, "page123");
    await until(w, "06:59");
    assert.equal(w.fp.postCount, 1, "no duplicate post across restarts");
    assert.ok(w.day().publish.recheck_at, "06:55 re-check ran");
    assert.equal(w.day().phase, "SCHEDULED");
    w.fp.posts[0].status = "done"; w.fp.posts[0].results = { facebook: { id: "123_456" } };
    await until(w, "07:02");
    assert.equal(w.day().phase, "PUBLISHED");
    await tickAt(w, "07:03");
    assert.equal(w.day().finalized, true);
    assert.deepEqual(states(w), { [w.draft.ids[0]]: "published", [w.draft.ids[1]]: "published", [w.draft.ids[2]]: "published", [w.draft.ids[3]]: "blocked" });
    const final = w.sent().at(-1);
    assert.ok(final.startsWith(`PUBLISHED ${D}`) && final.includes("123_456"));
    const v = verifyLog(log0);
    assert.equal(v.ok, true); assert.ok(final.includes(v.head), "log head goes off-box with the result");
    const evs = readFileSync(log0, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual([...new Set(evs.map((e) => e.event))].sort(), ["approve", "card_sent", "cut_auto", "published", "reject", "render_start", "request_sent", "scheduled", "state"]);
    const ca = evs.find((e) => e.event === "cut_auto");
    assert.equal(ca.approver_telegram_id, null, "the gate wrote it by itself"); assert.ok(ca.cut_sha && ca.draft_episode_sha && ca.cut_sha !== ca.draft_episode_sha);
    for (const e of evs.filter((x) => x.event === "approve")) assert.ok(e.story_id && e.text_sha256 && e.archive_sha256 && e.ts_utc && e.ts_pht);

    // acc 15: the bot token is in no file and no log line
    for (const f of walk(w.root)) assert.ok(!readFileSync(f).includes(w.fk.token), f);
    assert.ok(!JSON.stringify(w.logs).includes(w.fk.token));
    // acc 12: takedown
    w.clock.set("09:00");
    await w.text(w.make(), `/takedown ${D} wrong name in story 2`);
    assert.equal(w.day().phase, "TAKEN_DOWN");
    const tj = JSON.parse(readFileSync(join(w.outRoot, D, "takedown.json"), "utf8"));
    assert.equal(tj.requests[0].reason, "wrong name in story 2"); assert.equal(tj.requests[0].story_ids.length, 3);
    assert.deepEqual(states(w), { [w.draft.ids[0]]: "taken_down", [w.draft.ids[1]]: "taken_down", [w.draft.ids[2]]: "taken_down", [w.draft.ids[3]]: "blocked" });
    assert.ok(existsSync(join(w.outRoot, D, "episode.json")) && existsSync(join(w.outRoot, D, "sources", `${w.draft.ids[0]}.json`)), "archive kept");
    assert.ok(readFileSync(log0, "utf8").includes('"event":"takedown"'));
    assert.equal(verifyLog(log0).ok, true);
    assert.deepEqual(seenRows(w.ledger(), "2027-01-05").map((r) => r.id).sort(), w.draft.ids.slice(0, 4).sort()); // still blocked 29 days later
    assert.deepEqual(seenRows(w.ledger(), "2027-01-07"), []); // and free after 30
    assert.ok(w.sent().at(-1).includes("Takedown recorded"));
  } finally { await w.close(); }
});

test("acc 5: no decision all day -> EXPIRED at 23:59:59 and not before, timeouts, no render, no poster call, notified, stories freed", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0);
    await until(w, "05:04");
    await w.decide(w.make(), 0, "a"); // one approved, the rest undecided
    const reminders = () => w.sent().filter((t) => t.startsWith("Reminder"));
    // restart the gate at every step: 10 min steps through the day (reminders must still be sent once each)
    for (let t = at("05:10"); t < at("23:59"); t += 10 * 60e3) { w.clock.now = t; await w.make().tick(); assert.equal(w.day().phase, "AWAITING_APPROVAL", new Date(t).toISOString()); }
    assert.equal(reminders().length, 6); // 06:30 09:00 12:00 17:00 21:00 23:00
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 1, "only the preview of the full draft");
    await tickAt(w, "23:59:58");
    assert.equal(w.day().phase, "AWAITING_APPROVAL", "one second before the end the approval window is still open");
    assert.equal(reminders().length, 6);
    await tickAt(w, "23:59:59");
    const d = w.day();
    assert.equal(d.phase, "EXPIRED");
    assert.deepEqual(d.stories.map((s) => s.status), ["APPROVED", "REJECTED_TIMEOUT", "REJECTED_TIMEOUT", "REJECTED_TIMEOUT"]);
    await tickAt(w, "23:59:59");
    assert.ok(w.sent().some((t) => t.startsWith("No publish today (timeout)")));
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 1);
    assert.equal(w.runner.status(w.runner.started.find((s) => s.kind === "render").pid).alive, false, "the preview render is killed with the day");
    assert.equal(w.fp.calls.length, 0);
    assert.ok(states(w) && Object.values(states(w)).every((s) => s === "rejected")); // freed, not blocked
    // a late tap after expiry changes nothing
    const before = JSON.stringify(w.day());
    await w.decide(w.make(), 1, "a", { nonce: "0000" });
    assert.equal(JSON.stringify(w.day()), before);
    const log = readFileSync(approvalsPath(w.root, w.cfg.channel, D), "utf8");
    assert.equal(log.split("\n").filter((l) => l.includes('"event":"timeout"')).length, 3);
    assert.ok(log.includes('"event":"expired"'));
    // summary goes out at the expiry, once
    await tickAt(w, "23:59:59");
    assert.equal(w.sent().filter((t) => t.startsWith(`SUMMARY ${D}`)).length, 0); // gate under test has no summary builder wired: see gate-daemon tests
  } finally { await w.close(); }
});

test("acc 11: restart after the end of day -> EXPIRED; a box that was down all day resumes the approval window if it is still open", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0);
    await tickAt(w, "05:03");
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    const n = w.fk.sent.length;
    await tickAt(w, "06:40"); // box was down from 05:03 to 06:40: the old 06:10 cutoff does not exist any more
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    assert.ok(w.fk.sent.length <= n + 2); // at most the one reminder and the notice that the preview render ran out of time (no render finishes in this world)
    await tickAt(w, "23:59:59"); // down until midnight
    assert.equal(w.day().phase, "EXPIRED");
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 1, "only the preview");
  } finally { await w.close(); }
});

test("acc 6: only 2 approved -> the day is skipped with no render, even if the founder confirms nothing", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    for (const i of [0, 1]) await w.decide(w.make(), i, "a");
    for (const i of [2, 3]) await w.decide(w.make(), i, "r");
    await tickAt(w, "05:10");
    assert.equal(w.day().phase, "SKIPPED_BY_FOUNDER", "closed by the gate: no card that lingers until the end of the day");
    assert.equal(w.day().reason, "only 2 approved, 3 needed");
    await tickAt(w, "05:11"); await tickAt(w, "06:31");
    assert.ok(w.sent().some((t) => t.startsWith("Today is skipped: only 2 approved, 3 needed. Nothing was posted.")), "a final message");
    assert.equal(w.sent().filter((t) => t.startsWith("Reminder")).length, 0, "no reminders");
    assert.equal(w.day().finalized, true);
    assert.equal(w.runner.started.filter((s) => s.kind === "render").length, 1, "only the preview, killed when it was clear nothing can post");
    assert.equal(w.runner.status(w.runner.started[1].pid).alive, false);
    assert.equal(w.fp.calls.length, 0);
    assert.deepEqual(Object.values(states(w)).sort(), ["blocked", "blocked", "rejected", "rejected"]);
  } finally { await w.close(); }
});

test("acc 7: the cut or the video changed after approval -> render/publish refused", async () => {
  for (const tamper of ["cut", "mp4"]) {
    const w = await world();
    try {
      await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
      for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
      await w.decide(w.make(), 3, "r");
      await tickAt(w, "05:05"); // every decision is in: the gate cuts and renders by itself
      const cutDir = join(w.outRoot, D, "cut");
      if (tamper === "cut") {
        appendFileSync(join(cutDir, "caption.txt"), "BUY CRYPTO\n");
        w.finishRender(0); await tickAt(w, "05:07");
        assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.day().reason, /changed after approval/);
      } else {
        w.finishRender(0);
        w.fp.down = true; await tickAt(w, "05:07"); // rendered, but the poster is unreachable: still RENDERED
        assert.equal(w.day().phase, "RENDERED");
        writeFileSync(join(cutDir, `arq-daily-ai-news-${D}.mp4`), "swapped video");
        w.fp.down = false;
        await tickAt(w, "05:30");
        assert.equal(w.day().phase, "PUBLISH_FAILED");
      }
      assert.equal(w.fp.postCount, 0);
    } finally { await w.close(); }
  }
});

test("acc 8: poster failure modes: unreachable never POSTs blind; lost response adopts the live post; /hold deletes; nothing is auto-confirmed after the grace period", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05"); await tickAt(w, "05:06");
    w.finishRender(0);
    w.fp.down = true;
    await tickAt(w, "05:20"); await tickAt(w, "05:21");
    assert.equal(w.day().phase, "RENDERED"); assert.equal(w.fp.postCount, 0);
    assert.ok(w.day().publish.last_error);
    w.fp.down = false;
    w.failPoster = "after_create"; // the POST succeeds but the gate never sees the response
    await tickAt(w, "05:22");
    assert.equal(w.fp.postCount, 1); assert.equal(w.day().phase, "RENDERED");
    await tickAt(w, "05:23");
    assert.equal(w.fp.postCount, 1, "the live post is adopted, not duplicated");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.day().publish.adopted, true);
    // /hold
    await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "HELD"); assert.equal(w.fp.posts.length, 0);
    assert.equal(states(w)[w.draft.ids[0]], "drafted"); // approved stories stay seen
    await tickAt(w, "05:24");
    assert.ok(w.sent().at(-1).startsWith("Held"));
    assert.deepEqual(states(w)[w.draft.ids[3]], "blocked");
  } finally { await w.close(); }

  const w2 = await world();
  try {
    await until(w2, "05:01"); w2.finishPipeline(0); await tickAt(w2, "05:03");
    for (const i of [0, 1, 2]) await w2.decide(w2.make(), i, "a");
    await w2.decide(w2.make(), 3, "r"); await tickAt(w2, "05:05"); await w2.tapCut(w2.make(), "ca"); await tickAt(w2, "05:06");
    w2.finishRender(0); await tickAt(w2, "05:20");
    assert.equal(w2.day().phase, "SCHEDULED");
    w2.clock.set("07:00:05"); const g = w2.make(); await g.tick();
    await w2.text(g, "/hold"); assert.equal(w2.day().phase, "SCHEDULED"); assert.ok(w2.sent().at(-1).includes("Too late"));
    // the poster never publishes it: the gate stops after the grace period (07:30), nothing auto-publishes, /retry is refused
    await until(w2, "07:31");
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN"); assert.match(w2.day().reason, /grace period/); // unconfirmed: the post may be live
    await w2.text(w2.make(), "/retry");
    assert.equal(w2.day().phase, "PUBLISH_UNKNOWN"); assert.ok(w2.sent().at(-1).includes("unconfirmed"));
    assert.equal(w2.fp.postCount, 1);
  } finally { await w2.close(); }
});

test("acc 8: a publish failure inside the retry window can be retried once with /retry", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r"); await tickAt(w, "05:05"); await tickAt(w, "05:06");
    w.finishRender(0); await tickAt(w, "05:20");
    w.fp.posts[0].status = "failed";
    await tickAt(w, "07:00:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED");
    await tickAt(w, "07:01");
    assert.ok(w.sent().at(-1).startsWith("PUBLISH FAILED"));
    await w.text(w.make(), "/retry");
    assert.equal(w.day().phase, "RENDERED");
    await tickAt(w, "07:02");
    assert.equal(w.day().phase, "SCHEDULED");
    assert.equal(w.fp.postCount, 2); // the failed one is not adopted: it is not live
    assert.equal(w.fp.posts.at(-1).when, "2026-12-07T07:03:00+08:00");
  } finally { await w.close(); }
});

test("acc 9: preflight failure, pipeline failure and a missed start each alert and skip the day", async () => {
  let w = await world();
  try {
    w.preflight = async () => ({ ok: false, detail: "poster down" });
    await tickAt(w, "04:55"); await tickAt(w, "04:56");
    assert.equal(w.day().phase, "SKIPPED_PREFLIGHT"); assert.ok(w.sent().at(-1).includes("poster down"));
    await tickAt(w, "05:01"); assert.equal(w.runner.started.length, 0);
  } finally { await w.close(); }
  w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(5);
    await tickAt(w, "05:02"); await tickAt(w, "05:03");
    assert.equal(w.day().phase, "SKIPPED_PIPELINE"); assert.ok(w.sent().at(-1).includes("exit 5"));
  } finally { await w.close(); }
  w = await world({ start: "05:31" });
  try {
    await tickAt(w, "05:31"); await tickAt(w, "05:32");
    assert.equal(w.day().phase, "SKIPPED_MISSED_START"); assert.equal(w.runner.started.length, 0);
    assert.ok(w.sent().at(-1).includes("did not start"));
  } finally { await w.close(); }
  w = await world();
  try { // a pipeline that outlives its timeout is killed and the day skipped
    await tickAt(w, "05:00"); await tickAt(w, "05:01");
    await tickAt(w, "05:21"); await tickAt(w, "05:22");
    assert.equal(w.day().phase, "SKIPPED_PIPELINE");
  } finally { await w.close(); }
});

test("acc 1: another account changes nothing and is logged by id only", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    const before = JSON.stringify(w.day()), n = w.fk.sent.length, answers = w.fk.answers.length;
    const g = w.make(), s = w.day().stories[0];
    await w.tap(g, `v1:a:${s.sid6}:${s.story_sha.slice(0, 6)}:${s.nonce}`, s.card_msg_ids.b, 999);
    await w.text(g, "/skip", 999); await w.text(g, "APPROVE RED abcdef", 999);
    assert.equal(JSON.stringify(w.day()), before); assert.equal(w.fk.sent.length, n); assert.equal(w.fk.answers.length, answers);
    assert.deepEqual(w.logs.filter((l) => l.evt === "unauthorized").map((l) => l.from_id), [999, 999, 999]);
    assert.ok(!JSON.stringify(w.logs).includes("skip"));
  } finally { await w.close(); }
});

test("acc 3 in the gate: a red story needs the typed string; /pending resends with fresh nonces and kills the old buttons", async () => {
  const w = await world({ specs: [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }] });
  try {
    await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03");
    const old = w.day().stories[0];
    assert.deepEqual(w.fk.sent.find((m) => m.message_id === old.card_msg_ids.b).reply_markup.inline_keyboard[0].map((b) => b.text), ["Reject", "Approve (type to confirm)"]);
    await w.decide(w.make(), 0, "a"); // plain approve forged
    assert.equal(w.day().stories[0].status, "PENDING");
    await w.decide(w.make(), 0, "rq");
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT", JSON.stringify(w.fk.answers.at(-1)) + JSON.stringify(w.logs.slice(-3)));
    assert.ok(w.sent().at(-1).includes(`APPROVE RED ${old.sid6}`));
    await w.text(w.make(), `APPROVE RED ${old.sid6.slice(0, 4)}`);
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT");
    await w.text(w.make(), `APPROVE RED ${old.sid6}`); // the video of the full draft is still rendering: the typed approval waits for it
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w.sent().at(-1), /still rendering/);
    w.finishRender(0); await tickAt(w, "05:04"); // delivered at 05:04
    await tickAt(w, "05:05"); await w.text(w.make(), `APPROVE RED ${old.sid6}`);
    assert.equal(w.day().stories[0].status, "RED_CONFIRM_WAIT"); assert.match(w.sent().at(-1), /^The video of the full draft was delivered at .* This approval opens \d+ s from now/);
    w.clock.set("05:09"); await w.text(w.make(), `APPROVE RED ${old.sid6}`); // its length + 15 s have passed
    assert.equal(w.day().stories[0].status, "APPROVED");
    const ev = readFileSync(approvalsPath(w.root, w.cfg.channel, D), "utf8");
    assert.ok(ev.includes(`"typed_text":"APPROVE RED ${old.sid6}"`));
    // /pending: the undecided stories get new messages and nonces; the old ones die
    const sentBefore = w.fk.sent.length;
    await w.text(w.make(), "/pending");
    const now = w.day().stories[1];
    assert.notEqual(now.card_msg_ids.b, 1001); assert.ok(w.fk.sent.length > sentBefore);
    const dead = await w.tap(w.make(), `v1:a:${now.sid6}:${now.story_sha.slice(0, 6)}:${now.nonce}`, 101 + 0); // some old message id
    assert.equal(w.day().stories[1].status, "PENDING");
    await w.decide(w.make(), 1, "a");
    assert.equal(w.day().stories[1].status, "APPROVED");
    void dead;
  } finally { await w.close(); }
});

test("restart mid card-send: only the missing cards go out (acc 11)", async () => {
  const w = await world();
  try {
    await until(w, "05:01"); w.finishPipeline(0);
    w.fk.failNext = 0;
    // let the first 3 messages through, then fail every send
    const origCalls = w.fk.calls;
    const g1 = w.make();
    const t = setInterval(() => { if (origCalls.filter((c) => c.method === "sendMessage").length >= 3) w.fk.rejectSend = "chat not found"; }, 1);
    w.clock.set("05:03"); await g1.tick(); clearInterval(t);
    const d = w.day();
    assert.equal(d.phase, "DRAFTED"); assert.ok(d.tg.request_sent_at);
    const have = w.fk.sent.length; assert.ok(have >= 3 && have < 10);
    w.fk.rejectSend = null;
    await tickAt(w, "05:04");
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    assert.equal(w.fk.sent.length, 10, "exactly 4 cards + 4 evidence + 1 digest + the caption preview, nothing duplicated");
    assert.equal(new Set(w.sent()).size, 10);
  } finally { await w.close(); }
});

test("a corrupt state file alerts and the gate does nothing for that day", async () => {
  const w = await world();
  try {
    await until(w, "05:01");
    const p = join(w.root, "gate", w.cfg.channel, `${D}.json`);
    writeFileSync(p, "{torn"); writeFileSync(`${p}.bak`, "also torn");
    const g = w.make(); w.clock.set("05:02"); await g.tick(); w.clock.set("05:03"); await g.tick();
    assert.equal(w.runner.started.length, 1); // only the original start
    assert.equal(w.sent().filter((t) => t.includes("corrupt")).length, 1);
  } finally { await w.close(); }
});

test("acc 15: .env is ignored by git and .env.example holds names only", () => {
  const r = spawnSync("git", ["check-ignore", "-q", ".env"], { cwd: ROOT });
  assert.equal(r.status, 0);
  const ex = readFileSync(join(ROOT, ".env.example"), "utf8");
  for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_APPROVER_ID", "ANTHROPIC_API_KEY"]) assert.match(ex, new RegExp(`^${name}=$`, "m"));
  assert.ok(!/=\S/.test(ex.replace(/^#.*$/gm, "")), "no values in .env.example");
});
