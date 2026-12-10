import { createReadStream, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { redactErr } from "./text.mjs";

// Client for the local social-poster (127.0.0.1:3100). Facebook credentials live in the poster, never here.
// Poster contract (from its server.js): no Origin header, JSON content-type; POST /api/upload raw mp4 + x-filename -> {file};
// POST /api/post -> {id,status:"scheduled"}; GET /api/posts; DELETE /api/posts/:id. `when` must be in the future.
// ASSUMED, to confirm against the live poster (build step 11): post objects carry {id,status,when,caption,media:{file}}.
export class PosterError extends Error { constructor(m, status = null) { super(m); this.name = "PosterError"; this.status = status; } }
const sha = (s) => createHash("sha256").update(s).digest("hex");
export const captionSha = sha;
export const toSec = (ms) => Math.ceil(ms / 1000) * 1000; // the poster stores `when` to the second

export function createPoster({ baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 20e3, uploadTimeoutMs = 10 * 60e3 }) {
  async function req(path, { method = "GET", json, body, headers = {}, timeout = timeoutMs, duplex } = {}) {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, { method, headers: { ...(json ? { "content-type": "application/json" } : {}), ...headers }, body: json ? JSON.stringify(json) : body, signal: AbortSignal.timeout(timeout), ...(duplex ? { duplex } : {}) });
    } catch (e) { throw new PosterError(`poster unreachable: ${redactErr(e?.message ?? e)}`); }
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    if (!res.ok) throw new PosterError(`poster ${method} ${path} -> ${res.status} ${redactErr(data?.error ?? text)}`, res.status);
    return data;
  }
  // An answer that is not a post list is an error: "no posts" is never inferred from a response we cannot read.
  const listPosts = async () => { const d = await req("/api/posts"); if (Array.isArray(d)) return d; if (Array.isArray(d?.posts)) return d.posts; throw new PosterError("poster returned an unreadable post list"); };
  return {
    status: () => req("/api/status"),
    // GET /api/health/facebook (docs/poster-health.patch). A poster without it answers 404, which the preflight reads as "unknown", not as "broken".
    health: (page) => req(`/api/health/facebook${page ? `?page=${encodeURIComponent(page)}` : ""}`),
    listPosts,
    async upload(filePath, filename) {
      const size = statSync(filePath).size;
      const d = await req("/api/upload", { method: "POST", body: createReadStream(filePath), duplex: "half", timeout: uploadTimeoutMs, headers: { "x-filename": filename, "content-length": String(size), "content-type": "video/mp4" } });
      if (!d?.file) throw new PosterError("upload returned no file");
      return d.file;
    },
    createPost: ({ caption, file, page, when }) => req("/api/post", { method: "POST", json: { platforms: ["facebook"], caption, media: { file }, page, when } }),
    deletePost: (id) => req(`/api/posts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    async getPost(id) { return (await listPosts()).find((p) => String(p.id) === String(id)) ?? null; },
    // The poster has no idempotency key: look for a live post with the same time and caption before creating one.
    // Without whenMs: a live post with this caption at ANY time (what an automatic retry asks before it posts; a caption holds the day's date).
    async findLive({ whenMs, captionSha: cs }) {
      return (await listPosts()).find((p) => ["scheduled", "publishing", "done"].includes(p.status) && (whenMs == null || toSec(Date.parse(p.when)) === toSec(whenMs)) && sha(p.caption ?? "") === cs) ?? null;
    },
  };
}
