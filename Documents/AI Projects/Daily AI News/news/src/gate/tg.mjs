import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { renameRetry } from "./state.mjs";
import { dirname, basename } from "node:path";
import { splitText } from "./text.mjs";
import { randomInt } from "node:crypto";

// Telegram over plain fetch. The bot token is in every request URL, and Node's fetch errors can embed the URL,
// so nothing thrown from here ever carries the raw error text: it is rebuilt and scrubbed first.
export class TgError extends Error {
  constructor(message, { code = null, retryAfter = null } = {}) { super(message); this.name = "TgError"; this.code = code; this.retryAfter = retryAfter; }
}
export const redact = (s, token) => String(s).split(token).join("[token]").replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, "[token]");
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
// 60 s plus 10 s per MB, at most 300 s: a stuck upload ends instead of hanging the gate
export const videoTimeoutMs = (bytes) => Math.min(300e3, 60e3 + 10e3 * Math.ceil(bytes / 1048576));
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const backoffMs = (n) => Math.min(60, 2 ** n) * 1000; // 2s, 4s ... capped at 60s

export function createTg({ token, baseUrl = "https://api.telegram.org", fetchImpl = globalThis.fetch, sleep = defaultSleep, tries = 3 }) {
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN missing");
  const scrub = (s) => redact(s, token);

  // form = a FormData body (file upload); otherwise params go as JSON
  async function call(method, params = {}, timeoutMs = 20e3, form = null) {
    let res, body;
    try {
      res = await fetchImpl(`${baseUrl}/bot${token}/${method}`, { method: "POST", ...(form ? { body: form } : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }), signal: AbortSignal.timeout(timeoutMs) });
      body = await res.json();
    } catch (e) {
      throw new TgError(scrub(`${method} failed: ${e?.name ?? "Error"}: ${e?.message ?? e}`)); // no `cause`: it can hold the URL
    }
    if (!body?.ok) throw new TgError(scrub(`${method} refused: ${body?.error_code ?? res.status} ${body?.description ?? ""}`.trim()), { code: body?.error_code ?? res.status, retryAfter: body?.parameters?.retry_after ?? null });
    return body.result;
  }

  async function retrying(fn, max = tries) {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (e) {
        if (i >= max || (e.code >= 400 && e.code < 500 && e.code !== 429)) throw e; // a 4xx (except rate limit) will not get better
        await sleep(e.retryAfter ? e.retryAfter * 1000 : backoffMs(i - 1));
      }
    }
  }

  return {
    call,
    // Returns the id of every chunk; the keyboard rides on the last one. Throws after `tries` failures; nothing is stored by the caller before this resolves.
    async send(chatId, text, { markup = null, tries: max = tries } = {}) {
      const parts = splitText(text);
      const ids = []; let date = null;
      for (const [i, part] of parts.entries()) {
        const m = await retrying(() => call("sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true, ...(markup && i === parts.length - 1 ? { reply_markup: markup } : {}) }), max);
        ids.push(m.message_id); date = m.date ? m.date * 1000 : null; // Telegram's own clock
      }
      return { ids, last: ids.at(-1), date };
    },
    // Multipart upload of a local video (the bot API takes up to 50 MB), ONE attempt: the caller runs it outside the gate queue and decides what a failure means.
    async sendVideo(chatId, filePath, { caption = "", markup = null } = {}) {
      const size = statSync(filePath).size;
      if (size > MAX_VIDEO_BYTES) throw new TgError("sendVideo refused: the file is over the 50 MB bot limit");
      const bytes = readFileSync(filePath);
      const m = await (() => {
        const form = new FormData();
        form.set("chat_id", String(chatId)); form.set("caption", caption.slice(0, 1000)); form.set("supports_streaming", "true");
        if (markup) form.set("reply_markup", JSON.stringify(markup));
        form.set("video", new Blob([bytes], { type: "video/mp4" }), basename(filePath));
        return call("sendVideo", {}, videoTimeoutMs(size), form);
      })();
      return { last: m.message_id, date: m.date ? m.date * 1000 : null };
    },
    answerCallback: (id, text = "") => call("answerCallbackQuery", { callback_query_id: id, text: text.slice(0, 200) }),
    editMarkup: (chatId, messageId, markup) => call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: markup ?? { inline_keyboard: [] } }),
    getUpdates: ({ offset = 0, timeout = 25 } = {}) => call("getUpdates", { offset, timeout, allowed_updates: ["message", "callback_query"] }, (timeout + 10) * 1000),
    sleep,
  };
}

