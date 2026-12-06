import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTg, authorize, createPoller, loadOffset, whoami, redact, TgError, backoffMs } from "../src/gate/tg.mjs";
import { clean, splitText } from "../src/gate/text.mjs";
import { fakeTelegram } from "./helpers/fake-telegram.mjs";

const noSleep = async () => {};
const ME = 4242;

test("tg: send, answerCallback, editMarkup, long-poll against a fake server", async () => {
  const fk = await fakeTelegram();
  try {
    const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: noSleep });
    const r = await tg.send(ME, "hello", { markup: { inline_keyboard: [[{ text: "OK", callback_data: "x" }]] } });
    assert.deepEqual(r.ids, [100]);
    assert.ok(fk.sent[0].reply_markup);
    assert.equal(fk.calls[0].params.disable_web_page_preview, true);
    assert.ok(!("parse_mode" in fk.calls[0].params), "plain text only");
    await tg.answerCallback("cb1", "ok"); await tg.editMarkup(ME, 100, null);
    assert.equal(fk.answers.length, 1); assert.deepEqual(fk.edits[0].reply_markup, { inline_keyboard: [] });
    fk.pushText(ME, "hi");
    const ups = await tg.getUpdates({ offset: 0, timeout: 1 });
    assert.equal(ups.length, 1);
    assert.deepEqual(await tg.getUpdates({ offset: 2, timeout: 0 }), []);
  } finally { await fk.close(); }
});

test("tg: long messages split at 3800 and only the last chunk carries the keyboard", async () => {
  const fk = await fakeTelegram();
  try {
    const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: noSleep });
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const r = await tg.send(ME, text, { markup: { inline_keyboard: [] } });
    assert.ok(r.ids.length >= 3);
    assert.ok(fk.sent.every((m) => m.text.length <= 3800));
    assert.equal(fk.sent.map((m) => m.text).join("\n"), text);
    assert.equal(fk.sent.filter((m) => m.reply_markup).length, 1);
    assert.equal(r.last, fk.sent.at(-1).message_id);
  } finally { await fk.close(); }
});

test("tg: retries 3 times then throws; a 4xx is not retried; id only returned on success", async () => {
  const fk = await fakeTelegram();
  try {
    const sleeps = [];
    const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: async (ms) => sleeps.push(ms) });
    fk.failNext = 2;
    assert.equal((await tg.send(ME, "x")).ids.length, 1);
    assert.equal(fk.calls.filter((c) => c.method === "sendMessage").length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
    fk.calls.length = 0; fk.failNext = 5;
    await assert.rejects(() => tg.send(ME, "x"), TgError);
    assert.equal(fk.calls.length, 3);
    fk.calls.length = 0; fk.failNext = 0; fk.rejectSend = "chat not found";
    await assert.rejects(() => tg.send(ME, "x"), /chat not found/);
    assert.equal(fk.calls.length, 1);
  } finally { await fk.close(); }
});

test("acc15: the bot token never appears in a thrown error, even when fetch embeds the URL", async () => {
  const token = "123456789:AAFakeTokenFakeTokenFakeToken_1";
  const leaky = async (url) => { const e = new TypeError(`Failed to parse URL from ${url}`); e.cause = new Error(`connect ECONNREFUSED ${url}`); throw e; };
  const tg = createTg({ token, baseUrl: "http://127.0.0.1:9", fetchImpl: leaky, sleep: noSleep });
  for (const fn of [() => tg.send(1, "x"), () => tg.getUpdates({}), () => tg.answerCallback("1")]) {
    const e = await fn().then(() => null, (x) => x);
    assert.ok(e instanceof TgError);
    const dump = `${e.message}\n${e.stack}\n${JSON.stringify(e, Object.getOwnPropertyNames(e))}`;
    assert.ok(!dump.includes("AAFake") && !dump.includes(token), dump);
    assert.equal(e.cause, undefined);
  }
  assert.equal(redact("see /bot999999:ZZZZZZZZZZZZZZZZZZZZZZZZ/x and tok", "tok"), "see /bot[token]/x and [token]");
  // a real connection failure too
  const real = createTg({ token, baseUrl: "http://127.0.0.1:1", sleep: noSleep, tries: 1 });
  const e = await real.send(1, "x").catch((x) => x);
  assert.ok(!`${e.message}${e.stack}`.includes("AAFake"));
});

