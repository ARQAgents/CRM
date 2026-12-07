import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decide } from "./decide.mjs";
import { newDay, transition, setStory, saveDay, loadDay, dayPath, isTerminal } from "./state.mjs";
import { buildSchedule, manilaDate, manilaParts, addDays, isoManila, pht } from "./time.mjs";
import { appendApproval, approvalsPath, verifyLog, readApprovals } from "./approvals.mjs";
import { authorize } from "./tg.mjs";
import { loadDraft, initialStories, DraftChanged } from "./draft.mjs";
import { cardA, evidenceB, keyboardB, cutMessage, keyboardC, droppedDigest, storyHash } from "./cards.mjs";
import { handleCallback, handleText, newNonce, retryDeadline } from "./handlers.mjs";
import { buildCut, writeCut, hashCutDir, sha256 } from "./subset.mjs";
import { readNotes, stageInputs, editorDir } from "./editor.mjs";
import { captionSha } from "./poster.mjs";
import { clean, oneLine, redactErr } from "./text.mjs";
import { readLedger, hasEpisodeRows, markStory, markDate } from "../ledger.mjs";

export const GATE_VERSION = "0.2.0";
const EMPTY_KB = { inline_keyboard: [] };
const MIN = 60e3;
const HOLD_LEAD = 2 * MIN; // /hold and /takedown stop being safe this close to the post time
const OUTAGE_ALERT_EVERY = 5 * MIN;
const pickRenderPid = (d) => d?.render?.pid ?? null;

