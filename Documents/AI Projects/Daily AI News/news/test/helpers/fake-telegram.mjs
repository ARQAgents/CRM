import { createServer } from "node:http";
import { parseMultipart } from "./mp.mjs";

// A local stand-in for api.telegram.org: records every call, serves queued updates, can inject failures.
export async function fakeTelegram({ token = "123456789:AAFakeTokenFakeTokenFakeToken_1", now = () => Date.now() } = {}) {
  const st = { token, now, sent: [], videos: [], failVideo: 0, edits: [], answers: [], calls: [], updates: [], nextId: 100, nextUpdate: 1, failNext: 0, failStatus: 500, rejectSend: null };
  const srv = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c));
    req.on("end", async () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url);
      const reply = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (!m || m[1] !== token) return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
      const multi = /multipart\/form-data/.test(req.headers["content-type"] ?? "");
      const p = multi ? parseMultipart(b, req.headers["content-type"]) : b ? JSON.parse(b) : {};
      st.calls.push({ method: m[2], params: p });
      if (st.failNext > 0 && m[2] !== "getUpdates") { st.failNext--; return reply(st.failStatus, { ok: false, error_code: st.failStatus, description: "injected" }); }
      switch (m[2]) {
        case "sendMessage": {
          if (st.sendDelay && String(p.text).startsWith("ALERT: (delayed")) await new Promise((r) => setTimeout(r, st.sendDelay));
          if (st.rejectSend) return reply(400, { ok: false, error_code: 400, description: st.rejectSend });
          const msg = { message_id: st.nextId++, date: Math.floor(st.now() / 1000), chat: { id: p.chat_id }, text: p.text, reply_markup: p.reply_markup };
          st.sent.push(msg); return reply(200, { ok: true, result: msg });
        }
        case "sendVideo": {
          if (st.videoDelay) await new Promise((r) => setTimeout(r, st.videoDelay));
          if (st.rejectVideo) return reply(400, { ok: false, error_code: 400, description: "Bad Request: wrong file" });
          if (st.failVideo > 0) { st.failVideo--; return reply(500, { ok: false, error_code: 500, description: "injected video failure" }); }
          const msg = { message_id: st.nextId++, date: Math.floor(st.now() / 1000), chat: { id: Number(p.chat_id) }, caption: p.caption, video: p.video };
          st.videos.push(msg); return reply(200, { ok: true, result: msg });
        }
        case "getMe": return reply(200, { ok: true, result: { id: 1, is_bot: true, username: "news_gate_test_bot" } });
        case "answerCallbackQuery": st.answers.push(p); return reply(200, { ok: true, result: true });
        case "editMessageReplyMarkup": st.edits.push(p); return reply(200, { ok: true, result: true });
        case "getUpdates": {
          st.updates = st.updates.filter((u) => u.update_id >= (p.offset ?? 0)); // Telegram forgets confirmed updates
          const t0 = Date.now();
          while (!st.updates.some((u) => u.update_id >= (p.offset ?? 0)) && Date.now() - t0 < Math.min((p.timeout ?? 0) * 1000, 150)) await new Promise((r) => setTimeout(r, 10));
          return reply(200, { ok: true, result: st.updates.filter((u) => u.update_id >= (p.offset ?? 0)) });
        }
        default: return reply(404, { ok: false, error_code: 404, description: "no such method" });
      }
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  st.url = `http://127.0.0.1:${srv.address().port}`;
  st.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  const chat = (id, type = "private") => ({ id, type });
  st.pushText = (fromId, text, { chatId = fromId, type = "private", date = Math.floor(Date.now() / 1000) } = {}) => st.updates.push({ update_id: st.nextUpdate++, message: { message_id: st.nextId++, from: { id: fromId, first_name: "Founder" }, chat: chat(chatId, type), date, text } });
  st.pushTap = (fromId, data, messageId, { chatId = fromId, type = "private" } = {}) => st.updates.push({ update_id: st.nextUpdate++, callback_query: { id: `cb${st.nextUpdate}`, from: { id: fromId, first_name: "Founder" }, message: { message_id: messageId, chat: chat(chatId, type) }, data } });
  return st;
}
