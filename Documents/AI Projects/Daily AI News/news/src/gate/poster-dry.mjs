import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PosterError } from "./poster.mjs";
import { renameRetry } from "./state.mjs";

// --dry-run-day: the poster client with the publishing half cut off. status() and health() still ask the real poster (so the preflight is
// real); upload, createPost, deletePost and the post list work on small records under <root>/dryrun and log what WOULD have been posted.
// It has no way to reach POST /api/upload or POST /api/post: only the two read-only calls are passed through.
export function createDryRunPoster({ real, dir, log = () => {} }) {
  mkdirSync(dir, { recursive: true });
  const file = (id) => join(dir, `${String(id).replace(/[^\w-]/g, "_")}.json`);
  const all = () => readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  return {
    status: () => real.status(),
    health: (page) => real.health(page),
    listPosts: async () => all(),
    async upload(filePath, filename) {
      const bytes = statSync(filePath).size;
      log({ evt: "dry_run_would_upload", filename, bytes });
      return `dryrun-${filename}`;
    },
    async createPost({ caption, file: media, page, when }) {
      const id = `dryrun-${createHash("sha256").update(`${when}\0${caption}`).digest("hex").slice(0, 10)}`;
      const post = { id, status: "scheduled", platforms: ["facebook"], caption, media: { file: media }, page, when, results: {} };
      writeFileSync(`${file(id)}.tmp`, JSON.stringify(post)); renameRetry(`${file(id)}.tmp`, file(id));
      log({ evt: "dry_run_would_post", id, when, page, platforms: ["facebook"], media: media, caption });
      return post;
    },
    async deletePost(id) {
      try { statSync(file(id)); } catch { throw new PosterError("dry-run: no such post", 404); }
      rmSync(file(id)); log({ evt: "dry_run_would_delete", id });
    },
    async getPost(id) { try { return JSON.parse(readFileSync(file(id), "utf8")); } catch { return null; } },
    async findLive({ whenMs, captionSha: cs }) {
      return all().find((p) => Date.parse(p.when) === whenMs && createHash("sha256").update(p.caption ?? "").digest("hex") === cs) ?? null;
    },
  };
}
