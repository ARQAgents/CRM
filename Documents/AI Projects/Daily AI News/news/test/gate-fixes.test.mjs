// Regression tests for the Phase 2 fix batch (QA-3..QA-13, red-team follow-ups, policy decisions).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { world, tickAt, D, at } from "./helpers/gate-world.mjs";
import { handleText } from "../src/gate/handlers.mjs";
import { verifyLog, approvalsPath, readApprovals } from "../src/gate/approvals.mjs";
import { createPoster } from "../src/gate/poster.mjs";
import { saveDay, dayPath } from "../src/gate/state.mjs";
import { seenRows } from "../src/ledger.mjs";
import { isPrivate, keyboardB } from "../src/gate/cards.mjs";

const states = (w) => Object.fromEntries(w.ledger().map((r) => [r.id, r.state]));
const events = (w) => readApprovals(approvalsPath(w.root, w.cfg.channel, D));
async function until(w, hhmm) { const end = at(hhmm); while (w.clock.now < end) { await w.make().tick(); w.clock.now += 30e3; } }
async function toAwaiting(w) { await until(w, "05:01"); w.finishPipeline(0); await tickAt(w, "05:03"); }
async function decideAll(w, ids = [0, 1, 2], rej = [3]) { for (const i of ids) await w.decide(w.make(), i, "a"); for (const i of rej) await w.decide(w.make(), i, "r"); }
async function toScheduled(w) {
  await toAwaiting(w); await decideAll(w); await tickAt(w, "05:05");
  await w.tapCut(w.make(), "ca"); await tickAt(w, "05:06"); w.finishRender(0); await tickAt(w, "05:20");
  assert.equal(w.day().phase, "SCHEDULED");
}
const alerts = (w) => w.sent().filter((t) => t.startsWith("ALERT"));

test("QA-4: an unconfirmed outcome after the grace period is PUBLISH_UNKNOWN; /retry is refused; /confirm-published and /confirm-not-published resolve it and are logged", async () => {
  for (const live of [true, false]) {
    const w = await world();
    try {
      await toScheduled(w);
      w.fp.down = true; await tickAt(w, "07:31");
      assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
      await tickAt(w, "07:32"); assert.match(w.sent().at(-1), /MAY BE LIVE/);
      await w.text(w.make(), "/retry"); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); assert.match(w.sent().at(-1), /unconfirmed/);
      assert.equal(states(w)[w.draft.ids[0]], "drafted"); // not freed while unknown
      w.fp.down = false;
      if (!live) { await w.text(w.make(), "/confirm-not-published"); assert.match(w.sent().at(-1), /still lists a post for this day .status scheduled./); assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); w.fp.posts.splice(0); } // it is only believed once the poster lists none
      await w.text(w.make(), live ? "/confirm-published" : "/confirm-not-published");
      assert.equal(w.day().phase, live ? "PUBLISHED" : "PUBLISH_FAILED");
      await tickAt(w, "07:33");
      assert.ok(events(w).some((e) => e.event === (live ? "confirm_published" : "confirm_not_published")));
      assert.equal(states(w)[w.draft.ids[0]], live ? "published" : "drafted");
      await w.text(w.make(), "/confirm-published"); assert.match(w.sent().at(-1), /Nothing is waiting/);
      if (!live) { await w.text(w.make(), "/retry"); assert.equal(w.day().phase, "RENDERED"); } // past 07:30 but inside the 6 h auto-retry window: the founder's retry works
    } finally { await w.close(); }
  }
});

test("QA-3: /retry is refused when its post would land within 2 minutes of the end of the retry window, and accepted before that", async () => {
  const w = await world();
  try {
    await toScheduled(w);
    w.fp.posts[0].status = "failed"; await tickAt(w, "07:00:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED");
    w.clock.set("12:56:30"); await w.text(w.make(), "/retry"); // the window is 6 h from the original post time (07:00)
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.match(w.sent().at(-1), /Too close/);
    w.clock.set("12:50"); await w.text(w.make(), "/retry");
    assert.equal(w.day().phase, "RENDERED"); assert.ok(w.day().publish.retry_when <= at("12:58"));
  } finally { await w.close(); }
});

test("QA-5: a poster outage after the scheduled post time alerts at once, then at most every 5 minutes", async () => {
  const w = await world();
  try {
    await toScheduled(w); w.fp.down = true;
    const g = w.make(); const n = () => alerts(w).filter((t) => /cannot be reached/.test(t)).length;
    w.clock.set("07:01"); await g.tick(); assert.equal(n(), 1);
    w.clock.set("07:03"); await g.tick(); assert.equal(n(), 1);
    w.clock.set("07:07"); await g.tick(); assert.equal(n(), 2);
  } finally { await w.close(); }
});

