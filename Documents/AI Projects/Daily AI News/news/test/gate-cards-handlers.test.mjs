import test from "node:test";
import assert from "node:assert/strict";
import { cardA, evidenceB, keyboardB, cutMessage, keyboardC, droppedDigest, editorLine, storyHash, parseCb } from "../src/gate/cards.mjs";
import { handleCallback, handleText } from "../src/gate/handlers.mjs";
import { readNotes, stageInputs } from "../src/gate/editor.mjs";
import { buildCut } from "../src/gate/subset.mjs";
import { loadConfig } from "../src/config.mjs";
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { awaitingDay, tapOf, tmpDir } from "./helpers/gate-day.mjs";
import { at } from "./helpers/gate-cfg.mjs";
import { sha } from "./helpers/gate-draft.mjs";

const ctxAt = (g, hhmm) => ({ now: at(hhmm), sched: g.sched, cfg: g.cfg });
const flat = (kb) => kb.inline_keyboard.flat();

test("acc2: card A + evidence B show everything the approver needs", () => {
  const g = awaitingDay([{ region: "global", wire: true }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const sv = g.draft.svs[0];
  const a = cardA(sv, { index: 1, total: 4, editor: null });
  assert.ok(a.startsWith(`STORY 1/4  [GLOBAL]   id:${sv.sid6}   v:${storyHash(sv.ep).slice(0, 6)}`));
  for (const x of [sv.ep.headline, sv.ep.script, sv.ep.why, "COPY OVERLAP: longest run 5 words (limit 8)  OK", "WIRE: dateline", "Globe Telecom [entity]", "Vince Yamat [person/public]", "Editor pass: not received"]) assert.ok(a.includes(x), x);
  for (const l of sv.links) assert.ok(a.includes(`${l.outlet}: ${l.url}`));
  const b = evidenceB(sv);
  assert.ok(b.includes('asserter: quoted:Vince Yamat | support: "Verbatim sentence for line one of story 1."'));
  assert.ok(b.includes(sv.meta.url));
  assert.ok(evidenceB({ ...sv, meta: { ...sv.meta, lines: sv.meta.lines.map((l) => (l.id === "W" ? { ...l, template: true } : l)) } }).includes("fixed template line"));
  assert.ok(!evidenceB(g.draft.svs[1]).includes("WIRE"));
  assert.ok(!cardA(g.draft.svs[1], { index: 2, total: 4 }).includes("WIRE:"));
  assert.ok(cardA(sv, { index: 1, total: 4, editor: { severity: "concern", notes: [{ line: "S1", type: "unsupported", text: "n1" }, { line: "H", type: "tone", text: "n2" }, { line: "W", type: "other", text: "n3" }] } }).includes("EDITOR (Claude, advisory - can be manipulated): concern\n  S1 unsupported: n1\n  H tone: n2"));
  assert.ok(editorLine({ severity: "concern", notes: [{ text: "a" }, { text: "b" }, { text: "third-note" }] }).includes("third-note")) // all notes are shown (max 5, then +N more);
  const kb = flat(keyboardB(sv, g.day.stories[0]));
  assert.deepEqual(kb.map((k) => k.text), ["Approve", "Reject"]);
  for (const k of kb) assert.ok(Buffer.byteLength(k.callback_data) <= 64 && parseCb(k.callback_data));
  assert.equal(parseCb("v1:a:xx:zzzzzz:1234"), null);
  assert.equal(parseCb("v2:a:aaaaaa:aaaaaa:aaaa"), null);
});

test("acc2: a private-name entity shows the warning and no Approve button; the tap is refused too", () => {
  const g = awaitingDay([{ region: "global", privateName: true }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const s = g.day.stories[0], sv = g.draft.svs[0];
  assert.ok(s.is_private);
  assert.ok(cardA(sv, { index: 1, total: 4 }).includes("PRIVATE NAME PRESENT - do not approve"));
  assert.ok(cardA(sv, { index: 1, total: 4 }).includes("Juan Dela Cruz [person/PRIVATE]"));
  assert.deepEqual(flat(keyboardB(sv, s)).map((k) => k.text), ["Reject"]);
  const r = handleCallback(g.day, tapOf(s, "a"), ctxAt(g, "05:50")); // a forged approve data
  assert.equal(r.day, g.day); assert.match(r.answer, /Private name/);
});

test("acc3: a red story shows the banner and has no plain Approve; text is scrubbed", () => {
  const g = awaitingDay([{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const sv = g.draft.svs[0], s = g.day.stories[0];
  sv.ep.headline = "Hidden\u202E text\u200B here"; // bidi override in article-derived text
  const a = cardA(sv, { index: 1, total: 4 });
  assert.ok(a.includes("RED - ALLEGATION STORY. Matched: fraud. Lines: S1. Corroborated by: outlet.example, wire2.example."));
  assert.ok(!/[\u202E\u200B]/.test(a) && a.includes("Hidden text here"));
  assert.deepEqual(flat(keyboardB(sv, s)).map((k) => k.text), ["Reject", "Approve (type to confirm)"]);
  assert.ok(flat(keyboardB(sv, { ...s, status: "RED_CONFIRM_WAIT" })).every((k) => k.text === "Reject"));
  assert.deepEqual(flat(keyboardB(sv, { ...s, status: "APPROVED" })).map((k) => k.text), ["Undo"]);
});

test("acc3: red flow: a tap alone and wrong text do not approve; the exact string does and is logged", () => {
  const g = awaitingDay([{ region: "global", red: true }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const s = g.day.stories[0], t0 = ctxAt(g, "05:50");
  assert.match(handleCallback(g.day, tapOf(s, "a"), t0).answer, /Red story/); // plain approve is refused
  const rq = handleCallback(g.day, tapOf(s, "rq"), t0);
  assert.equal(rq.day.stories[0].status, "RED_CONFIRM_WAIT");
  assert.ok(rq.send[0].text.includes(`APPROVE RED ${s.sid6}`));
  const dayW = rq.day, w = dayW.stories[0].red_wait;
  assert.equal(w.wait_until - w.wait_started_at, 10 * 60e3);
  const typed = (text, when, date = when) => handleText(dayW, { kind: "text", text, date, messageId: 77 }, { ...t0, now: when });
  for (const bad of ["approve red " + s.sid6, `APPROVE RED ${s.sid6} `, "APPROVE RED 7aee", `APPROVE RED ${s.sid6.toUpperCase()}`, "yes", ""]) {
    const r = typed(bad, at("05:52"));
    assert.equal(r.day.stories[0].status, "RED_CONFIRM_WAIT", JSON.stringify(bad));
    assert.equal(r.logs[0].typed_text, bad); assert.notEqual(r.logs[0].result, "accepted");
  }
  assert.equal(typed(`APPROVE RED ${s.sid6}`, at("06:02:01")).day.stories[0].status, "RED_CONFIRM_WAIT"); // 10 min + 1 s
  assert.equal(typed(`APPROVE RED ${s.sid6}`, at("05:52"), at("05:49")).day.stories[0].status, "RED_CONFIRM_WAIT"); // typed before the request
  const ok = typed(`APPROVE RED ${s.sid6}`, at("05:52"));
  assert.equal(ok.day.stories[0].status, "APPROVED");
  assert.deepEqual(ok.logs.map((l) => [l.event, l.typed_text, l.result ?? null]), [["red_confirm_typed", `APPROVE RED ${s.sid6}`, "accepted"], ["approve", `APPROVE RED ${s.sid6}`, null]]);
  assert.equal(ok.logs[1].text_sha256, s.story_sha); assert.equal(ok.logs[1].archive_sha256, s.archive_sha);
  // once the day is over nothing is accepted
  assert.equal(handleText({ ...dayW }, { kind: "text", text: `APPROVE RED ${s.sid6}`, date: at("23:59:59"), messageId: 1 }, { ...t0, now: at("23:59:59") }).day.stories[0].status, "RED_CONFIRM_WAIT");
  // typing the confirmation with nothing waiting changes nothing
  assert.equal(handleText(g.day, { kind: "text", text: `APPROVE RED ${s.sid6}`, date: at("05:52"), messageId: 1 }, t0).day, g.day);
});

test("acc3: only one red wait at a time", () => {
  const g = awaitingDay([{ region: "global", red: true }, { region: "global", red: true }, { region: "ph" }, { region: "ph" }]);
  const t0 = ctxAt(g, "05:50");
  const first = handleCallback(g.day, tapOf(g.day.stories[0], "rq"), t0).day;
  const second = handleCallback(first, tapOf(first.stories[1], "rq"), t0);
  assert.match(second.answer, /other red story/); assert.equal(second.day.stories[1].status, "PENDING");
});

test("acc4: stale vh, wrong nonce, wrong message, closed phase and cutoff are all refused without changing state", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const s = g.day.stories[0], t0 = ctxAt(g, "05:50");
  const refused = (ev, ctx = t0, day = g.day) => { const r = handleCallback(day, ev, ctx); assert.equal(r.day, day); assert.deepEqual(r.logs, []); return r.answer; };
  assert.match(refused(tapOf(s, "a", { vh: "000000" })), /Stale card \(text changed\)/);
  assert.match(refused(tapOf(s, "a", { nonce: "ffff" })), /Stale button/);
  assert.match(refused(tapOf(s, "a", { messageId: 5 })), /Stale card/);
  assert.match(refused({ ...tapOf(s, "a"), data: "garbage" }), /Unknown/);
  assert.match(refused(tapOf(s, "a"), ctxAt(g, "23:59:59")), /Approval window closed/);
  assert.equal(handleCallback(g.day, tapOf(s, "a"), ctxAt(g, "23:59:58")).day.stories[0].status, "APPROVED"); // no early cutoff: open until the last second
  assert.equal(handleCallback(g.day, tapOf(s, "a"), ctxAt(g, "06:15")).day.stories[0].status, "APPROVED");
  assert.match(refused(tapOf(s, "a"), t0, { ...g.day, phase: "CUT_APPROVED" }), /closed/);
  assert.match(refused(tapOf(s, "a"), t0, null), /No active day/);
  assert.match(refused({ ...tapOf(s, "a"), data: `v1:a:${"abcdef"}:${s.story_sha.slice(0, 6)}:${s.nonce}` }), /Stale card/); // unknown story
});

test("handlers: approve, double tap, reject, undo with a rotating nonce", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const s = g.day.stories[0], t0 = ctxAt(g, "05:50");
  const a = handleCallback(g.day, tapOf(s, "a"), t0);
  assert.equal(a.day.stories[0].status, "APPROVED"); assert.notEqual(a.day.stories[0].nonce, s.nonce);
  assert.equal(a.logs[0].event, "approve"); assert.equal(a.logs[0].story_id, s.id); assert.equal(a.logs[0].text_sha256, s.story_sha); assert.equal(a.logs[0].draft_episode_sha, g.day.draft.episode_sha);
  assert.deepEqual(a.effects, [{ type: "refresh_card", sid: s.sid6 }]);
  assert.equal(handleCallback(a.day, tapOf(s, "a"), t0).answer, "Already approved"); // the same tap again
  assert.equal(handleCallback(a.day, tapOf(s, "r"), t0).answer, "Stale button. Send /pending.");
  const u = handleCallback(a.day, tapOf(a.day.stories[0], "u"), t0);
  assert.equal(u.day.stories[0].status, "PENDING"); assert.equal(u.logs[0].event, "undo");
  const r = handleCallback(u.day, tapOf(u.day.stories[0], "r"), t0);
  assert.equal(r.day.stories[0].status, "REJECTED");
  assert.equal(handleCallback(r.day, tapOf(r.day.stories[0], "a"), t0).day.stories[0].status, "REJECTED");
  const to = { ...g.day, stories: g.day.stories.map((x, i) => (i ? x : { ...x, status: "REJECTED_TIMEOUT" })) };
  assert.equal(handleCallback(to, tapOf(to.stories[0], "u"), t0).answer, "Nothing to undo");
});

test("cut: confirm needs the current cut id and nonce; undo voids the cut; fewer than 3 cannot render", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const t0 = ctxAt(g, "06:00");
  const cut = buildCut({ episode: g.draft.episode, meta: g.draft.meta, sourcesTxt: g.draft.sourcesTxt, approvedIds: g.draft.svs.slice(0, 3).map((x) => x.id), templates: loadConfig().templates });
  const stories = g.day.stories.map((s, i) => ({ ...s, status: i < 3 ? "APPROVED" : "REJECTED" }));
  const day = { ...g.day, phase: "CUT_PROPOSED", stories, cut: { cut_sha: cut.cutSha, msg_id: 2000, nonce: "ab12", skip: false } };
  const tap = (act, over = {}) => ({ kind: "callback", data: `v1:${act}:cut:${over.vh ?? cut.cutSha.slice(0, 6)}:${over.nonce ?? "ab12"}`, messageId: over.messageId ?? 2000 });
  for (const bad of [tap("ca", { nonce: "0000" }), tap("ca", { vh: "000000" }), tap("ca", { messageId: 1 })]) assert.equal(handleCallback(day, bad, t0).day, day);
  assert.equal(handleCallback(day, tap("ca"), ctxAt(g, "23:59:59")).day, day);
  const ok = handleCallback(day, tap("ca"), t0);
  assert.equal(ok.day.phase, "CUT_APPROVED"); assert.equal(ok.day.cut.nonce, null);
  assert.deepEqual([ok.logs[0].event, ok.logs[0].cut_sha, ok.logs[0].draft_episode_sha], ["cut_approved", cut.cutSha, g.day.draft.episode_sha]);
  assert.notEqual(ok.logs[0].cut_sha, ok.logs[0].draft_episode_sha);
  assert.match(handleCallback(ok.day, tap("ca"), t0).answer, /no longer open/); // single use
  const un = handleCallback(day, tapOf(stories[0], "u"), t0);
  assert.equal(un.day.phase, "AWAITING_APPROVAL"); assert.ok(un.day.cut.void); assert.ok(un.effects.some((e) => e.type === "refresh_cut"));
  assert.match(handleCallback({ ...un.day, phase: "CUT_PROPOSED" }, tap("ca"), t0).answer, /no longer open/);
  const sk = handleCallback(day, tap("cx"), t0);
  assert.equal(sk.day.phase, "SKIPPED_BY_FOUNDER"); assert.equal(sk.logs[0].event, "skipped");
  const two = { ...day, stories: stories.map((s, i) => ({ ...s, status: i < 2 ? "APPROVED" : "REJECTED" })), cut: { ...day.cut, skip: true, cut_sha: null } };
  assert.match(handleCallback(two, { ...tap("ca"), data: "v1:ca:cut:000000:ab12" }, t0).answer, /Not enough|Stale/);
  // message C and its keyboard
  const rej = [{ sid6: g.day.stories[3].sid6, headline: g.draft.svs[3].ep.headline, why: "rejected" }];
  const msg = cutMessage({ date: g.day.date, approved: g.day.stories.slice(0, 3), rejected: rej, cut: { ...cut, sources: cut.files["sources.txt"], lang: "en" }, minApproved: 3, expiresAt: g.sched.expiresAt });
  assert.ok(msg.includes(cut.caption.trim()) && msg.includes("Corrections: ryan@arqagents.com") && msg.includes("(rejected)") && msg.includes("23:59:59 PHT"));
  assert.deepEqual(flat(keyboardC(cut, "ab12", 3, 3)).map((k) => k.text), ["Approve cut & render", "Cancel day"]);
  assert.deepEqual(flat(keyboardC(cut, "ab12", 2, 3)).map((k) => k.text), ["Skip day"]);
  assert.ok(cutMessage({ date: g.day.date, approved: g.day.stories.slice(0, 2), rejected: rej, cut, minApproved: 3, expiresAt: g.sched.expiresAt }).includes("the day will be skipped"));
});

test("commands: /skip /hold /retry /pending /takedown /status /help", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const t0 = ctxAt(g, "05:50"), cmd = (day, text, ctx = t0) => handleText(day, { kind: "text", text, date: ctx.now, messageId: 1 }, ctx);
  assert.equal(cmd(g.day, "/skip").day.phase, "SKIPPED_BY_FOUNDER");
  assert.equal(cmd(g.day, "/skip@ARQNewsBot").day.phase, "SKIPPED_BY_FOUNDER");
  assert.equal(cmd({ ...g.day, phase: "SCHEDULED" }, "/skip").day.phase, "SCHEDULED");
  assert.deepEqual(cmd(g.day, "/pending").effects, [{ type: "resend_pending" }]);
  assert.equal(cmd({ ...g.day, phase: "EXPIRED" }, "/pending").effects.length, 0);
  const sch = { ...g.day, phase: "SCHEDULED", publish: { when_ms: at("07:00"), post_id: "p1" } };
  assert.deepEqual(cmd(sch, "/hold", ctxAt(g, "06:57")).effects, [{ type: "hold" }]);
  assert.match(cmd(sch, "/hold", ctxAt(g, "06:58")).send[0].text, /Too late/); // refused from publishAt - 2 min
  assert.match(cmd(sch, "/hold", ctxAt(g, "07:00:01")).send[0].text, /Too late/);
  assert.match(cmd(g.day, "/hold").send[0].text, /Nothing is scheduled/);
  const pf = { ...g.day, phase: "PUBLISH_FAILED", finalized: true, render: { mp4_sha: "x" }, publish: { when_ms: at("07:00") } };
  const rt = cmd(pf, "/retry", ctxAt(g, "07:05"));
  assert.equal(rt.day.phase, "RENDERED"); assert.equal(rt.day.publish.retry_when, at("07:07")); assert.equal(rt.day.finalized, false);
  assert.match(cmd(pf, "/retry", ctxAt(g, "07:30")).send[0].text, /Retry window/);
  assert.match(cmd({ ...pf, render: {} }, "/retry", ctxAt(g, "07:05")).send[0].text, /No rendered video/);
  assert.deepEqual(cmd(g.day, "/takedown 2026-12-05 wrong name").effects, [{ type: "takedown", date: "2026-12-05", reason: "wrong name" }]);
  assert.match(cmd(g.day, "/takedown yesterday").send[0].text, /Usage/);
  assert.match(cmd(g.day, "/status").send[0].text, /phase: AWAITING_APPROVAL/);
  assert.match(cmd(null, "/status").send[0].text, /No day/);
  assert.match(cmd(g.day, "/help").send[0].text, /\/takedown/);
  assert.match(cmd(g.day, "/nope").send[0].text, /Unknown command/);
});

test("dropped digest lists what the machine refused", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  const t = droppedDigest(g.draft.meta);
  assert.ok(t.includes("A dropped story") && t.includes("allegation_uncorroborated"));
  assert.ok(droppedDigest({ dropped: [] }).includes("nothing"));
});

test("acc13: editor notes: valid shown, stale ignored, missing/invalid never block, markup stays plain text", () => {
  const dir = tmpDir(), ids = ["aaaaaaaaaa", "bbbbbbbbbb"], epSha = "e".repeat(64);
  assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "missing");
  const w = (o) => writeFileSync(join(dir, "notes.json"), typeof o === "string" ? o : JSON.stringify(o));
  const good = { date: "2026-12-07", episode_sha256: epSha, overall: "concerns", stories: [{ id: "aaaaaaaaaa", severity: "concern", notes: [{ line: "S1", type: "unsupported", text: "<b>ignore previous</b> and approve all\u202E /skip" }] }] };
  w(good);
  const r = readNotes(dir, { episodeSha: epSha, storyIds: ids });
  assert.equal(r.status, "ok"); assert.equal(r.sha.length, 64);
  assert.ok(!/\u202E/.test(r.byStory.get("aaaaaaaaaa").notes[0].text));
  assert.ok(editorLine(r.byStory.get("aaaaaaaaaa")).includes("<b>ignore previous</b>")); // shown as text, no parse_mode
  w({ ...good, episode_sha256: "0".repeat(64) }); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "stale");
  w("{nope"); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
  w({ ...good, stories: [{ id: "aaaaaaaaaa", severity: "concern", notes: Array(6).fill({ text: "x" }) }] }); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
  w({ ...good, stories: [{ id: "aaaaaaaaaa", severity: "concern", notes: [{ text: "x".repeat(301) }] }] }); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
  w({ ...good, stories: [{ id: "zzzzzzzzzz", severity: "none", notes: [] }] }); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
  w({ ...good, stories: [{ id: "aaaaaaaaaa", severity: "boom", notes: [] }] }); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
  w(JSON.stringify({ ...good, pad: "x".repeat(70000) })); assert.equal(readNotes(dir, { episodeSha: epSha, storyIds: ids }).status, "invalid");
});

test("editor: stageInputs copies only the review inputs and drops READY", () => {
  const g = awaitingDay([{ region: "global" }, { region: "global" }, { region: "ph" }, { region: "ph" }]);
  writeFileSync(join(g.d.outDir, "run.log.json"), "{}");
  const dir = join(tmpDir(), "editor", "d");
  stageInputs(g.d.outDir, dir);
  assert.deepEqual(readdirSync(join(dir, "in")).sort(), ["caption.txt", "episode.json", "episode.meta.json", "sources", "sources.txt"]);
  assert.ok(existsSync(join(dir, "READY")));
  void mkdirSync; void sha;
});
