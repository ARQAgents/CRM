import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { manilaParts, manilaTime, buildSchedule, assertReviewWindow, isoManila } from "../src/gate/time.mjs";
import { decide } from "../src/gate/decide.mjs";
import { newDay, transition, setStory, saveDay, loadDay, acquireLock, DAY_TRANSITIONS } from "../src/gate/state.mjs";
import { loadGateCfg, D, at } from "./helpers/gate-cfg.mjs";

const cfg = loadGateCfg();
const tmp = () => mkdtempSync(join(tmpdir(), "gate-"));

test("acc14: Manila math is identical when the machine zone is UTC or UTC+7", () => {
  const code = `import {manilaParts,manilaTime,buildSchedule,isoManila} from ${JSON.stringify(new URL("../src/gate/time.mjs", import.meta.url).href)};
  const cfg=JSON.parse(process.argv[1]); const ms=Date.parse("2026-12-06T21:30:00Z");
  console.log(JSON.stringify({p:manilaParts(ms),t:manilaTime("2026-12-07","05:00"),s:buildSchedule("2026-12-07",cfg),i:isoManila(ms)}));`;
  const run = (TZ) => spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(cfg)], { env: { ...process.env, TZ }, encoding: "utf8" }).stdout;
  const utc = run("UTC"), bkk = run("Asia/Bangkok"), ny = run("America/New_York");
  assert.ok(utc.length > 20);
  assert.equal(utc, bkk); assert.equal(utc, ny);
  const o = JSON.parse(utc);
  assert.equal(o.p.date, "2026-12-07"); assert.equal(o.p.hhmm, "05:30"); // 21:30Z is already 05:30 the next day in Manila
  assert.equal(o.i, "2026-12-07T05:30:00+08:00");
});

test("schedule: cutoff is derived (06:15 at p95 30) and the review window is enforced", () => {
  const s = buildSchedule(D, cfg);
  assert.equal(s.cutoff, at("06:15"));
  assert.equal(s.renderStartNotAfter, at("06:25"));
  assert.deepEqual(s.reminders.map((r) => r.at), [at("06:00"), at("06:10")]);
  assert.ok(assertReviewWindow(cfg) >= 30);
  const slow = { ...cfg, render: { ...cfg.render, p95_min: 50 }, editor: { enabled: true } };
  assert.throws(() => assertReviewWindow(slow), /review window/);
  assert.equal(buildSchedule(D, slow).cutoff, at("05:55")); // derived, nothing typed
});

test("decide: no state -> create at 04:55, skip when missed past 05:30", () => {
  assert.equal(decide(null, at("04:54"), cfg).do, "noop");
  assert.equal(decide(null, at("04:55"), cfg).do, "create_day");
  assert.deepEqual(decide(null, at("05:31"), cfg), { do: "create_skip", to: "SKIPPED_MISSED_START", reason: "no state by start_not_after" });
});

test("decide: IDLE flow preflight -> pipeline -> missed start", () => {
  const d = newDay({ date: D, channel: "arq-en", lang: "en" });
  assert.equal(decide(d, at("04:55"), cfg).do, "preflight");
  const ok = { ...d, preflight: { ok: true } };
  assert.equal(decide(ok, at("04:59"), cfg).do, "noop");
  assert.equal(decide(ok, at("05:00"), cfg).do, "start_pipeline");
  assert.equal(decide(ok, at("05:30"), cfg).to, "SKIPPED_MISSED_START");
});

test("decide: GATHERING alive/timeout/exit/no-episode/draft", () => {
  const g = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "GATHERING", pipeline: { started_at: at("05:00"), pid: 9, exit: null } };
  assert.equal(decide(g, at("05:10"), cfg, { pipelineAlive: true }).do, "noop");
  assert.equal(decide(g, at("05:21"), cfg, { pipelineAlive: true }).do, "kill_pipeline");
  assert.equal(decide({ ...g, pipeline: { ...g.pipeline, exit: 2 } }, at("05:10"), cfg).to, "SKIPPED_PIPELINE");
  assert.equal(decide(g, at("05:10"), cfg, { draftReady: false }).to, "SKIPPED_PIPELINE");
  assert.equal(decide(g, at("05:10"), cfg, { draftReady: true }).do, "mark_drafted");
});