test("acc1: authorize needs sender, chat id and private chat to all match; others are reported by id only", () => {
  const msg = (from, chat, text = "hi") => ({ update_id: 1, message: { message_id: 1, from: { id: from }, chat, date: 1, text } });
  assert.equal(authorize(msg(ME, { id: ME, type: "private" }), ME).ok, true);
  assert.equal(authorize(msg(ME, { id: ME, type: "private" }), String(ME)).ok, true); // env value is a string
  assert.deepEqual(authorize(msg(999, { id: 999, type: "private" }), ME), { ok: false, fromId: 999 });
  assert.equal(authorize(msg(ME, { id: -100, type: "group" }), ME).ok, false); // approver typing in a group
  assert.equal(authorize(msg(ME, { id: ME, type: "supergroup" }), ME).ok, false);
  assert.equal(authorize(msg(999, { id: ME, type: "private" }), ME).ok, false);
  const cb = (from, chat) => ({ update_id: 2, callback_query: { id: "c", from: { id: from }, message: { message_id: 7, chat }, data: "v1:a:x:y:z" } });
  const ok = authorize(cb(ME, { id: ME, type: "private" }), ME);
  assert.equal(ok.ev.kind, "callback"); assert.equal(ok.ev.messageId, 7);
  assert.equal(authorize(cb(5, { id: ME, type: "private" }), ME).ok, false);
  assert.equal(authorize(cb(ME, { id: -5, type: "group" }), ME).ok, false);
  assert.equal(authorize({ update_id: 3, callback_query: { id: "c", from: { id: ME }, data: "x" } }, ME).ok, false); // no message: inline
  assert.equal(authorize({ update_id: 4, edited_message: {} }, ME), null);
  assert.equal(authorize({ update_id: 5, message: { from: { id: ME }, chat: { id: ME, type: "private" }, date: 1, photo: [] } }, ME), null);
});

test("poller: offset saved only after handling; a failing handler replays; backoff doubles to 60s", async () => {
  const fk = await fakeTelegram();
  try {
    const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: noSleep });
    const off = join(mkdtempSync(join(tmpdir(), "gate-")), "tg-offset.json");
    fk.pushText(ME, "a"); fk.pushText(ME, "b");
    const seen = [];
    let boom = true;
    const p = createPoller({ tg, offsetPath: off, timeout: 0, onUpdate: async (u) => { if (u.update_id === 2 && boom) { boom = false; throw new Error("crash"); } seen.push(u.update_id); } });
    await assert.rejects(() => p.once(), /crash/);
    assert.equal(loadOffset(off), 2); // update 1 done, update 2 not
    assert.equal(await p.once(), 1); // replays 2 only
    assert.deepEqual(seen, [1, 2]); assert.equal(loadOffset(off), 3);
  } finally { await fk.close(); }
  assert.deepEqual([0, 1, 2, 5, 9].map(backoffMs), [1000, 2000, 4000, 32000, 60000]);
});

test("whoami: reports the next sender's id", async () => {
  const fk = await fakeTelegram();
  try {
    const tg = createTg({ token: fk.token, baseUrl: fk.url, sleep: noSleep });
    fk.pushText(31337, "hello");
    let code;
    const p = whoami(tg, { maxPolls: 6, timeout: 0, onCode: (c) => { code = c; fk.pushText(31337, c); } });
    const w = await p; // first message names the candidate, the one-time code confirms it
    assert.equal(w.id, 31337); assert.equal(w.chat_type, "private"); assert.match(code, /^[0-9]{6}$/);
    assert.equal(await whoami(tg, { maxPolls: 1, timeout: 0 }), null);
  } finally { await fk.close(); }
});

test("text: control and bidi characters are stripped, splitter never breaks a surrogate pair", () => {
  assert.equal(clean("a\u202Eb\u200Bc\u0007d\ufeffe\u2066f"), "abcdef");
  assert.equal(clean("x\r\ny\tz\n"), "x\ny\tz\n");
  const emoji = "😀".repeat(3000);
  const parts = splitText(emoji);
  assert.ok(parts.length >= 2 && parts.every((p) => !/^[\uDC00-\uDFFF]/.test(p) && !/[\uD800-\uDBFF]$/.test(p)));
  assert.equal(parts.join(""), emoji);
});