test("QA-7: /hold is refused from 2 minutes before the post; a DELETE answer after the post time or an unverifiable one is PUBLISH_UNKNOWN, never 'cancelled'", async () => {
  let w = await world();
  try {
    await toScheduled(w);
    w.clock.set("06:58:30"); await w.text(w.make(), "/hold"); assert.equal(w.day().phase, "SCHEDULED"); assert.match(w.sent().at(-1), /Too late/); assert.equal(w.fp.posts.length, 1);
  } finally { await w.close(); }
  w = await world();
  try {
    await toScheduled(w);
    w.fp.onDelete = () => w.clock.set("07:00:05"); // the answer arrives after the post time
    w.clock.set("06:57"); await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "PUBLISH_UNKNOWN"); assert.ok(alerts(w).some((t) => /may be live/.test(t))); assert.ok(!w.sent().some((t) => /cancelled/.test(t)));
  } finally { await w.close(); }
  w = await world();
  try {
    await toScheduled(w);
    w.fp.down = true; w.clock.set("06:30"); await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "PUBLISH_UNKNOWN");
  } finally { await w.close(); }
  w = await world();
  try {
    await toScheduled(w);
    w.fp.deleteFails = true; w.clock.set("06:30"); await w.text(w.make(), "/hold");
    assert.equal(w.day().phase, "SCHEDULED"); assert.ok(alerts(w).some((t) => /COULD NOT CANCEL/.test(t)));
  } finally { await w.close(); }
});

test("QA-9: the pre-publish re-check keeps a post whose fields the poster does not return (alert), and deletes only on a positive mismatch", async () => {
  let w = await world();
  try {
    await toScheduled(w);
    delete w.fp.posts[0].caption; delete w.fp.posts[0].media;
    await tickAt(w, "06:55:30");
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.posts.length, 1); assert.ok(w.day().publish.recheck_at);
    assert.ok(alerts(w).some((t) => /could not verify caption, media/.test(t)));
  } finally { await w.close(); }
  w = await world();
  try {
    await toScheduled(w);
    w.fp.posts[0].caption = "tampered"; await tickAt(w, "06:55:30");
    assert.equal(w.day().phase, "PUBLISH_FAILED"); assert.equal(w.fp.posts.length, 0);
  } finally { await w.close(); }
});

test("QA-12/13: repeated step failures alert; a skipped pre-publish re-check alerts", async () => {
  let w = await world();
  try {
    await toAwaiting(w); await decideAll(w); await tickAt(w, "05:05"); await w.tapCut(w.make(), "ca"); await tickAt(w, "05:06");
    w.finishRender(0); w.fp.down = true;
    const g = w.make();
    for (const t of ["05:20", "05:21", "05:22", "05:23"]) { w.clock.set(t); await g.tick(); }
    assert.equal(w.day().phase, "RENDERED");
    assert.ok(alerts(w).some((t) => /"schedule_publish" for .* has failed 3 times/.test(t)), JSON.stringify(alerts(w)));
  } finally { await w.close(); }
  w = await world();
  try {
    await toScheduled(w);
    await tickAt(w, "07:00:10"); // the gate was down through 06:55-07:00
    assert.ok(alerts(w).some((t) => /re-check .* was skipped/.test(t))); assert.equal(w.day().publish.recheck_skipped, true);
  } finally { await w.close(); }
});

test("QA-10: every phase change, skip and red-wait lapse writes an approver-log line; decisions send the log head", async () => {
  const w = await world({ specs: [{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }] });
  try {
    await toAwaiting(w);
    await w.decide(w.make(), 0, "rq"); assert.equal(typeof w.day().stories[0].red_wait.tg_request_ms, "number"); // Telegram's own timestamp of our prompt
    w.clock.now += 11 * 60e3; await w.make().tick();
    assert.ok(events(w).some((e) => e.event === "red_wait_lapse" && e.story_id === w.day().stories[0].id));
    await w.decide(w.make(), 1, "a");
    const head = verifyLog(approvalsPath(w.root, w.cfg.channel, D)).head;
    assert.match(w.sent().filter((t) => t.startsWith("Logged #")).at(-1), new RegExp(head));
    await w.text(w.make(), "/skip");
    const why = events(w).filter((e) => e.event === "state").map((e) => e.reason);
    for (const x of ["IDLE -> GATHERING", "GATHERING -> DRAFTED", "DRAFTED -> AWAITING_APPROVAL", "AWAITING_APPROVAL -> SKIPPED_BY_FOUNDER"]) assert.ok(why.some((r) => r.startsWith(x)), `${x} in ${JSON.stringify(why)}`);
    assert.ok(events(w).some((e) => e.event === "skipped"));
  } finally { await w.close(); }
});

