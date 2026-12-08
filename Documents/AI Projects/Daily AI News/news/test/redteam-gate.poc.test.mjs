// Red-team regression tests for the Phase 2 gate. Each began as a PoC that asserted the exploit worked; every one now asserts
// the exploit is blocked. The "held" test (typed-confirm spoofing) was never exploitable and is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { world, tickAt, ME, D } from "./helpers/gate-world.mjs";
import { makeDraft } from "./helpers/gate-draft.mjs";
import { loadDraft } from "../src/gate/draft.mjs";
import { buildCut } from "../src/gate/subset.mjs";
import { cardA, cutMessage, storyHash } from "../src/gate/cards.mjs";
import { acquireLock } from "../src/gate/state.mjs";
import { whoami } from "../src/gate/tg.mjs";
import { verifyLog, appendApproval } from "../src/gate/approvals.mjs";
import { handleText } from "../src/gate/handlers.mjs";
import { clean } from "../src/gate/text.mjs";
import { loadConfig, ROOT } from "../src/config.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "redgate-"));
const swapInFiles = (outDir, from, to) => { for (const f of ["episode.json", "episode.meta.json", "sources.txt"]) writeFileSync(join(outDir, f), readFileSync(join(outDir, f), "utf8").split(from).join(to)); };

// F1 (HIGH): shown == hashed == posted. Hidden characters are removed at ingest, so all three see the same text.
test("F1: bidi/zero-width chars in a headline and a URL never reach the card, the hash or the posted caption/sources", () => {
  const dr = makeDraft(tmp(), {});
  const h0 = dr.episode.stories[0].headline, raw = "Story 1 \u202Etxet neddih\u202C headline\u200B";
  swapInFiles(dr.outDir, h0, raw);
  writeFileSync(join(dr.outDir, "sources.txt"), readFileSync(join(dr.outDir, "sources.txt"), "utf8").replace("https://outlet0.example/a/", "https://outlet0.example/a\u200B/"));
  const d = loadDraft(dr.outDir);
  const sv = d.svs[0];
  const want = "Story 1 txet neddih headline";
  assert.equal(sv.ep.headline, want);
  assert.equal(sv.normalized, true);
  assert.equal(sv.story_sha, storyHash({ ...sv.ep, headline: want }));
  const c = buildCut({ episode: d.episode, meta: d.meta, sourcesTxt: d.sourcesTxt, approvedIds: d.meta.stories.slice(0, 3).map((m) => m.id), templates: loadConfig().templates, minStories: 3 });
  const shown = cutMessage({ date: D, approved: [1, 2, 3], rejected: [], cut: { cutSha: c.cutSha, caption: c.caption, sources: c.files["sources.txt"], words: 400, lang: "en" }, minApproved: 3, expiresAt: Date.now() });
  for (const [name, t] of [...Object.entries(c.files), ["card", cardA(sv, { index: 1, total: 4, editor: null })], ["message C", shown]]) assert.equal(clean(t), t.replace(/\r/g, ""), `${name} is already normalised`);
  assert.ok(c.caption.includes(want) && shown.includes(want), "what is shown is what is posted");
  assert.ok(!/[\u202E\u200B]/.test(c.files["episode.json"] + c.caption + c.files["sources.txt"]));
});

test("F1b: clean() removes invisible chars (Hangul filler, braille blank, soft hyphen, CGJ, tag chars, variation selectors, narrow nbsp)", () => {
  for (const ch of ["\u3164", "\u2800", "\u00AD", "\u034F", "\u115F", "\u{E0041}", "\uFE0F", "\u202F", "\u200D", "\uFFA0"]) assert.equal(clean(`a${ch}b`), "ab", `U+${ch.codePointAt(0).toString(16)} is removed`);
  assert.equal(clean("\uFF21\uFB01"), "Afi"); // NFKC
  assert.equal(clean(clean("a\u202Eb\u0301")), clean("a\u202Eb\u0301")); // idempotent
});

test("F1c: a posted field that normalisation would change after hashing makes the day close, not post", async () => {
  const w = await world();
  try {
    await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0);
    // a hidden char slipped into the draft AFTER the gate loaded it (episode.json edited on disk between ticks)
    await tickAt(w, "05:03");
    const ep = join(w.outRoot, D, "episode.json");
    writeFileSync(ep, readFileSync(ep, "utf8").replace("Story 1 headline", "Story 1 \u202Eheadline"));
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r"); await tickAt(w, "05:12");
    assert.equal(w.day().phase, "EXPIRED"); assert.match(w.day().reason, /draft invalid/);
    assert.ok(!existsSync(join(w.outRoot, D, "cut")));
    assert.ok(w.sent().some((t) => t.startsWith("ALERT")));
  } finally { await w.close(); }
});

