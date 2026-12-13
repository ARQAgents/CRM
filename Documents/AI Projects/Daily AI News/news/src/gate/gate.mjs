import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { decide, TIMEOUT_EXIT, VIDEO_MAX_TRIES, videoRetryMs } from "./decide.mjs";
import { renderStageDir } from "./runner.mjs";
import { renderDetail, healNote } from "./renderinfo.mjs";
import { PosterError } from "./poster.mjs";
import { newDay, transition, setStory, saveDay, loadDay, dayPath, isTerminal, renameRetry } from "./state.mjs";
import { buildSchedule, manilaDate, manilaParts, addDays, isoManila, pht } from "./time.mjs";
import { appendApproval, approvalsPath, verifyLog, readApprovals } from "./approvals.mjs";
import { authorize } from "./tg.mjs";
import { loadDraft, initialStories, DraftChanged } from "./draft.mjs";
import { cardA, evidenceB, keyboardB, cutMessage, keyboardC, droppedDigest, storyHash } from "./cards.mjs";
import { handleCallback, handleText, newNonce, retryDeadline, retryDay, holdNotice, confirmNotPublished, reopen, MAX_RERENDERS, holdLeadMs } from "./handlers.mjs";
import { AUTO_DELAYS_MIN, UNKNOWN_ALERT_EVERY_MS, windowEnd, cleanFailure } from "./autoretry.mjs";
import { buildCut, writeCut, hashCutDir, sha256 } from "./subset.mjs";
import { readNotes, stageInputs, editorDir } from "./editor.mjs";
import { captionSha, toSec } from "./poster.mjs";
import { clean, oneLine, redactErr, shortWinPaths } from "./text.mjs";
import { readLedger, hasEpisodeRows, markStory, markDate } from "../ledger.mjs";

export const GATE_VERSION = "0.2.0";
const EMPTY_KB = { inline_keyboard: [] };
const MIN = 60e3;
const OUTAGE_ALERT_EVERY = 5 * MIN;
const mp4Name = (date) => `arq-daily-ai-news-${date}.mp4`;
const pickRenderPid = (d) => d?.render?.pid ?? null;