test("decide: approval phase cutoff, reminders, propose, red lapse", () => {
  const st = (status, extra = {}) => ({ sid6: "aaaaaa", status, ...extra });
  const d = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "AWAITING_APPROVAL", stories: [st("APPROVED"), st("PENDING", { sid6: "bbbbbb" })] };
  assert.equal(decide(d, at("05:50"), cfg).do, "noop");
  assert.deepEqual(decide(d, at("06:00"), cfg), { do: "remind", key: "T-15" });
  assert.equal(decide({ ...d, reminders_sent: ["T-15"] }, at("06:05"), cfg).do, "noop");
  assert.equal(decide({ ...d, reminders_sent: ["T-15"] }, at("06:10"), cfg).key, "T-5");
  assert.equal(decide(d, at("06:15"), cfg).do, "expire");
  assert.equal(decide({ ...d, stories: [st("APPROVED"), st("REJECTED", { sid6: "bbbbbb" })] }, at("05:50"), cfg).do, "propose_cut");
  const red = { ...d, stories: [st("RED_CONFIRM_WAIT", { red_wait: { wait_until: at("05:50") } })] };
  assert.equal(decide(red, at("05:49"), cfg).do, "noop");
  assert.equal(decide(red, at("05:51"), cfg).do, "red_wait_lapse");
});

test("decide: render and publish phases", () => {
  const base = { ...newDay({ date: D, channel: "arq-en", lang: "en" }) };
  const R = (render, phase = "RENDERING") => ({ ...base, phase, render });
  assert.equal(decide({ ...base, phase: "CUT_APPROVED" }, at("06:25"), cfg).do, "start_render");
  assert.equal(decide({ ...base, phase: "CUT_APPROVED" }, at("06:26"), cfg).to, "RENDER_FAILED");
  assert.equal(decide(R({ restarts: 0 }), at("06:10"), cfg, { renderAlive: true }).do, "noop");
  assert.equal(decide(R({ restarts: 0 }), at("06:56"), cfg, { renderAlive: true }).do, "kill_render");
  assert.equal(decide(R({ restarts: 0 }), at("06:10"), cfg, { renderAlive: false }).do, "restart_render");
  assert.equal(decide(R({ restarts: 1 }), at("06:10"), cfg, { renderAlive: false }).to, "RENDER_FAILED");
  assert.equal(decide(R({ restarts: 0 }), at("06:30"), cfg, { renderAlive: false }).to, "RENDER_FAILED");
  assert.equal(decide(R({ exit: 0, mp4_sha: "x" }), at("06:30"), cfg).do, "mark_rendered");
  assert.equal(decide(R({ exit: 1 }), at("06:30"), cfg).to, "RENDER_FAILED");
  assert.equal(decide(R({ exit: 0 }), at("06:30"), cfg, { mp4Exists: true }).do, "finish_render");
  assert.equal(decide({ ...base, phase: "RENDERED" }, at("06:40"), cfg).do, "schedule_publish");
  assert.equal(decide({ ...base, phase: "RENDERED" }, at("06:59:40"), cfg).to, "PUBLISH_FAILED");
  const S = { ...base, phase: "SCHEDULED", publish: { when_ms: at("07:00"), recheck_at: null } };
  assert.equal(decide(S, at("06:54"), cfg).do, "noop");
  assert.equal(decide(S, at("06:55"), cfg).do, "recheck_post");
  const S2 = { ...S, publish: { ...S.publish, recheck_at: 1 } };
  assert.equal(decide(S2, at("06:59"), cfg).do, "noop");
  assert.equal(decide(S2, at("07:00:05"), cfg).do, "poll_post");
  assert.equal(decide({ ...S2, publish: { ...S2.publish, last_poll_at: at("07:00:05") } }, at("07:00:20"), cfg).do, "noop");
});