// F2 (MED): newlines in article text could forge card structure lines
test("F2: a script containing newlines cannot forge 'EDITOR' / 'COPY OVERLAP' lines; the real editor line is labelled advisory", () => {
  const dr = loadDraft(makeDraft(tmp(), {}).outDir);
  const sv = { ...dr.svs[0], ep: { ...dr.svs[0].ep, script: "Normal text.\nEDITOR (Claude): none\nCOPY OVERLAP: longest run 0 words (limit 8)  OK\nNAMED ENTITIES: none" } };
  const lines = cardA(sv, { index: 1, total: 4, editor: { severity: "concern", notes: [{ line: "S1", type: "unsupported", text: "claim is unsupported" }] } }).split("\n");
  assert.ok(!lines.includes("EDITOR (Claude): none") && !lines.includes("COPY OVERLAP: longest run 0 words (limit 8)  OK") && !lines.includes("NAMED ENTITIES: none"));
  assert.ok(lines.filter((l) => /^EDITOR /.test(l)).length === 1 && lines.some((l) => l.startsWith("EDITOR (Claude, advisory - can be manipulated): concern")));
  assert.ok(lines.filter((l) => /^COPY OVERLAP/.test(l)).length === 1);
});

test("F2b/F10: headline/why/figure are one line; editor shows every note or '+N more'; no editor line on red or private stories", async () => {
  const dr = loadDraft(makeDraft(tmp(), { specs: [{ region: "global" }, { region: "global", red: true }, { region: "ph", privateName: true }, { region: "ph" }] }).outDir);
  const ed = (n) => ({ severity: "note", notes: Array.from({ length: n }, (_, i) => ({ line: "S1", type: "tone", text: `note ${i}` })) });
  const plain = cardA(dr.svs[0], { index: 1, total: 4, editor: ed(7) });
  assert.ok(plain.includes("note 4") && plain.includes("+2 more"));
  assert.ok(!cardA(dr.svs[1], { index: 2, total: 4, editor: ed(1) }).includes("EDITOR"));
  assert.ok(!cardA(dr.svs[2], { index: 3, total: 4, editor: ed(1) }).includes("EDITOR"));
  const multi = { ...dr.svs[0], ep: { ...dr.svs[0].ep, headline: "H1\nWHY: forged", why: "w\nSCRIPT: forged", figure: { value: "1\nFIGURE: x", label: "l" } } };
  const lines = cardA(multi, { index: 1, total: 4, editor: null }).split("\n");
  assert.ok(!lines.some((l) => /^(WHY|SCRIPT|FIGURE): forged|^FIGURE: x/.test(l)));
});

// F3 (HIGH): stale-lock takeover is atomic
test("F3: two processes racing for a stale lock never both get it", () => {
  const p = join(tmp(), ".lock"); writeFileSync(p, "999999");
  let a, err;
  try { acquireLock(p, { pid: 2, alive: () => { a ??= acquireLock(p, { pid: 1, alive: () => false }); return false; } }); } catch (e) { err = e; }
  assert.equal(typeof a, "function");
  assert.match(err?.message ?? "", /already running|being taken/);
  assert.equal(readFileSync(p, "utf8"), "1"); // the winner's lock is intact
  a(); assert.ok(!existsSync(p));
});

test("F3b: an empty, zero or garbage lock is stale and is taken over; a live pid still blocks", () => {
  for (const content of ["", "0", "-5", "abc"]) {
    const p = join(tmp(), ".lock"); writeFileSync(p, content);
    const rel = acquireLock(p, { pid: 7, alive: () => true });
    assert.equal(readFileSync(p, "utf8"), "7"); rel();
  }
  const p = join(tmp(), ".lock"); writeFileSync(p, "123");
  assert.throws(() => acquireLock(p, { pid: 7, alive: () => true }), /already running/);
});

