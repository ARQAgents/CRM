import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

// Local stand-in for the social-poster API. Enforces the same guards: no Origin header, JSON content-type, `when` in the future.
export async function fakePoster({ now = () => Date.now() } = {}) {
  const st = { posts: [], uploads: new Map(), calls: [], down: false, postCount: 0, nextStatus: null };
  const srv = createServer((req, res) => {
    const chunks = []; req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (st.down) return req.socket.destroy();
      const body = Buffer.concat(chunks), reply = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      st.calls.push(`${req.method} ${req.url}`);
      if (req.headers.origin) return reply(403, { error: "csrf" });
      if (req.method === "GET" && req.url === "/api/status") return reply(200, { ok: true, facebook: { token: "valid" } });
      if (req.method === "GET" && req.url.startsWith("/api/health/facebook") && st.health !== undefined) return reply(200, st.health);
      if (req.method === "POST" && req.url === "/api/upload") { st.onUpload?.(); const file = `${randomUUID()}.mp4`; st.uploads.set(file, { name: req.headers["x-filename"], bytes: body.length }); return reply(200, { file }); }
      if (req.method === "POST" && req.url === "/api/post") {
        if (!String(req.headers["content-type"]).includes("application/json")) return reply(415, { error: "json only" });
        const j = JSON.parse(body.toString());
        if (st.createStatus) return reply(st.createStatus, { error: "injected" });
        if (!st.uploads.has(j.media?.file)) return reply(400, { error: "unknown file" });
        if (Date.parse(j.when) <= now()) return reply(400, { error: "when must be in the future" });
        st.postCount++;
        let status = "scheduled"; // like the real poster, a post that failed carries an explicit {ok:false} for its platform (tests that want another record overwrite results)
        const post = { id: `p${st.postCount}`, get status() { return status; }, set status(v) { status = v; if (v === "failed" && !Object.keys(this.results).length) this.results = Object.fromEntries(this.platforms.map((p) => [p, { ok: false, error: "injected failure" }])); }, platforms: j.platforms, caption: j.caption, media: j.media, page: j.page, when: j.when, results: {} };
        st.posts.push(post); if (st.storeThen) return reply(st.storeThen, { error: "stored, but the answer is an error" }); return reply(200, post);
      }
      if (req.method === "GET" && req.url === "/api/posts") return st.badList ? reply(200, { ok: true }) : reply(200, st.hideList ? [] : st.posts);
      const del = /^\/api\/posts\/([^/]+)$/.exec(req.url);
      if (req.method === "DELETE" && del) { const i = st.posts.findIndex((p) => p.id === del[1]); if (i < 0) return reply(404, { error: "no such post" }); st.onDelete?.(); if (st.deleteFails) return reply(500, { error: "boom" }); st.posts.splice(i, 1); return reply(200, { ok: true }); }
      reply(404, { error: "not found" });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  st.url = `http://127.0.0.1:${srv.address().port}`;
  st.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  return st;
}