// The gate: one tick loop and one update handler, serialized through a single queue (single writer).
// Every side effect follows intent -> effect -> result: the intent is saved first and checked externally after a restart.
// Every phase change writes a line in the approver log. deps: {cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log}
// optional: dryRun (poster is a no-publish client; the day ends HELD and nothing is marked published), onPhase(day, prevPhase) (healthcheck pings),
// alertFallback(text) (an alert Telegram could not deliver), summary(day) -> text (the end-of-day line, sent once when the day reaches a terminal state).
export function createGate(deps) {
  const { cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log = () => {}, dryRun = false, onPhase = null, alertFallback = null, summary = null } = deps;
  const chatId = Number(approverId);
  const ledgerPath = join(dataDir, "ledger.jsonl");
  const P = {
    day: (date) => dayPath(root, cfg.channel, date), out: (date) => join(outRoot, date), cut: (date) => join(outRoot, date, "cut"),
    mp4: (date) => join(outRoot, date, "cut", `arq-daily-ai-news-${date}.mp4`), approvals: (date) => approvalsPath(root, cfg.channel, date),
  };
  let lastName = null, chain = Promise.resolve();
  const queue = (fn) => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };
  const save = (day) => { saveDay(P.day(day.date), day); return day; };
  // system = a line the gate wrote by itself (no approver attached)
  const audit = (date, rec, system = false) => appendApproval(P.approvals(date), { ...rec, now: clock(), approver: system ? null : { id: Number(approverId), name: lastName }, gateVersion: GATE_VERSION });
  const say = (text, opts) => tg.send(chatId, text, opts);
  const clockText = (ms) => (manilaParts(ms).date === manilaDate(clock()) ? manilaParts(ms).hhmm : pht(ms)); // HH:MM today, full date when it is another day
  const quiet = async (fn, what) => { try { return await fn(); } catch (e) { log({ evt: "error", what, msg: redactErr(e.message) }); return null; } };
  const alert = async (text) => { const r = await quiet(() => say(`ALERT: ${text}`), "alert"); if (r === null && alertFallback) await quiet(async () => alertFallback(text), "alert fallback"); return r; };
  const notify = (day, prev) => { if (onPhase) Promise.resolve().then(() => onPhase(day, prev)).catch((e) => log({ evt: "error", what: "onPhase", msg: redactErr(e?.message) })); };
  // One phase change: saved, then written to the approver log.
  const go = (day, phase, patch = {}) => {
    const next = save(transition(day, phase, clock(), patch));
    notify(next, day.phase);
    audit(day.date, { event: "state", reason: oneLine(`${day.phase} -> ${phase}${patch.reason ? `: ${patch.reason}` : ""}`, 300), draft_episode_sha: day.draft?.episode_sha ?? null, cut_sha: day.cut?.cut_sha ?? null }, true);
    return next;
  };

  // The draft on disk must still be exactly what the cards showed: episode, meta, sources.txt and every source archive.
  const draftOf = (day) => {
    const d = loadDraft(P.out(day.date));
    const changed = (what) => { throw new DraftChanged(`${what} changed on disk since the cards were sent`); };
    if (d.draftEpisodeSha !== day.draft.episode_sha) changed("episode.json");
    if (d.metaSha !== day.draft.meta_sha) changed("episode.meta.json");
    if (day.draft.sources_sha && d.sourcesSha !== day.draft.sources_sha) changed("sources.txt");
    for (const s of day.stories) {
      const sv = svOf(d, s.sid6);
      if (!sv || sv.id !== s.id || sv.story_sha !== s.story_sha) changed(`story ${s.sid6}`);
      if (sv.archive_sha !== s.archive_sha) changed(`the source archive of ${s.sid6}`);
    }
    return d;
  };
  const svOf = (draft, sid) => draft.svs.find((s) => s.sid6 === sid);

  // What gets posted must survive normalisation unchanged: shown == hashed == posted.
  function assertPostedClean(files) {
    for (const [name, text] of Object.entries(files)) if (clean(text) !== text) throw new DraftChanged(`the text to be posted (${name}) contains characters that normalisation changes`);
  }
  // The cut on disk must hold exactly the stories that were approved, with exactly the approved text, and the approver log must
  // carry a matching approve line for each (checked against the draft re-read from disk, not against the cut's own meta).
  function assertCutMatchesApprovals(day, draft) {
    const cutEp = JSON.parse(readFileSync(join(P.cut(day.date), "episode.json"), "utf8"));
    const ids = day.cut.approved_ids;
    if (cutEp.stories.length !== ids.length) throw new Error("the cut does not hold exactly the approved stories");
    const rows = readApprovals(P.approvals(day.date));
    const seen = new Set();
    for (const cs of cutEp.stories) {
      const sv = draft.svs.find((x) => x.ep.headline === cs.headline);
      const st = sv && day.stories.find((x) => x.id === sv.id);
      if (!st || st.status !== "APPROVED" || !ids.includes(st.id) || seen.has(st.id)) throw new Error(`cut story "${oneLine(cs.headline, 60)}" is not an approved story`);
      seen.add(st.id);
      if (storyHash(cs) !== st.story_sha) throw new Error(`story ${st.sid6} in the cut is not the text that was approved`);
      const last = rows.filter((r) => r.story_id === st.id && ["approve", "reject", "undo"].includes(r.event)).at(-1);
      if (last?.event !== "approve" || last.text_sha256 !== st.story_sha) throw new Error(`the approver log has no matching approval for story ${st.sid6}`);
    }
  }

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
    if (day.phase === "CUT_APPROVED") { // one render at a time: a neighbouring day (approved late, rendering across midnight) keeps the machine until it is done
      const t = manilaDate(clock());
      f.otherRendering = [addDays(t, -1), t].some((d) => { const o = d !== day.date ? loadDay(P.day(d)) : null; return o?.phase === "RENDERING" && (pickRenderPid(o) == null || runner.status(pickRenderPid(o)).alive); });
    }
    return { day, f };
  }

  // ---------- the tick ----------
  const tick = () => queue(async () => {
    const today = manilaDate(clock());
    for (const date of [addDays(today, -1), today]) { await advance(date); await summarize(date); }
  });

  const failures = new Map();
  async function advance(date) {
    for (let i = 0; i < 16; i++) {
      let day = loadDay(P.day(date));
      if (day?.corrupt) { if (!gateCorruptSeen.has(date)) { gateCorruptSeen.add(date); log({ evt: "corrupt_state", date }); await alert(`state file for ${date} is corrupt (and its backup). The gate will do nothing for that day. Fix or delete ${P.day(date)}.`); } return; }
      if (!day && date !== manilaDate(clock())) return;
      let facts = {};
      if (day) ({ day, f: facts } = await probe(day));
      const action = decide(day, clock(), cfg, { ...facts });
      if (action.do === "noop") return;
      const key = `${date}:${action.do}`;
      const progressed = await run(action, day, date).then((r) => { failures.delete(key); return r; }).catch(async (e) => {
        log({ evt: "action_failed", action: action.do, date, msg: redactErr(e.message) });
        if (e instanceof DraftChanged) { await quiet(() => invalidate(day, e.message), "invalidate"); return true; }
        const n = (failures.get(key) ?? 0) + 1; failures.set(key, n);
        if (n === 3 || n % 40 === 0) await alert(`step "${action.do}" for ${date} has failed ${n} times in a row: ${redactErr(e.message)}`);
        return false;
      });
      if (!progressed) return;
    }
  }
  const gateCorruptSeen = new Set();

  // The draft stopped being the approved draft: close the day safely and say so.
  async function invalidate(day, why) {
    const reason = `draft invalid: ${why}`;
    if (["DRAFTED", "AWAITING_APPROVAL", "CUT_PROPOSED"].includes(day.phase)) await expire(day, reason, go);
    else if (["CUT_APPROVED", "RENDERING"].includes(day.phase)) { if (day.render?.pid != null) runner.kill(day.render.pid); go(day, "RENDER_FAILED", { reason }); }
    else if (day.phase === "RENDERED") { audit(day.date, { event: "publish_failed", reason, cut_sha: day.cut?.cut_sha }); go(day, "PUBLISH_FAILED", { reason }); }
    else throw new Error(`cannot invalidate a day in ${day.phase}: ${why}`);
    await alert(`${reason}. The day is closed and nothing will be posted from it.`);
  }

  // Each action returns true when it changed persisted state (so the loop asks decide() again), false to wait for the next tick.
  async function run(a, day, date) {
    const now = clock();
    const to = go;
    switch (a.do) {
      case "create_day": save(newDay({ date, channel: cfg.channel, lang: cfg.lang })); return true;
      case "create_skip": to(newDay({ date, channel: cfg.channel, lang: cfg.lang }), a.to, { reason: a.reason }); return true;
      case "fail": to(day, a.to, { reason: a.reason }); if (a.to === "PUBLISH_FAILED") audit(date, { event: "publish_failed", reason: a.reason, cut_sha: day.cut?.cut_sha }, true); if (a.to === "PUBLISH_UNKNOWN") audit(date, { event: "publish_failed", reason: `unconfirmed: ${a.reason}`, cut_sha: day.cut?.cut_sha }, true); return true;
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
        const until = pht(buildSchedule(date, cfg).expiresAt);
        await say(day.phase === "CUT_PROPOSED" ? `Reminder: confirm or cancel the cut before ${until}. No tap = no post.` : `Reminder: ${left} stor${left === 1 ? "y" : "ies"} undecided. Open until ${until}. No decision = no post.`);
        save({ ...day, reminders_sent: [...day.reminders_sent, ...(a.keys ?? [a.key])] });
        return true;
      }
      case "red_wait_lapse": {
        const s0 = day.stories.find((x) => x.sid6 === a.sid);
        const d = setStory(day, a.sid, "PENDING", { nonce: newNonce(), red_wait: null });
        save(d);
        audit(date, { event: "red_wait_lapse", story_id: s0.id, text_sha256: s0.story_sha, archive_sha256: s0.archive_sha, draft_episode_sha: day.draft?.episode_sha, reason: "red confirmation window lapsed" }, true);
        await refreshCard(d, a.sid);
        await quiet(() => say(`The red confirmation window for ${a.sid} expired. Tap "Approve (type to confirm)" to start again, or Reject.`), "red lapse notice");
        return true;
      }
      case "expire": return expire(day, a.reason, to);
      case "reconfirm_cut": { // the approval is older than render.max_age_h (outage): nothing renders or posts until the founder taps again
        const was = day.cut.approved_at;
        audit(date, { event: "cut_proposed", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: `approval from ${pht(was)} is older than ${cfg.render.max_age_h} h at ${pht(now)}: asking again` }, true);
        to(day, "CUT_PROPOSED", { cut: { ...day.cut, msg_id: null, nonce: newNonce(), void: false, approved_at: null, reconfirm: { approved_at: was, at: now } } });
        return true;
      }
      case "propose_cut": return proposeCut(day, to);
      case "send_cut": return sendCut(day);
      case "start_render": return startRender(day, to, false);
      case "restart_render": return startRender(day, to, true);
      case "kill_render": runner.kill(day.render.pid); save({ ...day, render: { ...day.render, exit: 124 } }); return true;
      case "finish_render": save({ ...day, render: { ...day.render, mp4_sha: sha256(readFileSync(P.mp4(date))) } }); return true;
      case "mark_rendered": to(day, "RENDERED"); return true;
      case "schedule_publish": return schedulePublish(day, to);
      case "recheck_post": return recheckPost(day, to);
      case "recheck_skipped": {
        save({ ...day, publish: { ...day.publish, recheck_at: now, recheck_skipped: true } });
        audit(date, { event: "state", reason: "pre-publish re-check skipped (the gate was not running in that window)" }, true);
        await alert(`the pre-publish re-check of the scheduled post was skipped (the gate was not running then). Check the post on the Facebook Page or in the poster.`);
        return true;
      }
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
    const d = { ...day, run_id: draft.meta.run_id, draft: { episode_sha: draft.draftEpisodeSha, meta_sha: draft.metaSha, sources_sha: draft.sourcesSha }, stories: initialStories(draft) };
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
      audit(d.date, { event: "request_sent", draft_episode_sha: d.draft.episode_sha, editor_notes_sha256: d.editor.notes_sha ?? null }, true);
    }
    for (const [i, sv] of draft.svs.entries()) {
      let s = d.stories[i];
      if (!s.card_msg_ids.a.length) {
        const r = await say(cardA(sv, { index: i + 1, total: draft.svs.length, editor: notes?.byStory.get(sv.id) ?? null }));
        s = { ...s, card_msg_ids: { ...s.card_msg_ids, a: r.ids } };
        d = save({ ...d, stories: d.stories.map((x, k) => (k === i ? s : x)) });
        audit(d.date, { event: "card_sent", story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: d.draft.episode_sha, message_id: r.last }, true);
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
    for (const s of d.stories) if (s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT") { d = setStory(d, s.sid6, "REJECTED_TIMEOUT", { red_wait: null }); closed.push(s); audit(d.date, { event: "timeout", story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: d.draft?.episode_sha, reason }, true); }
    audit(d.date, { event: "expired", reason, draft_episode_sha: d.draft?.episode_sha }, true);
    d = to(d, "EXPIRED", { reason });
    for (const s of closed) await quiet(() => refreshCard(d, s.sid6), "refresh card");
    await refreshCut(d);
    return true;
  }

  async function proposeCut(day, to) {
    const draft = draftOf(day);
    const approved = day.stories.filter((s) => s.status === "APPROVED");
    let cut = { nonce: newNonce(), msg_id: null, skip: true, cut_sha: null, void: false };
    if (approved.length >= cfg.min_approved) {
      const c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: approved.map((s) => s.id), templates, minStories: cfg.min_approved });
      assertPostedClean(c.files);
      rmSync(P.cut(day.date), { recursive: true, force: true });
      writeCut(P.cut(day.date), c, day.draft.episode_sha);
      cut = { ...cut, skip: false, cut_sha: c.cutSha, caption_sha: c.captionSha, approved_ids: approved.map((s) => s.id), words: c.words.total };
    }
    audit(day.date, { event: "cut_proposed", cut_sha: cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: cut.skip ? "fewer than the minimum approved" : null }, true);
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
    const again = day.cut.reconfirm ? `Approved at ${clockText(day.cut.reconfirm.approved_at)}, now ${clockText(clock())}: still post? Tap again to render and post; nothing happens without it.\n\n` : "";
    const r = await say(again + cutMessage({ date: day.date, approved, rejected, cut: view, minApproved: cfg.min_approved, expiresAt: sched.expiresAt }), { markup: keyboardC(view, day.cut.nonce, approved.length, cfg.min_approved) });
    save({ ...day, cut: { ...day.cut, msg_id: r.last } });
    return true;
  }

  async function startRender(day, to, restart) {
    const draft = draftOf(day);
    const approvedIds = day.cut.approved_ids;
    const c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds, templates, minStories: cfg.min_approved });
    assertPostedClean(c.files);
    if (c.cutSha !== day.cut.cut_sha || hashCutDir(P.cut(day.date)).cutSha !== day.cut.cut_sha) { to(day, "RENDER_FAILED", { reason: "cut changed after approval; refusing to render" }); return true; }
    try { assertCutMatchesApprovals(day, draft); } catch (e) { to(day, "RENDER_FAILED", { reason: e.message }); await alert(`refusing to render: ${e.message}`); return true; }
    rmSync(P.mp4(day.date), { force: true }); // never trust an mp4 a dead child may have half written
    const d0 = restart ? save({ ...day, render: { ...day.render, pid: null, exit: null, mp4_sha: null, restarts: day.render.restarts + 1 } }) : to(day, "RENDERING", { render: { started_at: clock(), pid: null, exit: null, restarts: 0, mp4_sha: null } });
    audit(day.date, { event: "render_start", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: restart ? "restart" : null }, true);
    const { pid } = runner.start("render", { date: day.date, cutDir: P.cut(day.date), episodePath: join(P.cut(day.date), "episode.json") });
    save({ ...d0, render: { ...d0.render, pid } });
    return true;
  }

  async function schedulePublish(day, to) {
    const date = day.date;
    const refuse = async (reason, event = "hash mismatch") => { to(day, "PUBLISH_FAILED", { reason }); audit(date, { event: "publish_failed", reason: event, cut_sha: day.cut.cut_sha }, true); await alert(`refusing to publish: ${reason}`); return true; };
    const h = hashCutDir(P.cut(date));
    if (h.cutSha !== day.cut.cut_sha || sha256(readFileSync(P.mp4(date))) !== day.render.mp4_sha) return refuse("cut or video changed after approval; refusing to publish");
    const caption = readFileSync(join(P.cut(date), "caption.txt"), "utf8");
    const cs = captionSha(caption);
    if (cs !== day.cut.caption_sha) return refuse("caption differs from the approved caption", "caption mismatch");
    try { assertCutMatchesApprovals(day, draftOf(day)); } catch (e) { return refuse(e.message, "approval mismatch"); }
    // The post time is set AFTER the upload: upload done + publish.lead_min (>= 10), so /hold always has the lead however slow the upload was.
    // A time saved by an earlier attempt is reused while it still leaves 10 minutes; if it has passed, a post made for it (the create call
    // went out and the answer was lost) is adopted, never duplicated.
    const pub0 = day.publish ?? {}, saved = pub0.when_ms ?? null;
    let d = save({ ...day, publish: { ...pub0, caption_sha: cs, upload_file: pub0.upload_file ?? null, post_id: null, recheck_at: null, last_poll_at: null, last_error: null } });
    let whenMs, orphan = null;
    try {
      if (!d.publish.upload_file) {
        if (!d.publish.notified_at) {
          const est = clock() + (cfg.render.upload_min + cfg.publish.lead_min) * MIN;
          await quiet(() => say(`${dryRun ? "DRY RUN. " : ""}Render done. Uploading; it will post at about ${clockText(est)}. /hold to stop.`), "uploading notice");
          d = save({ ...d, publish: { ...d.publish, notified_at: clock() } });
        }
        const file = await poster.upload(P.mp4(date), `arq-daily-ai-news-${date}.mp4`);
        d = save({ ...d, publish: { ...d.publish, upload_file: file } });
      }
      const doneAt = clock();
      whenMs = pub0.retry_when ?? (saved != null && saved >= doneAt + 10 * MIN ? saved : doneAt + cfg.publish.lead_min * MIN);
      if (!pub0.retry_when && saved != null && saved !== whenMs) { orphan = await poster.findLive({ whenMs: saved, captionSha: cs }); if (orphan) whenMs = saved; }
      d = save({ ...d, publish: { ...d.publish, intent_at: d.publish.intent_at ?? clock(), when_ms: whenMs } }); // from here a post may exist
      const live = orphan ?? await poster.findLive({ whenMs, captionSha: cs }); // unreachable here throws: we never POST blind
      const post = live ?? await poster.createPost({ caption, file: d.publish.upload_file, page: cfg.poster.page_id, when: isoManila(whenMs) });
      d = { ...d, publish: { ...d.publish, post_id: post.id, adopted: !!live } };
    } catch (e) { save({ ...d, publish: { ...d.publish, last_error: redactErr(e.message) } }); log({ evt: "schedule_failed", msg: redactErr(e.message) }); throw e; } // the caller counts repeats and alerts
    audit(date, { event: dryRun ? "state" : "scheduled", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: `${dryRun ? "dry-run-day: would schedule " : ""}post ${d.publish.post_id} for ${isoManila(whenMs)}` }, true);
    to(d, "SCHEDULED");
    await quiet(() => say(`${dryRun ? "DRY RUN, nothing is really scheduled. Would be scheduled" : "Scheduled"} for ${clockText(whenMs)}. /hold until ${clockText(whenMs - HOLD_LEAD)}. Post id ${d.publish.post_id}.`), "scheduled notice");
    return true;
  }

  // DELETE, then look: {state: "gone" | "present" | "unknown", err}. "gone" is only believed when the poster answered the list call.
  async function cancelPost(day) {
    const id = day.publish.post_id;
    let err = null;
    try { await poster.deletePost(id); } catch (e) { err = e; }
    try { return { state: (await poster.getPost(id)) ? "present" : "gone", err }; } catch (e) { return { state: "unknown", err: err ?? e }; }
  }

  // The poster's post fields are ASSUMED (see poster.mjs). A field the poster does not return can never justify deleting a post.
  async function recheckPost(day, to) {
    let post;
    try { post = await poster.getPost(day.publish.post_id); } catch (e) { log({ evt: "recheck_unreachable", msg: redactErr(e.message) }); return false; }
    const pub = day.publish;
    if (!post) {
      audit(day.date, { event: "publish_failed", reason: "pre-publish re-check: the scheduled post is gone", cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_FAILED", { reason: "pre-publish re-check: the scheduled post is gone" });
      await alert("pre-publish re-check: the scheduled post is gone from the poster. Nothing will be posted unless you /retry.");
      return true;
    }
    const mismatch = [];
    if (post.caption != null && captionSha(post.caption) !== pub.caption_sha) mismatch.push("caption");
    if (post.media?.file != null && post.media.file !== pub.upload_file) mismatch.push("media");
    if (post.when != null && Date.parse(post.when) !== pub.when_ms) mismatch.push("time");
    if (mismatch.length) {
      const r = await cancelPost(day);
      audit(day.date, { event: "publish_failed", reason: `pre-publish re-check: ${mismatch.join(", ")} differs from the approved post`, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_FAILED", { reason: `pre-publish re-check mismatch (${mismatch.join(", ")}): post ${r.state === "gone" ? "deleted" : "NOT deleted"}` });
      await alert(r.state === "gone" ? `pre-publish re-check: ${mismatch.join(", ")} of the scheduled post differs from the approved one. The post was deleted.` : `pre-publish re-check: ${mismatch.join(", ")} of the scheduled post differs from the approved one and it could NOT be deleted. Delete it in the poster dashboard NOW.`);
      return true;
    }
    const unverified = [post.caption == null && "caption", post.media?.file == null && "media", post.when == null && "time", post.status !== "scheduled" && `status "${post.status}"`].filter(Boolean);
    if (unverified.length) await alert(`pre-publish re-check could not verify ${unverified.join(", ")} of the scheduled post (the poster did not return them). The post was KEPT. Check it by hand.`);
    save({ ...day, publish: { ...pub, recheck_at: clock() } });
    return true;
  }

  async function pollPost(day, to) {
    if (dryRun) { // nothing was posted and nothing will be: close the day without a `published` line in the approver log
      audit(day.date, { event: "state", reason: `dry-run-day: would have published at ${pht(day.publish.when_ms)}; nothing was posted`, cut_sha: day.cut.cut_sha }, true);
      to(day, "HELD", { reason: "dry-run-day: nothing was posted" });
      return true;
    }
    let post = null, err = null;
    try { post = await poster.getPost(day.publish.post_id); } catch (e) { err = e; }
    const now = clock();
    let d = { ...day, publish: { ...day.publish, last_poll_at: now } };
    if (err && now - (d.publish.last_alert_at ?? 0) >= OUTAGE_ALERT_EVERY) {
      d = { ...d, publish: { ...d.publish, last_alert_at: now } };
      await alert(`the poster cannot be reached (${redactErr(err.message)}) and the post was due at ${pht(d.publish.when_ms)}. Check the Facebook Page.`);
    }
    if (post?.status === "done") {
      audit(day.date, { event: "published", cut_sha: day.cut.cut_sha, reason: `post ${post.id}` }, true);
      to(d, "PUBLISHED", { publish: { ...d.publish, result: post.results ?? null } });
      return true;
    }
    if (post && ["failed", "missed"].includes(post.status)) { audit(day.date, { event: "publish_failed", reason: `poster status ${post.status}`, cut_sha: day.cut.cut_sha }, true); to(d, "PUBLISH_FAILED", { reason: `poster reports ${post.status}`, publish: { ...d.publish, result: post.results ?? null } }); return true; }
    // "partial", or nothing confirmed after the grace period: the post may be live, so it must never be auto-retried
    if (post?.status === "partial" || now > day.publish.when_ms + cfg.schedule.publish_grace_min * MIN) {
      const reason = post?.status === "partial" ? "poster reports partial" : err ? `poster unreachable after the grace period: ${redactErr(err.message)}` : "not confirmed within the grace period";
      audit(day.date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha }, true);
      to(d, "PUBLISH_UNKNOWN", { reason, publish: { ...d.publish, result: post?.results ?? null } });
      return true;
    }
    save(d);
    return false;
  }

  // ---------- terminal days: ledger + one notification with the log head ----------
  // Policy: a story a human REJECTED stays blocked 30 days whatever happens to the day. Approved, timed-out and undecided stories
  // are freed when the day does not publish (kept as seen when a publish failed or its outcome is unknown: they were public-ready).
  function finalizeLedger(day) {
    const p = day.phase, date = day.date;
    if (p === "TAKEN_DOWN") return;
    if (["SKIPPED_PREFLIGHT", "SKIPPED_PIPELINE", "SKIPPED_MISSED_START"].includes(p)) { markDate(ledgerPath, date, "rejected"); return; }
    const keepApproved = !dryRun && (p === "PUBLISH_FAILED" || p === "PUBLISH_UNKNOWN" || p === "HELD");
    for (const s of day.stories) {
      if (s.status === "REJECTED") markStory(ledgerPath, s.id, "blocked");
      else if (s.status === "APPROVED") { if (p === "PUBLISHED") markStory(ledgerPath, s.id, "published"); else if (!keepApproved) markStory(ledgerPath, s.id, "rejected"); }
      else markStory(ledgerPath, s.id, "rejected"); // timeout / never decided: free again
    }
  }
  async function finalize(day) {
    finalizeLedger(day);
    const v = verifyLog(P.approvals(day.date));
    const head = v.ok ? `\nApprover log: ${v.lines} lines, head ${v.head}` : `\nALERT: the approver log is damaged at line ${v.line}: ${v.reason}. Do not rely on it until it is checked (gate verify-log ${day.date}).`;
    const why = day.reason ? ` (${redactErr(day.reason, 300)})` : "";
    const invalid = day.phase === "EXPIRED" && String(day.reason).startsWith("draft invalid");
    const msg = {
      PUBLISHED: `PUBLISHED ${day.date}. Post ${day.publish?.post_id}${day.publish?.result ? ` ${redactErr(JSON.stringify(day.publish.result), 300)}` : ""}`,
      EXPIRED: invalid ? `No publish today${why}. Nothing was posted.` : `No publish today (timeout)${why}. Nothing was posted.`, SKIPPED_BY_FOUNDER: "Today is skipped. Nothing was posted.",
      SKIPPED_PREFLIGHT: `No publish today: ${day.reason}`, SKIPPED_PIPELINE: `No publish today: pipeline ${day.reason ?? "failed"}`, SKIPPED_MISSED_START: `No publish today: gate did not start by ${cfg.schedule.start_not_after} (${day.reason}).`,
      RENDER_FAILED: `No publish today: render failed${why}.`, PUBLISH_FAILED: `PUBLISH FAILED${why}. /retry works for ${cfg.schedule.publish_grace_min} min after the scheduled time.`, HELD: dryRun && String(day.reason).startsWith("dry-run") ? `DRY RUN COMPLETE for ${day.date}. Everything ran, nothing was posted, the approved stories are free again.` : "Held. The scheduled post was cancelled.", TAKEN_DOWN: "Day marked TAKEN_DOWN.",
      PUBLISH_UNKNOWN: `PUBLISH STATUS UNKNOWN${why}. The post MAY BE LIVE. Check the Facebook Page now, then send /confirm-published or /confirm-not-published. /retry is refused until you do.`,
    }[day.phase] ?? day.phase;
    await say(`${msg}${head}`);
    save({ ...day, finalized: true });
    return true;
  }

  // The end-of-day line: outcome and spend, once per day, sent as soon as the day is closed and announced (publish, expiry, skip...).
  // A /retry or /confirm-* reopens the day and clears summary_sent, so the final outcome gets its own line.
  async function summarize(date) {
    if (!summary) return;
    const day = loadDay(P.day(date));
    if (!day || day.corrupt || day.summary_sent || !isTerminal(day) || !day.finalized) return;
    const line = oneLine(summary(day, { update: !!day.reopened }), 600);
    log({ evt: "summary", date, line });
    await quiet(() => say(line), "summary");
    save({ ...day, summary_sent: clock() });
  }

  // ---------- Telegram updates ----------
  // Which day an update is about. A day approved late can still be rendering, scheduled or waiting on the founder after midnight, next to the new day.
  // A tap goes to the day that owns the message; a red-confirmation text to the day waiting for it; /confirm-published, /confirm-not-published and
  // /retry to whichever of yesterday/today is in the state they act on (both qualify: the founder must add the date, /retry 2026-12-07); other
  // commands to yesterday while it is still in flight or inside its retry window, otherwise to today (or yesterday if today has not started).
  const IN_FLIGHT = ["CUT_APPROVED", "RENDERING", "RENDERED", "SCHEDULED"];
  const ACTS_ON = { "/confirm-published": "PUBLISH_UNKNOWN", "/confirm-not-published": "PUBLISH_UNKNOWN", "/retry": "PUBLISH_FAILED" };
  const isDate = (x) => typeof x === "string" && x.length === 10 && !Number.isNaN(Date.parse(`${x}T00:00:00Z`));
  function route(ev, today) {
    const t = loadDay(P.day(today)), y = loadDay(P.day(addDays(today, -1)));
    const live = (d) => (d && !d.corrupt ? d : null);
    const rest = () => t ?? (live(y) && !isTerminal(y) ? y : null);
    if (ev.kind === "callback") {
      const owns = (d) => d && !d.corrupt && (d.cut?.msg_id === ev.messageId || d.stories?.some((s) => s.card_msg_ids?.b === ev.messageId));
      return { day: owns(t) ? t : owns(y) ? y : rest() };
    }
    const text = ev.text.trim();
    if (!text.startsWith("/")) {
      const waits = (d) => d && !d.corrupt && d.stories?.some((s) => s.status === "RED_CONFIRM_WAIT");
      return { day: waits(y) && !waits(t) ? y : rest() };
    }
    const [raw, arg] = text.split(" ").filter(Boolean);
    const cmd = raw.split("@")[0].toLowerCase();
    const want = ACTS_ON[cmd];
    if (want) {
      if (isDate(arg)) return { day: loadDay(P.day(arg)) }; // the founder named the day
      const cand = [y, t].filter((d) => live(d) && d.phase === want && (cmd !== "/retry" || ev.now < retryDeadline(d, cfg)));
      if (cand.length > 1) return { ambiguous: `Both ${cand[0].date} and ${cand[1].date} are waiting (${want}). Send ${cmd} YYYY-MM-DD with the date you mean.` };
      if (cand.length === 1) return { day: cand[0] };
    }
    const open = live(y) && (IN_FLIGHT.includes(y.phase) || (["PUBLISH_UNKNOWN", "PUBLISH_FAILED"].includes(y.phase) && ev.now < retryDeadline(y, cfg)));
    return { day: open && !["/pending", "/skip"].includes(cmd) ? y : rest() };
  }

  const onUpdate = (update) => queue(async () => {
    const a = authorize(update, approverId);
    if (!a) return;
    if (!a.ok) { log({ evt: "unauthorized", from_id: a.fromId }); return; } // id only, no content
    const ev = a.ev;
    lastName = ev.from.first_name ?? lastName;
    const now = clock();
    const today = manilaDate(now);
    const routed = route({ ...ev, now }, today);
    if (routed.ambiguous) { await quiet(() => say(routed.ambiguous), "ambiguous day"); return; }
    let day = routed.day;
    if (day?.corrupt) { await quiet(() => say("The state file for today is corrupt. The gate does nothing until it is fixed."), "corrupt notice"); return; }
    const date = day?.date ?? today;
    const ctx = { now, sched: buildSchedule(date, cfg), cfg };
    const r = ev.kind === "callback" ? handleCallback(day, ev, ctx) : handleText(day, ev, ctx);
    let last = null;
    for (const l of r.logs) last = audit(date, { ...l, message_id: l.message_id ?? ev.messageId });
    if (day && r.day && r.day.phase !== day.phase) last = audit(date, { event: "state", reason: `${day.phase} -> ${r.day.phase}`, draft_episode_sha: day.draft?.episode_sha ?? null, cut_sha: day.cut?.cut_sha ?? null });
    let d = r.day;
    if (d !== day && d) { save(d); if (day && d.phase !== day.phase) notify(d, day.phase); }
    if (ev.kind === "callback") await quiet(() => tg.answerCallback(ev.callbackId, r.answer), "answer callback");
    if (last) await quiet(() => say(`Logged #${last.seq}. Approver log head: ${last.head}`), "log head");
    for (const m of r.send) {
      const sent = await quiet(() => say(m.text, m.markup ? { markup: m.markup } : {}), "reply");
      if (m.redPrompt && sent?.date && d) { // Telegram's own timestamp of the request is the reference for the typed confirmation
        d = save({ ...d, stories: d.stories.map((s) => (s.status === "RED_CONFIRM_WAIT" && s.red_wait && s.red_wait.tg_request_ms == null ? { ...s, red_wait: { ...s.red_wait, tg_request_ms: sent.date } } : s)) });
      }
    }
    for (const e of r.effects) await quiet(async () => { d = (await effect(e, d, date)) ?? d; }, `effect ${e.type}`);
  });

  async function effect(e, day, date) {
    switch (e.type) {
      case "refresh_card": await refreshCard(day, e.sid); return day;
      case "refresh_cut": await refreshCut(day); return day;
      case "resend_pending": return resendPending(day);
      case "hold": return hold(day);
      case "kill_render": if (day.render?.pid != null) runner.kill(day.render.pid); return day;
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

  // /hold: cancelled only when the poster verifiably no longer has the post AND that was known before the post time.
  // Anything else that is not a plain failure (late or unverifiable answer) means the post may be live: PUBLISH_UNKNOWN.
  async function hold(day) {
    if (day.phase !== "SCHEDULED") return day;
    const r = await cancelPost(day);
    if (r.state === "gone" && clock() < day.publish.when_ms) {
      audit(day.date, { event: "hold", reason: "/hold", cut_sha: day.cut?.cut_sha });
      return go(day, "HELD", { reason: "/hold" });
    }
    if (r.state === "present") { await alert(`COULD NOT CANCEL the scheduled post: ${redactErr(r.err?.message ?? "still present after DELETE")}. Delete it in the poster dashboard NOW.`); return day; }
    const d = go(day, "PUBLISH_UNKNOWN", { reason: r.state === "gone" ? "/hold answer arrived after the post time" : `/hold could not be verified (${redactErr(r.err?.message ?? "no answer")})` });
    await alert("HOLD NOT CONFIRMED. The post may be live. Check the Facebook Page now.");
    return d;
  }

  const idsOnDisk = (out) => {
    for (const [f, pick] of [[join(out, "cut", "meta.json"), (j) => j.story_ids], [join(out, "episode.meta.json"), (j) => j.stories.map((s) => s.id)]]) {
      try { const ids = pick(JSON.parse(readFileSync(f, "utf8"))); if (Array.isArray(ids) && ids.every((x) => typeof x === "string")) return ids; } catch { /* try the next source */ }
    }
    return [];
  };

  // /takedown <date> [reason]: P0 minimal. The archive is the defence record and is never deleted. The ledger is blocked first;
  // the day is only marked TAKEN_DOWN when no scheduled or possibly-live post is left behind.
  async function takedown(date, reason) {
    const day = loadDay(P.day(date));
    const out = P.out(date);
    if ((!day || day.corrupt) && !existsSync(out)) { await say(`Nothing found for ${date}.`); return; }
    const haveDay = day && !day.corrupt;
    const ids = haveDay ? (day.cut?.approved_ids ?? day.stories.map((s) => s.id)) : idsOnDisk(out);
    const tj = join(out, "takedown.json");
    const prev = existsSync(tj) ? JSON.parse(readFileSync(tj, "utf8")) : { requests: [] };
    const rec = { requested_at: new Date(clock()).toISOString(), reporter_contact: null, story_ids: ids, reason: reason || null, removed_at: null, announced_at: null };
    mkdirSync(out, { recursive: true });
    writeFileSync(`${tj}.tmp`, JSON.stringify({ ...prev, requests: [...prev.requests, rec] }, null, 2)); renameSync(`${tj}.tmp`, tj);
    let n = 0;
    for (const id of ids) n += markStory(ledgerPath, id, "taken_down");
    audit(date, { event: "takedown", reason: reason || null, draft_episode_sha: day?.draft?.episode_sha ?? null });
    let phaseNote = "no gate state";
    if (haveDay) {
      const manual = "use /hold if it is still scheduled, otherwise remove the post on the Facebook Page by hand";
      if (day.phase === "SCHEDULED" && clock() >= day.publish.when_ms - HOLD_LEAD) phaseNote = `day NOT marked: the post goes live within 2 minutes or already has (${manual})`;
      else if (day.phase === "PUBLISH_UNKNOWN") phaseNote = `day NOT marked: the post may be live (${manual})`;
      else {
        let ok = true;
        if (day.phase === "SCHEDULED") { // a scheduled post must be gone before the day can be called taken down
          const r = await cancelPost(day);
          ok = r.state === "gone";
          if (!ok) phaseNote = `day NOT marked: the scheduled post could not be verified as deleted (${manual})`;
        }
        if (ok) { try { go(day, "TAKEN_DOWN", { reason: reason || "takedown", finalized: true }); phaseNote = day.phase === "SCHEDULED" ? "scheduled post deleted, day marked TAKEN_DOWN" : "day marked TAKEN_DOWN"; } catch { phaseNote = `day stays ${day.phase} (it was never public)`; } }
      }
    }
    await say(`Takedown recorded for ${date}: ${ids.length} stories, ${n} ledger rows blocked, ${phaseNote}. The archive is kept. Now: confirm the post is gone from the Facebook Page, then see docs/takedown-runbook.md.`);
  }

  return { tick, onUpdate, drain: () => chain.then(() => {}), paths: P, _advance: (date) => queue(() => advance(date)) };
}