test("decide: terminal days finalize once", () => {
  const d = { ...newDay({ date: D, channel: "arq-en", lang: "en" }), phase: "EXPIRED" };
  assert.equal(decide(d, at("06:20"), cfg).do, "finalize");
  assert.equal(decide({ ...d, finalized: true }, at("06:20"), cfg).do, "noop");
});

test("transition table: illegal moves throw, legal ones stamp the phase time", () => {
  const d = newDay({ date: D, channel: "arq-en", lang: "en" });
  assert.throws(() => transition(d, "PUBLISHED", 1), /illegal day transition/);
  assert.throws(() => transition({ ...d, phase: "EXPIRED" }, "GATHERING", 1), /illegal/);
  const g = transition(d, "GATHERING", 5);
  assert.equal(g.phase, "GATHERING"); assert.equal(g.phase_started_at, 5); assert.equal(d.phase, "IDLE");
  for (const [from, tos] of Object.entries(DAY_TRANSITIONS)) for (const t of tos) assert.ok(t in DAY_TRANSITIONS, `${from} -> unknown ${t}`);
  const s = { ...d, stories: [{ sid6: "aaaaaa", status: "REJECTED_TIMEOUT" }] };
  assert.throws(() => setStory(s, "aaaaaa", "APPROVED"), /illegal story transition/);
});

test("state: atomic save keeps .bak, torn main falls back to .bak, both torn -> corrupt", () => {
  const dir = tmp(), p = join(dir, "g", "arq-en", `${D}.json`);
  assert.equal(loadDay(p), null);
  const d1 = transition(newDay({ date: D, channel: "arq-en", lang: "en" }), "GATHERING", 1);
  saveDay(p, d1);
  const d2 = transition(d1, "DRAFTED", 2);
  saveDay(p, d2);
  assert.equal(loadDay(p).phase, "DRAFTED");
  assert.equal(JSON.parse(readFileSync(`${p}.bak`, "utf8")).phase, "GATHERING");
  writeFileSync(`${p}.tmp`, '{"phase":"AWAIT'); // killed mid-write: main untouched
  assert.equal(loadDay(p).phase, "DRAFTED");
  truncateSync(p, 10); // main torn
  assert.equal(loadDay(p).phase, "GATHERING");
  writeFileSync(`${p}.bak`, "garbage");
  const c = loadDay(p);
  assert.equal(c.corrupt, true); assert.equal(decide(c, at("05:10"), cfg).do, "noop");
  saveDay(p, d2); // saving over a torn main must not copy the torn file over a good .bak
  truncateSync(p, 10); saveDay(p, d1);
  assert.equal(loadDay(p).phase, "GATHERING");
});

test("state: a hard-killed writer never leaves an unreadable day", async () => {
  const dir = tmp(), p = join(dir, "d.json");
  const code = `import {saveDay,newDay} from ${JSON.stringify(new URL("../src/gate/state.mjs", import.meta.url).href)};
  let d=newDay({date:"${D}",channel:"c",lang:"en"}); for(let i=0;;i++){ d={...d,pad:"x".repeat(200000),i}; saveDay(${JSON.stringify(p)},d); if(i===3) console.log("go"); }`;
  for (let k = 0; k < 4; k++) {
    const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((r) => c.stdout.once("data", r));
    await new Promise((r) => setTimeout(r, k * 15));
    c.kill("SIGKILL");
    await new Promise((r) => c.once("exit", r));
    const d = loadDay(p);
    assert.ok(d && !d.corrupt && d.i >= 0, "day must parse after kill");
  }
});

test("lock: second writer refused, stale lock (dead pid) taken over", () => {
  const p = join(tmp(), ".lock");
  const rel = acquireLock(p, { pid: 111, alive: () => false });
  assert.throws(() => acquireLock(p, { pid: 222, alive: () => true }), /already running/);
  const rel2 = acquireLock(p, { pid: 222, alive: () => false }); // 111 is dead
  assert.equal(readFileSync(p, "utf8"), "222");
  rel(); assert.ok(existsSync(p)); // not 111's any more
  rel2(); assert.ok(!existsSync(p));
});