// The gate: one tick loop and one update handler, serialized through a single queue (single writer).
// Every side effect follows intent -> effect -> result: the intent is saved first and checked externally after a restart.
// Every phase change writes a line in the approver log. deps: {cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log}
// optional: dryRun (poster is a no-publish client; the day ends HELD and nothing is marked published), onPhase(day, prevPhase) (healthcheck pings),
// alertFallback(text) (an alert Telegram could not deliver), hcPing(name, {ok, msg}) (healthchecks; the URL never reaches the gate), summary(day) -> text (the end-of-day line, sent once when the day reaches a terminal state).
export function createGate(deps) {
  const { cfg, root, outRoot, dataDir, approverId, tg, poster, runner, preflight, clock, templates, log = () => {}, dryRun = false, onPhase = null, alertFallback = null, summary = null, hcPing = null } = deps;
  const chatId = Number(approverId);
  const ledgerPath = join(dataDir, "ledger.jsonl");
  const P = {
    day: (date) => dayPath(root, cfg.channel, date), out: (date) => join(outRoot, date), cut: (date) => join(outRoot, date, "cut"),
    full: (date) => join(outRoot, date, "full"), // the preview: every story of the draft, rendered while the founder reviews
    mp4: (date) => join(outRoot, date, "cut", mp4Name(date)), approvals: (date) => approvalsPath(root, cfg.channel, date),
  };
  let lastName = null, chain = Promise.resolve();
  const queue = (fn) => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };
  const save = (day) => { saveDay(P.day(day.date), day); return day; };
  // system = a line the gate wrote by itself (no approver attached)
  const audit = (date, rec, system = false) => appendApproval(P.approvals(date), { ...rec, now: clock(), approver: system ? null : { id: Number(approverId), name: lastName }, gateVersion: GATE_VERSION });
  const say = (text, opts) => tg.send(chatId, text, opts);
  const clockText = (ms) => (manilaParts(ms).date === manilaDate(clock()) ? manilaParts(ms).hhmm : pht(ms)); // HH:MM today, full date when it is another day
  const quiet = async (fn, what) => { try { return await fn(); } catch (e) { try { log({ evt: "error", what, msg: redactErr(e?.message) }); } catch { /* a broken logger must not break the gate */ } return null; } };
  // An alert Telegram could not take is not lost: it is queued on disk (data/alert-queue.json, survives a restart) and redelivered by later ticks with backoff (flushAlerts).
  // The fallback (healthchecks ping) still fires at once. Queue: identical texts once, at most ALERT_QUEUE_MAX (oldest dropped, logged).
  const alertQPath = join(dataDir, "alert-queue.json"), ALERT_QUEUE_MAX = 20, ALERT_REDELIVER_MIN = [1, 2, 5, 10, 30], ALERT_MAX_AGE_MS = 48 * 60 * MIN, ALERT_PROBE_PAUSE_MS = 5 * MIN, ALERT_SENDING_MS = 30 * MIN;
  // Only well-formed entries survive a read ({text: string, next_at: number}); a file that is not JSON is set aside (logged), never silently discarded.
  const readAlertQ = () => {
    let raw;
    try { raw = readFileSync(alertQPath, "utf8"); } catch { return []; }
    try {
      const q = JSON.parse(raw);
      if (!Array.isArray(q)) throw new Error("not an array");
      return q.filter((e) => e && typeof e.text === "string" && Number.isFinite(e.next_at)).map((e) => ({ text: e.text, next_at: e.next_at, first_at: Number.isFinite(e.first_at) ? e.first_at : e.next_at, tries: Number.isInteger(e.tries) ? e.tries : 0 }));
    } catch (e) {
      try { log({ evt: "alert_queue_corrupt", msg: redactErr(e?.message) }); renameSync(alertQPath, `${alertQPath}.corrupt`); } catch { /* a broken logger or disk must not break the gate */ }
      return [];
    }
  };
  const writeAlertQ = (q) => { mkdirSync(dataDir, { recursive: true }); writeFileSync(`${alertQPath}.tmp`, JSON.stringify(q)); renameSync(`${alertQPath}.tmp`, alertQPath); };
  const enqueueAlert = (text) => {
    const q = readAlertQ();
    if (q.some((e) => e.text === text)) return;
    q.push({ text, first_at: clock(), next_at: clock() + ALERT_REDELIVER_MIN[0] * MIN, tries: 0 });
    while (q.length > ALERT_QUEUE_MAX) log({ evt: "alert_dropped", why: "queue full", text: oneLine(q.shift().text, 120) });
    writeAlertQ(q);
  };
  const alert = async (text) => {
    const r = await quiet(() => say(`ALERT: ${shortWinPaths(text)}`), "alert");
    if (r === null) { await quiet(async () => enqueueAlert(text), "alert queue"); if (alertFallback) await quiet(async () => alertFallback(text), "alert fallback"); }
    return r;
  };
  // "05:46" when it was first raised today, "Dec 12 05:46" when on another PHT day
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const raisedAt = (ms) => { const p = manilaParts(ms); return p.date === manilaDate(clock()) ? p.hhmm : `${MONTHS[Number(p.date.slice(5, 7)) - 1]} ${Number(p.date.slice(8))} ${p.hhmm}`; };
  const dropAlert = (e, why) => { writeAlertQ(readAlertQ().filter((x) => !(x.text === e.text && x.first_at === e.first_at))); log({ evt: why === "delivered" ? "alert_redelivered" : "alert_dropped", why, text: oneLine(e.text, 120) }); };
  const setAlert = (e, patch) => { const q = readAlertQ(), i = q.findIndex((x) => x.text === e.text && x.first_at === e.first_at); if (i >= 0) { Object.assign(q[i], patch); writeAlertQ(q); } };
  // Redelivery of queued alerts runs in the BACKGROUND (never inside the queue: a dead Telegram must not hold up /hold or a publish step), one flush at a time,
  // ONE probe per flush with a single send attempt, and no probe for 5 min after a failed one. The intent is saved before the send (next_at +30 min): if the
  // bookkeeping after a delivered send fails, the entry is not re-sent every tick.
  let flushing = false, probeFailedAt = -Infinity;
  const flushAlerts = () => {
    if (flushing || clock() - probeFailedAt < ALERT_PROBE_PAUSE_MS) return;
    flushing = true;
    inBackground((async () => {
      try {
        for (const e of readAlertQ().filter((x) => x.next_at <= clock())) {
          if (clock() - e.first_at > ALERT_MAX_AGE_MS) { dropAlert(e, "older than 48 h"); continue; }
          setAlert(e, { next_at: clock() + ALERT_SENDING_MS });
          let err = null;
          try { await tg.send(chatId, `ALERT: (delayed, first raised ${raisedAt(e.first_at)} PHT) ${shortWinPaths(e.text)}`, { tries: 1 }); } catch (x) { err = x ?? new Error("send failed"); }
          if (!err) { dropAlert(e, "delivered"); continue; }
          if (err.code >= 400 && err.code < 500 && err.code !== 429) { dropAlert(e, `Telegram refused it (${err.code})`); continue; } // bot blocked, chat not found: it will never go through
          probeFailedAt = clock();
          setAlert(e, { tries: e.tries + 1, next_at: clock() + ALERT_REDELIVER_MIN[Math.min(e.tries + 1, ALERT_REDELIVER_MIN.length - 1)] * MIN });
          break;
        }
      } finally { flushing = false; }
    })(), "alert redelivery");
  };
  const notify = (day, prev) => { if (onPhase) Promise.resolve().then(() => onPhase(day, prev)).catch((e) => log({ evt: "error", what: "onPhase", msg: redactErr(e?.message) })); };
  // Where the render in day.render lives: "full" = the preview of the whole draft (also after it was moved under the cut: from_full), "cut" = the render of the cut.
  const renderDir = (day) => (day.render?.dir === "full" || day.render?.from_full ? P.full(day.date) : P.cut(day.date));
  const mp4Of = (day) => join(day.render?.dir === "full" ? P.full(day.date) : P.cut(day.date), mp4Name(day.date));
  const timeoutMin = cfg.render.p95_min + cfg.render.safety_min;
  // The reason a render stopped, for the day record and for Telegram: what failed, not just "exit 1".
  const renderReason = (day, base) => oneLine(`${base}: ${renderDetail({ exit: day.render?.exit, stageDir: renderStageDir(renderDir(day)), logPath: join(root, "logs", `render-${day.date}.log`), timeoutMin })}`, 300);
  const rerenderHint = (day) => ((day.rerenders ?? 0) < MAX_RERENDERS && clock() < buildSchedule(day.date, cfg).expiresAt ? " Reply /rerender to try again." : "");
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
    // the render job (preview of the full draft during review, the cut's render after) is followed in every phase it can run in
    if (day.phase === "RENDERING" || (["DRAFTED", "AWAITING_APPROVAL", "CUT_APPROVED"].includes(day.phase) && day.render?.pid != null)) { track("render"); f.mp4Exists = existsSync(mp4Of(day)); }
    if (["DRAFTED", "AWAITING_APPROVAL", "CUT_APPROVED"].includes(day.phase)) { // one render at a time: a neighbouring day (approved late, rendering across midnight) keeps the machine until it is done
      const t = manilaDate(clock());
      f.otherRendering = [addDays(t, -1), t].some((d) => { const o = d !== day.date ? loadDay(P.day(d)) : null; return !!o && !o.corrupt && (o.phase === "RENDERING" ? pickRenderPid(o) == null || runner.status(pickRenderPid(o)).alive : pickRenderPid(o) != null && runner.status(pickRenderPid(o)).alive); });
    }
    return { day, f };
  }

  // ---------- the tick ----------
  const tick = async () => {
    await queue(async () => {
      flushAlerts();
      const today = manilaDate(clock());
      for (const date of [addDays(today, -1), today]) { await advance(date); await summarize(date); }
    });
  }; // uploads started by a tick run on in the background: only drain() (shutdown, tests) waits for them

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
      case "fail": to(day, a.to, { reason: a.to === "RENDER_FAILED" && a.reason.startsWith("render exit") ? renderReason(day, a.reason) : a.reason }); if (a.to === "PUBLISH_FAILED") audit(date, { event: "publish_failed", reason: a.reason, cut_sha: day.cut?.cut_sha }, true); if (a.to === "PUBLISH_UNKNOWN") audit(date, { event: "publish_failed", reason: `unconfirmed: ${a.reason}`, cut_sha: day.cut?.cut_sha }, true); return true;
      case "preflight": {
        const r = await preflight({ date });
        const d = { ...day, preflight: { ok: r.ok, at: now, detail: r.detail ?? null } };
        if (r.ok) save(d); else to(d, "SKIPPED_PREFLIGHT", { reason: `preflight failed: ${r.detail}` });
        return true;
      }
      case "start_pipeline": {
        let d = to(day, "GATHERING", { pipeline: { started_at: now, pid: null, exit: null }, run_id: null });
        const { pid } = runner.start("pipeline", { date, lang: cfg.lang, n: cfg.pipeline?.n, outDir: P.out(date) });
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
        const d = discardRender(day); // an unfinished render of the stale approval is dropped; the tap starts a fresh one
        to(d, "CUT_PROPOSED", { render: null, cut: { ...day.cut, msg_id: null, nonce: newNonce(), void: false, approved_at: null, auto: false, preview: false, preview_mp4_sha: null, reconfirm: { approved_at: was, at: now } } });
        return true;
      }
      case "propose_cut": return proposeCut(day, to);
      case "send_cut": return sendCut(day);
      case "start_full": return startRender(day, to, "full");
      case "start_render": return startRender(day, to, "start");
      case "restart_render": return startRender(day, to, "restart");
      case "retry_render": return startRender(day, to, "retry");
      case "adopt_render": to(day, "RENDERING"); return true; // the preview of the full draft is the render of this cut: the render step takes it over
      case "kill_render": runner.kill(day.render.pid); save({ ...day, render: { ...day.render, exit: TIMEOUT_EXIT } }); return true;
      case "finish_render": save({ ...day, render: { ...day.render, mp4_sha: sha256(readFileSync(mp4Of(day))) } }); return true;
      case "full_failed": return failPreview(day, renderReason(day, a.reason));
      case "notify_failed": return notifyFailed(day);
      case "send_video": return sendVideo(day);
      case "send_cut_video": return sendCutVideo(day);
      case "mark_rendered": if (day.render.dir === "full") return promotePreview(day); to(day, "RENDERED"); return true;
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
      case "auto_retry_arm": return autoRetryArm(day);
      case "auto_retry": return autoRetry(day);
      case "auto_retry_stop": return stopAutoRetry(day, day.auto_retry, "the 6 h window after the scheduled time is over");
      case "auto_retry_escalate": return autoRetryEscalate(day);
      case "poll_unknown": return pollUnknown(day);
      case "unknown_final": return unknownFinal(day);
      case "watchdog_stuck": return watchdogStuck(day, a);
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
    if (d.tg.preview_msg_id == null) { // the caption of the full draft, as it posts if every story is approved; the video follows when it is rendered
      let text = null;
      try {
        const c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: d.stories.map((s) => s.id), templates, minStories: Math.min(cfg.min_approved, d.stories.length) });
        text = `CAPTION PREVIEW (posted as is if you approve every story; a smaller cut gets its own caption):\n${clean(c.caption).trimEnd()}`;
      } catch (e) { log({ evt: "caption_preview_failed", msg: redactErr(e.message) }); }
      if (text) { const r = await say(text); d = save({ ...d, tg: { ...d.tg, preview_msg_id: r.last } }); }
    }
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
    if (day.render?.pid != null) runner.kill(day.render.pid); // a render nobody can approve any more must not keep the machine
    let d = day;
    const closed = [];
    for (const s of d.stories) if (s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT") { d = setStory(d, s.sid6, "REJECTED_TIMEOUT", { red_wait: null }); closed.push(s); audit(d.date, { event: "timeout", story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: d.draft?.episode_sha, reason }, true); }
    audit(d.date, { event: "expired", reason, draft_episode_sha: d.draft?.episode_sha }, true);
    d = to(d, "EXPIRED", { reason });
    for (const s of closed) await quiet(() => refreshCard(d, s.sid6), "refresh card");
    await refreshCut(d);
    return true;
  }

  // How long the video of the full draft plays, in seconds: the voice length the build recorded (+ its lead-in and tail), else the word count at 150 wpm, else 3 minutes.
  const videoSeconds = (day, words) => {
    try { const j = JSON.parse(readFileSync(join(renderStageDir(P.full(day.date)), "assets", "voice.captions.json"), "utf8")); if (j.duration > 0) return j.duration + 2.4; } catch { /* no recording of it */ }
    return words > 0 ? words / 2.5 : 180;
  };
  const iso = (ms) => (ms ? isoManila(ms) : null);

  // Every story is decided: the gate cuts by itself. Nothing here is a human tap.
  async function proposeCut(day, to) {
    const draft = draftOf(day);
    const approved = day.stories.filter((s) => s.status === "APPROVED");
    if (approved.length < cfg.min_approved) { // nothing to render: the day is closed, with a message, not a card that waits until the end of the day
      const reason = `only ${approved.length} approved, ${cfg.min_approved} needed`;
      const d = discardRender(day);
      audit(day.date, { event: "skipped", reason, draft_episode_sha: day.draft.episode_sha }, true);
      to(d, "SKIPPED_BY_FOUNDER", { reason, render: null });
      return true;
    }
    let c;
    try {
      c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: approved.map((s) => s.id), templates, minStories: cfg.min_approved });
      assertPostedClean(c.files);
    } catch (e) { if (e instanceof DraftChanged) throw e; throw new DraftChanged(`the approved stories cannot be cut: ${e.message}`); } // alerts the founder at once and closes the day (invalidate)
    rmSync(P.cut(day.date), { recursive: true, force: true });
    writeCut(P.cut(day.date), c, day.draft.episode_sha);
    // Every story approved and the full-draft render has the same cut: that render IS this cut's render. Otherwise (some rejected) it is moot.
    const r = day.render, all = approved.length === day.stories.length, same = all && r?.dir === "full" && r.cut_sha === c.cutSha;
    const lastDecision = Math.max(0, ...day.stories.map((s) => s.decided_at ?? 0));
    const base = { nonce: null, msg_id: null, skip: false, void: false, cut_sha: c.cutSha, caption_sha: c.captionSha, approved_ids: approved.map((s) => s.id), words: c.words.total, approved_at: clock(), auto: true, full_match: all };
    if (same && r.failed && (day.rerenders ?? 0) < MAX_RERENDERS) { // the preview failed and the founder approved everything: one fresh render, counted like a /rerender
      const n = (day.rerenders ?? 0) + 1;
      audit(day.date, { event: "rerender", cut_sha: c.cutSha, draft_episode_sha: day.draft.episode_sha, reason: `last decision with a failed preview: one fresh render (${n} of ${MAX_RERENDERS})` }, true);
      to(discardRender(day), "CUT_APPROVED", { cut: { ...base, preview: false, preview_mp4_sha: null }, render: null, rerenders: n });
      return true;
    }
    // "preview" (the 5-minute path) needs ALL of: the video of this very cut was delivered; the last decision came at least its length + 15 s after
    // the delivery; and no red story is in the cut. Anything else posts at upload + lead_min with /hold. Facts are logged, never a claim about the founder.
    const v = same && !r.failed && r.mp4_sha && r.video?.mp4_sha === r.mp4_sha ? r.video : null;
    const red = approved.some((s) => s.is_red);
    const seen = !!v && !red && lastDecision >= v.sent_at + (v.min_s ?? Infinity) * 1000;
    const evidence = { video_delivered_at: v?.sent_at ?? null, last_decision_at: lastDecision || null, min_s: v?.min_s ?? null, red };
    const why = !all ? `${approved.length} of ${day.stories.length} approved: the cut is rendered, lead ${cfg.publish.lead_min} min` : `every story approved; video delivered ${iso(v?.sent_at) ?? "no"}, last decision ${iso(lastDecision)}; ${seen ? `>= ${v.min_s} s after delivery` : v ? `< ${v.min_s ?? "?"} s after delivery or red story in the cut` : "no video delivered"}; lead ${seen ? cfg.publish.lead_after_preview_min ?? 5 : cfg.publish.lead_min} min`;
    audit(day.date, { event: "cut_auto", cut_sha: c.cutSha, mp4_sha256: same ? r.mp4_sha ?? null : null, caption_sha256: c.captionSha, video_delivered_at: iso(evidence.video_delivered_at), last_decision_at: iso(lastDecision), draft_episode_sha: day.draft.episode_sha, reason: why }, true);
    to(same ? day : discardRender(day), "CUT_APPROVED", { cut: { ...base, preview: seen, preview_mp4_sha: seen ? r.mp4_sha : null, evidence }, render: same ? r : null });
    return true;
  }

  // Stops the render in day.render and throws its files away (best effort: Windows may still hold a killed child's files for a moment).
  function discardRender(day) {
    const r = day.render;
    if (!r) return day;
    if (r.pid != null) runner.kill(r.pid);
    const dir = r.dir === "full" ? P.full(day.date) : P.cut(day.date);
    try { rmSync(join(dir, mp4Name(day.date)), { force: true }); rmSync(renderStageDir(dir), { recursive: true, force: true }); } catch (e) { log({ evt: "discard_render_cleanup", msg: redactErr(e.message) }); }
    return save({ ...day, render: null });
  }

  // A story decision was undone after the gate had cut: a render made only for that cut stops; the preview of the full draft goes on.
  function unwindCut(day) {
    const r = day.render;
    if (!r) return day;
    if (r.dir === "full" && !r.from_full) return day;
    if (r.from_full) { rmSync(P.mp4(day.date), { force: true }); const { from_full, ...rest } = r; return save({ ...day, render: { ...rest, dir: "full" } }); }
    return discardRender(day);
  }

  // The preview render (full draft) failed while the founder is still deciding: they hear it now, with the reason, not at the end of the day.
  async function failPreview(day, reason) {
    const d = save({ ...day, render: { ...(day.render ?? { dir: "full" }), pid: day.render?.pid ?? null, failed: { reason: oneLine(reason, 300), at: clock(), notified: false } } });
    audit(day.date, { event: "state", reason: oneLine(`preview render failed: ${reason}`, 300), draft_episode_sha: day.draft?.episode_sha ?? null, cut_sha: day.render?.cut_sha ?? null }, true);
    return notifyFailed(d);
  }
  async function notifyFailed(day) {
    const f = day.render.failed, left = (day.rerenders ?? 0) < MAX_RERENDERS;
    const next = left ? "After your last decision the gate renders again by itself (if you approve every story that counts as one /rerender)." : "No re-renders are left today: if you approve every story the day ends without a post.";
    const sent = await quiet(() => say(`The video of the full draft failed to render: ${redactErr(f.reason, 300)}. You can keep deciding. ${next}${rerenderHint(day)}`), "preview failed notice");
    if (sent) save({ ...day, render: { ...day.render, failed: { ...f, notified: true } } });
    return true;
  }

  // Work that talks to Telegram for a long time (a video upload) runs OUTSIDE the gate queue, so taps and /hold never wait behind it; its result is
  // applied inside the queue afterwards. tick() waits for these, the queue does not.
  const background = new Set(), uploading = new Set();
  // Nothing started here may end as an unhandled rejection (the daemon shuts down on those): every failure is logged and alerted.
  const inBackground = (p, what) => {
    // the handler itself cannot throw: a failing log or alert must not turn into an unhandled rejection either
    const q = p.catch(async (e) => { await quiet(async () => { try { log({ evt: "background_failed", what, msg: redactErr(e?.message) }); } catch { /* still alert */ } await alert(`${what} failed: ${redactErr(e?.message)}`); }, "background failure report"); }).finally(() => background.delete(q));
    background.add(q);
    return q;
  };

  // An error that will never get better by waiting (Telegram 4xx other than 429, file over 50 MB, the file changed on disk): no retries, one alert.
  const hopeless = (e) => e?.fatal || /over the 50 MB/.test(e?.message ?? "") || (e?.code >= 400 && e?.code < 500 && e?.code !== 429);
  // The finished preview goes to the founder as a video, after the cards (which are already out by then). One attempt at a time; after a failure decide waits videoRetryMs(n) (2, 5, 10, 20, 30, 30... min) before the next, VIDEO_MAX_TRIES in all.
  function sendVideo(day) {
    const r = day.render, file = mp4Of(day), key = day.date;
    if (uploading.has(key)) return false; // still going
    if (!existsSync(file) || sha256(readFileSync(file)) !== r.mp4_sha) { discardRender(day); return true; } // changed on disk: never show an unverified video; a new preview starts
    const note = healNote(renderStageDir(renderDir(day)));
    const caption = `Full draft for ${day.date}, ${day.stories.length} stories.${note ? ` (${note})` : ""}\nApprove or reject each story on the cards. If you approve every story, exactly this video is posted; otherwise the approved stories are cut and rendered again.`;
    const minS = Math.ceil(videoSeconds(day, r.words ?? 0) + 15), sha = r.mp4_sha;
    uploading.add(key);
    inBackground((async () => {
      let m = null, err = null;
      try { m = await tg.sendVideo(chatId, file, { caption }); } catch (e) { err = e; }
      try { await queue(() => applyVideo(day.date, sha, minS, m, err)); } finally { uploading.delete(key); } // free for another try only once the result is recorded
    })(), "sending the video of the full draft");
  }
  async function applyVideo(date, sha, minS, m, err) {
    const d = loadDay(P.day(date)), r = d?.render;
    if (!d || d.corrupt || r?.dir !== "full" || r.mp4_sha !== sha || r.video) { log({ evt: "video_result_ignored", date }); return; } // the day moved on while it uploaded
    if (err) {
      const dead = hopeless(err), n = dead ? VIDEO_MAX_TRIES : (r.video_failures ?? 0) + 1, next = clock() + videoRetryMs(n); // giving up = video_failures at the cap (that is what opens the typed red approval)
      save({ ...d, render: { ...r, video_failures: n, video_next_at: next } });
      log({ evt: "video_send_failed", date, n, msg: redactErr(err.message) });
      if (d.phase !== "AWAITING_APPROVAL") return; // the day moved on: nothing more to tell
      // one alert at the 3rd failure and one at the give-up, never one per attempt
      if (dead) await alert(`the video of the full draft cannot be sent and will not be retried (${redactErr(err.message)}). Decide on the cards without it; the post then goes out ${cfg.publish.lead_min} minutes after the upload, with /hold.`);
      else if (n === 3) await alert(`the video of the full draft could not be sent ${n} times (${redactErr(err.message)}). Still retrying: next try at ${clockText(next)} PHT. Meanwhile decide on the cards (a red story can only be typed-approved once the video has arrived or the gate gives up); if it never arrives the post goes out ${cfg.publish.lead_min} minutes after the upload, with /hold.`);
      else if (n >= VIDEO_MAX_TRIES) await alert(`gave up sending the video of the full draft after ${n} tries (${redactErr(err.message)}). Decide on the cards without it; the post then goes out ${cfg.publish.lead_min} minutes after the upload, with /hold.`);
      return;
    }
    save({ ...d, render: { ...r, video: { msg_id: m.last, mp4_sha: sha, sent_at: clock(), min_s: minS } } });
    audit(date, { event: "state", reason: `preview video delivered ${isoManila(clock())}: sha256 ${sha.slice(0, 12)}; the 5-minute path needs the last decision >= ${minS} s after delivery`, draft_episode_sha: d.draft?.episode_sha ?? null, cut_sha: r.cut_sha }, true);
  }

  // The cut's own video ("the video that will post", when the cut is not the preview): same spaced retry, state on day.cut (video / video_failures / video_next_at).
  // It is a courtesy: the upload to the poster and the post time never wait for it or read it.
  function sendCutVideo(day) {
    const key = `cut:${day.date}`, file = P.mp4(day.date), sha = day.render?.mp4_sha;
    if (uploading.has(key)) return false;
    const note = healNote(renderStageDir(renderDir(day)));
    uploading.add(key);
    inBackground((async () => {
      let m = null, err = null;
      try { if (sha256(readFileSync(file)) !== sha) throw Object.assign(new Error("the video of the cut changed on disk"), { fatal: true }); m = await tg.sendVideo(chatId, file, { caption: `The video that will post.${note ? ` (${note})` : ""}` }); } catch (e) { err = e; }
      try { await queue(() => applyCutVideo(day.date, sha, m, err)); } finally { uploading.delete(key); }
    })(), "sending the video of the cut");
    return false;
  }
  async function applyCutVideo(date, sha, m, err) {
    const d = loadDay(P.day(date)), c = d?.cut;
    if (!d || d.corrupt || !c || c.video || d.render?.mp4_sha !== sha) { log({ evt: "cut_video_result_ignored", date }); return; }
    if (!err) { save({ ...d, cut: { ...c, video: { msg_id: m.last, sent_at: clock() } } }); return; }
    const dead = hopeless(err), n = dead ? VIDEO_MAX_TRIES : (c.video_failures ?? 0) + 1, next = clock() + videoRetryMs(n);
    save({ ...d, cut: { ...c, video_failures: n, video_next_at: next } });
    log({ evt: "video_send_failed", date, what: "cut", n, msg: redactErr(err.message) });
    if (!["RENDERED", "SCHEDULED"].includes(d.phase)) return;
    if (dead) await alert(`the video of the cut for ${date} cannot be sent and will not be retried (${redactErr(err.message)}). The post is not affected.`);
    else if (n === 3) await alert(`the video of the cut for ${date} could not be sent ${n} times (${redactErr(err.message)}). Still retrying: next try at ${clockText(next)} PHT. The post is not affected.`);
    else if (n >= VIDEO_MAX_TRIES) await alert(`gave up sending the video of the cut for ${date} after ${n} tries (${redactErr(err.message)}). The post is not affected.`);
  }

  // The full draft finished and the cut is exactly it: the video moves under the cut it is posted for (a copy, checked by sha).
  function promotePreview(day) {
    const r = day.render, src = mp4Of(day), dst = P.mp4(day.date), tmp = `${dst}.tmp`;
    const bad = (why) => { go(day, "RENDER_FAILED", { reason: why }); return true; };
    if (hashCutDir(P.cut(day.date)).cutSha !== day.cut.cut_sha || r.cut_sha !== day.cut.cut_sha) return bad("cut changed after approval; refusing to use the preview video");
    if (!existsSync(src) || sha256(readFileSync(src)) !== r.mp4_sha) return bad("the preview video changed on disk; refusing to post it");
    copyFileSync(src, tmp); rmSync(dst, { force: true }); renameRetry(tmp, dst);
    if (sha256(readFileSync(dst)) !== r.mp4_sha) { rmSync(dst, { force: true }); return bad("the preview video changed while it was copied"); }
    go(day, "RENDERED", { render: { ...r, from_full: true } });
    return true;
  }

  // Manual /rerender: during review it restarts the failed preview; after RENDER_FAILED it re-renders the same cut, checked exactly like the first render.
  async function rerender(day) {
    const n = (day.rerenders ?? 0) + 1;
    if (day.phase === "AWAITING_APPROVAL") {
      audit(day.date, { event: "rerender", draft_episode_sha: day.draft?.episode_sha, reason: `manual re-render ${n} of ${MAX_RERENDERS} (preview)` });
      const d = discardRender(day);
      await quiet(() => say("Rendering the full draft again."), "rerender notice");
      return save({ ...d, rerenders: n });
    }
    try {
      if (!day.cut?.cut_sha || day.cut.skip) throw new Error("there is no cut to render");
      const draft = draftOf(day);
      if (hashCutDir(P.cut(day.date)).cutSha !== day.cut.cut_sha) throw new Error("the cut files changed since approval");
      assertCutMatchesApprovals(day, draft);
    } catch (e) { await quiet(() => say(`Not re-rendering: ${redactErr(e.message)}`), "rerender refused"); return day; }
    audit(day.date, { event: "rerender", cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft.episode_sha, reason: `manual re-render ${n} of ${MAX_RERENDERS}` });
    try { rmSync(P.mp4(day.date), { force: true }); rmSync(renderStageDir(P.cut(day.date)), { recursive: true, force: true }); } catch { /* the new render clears its own folder */ }
    // a re-rendered video is a new video: it takes the lead_min route and is sent again, whatever was delivered before
    const d = go(day, "CUT_APPROVED", { ...reopen(day), rerenders: n, render: null, reason: null, cut: { ...day.cut, preview: false, preview_mp4_sha: null, evidence: null } });
    await quiet(() => say(`Re-rendering the same cut (${n} of ${MAX_RERENDERS} today).`), "rerender notice");
    return d;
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

  // mode: "full" = preview render of the whole draft (stays in the review phase), "start" = render of the approved cut (-> RENDERING),
  // "restart" = the child died without a word, "retry" = one automatic re-render after a failure. restart/retry keep the folder of the record.
  async function startRender(day, to, mode) {
    const draft = draftOf(day);
    const full = mode === "full" || ((mode === "restart" || mode === "retry") && day.render.dir === "full");
    const dir = full ? P.full(day.date) : P.cut(day.date);
    let cutSha, fullWords = 0;
    if (mode === "full") {
      let c;
      try {
        const ids = day.stories.map((s) => s.id);
        c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: ids, templates, minStories: Math.min(cfg.min_approved, ids.length) });
        assertPostedClean(c.files);
      } catch (e) { if (e instanceof DraftChanged) throw e; await failPreview(day, `could not build the full draft: ${e.message}`); return true; }
      rmSync(dir, { recursive: true, force: true });
      writeCut(dir, c, day.draft.episode_sha);
      cutSha = c.cutSha; fullWords = c.words.total;
    } else if (full) {
      cutSha = day.render.cut_sha;
      if (hashCutDir(dir).cutSha !== cutSha) { if (["CUT_APPROVED", "RENDERING"].includes(day.phase)) { to(day, "RENDER_FAILED", { reason: "cut changed after approval; refusing to render" }); return true; } throw new DraftChanged("the full-draft cut changed on disk"); }
      if (day.cut && !day.cut.skip) { try { assertCutMatchesApprovals(day, draft); } catch (e) { to(day, "RENDER_FAILED", { reason: e.message }); await alert(`refusing to render: ${e.message}`); return true; } }
    } else {
      let c;
      try { c = buildCut({ episode: draft.episode, meta: draft.meta, sourcesTxt: draft.sourcesTxt, approvedIds: day.cut.approved_ids, templates, minStories: cfg.min_approved }); assertPostedClean(c.files); } catch (e) { if (e instanceof DraftChanged) throw e; throw new DraftChanged(`the approved stories cannot be cut: ${e.message}`); } // told at once, day closed: no silent retries
      if (c.cutSha !== day.cut.cut_sha || hashCutDir(dir).cutSha !== day.cut.cut_sha) { to(day, "RENDER_FAILED", { reason: "cut changed after approval; refusing to render" }); return true; }
      try { assertCutMatchesApprovals(day, draft); } catch (e) { to(day, "RENDER_FAILED", { reason: e.message }); await alert(`refusing to render: ${e.message}`); return true; }
      cutSha = day.cut.cut_sha;
    }
    rmSync(join(dir, mp4Name(day.date)), { force: true }); // never trust an mp4 a dead child may have half written
    const base = { dir: full ? "full" : "cut", cut_sha: cutSha, started_at: clock(), pid: null, exit: null, mp4_sha: null };
    const d0 = mode === "restart" ? save({ ...day, auto_retries: (day.auto_retries ?? 0) + 1, render: { ...day.render, pid: null, exit: null, mp4_sha: null, restarts: (day.render.restarts ?? 0) + 1 } }) // a restart is the day's one automatic re-run too
      : mode === "retry" ? save({ ...day, auto_retries: (day.auto_retries ?? 0) + 1, render: { ...day.render, ...base } }) // one automatic retry per DAY, whatever /rerender did
      : mode === "full" ? save({ ...day, render: { ...base, words: fullWords, restarts: 0 } })
      : to(day, "RENDERING", { render: { ...base, restarts: 0 } });
    audit(day.date, { event: "render_start", cut_sha: cutSha, draft_episode_sha: day.draft.episode_sha, reason: mode === "start" ? null : full && mode !== "restart" && mode !== "retry" ? "preview of the full draft" : mode }, true);
    const { pid } = runner.start("render", { date: day.date, cutDir: dir, episodePath: join(dir, "episode.json") });
    save({ ...d0, render: { ...d0.render, pid } });
    return true;
  }

  // What the first scheduling, /retry and every automatic retry check before anything is posted: the cut on disk is exactly what was approved.
  // -> {bad: {reason, event}} or {caption, cs}. Throws only when a file cannot be read.
  function verifyCut(day) {
    const date = day.date;
    const h = hashCutDir(P.cut(date));
    if (h.cutSha !== day.cut.cut_sha || sha256(readFileSync(P.mp4(date))) !== day.render.mp4_sha) return { bad: { reason: "cut or video changed after approval; refusing to publish", event: "hash mismatch" } };
    const caption = readFileSync(join(P.cut(date), "caption.txt"), "utf8");
    const cs = captionSha(caption);
    if (cs !== day.cut.caption_sha) return { bad: { reason: "caption differs from the approved caption", event: "caption mismatch" } };
    try { assertCutMatchesApprovals(day, draftOf(day)); } catch (e) { return { bad: { reason: e.message, event: "approval mismatch" } }; }
    if (day.cut.preview_mp4_sha && day.cut.preview_mp4_sha !== day.render.mp4_sha) return { bad: { reason: "the video is not the one that was delivered with the cards", event: "hash mismatch" } };
    return { caption, cs };
  }

  const mediaBad = (day, post) => (post.media?.file !== day.publish?.upload_file ? `its media (${post.media?.file ?? "none"}) is not the video that was uploaded for this cut` : null);

  async function schedulePublish(day, to) {
    const date = day.date;
    const refuse = async (reason, event = "hash mismatch") => { to(day, "PUBLISH_FAILED", { reason }); audit(date, { event: "publish_failed", reason: event, cut_sha: day.cut.cut_sha }, true); await alert(`refusing to publish: ${reason}`); return true; };
    const v = verifyCut(day);
    if (v.bad) return refuse(v.bad.reason, v.bad.event);
    const { caption, cs } = v;
    const human = async (reason, id) => { // a post of this cut that nobody may adopt or delete by machine
      audit(date, { event: "publish_failed", reason, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_FAILED", { reason, publish: { ...day.publish, undeleted_post_id: id } });
      await alert(`${reason}. Check it in the poster dashboard, then send /retry.`);
      return true;
    };
    const unknown = async (reason) => { // the earlier post may be live: nothing is created
      audit(date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_UNKNOWN", { reason });
      await alert(`${reason}. Nothing was posted again. Check the Facebook Page and the poster, then /confirm-published, or /confirm-not-published and then /retry.`);
      return true;
    };
    // 1. Nothing may be live. A post of this cut at ANY time is adopted (media-checked) or refused, never created alongside. An unreadable list throws: we never create blind.
    // (A first scheduling with the poster down just goes on: the upload below fails and is retried, and nothing is created without a successful look.)
    let any = null;
    try { any = await poster.findLive({ captionSha: cs }); } catch (e) { if (day.publish?.retry_when != null) throw e; }
    if (any) {
      const bad = mediaBad(day, any);
      if (bad) return human(`post ${any.id} for this cut is on the poster but ${bad}; not adopted, no second post is created`, any.id);
      audit(date, { event: "state", reason: `post ${any.id} (${any.status}) of this cut is already on the poster; adopted instead of creating one`, cut_sha: day.cut.cut_sha }, true);
      to(day, "SCHEDULED", { publish: adoptedPublish(day, any) });
      await quiet(() => say(`The post for ${date} is already on the poster (${any.id}, ${any.status}). Adopted it; nothing was posted again.`), "adopt notice");
      return true;
    }
    // 2. A retry replaces an earlier post. The poster's DELETE removes the record whatever its status and never touches Facebook, so a delete says nothing about
    // what is live: the old record must be READ first. Replaceable = a failed/missed post of this day whose every result is an explicit ok:false. A record that is
    // absent is fine only when the gate deleted it itself while it was still scheduled, or a person confirmed it is gone; anything else may have been published.
    const prevId = day.publish?.retry_when != null ? day.publish.post_id : null;
    if (prevId) {
      const pub = day.publish;
      let prev;
      try { prev = await poster.getPost(prevId); } catch (e) { return unknown(`the earlier post ${prevId} could not be read (${redactErr(e.message)})`); }
      if (!prev) {
        if (pub.deleted_post_id !== prevId && pub.undeleted_post_id !== prevId && pub.confirmed_absent_id !== prevId) return unknown(`the earlier post ${prevId} is no longer in the poster's list and nobody removed it on purpose: it may have been published`);
      } else {
        if (captionSha(prev.caption ?? "") !== cs) return human(`the earlier post ${prevId} carries another caption; the gate does not delete it`, prevId);
        if (!cleanFailure(prev)) return unknown(`the earlier post ${prevId} is ${prev.status} and its record does not prove that nothing went out: it may be live`);
        let err = null;
        try { await poster.deletePost(prevId); } catch (e) { if (!(e instanceof PosterError && e.status === 404)) err = e; }
        if (err) return human(`the earlier post ${prevId} could not be deleted (${redactErr(err.message)}); no second post is created`, prevId);
      }
    }
    // The post time is set AFTER the upload: upload done + publish.lead_min (>= 10), so /hold always has the lead however slow the upload was.
    // Exception (cut.preview): the video of this very cut was delivered, the last decision came at least its length + 15 s later and no red story is in it:
    // upload done + lead_after_preview_min (/hold then works until 1 minute before the post).
    const lead = day.cut.preview ? (cfg.publish.lead_after_preview_min ?? 5) : cfg.publish.lead_min, keep = Math.min(10, lead), holdLead = holdLeadMs(day);
    // A time saved by an earlier attempt is reused while it still leaves `keep` minutes; if it has passed, a post made for it (the create call
    // went out and the answer was lost) is adopted, never duplicated.
    const pub0 = day.publish ?? {}, saved = pub0.when_ms ?? null;
    let d = save({ ...day, publish: { ...pub0, caption_sha: cs, upload_file: pub0.upload_file ?? null, post_id: null, undeleted_post_id: null, recheck_at: null, last_poll_at: null, last_error: null } });
    let whenMs, orphan = null, rejected = null, unclear = null, adoptedAfterError = false, foreign = null;
    try {
      if (!d.publish.upload_file) {
        if (!d.publish.notified_at) {
          const est = clock() + (cfg.render.upload_min + lead) * MIN, note = healNote(renderStageDir(renderDir(day)));
          const text = `${dryRun ? "DRY RUN. " : ""}${day.cut.preview ? "Posting the full-draft video" : "Render done"}. Uploading; it will post at about ${clockText(est)}. /hold to stop.${note ? ` (${note})` : ""}`;
          await quiet(() => say(text), "uploading notice");
          // a cut that is not the video delivered with the cards comes with its own video, sent in the background (never inside the queue)
          if (!day.cut.preview) sendCutVideo(d); // first try now; failures are retried spaced by decide (send_cut_video), publishing never waits for it
          d = save({ ...d, publish: { ...d.publish, notified_at: clock() } });
        }
        const file = await poster.upload(P.mp4(date), mp4Name(date)); // not moved out of the queue: one intent -> effect -> result chain over loopback
        d = save({ ...d, publish: { ...d.publish, upload_file: file } });
      }
      const doneAt = clock();
      // whole seconds: the poster keeps `when` to the second, and the re-check compares it (2026-12-10 the gate deleted its own post over 27 ms)
      whenMs = toSec(pub0.retry_when ?? (saved != null && saved >= doneAt + keep * MIN ? saved : doneAt + lead * MIN));
      if (!pub0.retry_when && saved != null && saved !== whenMs) { orphan = await poster.findLive({ whenMs: saved, captionSha: cs }); if (orphan) whenMs = saved; }
      d = save({ ...d, publish: { ...d.publish, intent_at: d.publish.intent_at ?? clock(), when_ms: whenMs } }); // from here a post may exist
      const live = orphan ?? await poster.findLive({ whenMs, captionSha: cs }); // unreachable here throws: we never POST blind
      let post = live;
      if (!post) {
        // A 4xx answer to the create call proves nothing was created: PUBLISH_FAILED (/retry works). A timeout, 5xx or dropped connection may hide a post: it stays unknown.
        try { post = await poster.createPost({ caption, file: d.publish.upload_file, page: cfg.poster.page_id, when: isoManila(whenMs) }); } catch (e) {
          if (e instanceof PosterError && e.status >= 400 && e.status < 500) rejected = e;
          else {
            // The request may have reached the poster: look at once, never POST again. Found -> adopt it. Not found, or the poster cannot be asked -> UNKNOWN, the founder decides.
            let found = null;
            try { found = await poster.findLive({ whenMs, captionSha: cs }); } catch { /* cannot be asked */ }
            if (found) { post = found; d = { ...d, publish: { ...d.publish, adopted_after_error: redactErr(e.message) } }; adoptedAfterError = true; } else unclear = e;
          }
        }
      }
      const bad = post ? mediaBad(d, post) : null; // a post of this cut with other media is nobody's to adopt
      if (bad) foreign = { post, bad };
      if (!rejected && !unclear && !foreign) d = { ...d, publish: { ...d.publish, post_id: post.id, adopted: !!live || adoptedAfterError } };
    } catch (e) { save({ ...d, publish: { ...d.publish, last_error: redactErr(e.message) } }); log({ evt: "schedule_failed", msg: redactErr(e.message) }); throw e; } // the caller counts repeats and alerts
    if (foreign) {
      const reason = `post ${foreign.post.id} for this cut is on the poster but ${foreign.bad}; not adopted, no second post is created`;
      audit(date, { event: "publish_failed", reason, cut_sha: day.cut.cut_sha }, true);
      to(d, "PUBLISH_FAILED", { reason, publish: { ...d.publish, post_id: null, undeleted_post_id: foreign.post.id } });
      await alert(`${reason}. Check it in the poster dashboard.`);
      return true;
    }
    if (rejected) {
      const reason = `the poster refused the post (${redactErr(rejected.message)}); nothing was created`;
      audit(date, { event: "publish_failed", reason, cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha }, true);
      to(d, "PUBLISH_FAILED", { reason, publish: { ...d.publish, post_id: null, last_error: redactErr(rejected.message) } });
      return true;
    }
    if (unclear) {
      const reason = `the create call failed (${redactErr(unclear.message)}) and the poster does not list the post; it may still exist`;
      audit(date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha }, true);
      to(d, "PUBLISH_UNKNOWN", { reason, publish: { ...d.publish, last_error: redactErr(unclear.message) } });
      return true; // no new POST: /confirm-published or /confirm-not-published (then /retry) decides
    }
    const ev = day.cut.evidence ?? {};
    audit(date, { event: dryRun ? "state" : "scheduled", cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha, caption_sha256: cs, video_delivered_at: iso(ev.video_delivered_at), last_decision_at: iso(ev.last_decision_at), scheduled_for: isoManila(whenMs), draft_episode_sha: day.draft.episode_sha, reason: `${dryRun ? "dry-run-day: would schedule " : ""}post ${d.publish.post_id} for ${isoManila(whenMs)}; ${day.cut.preview ? `lead ${lead} min` : `lead ${lead} min (the 12-minute path)`}` }, true);
    to(d, "SCHEDULED");
    await quiet(() => say(`${dryRun ? "DRY RUN, nothing is really scheduled. Would be scheduled" : "Scheduled"} for ${clockText(whenMs)}. /hold until ${clockText(whenMs - holdLead)}. Post id ${d.publish.post_id}.`), "scheduled notice");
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
    if (!post) { // absence from a list proves nothing (it may have been published, or the list lags): the founder looks
      const reason = "pre-publish re-check: the scheduled post is not in the poster's list; it may have been removed or published";
      audit(day.date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_UNKNOWN", { reason });
      await alert(`${reason}. Nothing was posted again. Check the Facebook Page and the poster, then /confirm-published, or /confirm-not-published and then /retry.`);
      return true;
    }
    const mismatch = [];
    if (post.caption != null && captionSha(post.caption) !== pub.caption_sha) mismatch.push("caption");
    if (post.media?.file != null && post.media.file !== pub.upload_file) mismatch.push("media");
    if (post.when != null && toSec(Date.parse(post.when)) !== toSec(pub.when_ms)) mismatch.push("time");
    if (mismatch.length && !(post.status === "scheduled" && Date.parse(post.when) > clock() + 60e3)) { // DELETE never touches Facebook: only a scheduled post that is clearly not about to go out is removed
      const reason = `pre-publish re-check: ${mismatch.join(", ")} differs from the approved post, and the post is ${post.status}${post.status === "scheduled" ? " and due within a minute" : ""}: not deleted, it may be live`;
      audit(day.date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_UNKNOWN", { reason });
      await alert(`${reason}. Check the Facebook Page NOW.`);
      return true;
    }
    if (mismatch.length) {
      const r = await cancelPost(day);
      audit(day.date, { event: "publish_failed", reason: `pre-publish re-check: ${mismatch.join(", ")} differs from the approved post`, cut_sha: day.cut.cut_sha }, true);
      to(day, "PUBLISH_FAILED", { reason: `pre-publish re-check mismatch (${mismatch.join(", ")}): post ${r.state === "gone" ? "deleted" : "NOT deleted"}`, publish: { ...pub, ...(r.state === "gone" ? { deleted_post_id: pub.post_id } : { undeleted_post_id: pub.post_id }) } });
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
    if (post && ["failed", "missed"].includes(post.status) && !cleanFailure(post)) { // only a record that proves nothing went out is a failure
      const reason = `poster reports ${post.status} but its record does not prove that nothing went out (results empty, partial, or holding an id)`;
      audit(day.date, { event: "publish_failed", reason: `unconfirmed: ${reason}`, cut_sha: day.cut.cut_sha }, true);
      to(d, "PUBLISH_UNKNOWN", { reason, publish: { ...d.publish, result: post.results ?? null } });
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

  // ---------- a failed publish closes its own loop ----------
  const AUTO_N = AUTO_DELAYS_MIN.length;
  const hcFail = (msg) => { if (hcPing) Promise.resolve().then(() => hcPing("PUBLISH", { ok: false, msg })).catch((e) => log({ evt: "error", what: "hcPing", msg: redactErr(e?.message) })); };
  const failReason = (day) => oneLine(redactErr(day.reason ?? "publish failed", 200), 200);

  // After a failure (a day entering PUBLISH_FAILED, or an attempt that could not even start): plan the next attempt, or say that none is left.
  // The healthchecks /fail goes out once per day (day.hc_fail_sent), at the moment the day needs the founder.
  async function planAuto(day, ar, failedAt, reason) {
    const now = clock(), n = ar.attempts, next = n < AUTO_N ? failedAt + AUTO_DELAYS_MIN[n] * MIN : null;
    if (next != null && next < windowEnd(ar)) {
      save({ ...day, auto_retry: { ...ar, next_at: next, last_reason: reason, alert_at: null } });
      await quiet(() => say(`PUBLISH FAILED ${day.date}: ${reason}. Automatic retry ${n + 1} of ${AUTO_N} at ${clockText(next)}. /hold stops it.`), "auto-retry notice");
      return true;
    }
    const first = !day.hc_fail_sent;
    save({ ...day, hc_fail_sent: true, auto_retry: { ...ar, next_at: null, last_reason: reason, alert_at: now } });
    await alert(`NOT POSTED ${day.date}: ${reason}. ${n >= AUTO_N ? `All ${AUTO_N} automatic retries failed.` : "Too little time is left for another automatic retry."} Send /retry to post it now, or /hold to stop. This repeats every 60 minutes until ${clockText(windowEnd(ar))}.`);
    if (first) hcFail(`NOT POSTED: ${reason}`);
    return true;
  }
  // The automation must not touch this day any more and a person has to look: stop, say so.
  async function stopNeedsHuman(day, ar, why) {
    await stopAutoRetry(day, ar, why);
    await alert(`${day.date}: automatic retry stopped: ${why}. A person has to look at the poster and the Facebook Page.`);
    return true;
  }
  const humanOnly = (day) => (day.publish?.undeleted_post_id ? `post ${day.publish.undeleted_post_id} of this cut could not be deleted or is not the approved post` : null);
  // A new failure (first or after an attempt): the cut must still verify, then the next attempt is planned. A day that does not verify is never retried.
  async function autoRetryArm(day) {
    const now = clock();
    const ar = { attempts: 0, orig_when: day.publish?.when_ms ?? day.phase_started_at ?? now, ...day.auto_retry, handled_for: day.phase_started_at };
    if (now >= windowEnd(ar)) return stopAutoRetry(day, ar, "the 6 h window after the scheduled time is over");
    const human = humanOnly(day);
    if (human) return stopNeedsHuman(day, ar, human);
    let bad = null;
    try { bad = verifyCut(day).bad?.reason ?? null; } catch (e) { bad = redactErr(e.message); }
    if (bad) return stopAutoRetry(day, ar, `the cut no longer verifies (${oneLine(bad, 150)})`);
    return planAuto(day, ar, day.phase_started_at ?? now, failReason(day));
  }
  // The automation is done with this day: finalize() says NOT POSTED (and pings healthchecks /fail once).
  async function stopAutoRetry(day, ar, why) {
    save({ ...day, auto_retry: { ...ar, stopped: why } });
    audit(day.date, { event: "state", reason: oneLine(`auto-retry stopped: ${why}`, 300), cut_sha: day.cut?.cut_sha ?? null }, true);
    return true;
  }
  // One automatic attempt: nothing may be live (positive evidence: the poster answered and lists no post of this cut), then the same /retry transition;
  // schedulePublish deletes the earlier post before it creates the replacement. The post is scheduled far enough ahead for /hold to still work.
  async function autoRetry(day) {
    const now = clock(), ar = day.auto_retry, n = ar.attempts + 1;
    const human = humanOnly(day);
    if (human) return stopNeedsHuman(day, ar, human);
    let v;
    try { v = verifyCut(day); } catch (e) { v = { bad: { reason: redactErr(e.message) } }; }
    if (v.bad) return stopAutoRetry(day, ar, `the cut no longer verifies (${oneLine(v.bad.reason, 150)})`);
    let live = null;
    try { live = await poster.findLive({ captionSha: v.cs }); } catch (e) { // never post without knowing
      const reason = `poster unreachable — not posted (could not check for an existing post: ${redactErr(e.message)})`;
      audit(day.date, { event: "auto_retry", reason: oneLine(`attempt ${n} of ${AUTO_N} did not run: ${reason}; answering: ${ar.last_reason}`, 300), cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha }, true);
      return planAuto(day, { ...ar, attempts: n }, now, reason);
    }
    if (live) {
      const bad = mediaBad(day, live);
      if (bad) { save({ ...day, publish: { ...day.publish, undeleted_post_id: live.id } }); return stopNeedsHuman({ ...day, publish: { ...day.publish, undeleted_post_id: live.id } }, ar, `post ${live.id} of this cut exists but ${bad}`); }
      return adoptLive(day, live, n);
    }
    const r = retryDay(day, now, cfg); // posts holdLead + 3 min ahead: /hold works for 3 minutes after the attempt
    if (r.error) return stopAutoRetry(day, ar, r.error);
    audit(day.date, { event: "auto_retry", reason: oneLine(`attempt ${n} of ${AUTO_N}, answering: ${ar.last_reason}`, 300), cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha }, true);
    const next = save({ ...r.day, auto_retry: { ...ar, attempts: n, next_at: null } });
    notify(next, day.phase);
    audit(day.date, { event: "state", reason: `PUBLISH_FAILED -> RENDERED: automatic retry ${n} of ${AUTO_N}`, draft_episode_sha: day.draft?.episode_sha ?? null, cut_sha: day.cut.cut_sha }, true);
    await quiet(() => say(`Automatic retry ${n} of ${AUTO_N} now (answering: ${ar.last_reason}). ${holdNotice(day, next.publish.retry_when)}`), "auto-retry notice");
    return true;
  }
  // A live post for this cut is already on the poster (the create call whose answer was lost, a post the re-check wrongly gave up on): adopt it, never post a second one.
  // The day's publish record pointing at a post that already exists on the poster.
  function adoptedPublish(day, post) {
    const now = clock(), pub = day.publish ?? {}, t = Date.parse(post.when);
    return { ...pub, post_id: post.id, when_ms: Number.isFinite(t) ? toSec(t) : now, caption_sha: day.cut.caption_sha, upload_file: post.media?.file ?? pub.upload_file ?? null, intent_at: pub.intent_at ?? now, recheck_at: Number.isFinite(t) && t > now ? null : now, last_poll_at: null, last_error: null, retry_when: null, adopted: true };
  }
  async function adoptLive(day, post, n) {
    const publish = adoptedPublish(day, post);
    audit(day.date, { event: "auto_retry", reason: oneLine(`attempt ${n} of ${AUTO_N}: post ${post.id} (${post.status}) already exists on the poster; adopted, nothing posted again`, 300), cut_sha: day.cut.cut_sha, mp4_sha256: day.render.mp4_sha }, true);
    const ar = { ...day.auto_retry, attempts: n, next_at: null };
    if (post.status === "done") {
      audit(day.date, { event: "published", cut_sha: day.cut.cut_sha, reason: `post ${post.id} (found on the poster)` }, true);
      go(day, "PUBLISHED", { ...reopen(day), auto_retry: ar, reason: "found on the poster", publish: { ...publish, result: post.results ?? null } });
    } else go(day, "SCHEDULED", { ...reopen(day), auto_retry: ar, publish });
    await quiet(() => say(`The post for ${day.date} already exists on the poster (${post.id}, ${post.status}). Adopted it; nothing was posted again.`), "adopt notice");
    return true;
  }
  async function autoRetryEscalate(day) {
    const ar = day.auto_retry;
    save({ ...day, auto_retry: { ...ar, alert_at: clock() } });
    await alert(`NOT POSTED ${day.date}: ${ar.last_reason}. ${ar.attempts} automatic retries failed. Send /retry to post it now, or /hold to stop. Next reminder in 60 minutes; the gate stops at ${clockText(windowEnd(ar))}.`);
    return false;
  }
  // PUBLISH_UNKNOWN is never auto-retried and never concluded from absence. The poster is polled for POSITIVE evidence only:
  // a post of this cut that is done -> PUBLISHED; one that is scheduled, still in the future and with the uploaded media -> adopted (the re-check then runs on it).
  // Everything else (no post listed, poster unreachable, overdue, partial, wrong media) stays UNCONFIRMED with an hourly reminder; only the founder resolves it.
  async function pollUnknown(day) {
    const now = clock(), u = day.unknown ?? {};
    const d = save({ ...day, unknown: { ...u, polled_at: now } });
    const cs = day.publish?.caption_sha ?? day.cut.caption_sha;
    let posts = null;
    try { posts = (await poster.listPosts()).filter((p) => captionSha(p.caption ?? "") === cs); } catch (e) { log({ evt: "unknown_poll_failed", date: day.date, msg: redactErr(e.message) }); }
    const resolved = (how) => audit(day.date, { event: "unknown_resolved", reason: oneLine(how, 300), cut_sha: day.cut.cut_sha }, true);
    let note = posts ? (posts.length ? `the poster lists ${posts.map((p) => `${p.id} as ${p.status}`).join(", ")}` : "the poster lists no post for it") : "the poster cannot be reached";
    const live = posts && (posts.find((p) => p.status === "done") ?? posts.find((p) => p.status === "scheduled"));
    if (live) {
      const bad = mediaBad(d, live);
      if (bad) note = `post ${live.id} exists but ${bad}; not adopted`;
      else if (live.status === "done") {
        resolved(`poster lists post ${live.id} as done`);
        audit(day.date, { event: "published", cut_sha: day.cut.cut_sha, reason: `post ${live.id} (found on the poster)` }, true);
        go(d, "PUBLISHED", { ...reopen(d), reason: "found on the poster", publish: { ...adoptedPublish(d, live), result: live.results ?? null } });
        await quiet(() => say(`The poster reports post ${live.id} for ${day.date} as done. The day is PUBLISHED.`), "unknown resolved");
        return true;
      } else if (Date.parse(live.when) > now) {
        resolved(`poster lists post ${live.id} as scheduled, due ${isoManila(Date.parse(live.when))}; adopted`);
        go(d, "SCHEDULED", { ...reopen(d), publish: adoptedPublish(d, live) });
        await quiet(() => say(`The post for ${day.date} is on the poster (${live.id}, scheduled). Adopted it; nothing was posted again.`), "unknown resolved");
        return true;
      }
    }
    if (now - (u.alert_at ?? day.phase_started_at ?? 0) >= UNKNOWN_ALERT_EVERY_MS || (live && mediaBad(d, live) && !u.media_alerted)) {
      save({ ...d, unknown: { ...d.unknown, alert_at: now, media_alerted: !!(live && mediaBad(d, live)) } });
      await alert(`still unconfirmed for ${day.date}: ${note}. Check the Facebook Page, then send /confirm-published, or /confirm-not-published and then /retry.`);
    }
    return false;
  }
  // 6 h after the post time the gate stops polling: say so once.
  async function unknownFinal(day) {
    save({ ...day, unknown: { ...day.unknown, final_at: clock() } });
    await alert(`${day.date} is still UNCONFIRMED after 6 h: the gate stopped checking. Check the Facebook Page, then send /confirm-published, or /confirm-not-published and then /retry.`);
    return true;
  }
  // The invariant that does not depend on the state machine being right: an approved cut, its post time 15+ minutes past, and the day is not PUBLISHED or cancelled.
  async function watchdogStuck(day, a) {
    const now = clock(), date = day.date;
    const msg = `watchdog: ${date} is ${day.phase} although its cut is approved and its post time (${pht(day.publish.when_ms)}) passed more than 15 minutes ago`;
    log({ evt: "watchdog_stuck", date, phase: day.phase, repair: a.repair });
    audit(date, { event: "state", reason: oneLine(msg, 300), cut_sha: day.cut.cut_sha, draft_episode_sha: day.draft?.episode_sha ?? null }, true);
    let d = save({ ...day, watchdog: { phase: day.phase, at: now } });
    if (a.repair) { // not a move the table allows: that is the point. The normal auto-retry (or the unknown-outcome rules) takes over from PUBLISH_FAILED / PUBLISH_UNKNOWN.
      d = save({ ...d, ...reopen(d), phase: a.to, phase_started_at: now, reason: `watchdog: was ${day.phase} with an approved cut and no post` });
      notify(d, day.phase);
      audit(date, { event: "state", reason: `${day.phase} -> ${a.to} (watchdog repair)`, cut_sha: day.cut.cut_sha }, true);
    }
    await alert(`${msg}.${a.repair ? ` Moved to ${a.to}; ${a.to === "PUBLISH_FAILED" ? "retrying automatically" : "it is not posted again until you confirm"}.` : " Check it."}`);
    return true;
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
      PUBLISHED: `PUBLISHED ${day.date}.${day.publish?.post_id ? ` Post ${day.publish.post_id}` : ""}${day.publish?.result ? ` ${redactErr(JSON.stringify(day.publish.result), 300)}` : ""}`,
      EXPIRED: invalid ? `No publish today${why}. Nothing was posted.` : `No publish today (timeout)${why}. Nothing was posted.`, SKIPPED_BY_FOUNDER: String(day.reason).startsWith("only ") ? `Today is skipped: ${day.reason}. Nothing was posted.` : "Today is skipped. Nothing was posted.",
      SKIPPED_PREFLIGHT: `No publish today: ${day.reason}`, SKIPPED_PIPELINE: `No publish today: pipeline ${day.reason ?? "failed"}`, SKIPPED_MISSED_START: `No publish today: gate did not start by ${cfg.schedule.start_not_after} (${day.reason}).`,
      RENDER_FAILED: `No publish today: render failed${why}.${String(day.reason).startsWith("render ") ? rerenderHint(day) : ""}`, PUBLISH_FAILED: day.auto_retry?.stopped ? `NOT POSTED ${day.date}${why}. Automatic retry stopped: ${day.auto_retry.stopped}.${clock() + 240e3 < retryDeadline(day, cfg) ? ` /retry still posts it (until ${clockText(retryDeadline(day, cfg))}).` : " Post it by hand if you still want it."}` : `PUBLISH FAILED${why}. /retry works for ${cfg.schedule.publish_grace_min} min after the scheduled time.`, HELD: dryRun && String(day.reason).startsWith("dry-run") ? `DRY RUN COMPLETE for ${day.date}. Everything ran, nothing was posted, the approved stories are free again.` : "Held. The scheduled post was cancelled.", TAKEN_DOWN: "Day marked TAKEN_DOWN.",
      PUBLISH_UNKNOWN: `PUBLISH STATUS UNKNOWN${why}. The post MAY BE LIVE. Check the Facebook Page now, then send /confirm-published or /confirm-not-published. /retry is refused until you do.`,
    }[day.phase] ?? day.phase;
    const ping = ["PUBLISH_FAILED", "PUBLISH_UNKNOWN"].includes(day.phase) && !day.hc_fail_sent; // one /fail per day, flagged on the day
    await say(`${msg}${head}`);
    save({ ...day, finalized: true, ...(ping ? { hc_fail_sent: true } : {}) });
    if (ping) hcFail(day.phase === "PUBLISH_UNKNOWN" ? `UNCONFIRMED: ${failReason(day)}` : `NOT POSTED: ${failReason(day)}`);
    return true;
  }

  // The end-of-day line: outcome and spend, once per day, sent as soon as the day is closed and announced (publish, expiry, skip...).
  // A /retry or /confirm-* reopens the day and clears summary_sent, so the final outcome gets its own line.
  // A day that closed before anyone decided anything has no approver log, and that is normal.
  const neverDecided = (day) => ["SKIPPED_PREFLIGHT", "SKIPPED_MISSED_START", "SKIPPED_PIPELINE"].includes(day.phase) && !day.cut && !(day.stories ?? []).some((s) => s.status !== "PENDING");
  async function summarize(date) {
    if (!summary) return;
    const day = loadDay(P.day(date));
    if (!day || day.corrupt || day.summary_sent || !isTerminal(day) || !day.finalized) return;
    // the day's last log record hash goes out with the summary: a copy outside this machine that a later edit of the log cannot match
    const v = verifyLog(P.approvals(date));
    const anchor = v.ok ? ` Approver log: ${v.lines} lines, final hash ${v.head}.` : v.reason === "no log file" ? (neverDecided(day) ? " Approver log: 0 lines." : " Approver log DAMAGED (missing).") : ` Approver log DAMAGED at line ${v.line}.`; // only a day that never got to a decision may have no log
    const line = oneLine(summary(day, { update: !!day.reopened }), 600) + anchor;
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
  const ACTS_ON = { "/confirm-published": "PUBLISH_UNKNOWN", "/confirm-not-published": "PUBLISH_UNKNOWN", "/retry": "PUBLISH_FAILED", "/rerender": "RENDER_FAILED" };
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
      const matches = (d) => d.phase === want || (cmd === "/rerender" && d.phase === "AWAITING_APPROVAL" && d.render?.failed); // a preview that failed during review can be restarted too
      const cand = [y, t].filter((d) => live(d) && matches(d) && (cmd !== "/retry" || ev.now < retryDeadline(d, cfg)));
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
      case "unwind_cut": return unwindCut(day);
      case "rerender": return rerender(day);
      case "takedown": await takedown(e.date, e.reason); return day;
      case "confirm_not_published": return confirmNotLive(day);
    }
    return day;
  }

  // "/confirm-not-published" is believed only when the poster's list is readable and holds no post of this day.
  async function confirmNotLive(day) {
    if (day.phase !== "PUBLISH_UNKNOWN") return day;
    let list;
    try { list = await poster.listPosts(); } catch (e) { await quiet(() => say("The poster's post list cannot be read right now, so nothing was recorded. Try again in a moment."), "confirm reply"); return day; }
    const cs = day.publish?.caption_sha ?? day.cut?.caption_sha;
    const m = list.find((p) => captionSha(p.caption ?? "") === cs);
    if (m) { await quiet(() => say(`The poster still lists a post for this day (status ${m.status}) — check it first.`), "confirm reply"); return day; }
    const r = confirmNotPublished(day, clock());
    for (const l of r.logs) audit(day.date, l);
    audit(day.date, { event: "state", reason: `${day.phase} -> ${r.day.phase}`, draft_episode_sha: day.draft?.episode_sha ?? null, cut_sha: day.cut?.cut_sha ?? null });
    save(r.day); notify(r.day, day.phase);
    await quiet(() => say("The poster list shows nothing for this day, but it can lag. Check the Facebook Page and the poster dashboard before /retry."), "confirm reply");
    return r.day;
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
      if (day.phase === "SCHEDULED" && clock() >= day.publish.when_ms - holdLeadMs(day)) phaseNote = `day NOT marked: the post goes live within ${holdLeadMs(day) / 60e3} minutes or already has (${manual})`;
      else if (day.phase === "PUBLISH_UNKNOWN") phaseNote = `day NOT marked: the post may be live (${manual})`;
      else {
        let ok = true;
        if (day.phase === "SCHEDULED") { // a scheduled post must be gone before the day can be called taken down
          const r = await cancelPost(day);
          ok = r.state === "gone";
          if (!ok) phaseNote = `day NOT marked: the scheduled post could not be verified as deleted (${manual})`;
        }
        if (ok) { try { go(day, "TAKEN_DOWN", { reason: reason || "takedown", finalized: true, was_published: day.phase === "PUBLISHED" }); phaseNote = day.phase === "SCHEDULED" ? "scheduled post deleted, day marked TAKEN_DOWN" : "day marked TAKEN_DOWN"; } catch { phaseNote = `day stays ${day.phase} (it was never public)`; } }
      }
    }
    await say(`Takedown recorded for ${date}: ${ids.length} stories, ${n} ledger rows blocked, ${phaseNote}. The archive is kept. Now: confirm the post is gone from the Facebook Page, then see docs/takedown-runbook.md.`);
  }

  return { tick, onUpdate, drain: async () => { do { await chain; await Promise.allSettled([...background]); } while (background.size); }, paths: P, _advance: (date) => queue(() => advance(date)) };
}
