import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPoster, captionSha, PosterError } from "../src/gate/poster.mjs";
import { fakePoster } from "./helpers/fake-poster.mjs";
import { tmpDir } from "./helpers/gate-day.mjs";

test("poster client: upload, schedule, list, find a live duplicate, delete; guards enforced", async () => {
  const when = Date.now() + 3600e3;
  const fp = await fakePoster();
  try {
    const p = createPoster({ baseUrl: fp.url });
    assert.equal((await p.status()).ok, true);
    const f = join(tmpDir(), "v.mp4"); writeFileSync(f, Buffer.alloc(5000, 1));
    const file = await p.upload(f, "arq-daily-ai-news-2026-12-07.mp4");
    assert.equal(fp.uploads.get(file).bytes, 5000); assert.equal(fp.uploads.get(file).name, "arq-daily-ai-news-2026-12-07.mp4");
    assert.equal(await p.findLive({ whenMs: when, captionSha: captionSha("cap") }), null);
    const post = await p.createPost({ caption: "cap", file, page: "pg", when: new Date(when).toISOString() });
    assert.equal(post.status, "scheduled"); assert.deepEqual(fp.posts[0].platforms, ["facebook"]);
    assert.equal((await p.findLive({ whenMs: when, captionSha: captionSha("cap") })).id, post.id);
    assert.equal(await p.findLive({ whenMs: when, captionSha: captionSha("other") }), null);
    assert.equal((await p.getPost(post.id)).id, post.id);
    await assert.rejects(() => p.createPost({ caption: "c", file, page: "pg", when: new Date(Date.now() - 1000).toISOString() }), (e) => e instanceof PosterError && e.status === 400);
    await p.deletePost(post.id);
    assert.equal(await p.getPost(post.id), null);
    fp.down = true;
    await assert.rejects(() => p.listPosts(), /unreachable/);
  } finally { await fp.close(); }
});