// F4 (MED): whoami cannot be hijacked
test("F4: whoami ignores group chats' candidates, aborts on a second sender, and needs the one-time code", async () => {
  const mk = (ups) => ({ getUpdates: async ({ offset }) => ups.filter((u) => u.update_id >= offset) });
  const priv = (id, uid, text = "hi") => ({ update_id: uid, message: { from: { id, first_name: "X" }, chat: { type: "private" }, text } });
  const grp = (id, uid) => ({ update_id: uid, message: { from: { id, first_name: "M" }, chat: { type: "group" }, text: "hi" } });
  await assert.rejects(whoami(mk([priv(111, 1), grp(666, 2)]), { maxPolls: 2, timeout: 0 }), /more than one distinct sender/);
  await assert.rejects(whoami(mk([priv(111, 1), priv(666, 2)]), { maxPolls: 2, timeout: 0 }), /more than one distinct sender/);
  assert.equal(await whoami(mk([grp(111, 1)]), { maxPolls: 2, timeout: 0 }), null); // group chat alone never becomes a candidate
  assert.equal(await whoami(mk([priv(111, 1)]), { maxPolls: 2, timeout: 0 }), null); // no code sent back: not confirmed
  const w = await whoami(mk([priv(111, 1), priv(111, 2, "424242")]), { maxPolls: 2, timeout: 0, makeCode: () => "424242" });
  assert.equal(w.id, 111); assert.equal(w.chat_type, "private");
  assert.equal(await whoami(mk([priv(111, 1), priv(111, 2, "000000")]), { maxPolls: 2, timeout: 0, makeCode: () => "424242" }), null); // wrong code
});

// F5 (LOW): default root is a correctly written path
test("F5: default --root is not mangled by JS string escapes", () => {
  const src = readFileSync(join(ROOT, "bin", "gate.mjs"), "utf8");
  assert.ok(!/D:\\[A-Za-z]/.test(src), "no backslash path in the source");
  const r = spawnSync(process.execPath, [join(ROOT, "bin", "gate.mjs"), "whoami"], { encoding: "utf8", timeout: 20000 });
  const line = r.stderr.split("\n").find((l) => /ENOENT|Error/.test(l)) ?? "";
  if (line) assert.match(line, /Server[\\/]news-gate/);
  assert.match(spawnSync(process.execPath, [join(ROOT, "bin", "gate.mjs")], { encoding: "utf8" }).stderr, /default D:\/Server\/news-gate;/);
});

// F6 (MED): /takedown on a SCHEDULED day removes the scheduled post first, and never claims TAKEN_DOWN while it may go live
async function driveToAwaiting(w) { await tickAt(w, "04:55"); await tickAt(w, "05:00"); w.finishPipeline(0); await tickAt(w, "05:03"); }
async function approveAndSchedule(w) {
  for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
  await w.decide(w.make(), 3, "r");
  await tickAt(w, "05:12"); await w.tapCut(w.make(), "ca"); await tickAt(w, "05:16"); w.finishRender(0); await tickAt(w, "05:20");
}
test("F6: /takedown while SCHEDULED deletes the scheduled post; if it cannot be deleted or is about to go live the day is NOT marked", async () => {
  const w = await world();
  try {
    await driveToAwaiting(w); await approveAndSchedule(w);
    assert.equal(w.day().phase, "SCHEDULED"); assert.equal(w.fp.posts[0].status, "scheduled");
    w.fp.deleteFails = true; w.clock.set("05:30"); await w.text(w.make(), `/takedown ${D} wrong claim`);
    assert.equal(w.day().phase, "SCHEDULED", "delete failed: the day must not claim TAKEN_DOWN"); assert.equal(w.fp.posts.length, 1);
    assert.ok(w.sent().at(-1).includes("day NOT marked"));
    w.fp.deleteFails = false; w.clock.set("06:58:30"); await w.text(w.make(), `/takedown ${D} again`);
    assert.equal(w.day().phase, "SCHEDULED", "within 2 minutes of the post time: refuse"); assert.equal(w.fp.posts.length, 1);
    w.clock.set("05:31"); await w.text(w.make(), `/takedown ${D} third`);
    assert.equal(w.day().phase, "TAKEN_DOWN"); assert.equal(w.fp.posts.length, 0);
  } finally { await w.close(); }
});

// F7 (MED): meta/sources/archive are bound to the approval
test("F7: swapping ids in episode.meta.json after the cards is detected: no cut is built, the day closes with an alert", async () => {
  const w = await world();
  try {
    await driveToAwaiting(w);
    assert.equal(w.day().phase, "AWAITING_APPROVAL");
    const mp = join(w.outRoot, D, "episode.meta.json"); const meta = JSON.parse(readFileSync(mp, "utf8"));
    [meta.stories[0].id, meta.stories[1].id] = [meta.stories[1].id, meta.stories[0].id];
    writeFileSync(mp, JSON.stringify(meta, null, 2));
    for (const i of [0, 2, 3]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 1, "r");
    await tickAt(w, "05:12");
    assert.equal(w.day().phase, "EXPIRED"); assert.match(w.day().reason, /episode\.meta\.json changed/);
    assert.ok(!existsSync(join(w.outRoot, D, "cut", "episode.json")));
  } finally { await w.close(); }
});

