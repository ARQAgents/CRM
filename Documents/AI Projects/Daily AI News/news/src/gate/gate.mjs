import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decide } from "./decide.mjs";
import { newDay, transition, setStory, saveDay, loadDay, dayPath, isTerminal } from "./state.mjs";
import { buildSchedule, manilaDate, addDays, isoManila, pht } from "./time.mjs";
import { appendApproval, approvalsPath, verifyLog } from "./approvals.mjs";
import { authorize } from "./tg.mjs";
import { loadDraft, initialStories } from "./draft.mjs";
import { cardA, evidenceB, keyboardB, cutMessage, keyboardC, droppedDigest } from "./cards.mjs";
import { handleCallback, handleText, newNonce } from "./handlers.mjs";
import { buildCut, writeCut, hashCutDir, sha256 } from "./subset.mjs";
import { readNotes, stageInputs, editorDir } from "./editor.mjs";
import { captionSha } from "./poster.mjs";
import { readLedger, hasEpisodeRows, markStory, markDate } from "../ledger.mjs";

export const GATE_VERSION = "0.1.0";
const EMPTY_KB = { inline_keyboard: [] };

// The gate: one tick loop and one update handler, serialized through a single queue (single writer).
// Every side effect follows intent -> effect -> result: the intent is saved first and checked externally after a restart.
// deps: {cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log}
export function createGate(deps) {
  const { cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log = () => {} } = deps;
  const chatId = Number(approverId);
  const ledgerPath = join(dataDir, "ledger.jsonl");
  const P = {
    day: (date) => dayPath(root, cfg.channel, date), out: (date) => join(outRoot, date), cut: (date) => join(outRoot, date, "cut"),
    mp4: (date) => join(outRoot, date, "cut", `arq-daily-ai-news-${date}.mp4`), approvals: (date) => approvalsPath(root, cfg.channel, date),
  };
  let lastName = null, chain = Promise.resolve();
  const queue = (fn) => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };
  const save = (day) => { saveDay(P.day(day.date), day); return day; };
  const audit = (date, rec) => appendApproval(P.approvals(date), { ...rec, now: clock(), approver: { id: Number(approverId), name: lastName }, gateVersion: GATE_VERSION });
  const say = (text, opts) => tg.send(chatId, text, opts);
  const quiet = async (fn, what) => { try { return await fn(); } catch (e) { log({ evt: "error", what, msg: e.message }); return null; } };

  const draftOf = (day) => { const d = loadDraft(P.out(day.date)); if (d.draftEpisodeSha !== day.draft.episode_sha) throw new Error("draft changed on disk since the cards were sent"); return d; };
  const svOf = (draft, sid) => draft.svs.find((s) => s.sid6 === sid);

  // ---------- facts probed from outside, fed to the pure decide() ----------
  async function probe(day) {
    const f = {};
    const track = (key) => {
      const j = day[key];
      const st = j?.pid != null ? runner.status(j.pid) : { alive: false, exit: null };
      f[key === "pipeline" ? "pipelineAlive" : "renderAlive"] = st.alive;
      if (!st.alive && st.exit != null && j.exit == null) day = save({ ...day, [key]: { ...j, exit: st.exit } });
    };
    if (day.phase === "GATHERING") {
      track("pipeline");
      f.draftReady = existsSync(join(P.out(day.date), "episode.json")) && existsSync(join(P.out(day.date), "episode.meta.json")) && hasEpisodeRows(readLedger(ledgerPath), day.date);
    }
    if (day.phase === "RENDERING") { track("render"); f.mp4Exists = existsSync(P.mp4(day.date)); }
    return { day, f };
  }

  // ---------- the tick ----------
  const tick = () => queue(async () => {
    const today = manilaDate(clock());
    for (const date of [addDays(today, -1), today]) await advance(date);
  });

  async function advance(date) {
    for (let i = 0; i < 16; i++) {
      let day = loadDay(P.day(date));
      if (day?.corrupt) { if (!gateCorruptSeen.has(date)) { gateCorruptSeen.add(date); log({ evt: "corrupt_state", date }); await quiet(() => say(`ALERT: state file for ${date} is corrupt (and its backup). The gate will do nothing for that day. Fix or delete ${P.day(date)}.`), "alert"); } return; }
      if (!day && date !== manilaDate(clock())) return;
      let facts = {};
      if (day) ({ day, f: facts } = await probe(day));
      const action = decide(day, clock(), cfg, { ...facts });
      if (action.do === "noop") return;
      const progressed = await run(action, day, date).catch((e) => { log({ evt: "action_failed", action: action.do, date, msg: e.message }); return false; });
      if (!progressed) return;
    }
  }
  const gateCorruptSeen = new Set();

  // Each action returns true when it changed persisted state (so the loop asks decide() again), false to wait for the next tick.
  async function run(a, day, date) {
    const now = clock();
    const to = (d, phase, patch = {}) => save(transition(d, phase, now, patch));
    switch (a.do) {
      case "create_day": save(newDay({ date, channel: cfg.channel, lang: cfg.lang })); return true;
      case "create_skip": to(newDay({ date, channel: cfg.channel, lang: cfg.lang }), a.to, { reason: a.reason }); return true;
      case "fail": to(day, a.to, { reason: a.reason }); if (a.to === "PUBLISH_FAILED") audit(date, { event: "publish_failed", reason: a.reason, cut_sha: day.cut?.cut_sha }); return true;
      case "preflight": {
        const r = await preflight({ date });
        const d = { ...day, preflight: { ok: r.ok, at: now, detail: r.detail ?? null } };
        if (r.ok) save(d); else to(d, "SKIPPED_PREFLIGHT", { reason: `preflight failed: ${r.detail}` });
        return true;
      }
      case "start_pipeline": {
        let d = to(day, "GATHERING", { pipeline: { started_at: now, pid: null, exit: null }, run_id: null });
        const { pid } = runner.start("pipeline", { date, lang: cfg.lang, outDir: P.out(date) });
        save({ ...d, pipeline: { ...d.pipeline, pid } });
        return true;
      }
      case "kill_pipeline": runner.kill(day.pipeline.pid); save({ ...day, pipeline: { ...day.pipeline, exit: 124 } }); return true;
      case "mark_drafted": return markDrafted(day, to);
      case "poll_editor": {
        const draft = loadDraft(P.out(date));
        const r = readNotes(editorDir(root, date), { episodeSha: draft.draftEpisodeSha, storyIds: draft.svs.map((s) => s.id) });
        if (r.status === "missing") return false;
        save({ ...day, editor: { checked: true, status: r.status, notes_sha: r.sha ?? null } });
        return true;
      }
      case "send_cards": return sendCards(day, to);
      case "remind": {
        const left = day.stories.filter((s) => s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT").length;
        await say(day.phase === "CUT_PROPOSED" ? `Reminder: confirm or cancel the cut before ${pht(buildSchedule(date, cfg).cutoff)}. No tap = no post.` : `Reminder: ${left} stor${left === 1 ? "y" : "ies"} undecided. Cutoff ${pht(buildSchedule(date, cfg).cutoff)}. No decision = no post.`);
        save({ ...day, reminders_sent: [...day.reminders_sent, a.key] });
        return true;
      }
      case "red_wait_lapse": {
        const d = setStory(day, a.sid, "PENDING", { nonce: newNonce(), red_wait: null });
        save(d); await refreshCard(d, a.sid);
        await quiet(() => say(`The red confirmation window for ${a.sid} expired. Tap "Approve (type to confirm)" to start again, or Reject.`), "red lapse notice");
        return true;
      }
      case "expire": return expire(day, a.reason, to);
      case "propose_cut": return proposeCut(day, to);
      case "send_cut": return sendCut(day);
      case "start_render": return startRender(day, to, false);
      case "restart_render": return startRender(day, to, true);
      case "kill_render": runner.kill(day.render.pid); save({ ...day, render: { ...day.render, exit: 124 } }); return true;
      case "finish_render": save({ ...day, render: { ...day.render, mp4_sha: sha256(readFileSync(P.mp4(date))) } }); return true;
      case "mark_rendered": to(day, "RENDERED"); return true;
      case "schedule_publish": return schedulePublish(day, to);
      case "recheck_post": return recheckPost(day, to);
      case "poll_post": return pollPost(day, to);
      case "finalize": return finalize(day);
    }
    throw new Error(`unknown action ${a.do}`);
  }

  async function markDrafted(day, to) {
    let draft;
    try {
      draft = loadDraft(P.out(day.date));
      if (draft.episode.lang !== cfg.lang) throw new Error(`episode lang ${draft.episode.lang}, gate wants ${cfg.lang}`);
    } catch (e) { to(day, "SKIPPED_PIPELINE", { reason: `draft unreadable: ${e.message}` }); return true; }
    const d = { ...day, run_id: draft.meta.run_id, draft: { episode_sha: draft.draftEpisodeSha, meta_sha: draft.metaSha }, stories: initialStories(draft) };
    if (cfg.editor.enabled) stageInputs(P.out(day.date), editorDir(root, day.date));
    to(d, "DRAFTED");
    return true;
  }

  async function sendCards(day, to) {
    const draft = draftOf(day);
    let d = day;
    let notes = null;
    if (cfg.editor.enabled) { const r = readNotes(editorDir(root, d.date), { episodeSha: draft.draftEpisodeSha, storyIds: draft.svs.map((s) => s.id) }); if (r.status === "ok") notes = r; d = { ...d, editor: { ...d.editor, status: r.status, notes_sha: r.sha ?? null } }; }
    if (!d.tg.request_sent_at) {
      d = save({ ...d, tg: { ...d.tg, request_sent_at: clock() } });
      audit(d.date, { event: "request_sent", draft_episode_sha: d.draft.episode_sha, editor_notes_sha256: d.editor.notes_sha ?? null });
    }
    for (const [i, sv] of draft.svs.entries()) {
      let s = d.stories[i];
      if (!s.card_msg_ids.a.length) {
        const r = await say(cardA(sv, { index: i + 1, total: draft.svs.length, editor: notes?.byStory.get(sv.id) ?? null }));
        s = { ...s, card_msg_ids: { ...s.card_msg_ids, a: r.ids } };
        d = save({ ...d, stories: d.stories.map((x, k) => (k === i ? s : x)) });
        audit(d.date, { event: "card_sent", story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: d.draft.episode_sha, message_id: r.last });
      }
      if (s.card_msg_ids.b == null) {
        const r = await say(evidenceB(sv), { markup: keyboardB(sv, s) });
        s = { ...s, card_msg_ids: { ...s.card_msg_ids, b: r.last } };
        d = save({ ...d, stories: d.stories.map((x, k) => (k === i ? s : x)) });
      }
    }
    if (d.tg.digest_msg_id == null) { const r = await say(droppedDigest(draft.meta)); d = save({ ...d, tg: { ...d.tg, digest_msg_id: r.last } }); }
    to(d, "AWAITING_APPROVAL");
    return true;
  }

  async function refreshCard(day, sid) {
    const s = day.stories.find((x) => x.sid6 === sid);
    if (!s?.card_msg_ids.b) return;
    const sv = svOf(loadDraft(P.out(day.date)), sid);
    await quiet(() => tg.editMarkup(chatId, s.card_msg_ids.b, keyboardB(sv, s)), "refresh card");
  }
  const refreshCut = (day) => day.cut?.msg_id ? quiet(() => tg.editMarkup(chatId, day.cut.msg_id, EMPTY_KB), "refresh cut") : null;

  async function expire(day, reason, to) {
    let d = day;
    const closed = [];
    for (const s of d.stories) if (s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT") { d = setStory(d, s.sid6, "REJECTED_TIMEOUT", { red_wait: null }); closed.push(s); audit(d.date, { event: "timeout", story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: d.draft?.episode_sha, reason }); }
    audit(d.date, { event: "expired", reason, draft_episode_sha: d.draft?.episode_sha });
    d = to(d, "EXPIRED", { reason });
    for (const s of closed) await refreshCard(d, s.sid6);
    await refreshCut(d);
    return true;
  }

  async function proposeCut(day, to) {
    const draft = draftOf(day);
    const approved = day.stories.filter((s) => s.status === "APPROVED");
    let cut = { nonce: newNonce(), msg_id: null, skip: true, cut_sha: null, void: false };
    if (approved.length >= cfg.min_approved) {
      const c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: approved.map((s) => s.id), templates, minStories: cfg.min_approved });
      rmSync(P.cut(day.date), { recursive: true, force: true });
      writeCut(P.cut(day.date), c, day.draft.episode_sha);
      cut = { ...cut, skip: false, cut_sha: c.cutSha, caption_sha: c.captionSha, approved_ids: approved.map((s) => s.id), words: c.words.total };
    }
    audit(day.date, { event: "cut_proposed", cut_sha: cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: cut.skip ? "fewer than the minimum approved" : null });
    to(day, "CUT_PROPOSED", { cut });
    return true;
  }

  async function sendCut(day) {
    const draft = draftOf(day);
    const approved = day.stories.filter((s) => s.status === "APPROVED");
    const rejected = day.stories.filter((s) => s.status !== "APPROVED").map((s) => ({ sid6: s.sid6, headline: svOf(draft, s.sid6).ep.headline, why: s.status === "REJECTED_TIMEOUT" ? "timeout" : s.status === "REJECTED" ? "rejected" : "undecided" }));
    let view = { cutSha: day.cut.cut_sha ?? "000000", caption: "", sources: "", words: 0, lang: day.lang };
    if (!day.cut.skip) {
      const h = hashCutDir(P.cut(day.date));
      if (h.cutSha !== day.cut.cut_sha) throw new Error("cut files changed on disk after they were proposed");
      view = { cutSha: h.cutSha, caption: readFileSync(join(P.cut(day.date), "caption.txt"), "utf8"), sources: readFileSync(join(P.cut(day.date), "sources.txt"), "utf8"), words: day.cut.words, lang: day.lang };
    }
    const sched = buildSchedule(day.date, cfg);
    const r = await say(cutMessage({ date: day.date, approved, rejected, cut: view, minApproved: cfg.min_approved, cutoff: sched.cutoff }), { markup: keyboardC(view, day.cut.nonce, approved.length, cfg.min_approved) });
    save({ ...day, cut: { ...day.cut, msg_id: r.last } });
    return true;
  }

  async function startRender(day, to, restart) {
    const draft = draftOf(day);
    const approvedIds = day.cut.approved_ids;
    const c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds, templates, minStories: cfg.min_approved });
    if (c.cutSha !== day.cut.cut_sha || hashCutDir(P.cut(day.date)).cutSha !== day.cut.cut_sha) { to(day, "RENDER_FAILED", { reason: "cut changed after approval; refusing to render" }); return true; }
    rmSync(P.mp4(day.date), { force: true }); // never trust an mp4 a dead child may have half written
    const d0 = restart ? save({ ...day, render: { ...day.render, pid: null, exit: null, mp4_sha: null, restarts: day.render.restarts + 1 } }) : to(day, "RENDERING", { render: { started_at: clock(), pid: null, exit: null, restarts: 0, mp4_sha: null } });
    audit(day.date, { event: "render_start", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: restart ? "restart" : null });
    const { pid } = runner.start("render", { date: day.date, cutDir: P.cut(day.date), episodePath: join(P.cut(day.date), "episode.json") });
    save({ ...d0, render: { ...d0.render, pid } });
    return true;
  }

  async function schedulePublish(day, to) {
    const date = day.date, sched = buildSchedule(date, cfg);
    const h = hashCutDir(P.cut(date));
    if (h.cutSha !== day.cut.cut_sha || sha256(readFileSync(P.mp4(date))) !== day.render.mp4_sha) { to(day, "PUBLISH_FAILED", { reason: "cut or video changed after approval; refusing to publish" }); audit(date, { event: "publish_failed", reason: "hash mismatch", cut_sha: day.cut.cut_sha }); return true; }
    const caption = readFileSync(join(P.cut(date), "caption.txt"), "utf8");
    const cs = captionSha(caption);
    if (cs !== day.cut.caption_sha) { to(day, "PUBLISH_FAILED", { reason: "caption differs from the approved caption" }); return true; }
    const whenMs = day.publish?.retry_when ?? sched.publishAt;
    let d = save({ ...day, publish: { ...day.publish, intent_at: day.publish?.intent_at ?? clock(), when_ms: whenMs, caption_sha: cs, upload_file: day.publish?.upload_file ?? null, post_id: null, recheck_at: null, last_poll_at: null, last_error: null } });
    try {
      if (!d.publish.upload_file) { const file = await poster.upload(P.mp4(date), `arq-daily-ai-news-${date}.mp4`); d = save({ ...d, publish: { ...d.publish, upload_file: file } }); }
      const live = await poster.findLive({ whenMs, captionSha: cs }); // unreachable here throws: we never POST blind
      const post = live ?? await poster.createPost({ caption, file: d.publish.upload_file, page: cfg.poster.page_id, when: isoManila(whenMs) });
      d = { ...d, publish: { ...d.publish, post_id: post.id, adopted: !!live } };
    } catch (e) { save({ ...d, publish: { ...d.publish, last_error: e.message } }); log({ evt: "schedule_failed", msg: e.message }); return false; }
    audit(date, { event: "scheduled", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: `post ${d.publish.post_id} for ${isoManila(whenMs)}` });
    to(d, "SCHEDULED");
    await quiet(() => say(`Scheduled for ${pht(whenMs)}. /hold cancels it until then. Post id ${d.publish.post_id}.`), "scheduled notice");
    return true;
  }

  async function recheckPost(day, to) {
    let post;
    try { post = await poster.getPost(day.publish.post_id); } catch (e) { log({ evt: "recheck_unreachable", msg: e.message }); return false; }
    const ok = post && post.status === "scheduled" && Date.parse(post.when) === day.publish.when_ms && post.media?.file === day.publish.upload_file && captionSha(post.caption ?? "") === day.publish.caption_sha;
    if (ok) { save({ ...day, publish: { ...day.publish, recheck_at: clock() } }); return true; }
    await quiet(() => poster.deletePost(day.publish.post_id), "delete mismatched post");
    audit(day.date, { event: "publish_failed", reason: "06:55 re-check: the scheduled post is gone or differs from the approved one", cut_sha: day.cut.cut_sha });
    to(day, "PUBLISH_FAILED", { reason: "06:55 re-check mismatch: post deleted" });
    return true;
  }

  async function pollPost(day, to) {
    const sched = buildSchedule(day.date, cfg);
    let post = null, err = null;
    try { post = await poster.getPost(day.publish.post_id); } catch (e) { err = e; }
    const d = { ...day, publish: { ...day.publish, last_poll_at: clock() } };
    if (post?.status === "done") {
      audit(day.date, { event: "published", cut_sha: day.cut.cut_sha, reason: `post ${post.id}` });
      to(d, "PUBLISHED", { publish: { ...d.publish, result: post.results ?? null } });
      return true;
    }
    if (post && ["failed", "partial", "missed"].includes(post.status)) { audit(day.date, { event: "publish_failed", reason: `poster status ${post.status}`, cut_sha: day.cut.cut_sha }); to(d, "PUBLISH_FAILED", { reason: `poster reports ${post.status}`, publish: { ...d.publish, result: post.results ?? null } }); return true; }
    if (clock() > sched.hardStop) { audit(day.date, { event: "publish_failed", reason: "not confirmed by the hard stop", cut_sha: day.cut.cut_sha }); to(d, "PUBLISH_FAILED", { reason: err ? `poster unreachable at the hard stop: ${err.message}` : "not published by the hard stop" }); return true; }
    save(d);
    return false;
  }

  // ---------- terminal days: ledger + one notification with the log head ----------
  function finalizeLedger(day) {
    const p = day.phase, date = day.date;
    if (p === "TAKEN_DOWN") return;
    if (["SKIPPED_PREFLIGHT", "SKIPPED_PIPELINE", "SKIPPED_MISSED_START"].includes(p)) { markDate(ledgerPath, date, "rejected"); return; }
    const keepApproved = p === "PUBLISH_FAILED" || p === "HELD"; // approved stories were made public-ready: they stay "seen"
    for (const s of day.stories) {
      if (s.status === "REJECTED") markStory(ledgerPath, s.id, "blocked");
      else if (s.status === "APPROVED") { if (p === "PUBLISHED") markStory(ledgerPath, s.id, "published"); else if (!keepApproved) markStory(ledgerPath, s.id, "rejected"); }
      else markStory(ledgerPath, s.id, "rejected"); // timeout / never decided: free again
    }
  }
  async function finalize(day) {
    finalizeLedger(day);
    const v = verifyLog(P.approvals(day.date));
    const head = v.ok ? `\nApprover log: ${v.lines} lines, head ${v.head}` : "";
    const why = day.reason ? ` (${day.reason})` : "";
    const msg = {
      PUBLISHED: `PUBLISHED ${day.date}. Post ${day.publish?.post_id}${day.publish?.result ? ` ${JSON.stringify(day.publish.result).slice(0, 300)}` : ""}`,
      EXPIRED: `No publish today (timeout)${why}. Nothing was posted.`, SKIPPED_BY_FOUNDER: "Today is skipped. Nothing was posted.",
      SKIPPED_PREFLIGHT: `No publish today: ${day.reason}`, SKIPPED_PIPELINE: `No publish today: pipeline ${day.reason ?? "failed"}`, SKIPPED_MISSED_START: `No publish today: gate did not start by ${cfg.schedule.start_not_after} (${day.reason}).`,
      RENDER_FAILED: `No publish today: render failed${why}.`, PUBLISH_FAILED: `PUBLISH FAILED${why}. /retry works until ${cfg.schedule.hard_stop}.`, HELD: "Held. The scheduled post was cancelled.", TAKEN_DOWN: "Day marked TAKEN_DOWN.",
    }[day.phase] ?? day.phase;
    await say(`${msg}${head}`);
    save({ ...day, finalized: true });
    return true;
  }

  // ---------- Telegram updates ----------
  const onUpdate = (update) => queue(async () => {
    const a = authorize(update, approverId);
    if (!a) return;
    if (!a.ok) { log({ evt: "unauthorized", from_id: a.fromId }); return; } // id only, no content
    const ev = a.ev;
    lastName = ev.from.first_name ?? lastName;
    const now = clock();
    const today = manilaDate(now);
    let day = loadDay(P.day(today)) ?? (() => { const y = loadDay(P.day(addDays(today, -1))); return y && !y.corrupt && !isTerminal(y) ? y : null; })();
    if (day?.corrupt) { await quiet(() => say("The state file for today is corrupt. The gate does nothing until it is fixed."), "corrupt notice"); return; }
    const date = day?.date ?? today;
    const ctx = { now, sched: buildSchedule(date, cfg), cfg };
    const r = ev.kind === "callback" ? handleCallback(day, ev, ctx) : handleText(day, ev, ctx);
    for (const l of r.logs) audit(date, { ...l, message_id: l.message_id ?? ev.messageId });
    let d = r.day;
    if (d !== day && d) save(d);
    if (ev.kind === "callback") await quiet(() => tg.answerCallback(ev.callbackId, r.answer), "answer callback");
    for (const m of r.send) await quiet(() => say(m.text, m.markup ? { markup: m.markup } : {}), "reply");
    for (const e of r.effects) await quiet(async () => { d = (await effect(e, d, date)) ?? d; }, `effect ${e.type}`);
  });

  async function effect(e, day, date) {
    switch (e.type) {
      case "refresh_card": await refreshCard(day, e.sid); return day;
      case "refresh_cut": await refreshCut(day); return day;
      case "resend_pending": return resendPending(day);
      case "hold": return hold(day);
      case "takedown": await takedown(e.date, e.reason); return day;
    }
    return day;
  }

  async function resendPending(day) {
    const draft = draftOf(day);
    let d = day;
    if (d.phase === "CUT_PROPOSED") {
      if (d.cut.msg_id) await quiet(() => tg.editMarkup(chatId, d.cut.msg_id, EMPTY_KB), "kill old cut buttons");
      d = save({ ...d, cut: { ...d.cut, nonce: newNonce(), msg_id: null } });
      await sendCut(d);
      return d;
    }
    for (const [i, sv] of draft.svs.entries()) {
      let s = d.stories[i];
      if (s.status !== "PENDING" && s.status !== "RED_CONFIRM_WAIT") continue;
      if (s.card_msg_ids.b) await quiet(() => tg.editMarkup(chatId, s.card_msg_ids.b, EMPTY_KB), "kill old buttons");
      s = { ...s, nonce: newNonce() };
      const a = await say(cardA(sv, { index: i + 1, total: draft.svs.length, editor: null }));
      const b = await say(evidenceB(sv), { markup: keyboardB(sv, s) });
      s = { ...s, card_msg_ids: { a: a.ids, b: b.last } };
      d = save({ ...d, stories: d.stories.map((x, k) => (k === i ? s : x)) });
    }
    return d;
  }

  async function hold(day) {
    if (day.phase !== "SCHEDULED") return day;
    try {
      await poster.deletePost(day.publish.post_id);
      if (await poster.getPost(day.publish.post_id)) throw new Error("post still present after DELETE");
    } catch (e) { await quiet(() => say(`COULD NOT CANCEL the scheduled post: ${e.message}. Delete it in the poster dashboard NOW.`), "hold failed"); return day; }
    audit(day.date, { event: "hold", reason: "/hold", cut_sha: day.cut?.cut_sha });
    const d = save(transition(day, "HELD", clock(), { reason: "/hold" }));
    return d;
  }

  // /takedown <date> [reason]: P0 minimal. The archive is the defence record and is never deleted.
  async function takedown(date, reason) {
    const day = loadDay(P.day(date));
    const out = P.out(date);
    if ((!day || day.corrupt) && !existsSync(out)) { await say(`Nothing found for ${date}.`); return; }
    const ids = day && !day.corrupt ? (day.cut?.approved_ids ?? day.stories.map((s) => s.id)) : [];
    const tj = join(out, "takedown.json");
    const prev = existsSync(tj) ? JSON.parse(readFileSync(tj, "utf8")) : { requests: [] };
    const rec = { requested_at: new Date(clock()).toISOString(), reporter_contact: null, story_ids: ids, reason: reason || null, removed_at: null, announced_at: null };
    mkdirSync(out, { recursive: true });
    writeFileSync(`${tj}.tmp`, JSON.stringify({ ...prev, requests: [...prev.requests, rec] }, null, 2)); renameSync(`${tj}.tmp`, tj);
    let n = 0;
    for (const id of ids) n += markStory(ledgerPath, id, "taken_down");
    audit(date, { event: "takedown", reason: reason || null, draft_episode_sha: day?.draft?.episode_sha ?? null });
    let phaseNote = "no gate state";
    if (day && !day.corrupt) {
      try { save(transition(day, "TAKEN_DOWN", clock(), { reason: reason || "takedown", finalized: true })); phaseNote = "day marked TAKEN_DOWN"; } catch { phaseNote = `day stays ${day.phase} (it was never public)`; }
    }
    await say(`Takedown recorded for ${date}: ${ids.length} stories, ${n} ledger rows blocked, ${phaseNote}. The archive is kept. Now: remove the post on the Facebook Page by hand if you have not, then see docs/takedown-runbook.md.`);
  }

  return { tick, onUpdate, paths: P, _advance: (date) => queue(() => advance(date)) };
}