test("policy: a human-rejected story stays blocked 30 days (inclusive) on an expired day; approved and timed-out stories are freed", async () => {
  const w = await world();
  try {
    await toAwaiting(w);
    await w.decide(w.make(), 0, "a"); await w.decide(w.make(), 1, "a"); await w.decide(w.make(), 2, "r"); // story 3 stays undecided
    await tickAt(w, "07:00"); await tickAt(w, "23:59:58");
    assert.equal(w.day().phase, "AWAITING_APPROVAL", "no early cutoff");
    await tickAt(w, "23:59:59");
    assert.equal(w.day().phase, "EXPIRED");
    const ids = w.day().stories.map((s) => s.id), st = states(w);
    assert.deepEqual([st[ids[0]], st[ids[1]], st[ids[2]], st[ids[3]]], ["rejected", "rejected", "blocked", "rejected"]);
    assert.deepEqual(seenRows(w.ledger(), "2027-01-06").map((r) => r.id), [ids[2]]); // day 30: still blocked
    assert.deepEqual(seenRows(w.ledger(), "2027-01-07"), []); // day 31: free
  } finally { await w.close(); }
});

test("policy: a person whose public flag is unknown (null) is private: no Approve button", () => {
  const meta = { named: [{ name: "Maria Santos", kind: "person", public: null }] };
  assert.equal(isPrivate(meta), true);
  assert.equal(isPrivate({ named: [{ name: "Globe", kind: "entity", public: null }, { name: "V", kind: "person", public: true }] }), false);
  const kb = keyboardB({ sid6: "abcdef", meta }, { story_sha: "a".repeat(64), status: "PENDING", nonce: "0000" });
  assert.deepEqual(kb.inline_keyboard[0].map((b) => b.text), ["Reject"]);
});

test("red confirmation is timed on Telegram's clock: local clock skew neither rejects a valid reply nor accepts a late one", () => {
  const T = 1_700_000_000_000; // Telegram's timestamp of our prompt; the local clock is 5 minutes ahead
  const day = { phase: "AWAITING_APPROVAL", render: { dir: "full", failed: { reason: "x" } }, stories: [{ id: "abcdef1234", sid6: "abcdef", status: "RED_CONFIRM_WAIT", story_sha: "s", archive_sha: "a", red_wait: { wait_started_at: T + 300e3, wait_until: T + 300e3 + 600e3, tg_request_ms: T } }], draft: {} };
  const ctx = { now: T + 330e3, sched: { expiresAt: 1e15 }, cfg: { red_wait_min: 10 } };
  const reply = (date) => handleText(day, { text: "APPROVE RED abcdef", date, messageId: 1 }, ctx).day.stories[0].status;
  assert.equal(reply(T + 20e3), "APPROVED"); // before the local wait_started_at, but after Telegram's prompt
  assert.equal(reply(T - 5e3), "RED_CONFIRM_WAIT"); // sent before the prompt
  assert.equal(reply(T + 601e3), "RED_CONFIRM_WAIT"); // after Telegram's 10 minutes
});

test("poster error text is capped and secrets are masked before it can reach Telegram or state", async () => {
  const body = `upstream failed token=EAAGm0PX4ZCpsBAabcdefghijklmnopqrstuv Bearer sk-ant-abcdefghijklmnopqrstuvwxyz0123456789 ${"x ".repeat(500)}`;
  const poster = createPoster({ baseUrl: "http://poster.invalid", fetchImpl: async () => ({ ok: false, status: 500, text: async () => JSON.stringify({ error: body }) }) });
  const e = await poster.listPosts().then(() => null, (x) => x);
  assert.ok(e.message.length < 260, e.message.length);
  assert.ok(!/EAAGm0|sk-ant|abcdefghijklmnop/.test(e.message), e.message);
});

test("saveDay leaves no temp files and a second save over the same path works", () => {
  const p = dayPath(mkdtempSync(join(tmpdir(), "gfix-")), "ch", D);
  saveDay(p, { phase: "IDLE", date: D }); saveDay(p, { phase: "GATHERING", date: D });
  assert.deepEqual(readdirSync(dirname(p)).filter((f) => f.endsWith(".tmp")), []);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).phase, "GATHERING");
});