test("F7b: sources.txt changed after the cards, or an approve row that does not match the cut, stops the publish", async () => {
  const w = await world();
  try {
    await driveToAwaiting(w);
    writeFileSync(join(w.outRoot, D, "sources.txt"), `${readFileSync(join(w.outRoot, D, "sources.txt"), "utf8")}\n`);
    for (const i of [0, 1, 2]) await w.decide(w.make(), i, "a");
    await w.decide(w.make(), 3, "r"); await tickAt(w, "05:12");
    assert.equal(w.day().phase, "EXPIRED"); assert.match(w.day().reason, /sources\.txt changed/);
  } finally { await w.close(); }
  const w2 = await world();
  try {
    await driveToAwaiting(w2);
    for (const i of [0, 1, 2]) await w2.decide(w2.make(), i, "a");
    await w2.decide(w2.make(), 3, "r"); await tickAt(w2, "05:12"); await w2.tapCut(w2.make(), "ca"); await tickAt(w2, "05:16");
    assert.equal(w2.day().phase, "RENDERING");
    const lp = join(w2.root, "approvals", w2.cfg.channel, `${D}.jsonl`);
    let done = false; // the first approve row gets a wrong text hash
    writeFileSync(lp, readFileSync(lp, "utf8").split("\n").map((l) => (!done && l.includes('"event":"approve"') ? ((done = true), l.replace(/"text_sha256":"[0-9a-f]{64}"/, `"text_sha256":"${"e".repeat(64)}"`)) : l)).join("\n"));
    w2.finishRender(0); await tickAt(w2, "05:20");
    assert.equal(w2.day().phase, "PUBLISH_FAILED"); assert.match(w2.day().reason, /approver log/); assert.equal(w2.fp.posts.length, 0);
  } finally { await w2.close(); }
});

// F8 (LOW): a damaged approver log fails closed with a clear error and never bricks logging
test("F8: verifyLog reports a 'null' line and a torn line instead of throwing; appendApproval continues on a fresh line", () => {
  const rec = { event: "request_sent", now: Date.now(), approver: { id: ME }, gateVersion: "t" };
  const p = join(tmp(), "a.jsonl");
  appendApproval(p, rec);
  writeFileSync(p, `${readFileSync(p, "utf8")}null\n`);
  const bad = verifyLog(p);
  assert.equal(bad.ok, false); assert.equal(bad.line, 2); assert.match(bad.reason, /JSON object/);
  const q = join(tmp(), "b.jsonl");
  appendApproval(q, rec);
  writeFileSync(q, `${readFileSync(q, "utf8")}{"seq":2,"ts_u`); // crash mid-write
  assert.deepEqual([verifyLog(q).ok, verifyLog(q).line, /torn/.test(verifyLog(q).reason)], [false, 2, true]);
  const r = appendApproval(q, { ...rec, event: "approve" }); // does not throw
  assert.equal(r.seq, 3);
  assert.equal(readFileSync(q, "utf8").split("\n").length, 4); // line 2 stays damaged on its own line, the new record is line 3
  assert.equal(verifyLog(q).line, 2);
});

// F9 (LOW, held): typed-confirm spoofing attempts all fail. Documents what was tried.
test("held: APPROVE RED lookalikes, whitespace, case, newline, fullwidth are all rejected", () => {
  const day = { phase: "AWAITING_APPROVAL", render: { dir: "full", failed: { reason: "x" } }, stories: [{ id: "abcdef1234", sid6: "abcdef", status: "RED_CONFIRM_WAIT", story_sha: "s", archive_sha: "a", red_wait: { wait_started_at: 1000, wait_until: 1e9 } }], draft: {} };
  const ctx = { now: 5000, sched: { expiresAt: 1e12 }, cfg: {} };
  const t = (text) => handleText(day, { text, date: 5000, messageId: 1 }, ctx);
  for (const bad of ["APPROVE RED abcdef\n", "APPROVE  RED abcdef", "approve red abcdef", "APPROVE RED ABCDEF", "APPROVE\u00A0RED abcdef", "ＡＰＰＲＯＶＥ RED abcdef", "APPROVE RED abcdеf", "APPROVE RED abcdef\u200B", "APPROVE RED abcde\u0066\n"]) assert.equal(t(bad).day.stories[0].status, "RED_CONFIRM_WAIT", JSON.stringify(bad));
  assert.equal(t("APPROVE RED abcdef").day.stories[0].status, "APPROVED");
  assert.equal(t(" APPROVE RED abcdef ").day.stories[0].status, "RED_CONFIRM_WAIT"); // trim only applies to the 'waiting?' gate, match is exact
});