// Auth before any parsing of content: sender id, chat id and chat type must all be the approver's private chat.
// -> {ok:true, ev} | {ok:false, fromId} (caller logs the id only) | null (update type we never act on)
export function authorize(update, approverId) {
  const want = Number(approverId);
  const cb = update.callback_query, msg = update.message;
  if (cb) {
    const chat = cb.message?.chat;
    if (cb.from?.id !== want || !chat || chat.id !== want || chat.type !== "private") return { ok: false, fromId: cb.from?.id ?? null };
    return { ok: true, ev: { kind: "callback", updateId: update.update_id, callbackId: cb.id, data: String(cb.data ?? ""), messageId: cb.message.message_id, from: cb.from } };
  }
  if (msg) {
    if (msg.from?.id !== want || msg.chat?.id !== want || msg.chat?.type !== "private") return { ok: false, fromId: msg.from?.id ?? null };
    if (typeof msg.text !== "string") return null;
    return { ok: true, ev: { kind: "text", updateId: update.update_id, text: msg.text, date: msg.date * 1000, messageId: msg.message_id, from: msg.from } };
  }
  return null;
}

export function loadOffset(path) { try { return JSON.parse(readFileSync(path, "utf8")).offset ?? 0; } catch { return 0; } }
export function saveOffset(path, offset) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify({ offset })); renameRetry(`${path}.tmp`, path);
}

// Long-poll loop. The offset is saved only after the update was handled, so a crash replays it (handlers are idempotent).
export function createPoller({ tg, offsetPath, onUpdate, onError = () => {}, timeout = 25 }) {
  let stopped = false, fails = 0;
  return {
    stop() { stopped = true; },
    // one getUpdates round; returns the number of updates handled
    async once() {
      const offset = loadOffset(offsetPath);
      const ups = await tg.getUpdates({ offset, timeout });
      for (const u of ups) { await onUpdate(u); saveOffset(offsetPath, u.update_id + 1); }
      return ups.length;
    },
    async run() {
      while (!stopped) {
        try { await this.once(); fails = 0; } catch (e) { onError(e); await tg.sleep(backoffMs(fails++)); }
      }
    },
  };
}

// Setup helper, in two steps so nobody else can become the approver: (1) the first PRIVATE chat message names a candidate;
// (2) a one-time code is shown to the operator (onCode, e.g. printed in the terminal) and the candidate must send it back.
// A message from any second sender, in any chat, aborts. Returns the confirmed sender, or null if nothing arrived in time.
export async function whoami(tg, { maxPolls = 12, timeout = 25, onCode = () => {}, makeCode = () => String(randomInt(100000, 1000000)) } = {}) {
  const senders = new Set();
  let offset = 0, candidate = null, code = null;
  for (let i = 0; i < maxPolls; i++) {
    const ups = await tg.getUpdates({ offset, timeout });
    for (const u of ups) {
      offset = Math.max(offset, u.update_id + 1);
      const m = u.message;
      if (!m?.from) continue;
      senders.add(m.from.id);
      if (senders.size > 1) throw new Error("more than one distinct sender wrote to the bot during setup: aborting. Make sure only you have the bot's link, then run whoami again.");
      if (m.chat?.type !== "private") continue;
      if (!candidate) { candidate = m.from; code = makeCode(); onCode(code); continue; }
      if (String(m.text ?? "").trim() === code) {
        await tg.getUpdates({ offset, timeout: 0 }); // acknowledge
        return { id: candidate.id, name: [candidate.first_name, candidate.last_name].filter(Boolean).join(" "), username: candidate.username ?? null, chat_type: m.chat.type };
      }
    }
  }
  return null;
}
