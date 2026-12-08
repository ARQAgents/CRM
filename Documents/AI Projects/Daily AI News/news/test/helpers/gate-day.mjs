import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDraft } from "./gate-draft.mjs";
import { loadDraft, initialStories } from "../../src/gate/draft.mjs";
import { newDay } from "../../src/gate/state.mjs";
import { buildSchedule } from "../../src/gate/time.mjs";
import { loadGateCfg, D } from "./gate-cfg.mjs";

export const tmpDir = () => mkdtempSync(join(tmpdir(), "gate-"));
// A day already in AWAITING_APPROVAL with card B message ids 1000+i.
export function awaitingDay(specs, { date = D } = {}) {
  const cfg = loadGateCfg();
  const root = tmpDir();
  const d = makeDraft(join(root, "out"), { date, specs });
  const draft = loadDraft(d.outDir);
  const stories = initialStories(draft).map((s, i) => ({ ...s, card_msg_ids: { a: [900 + i], b: 1000 + i } }));
  const day = { ...newDay({ date, channel: cfg.channel, lang: "en" }), phase: "AWAITING_APPROVAL", phase_started_at: 1, draft: { episode_sha: draft.draftEpisodeSha, meta_sha: draft.metaSha }, stories, tg: { request_sent_at: 1, digest_msg_id: 5 }, render: { dir: "full", failed: { reason: "no video in this unit test", notified: true } } };
  return { cfg, root, d, draft, day, sched: buildSchedule(date, cfg) };
}
export const tapOf = (s, act, over = {}) => ({ kind: "callback", callbackId: "c", data: `v1:${act}:${s.sid6}:${(over.vh ?? s.story_sha.slice(0, 6))}:${over.nonce ?? s.nonce}`, messageId: over.messageId ?? s.card_msg_ids.b });
