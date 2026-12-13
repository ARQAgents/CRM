import { buildSchedule, manilaDate } from "./time.mjs";
import { isTerminal } from "./state.mjs";
import { autoRetryStep, unknownStep, watchdog } from "./autoretry.mjs";

const NOOP = { do: "noop" };
const MIN = 60e3;
export const CHECK_EXIT = 3;    // video/build.mjs: the HyperFrames check failed (a bad composition, not a flaky render)
export const TIMEOUT_EXIT = 124; // the render ran out of time (runner timer or kill_render)
// Video uploads (the preview of the full draft, the cut's own video) are retried SPACED, never back to back: one outage must not eat every try (2026-12-12: 3 x 4 min inside one 15 min outage).
// After failure n the next try is due VIDEO_BACKOFF_MIN[min(n-1, 4)] minutes later (2, 5, 10, 20, 30, then every 30); VIDEO_MAX_TRIES failures = give up.
export const VIDEO_MAX_TRIES = 8;
const VIDEO_BACKOFF_MIN = [2, 5, 10, 20, 30];
export const videoRetryMs = (n) => VIDEO_BACKOFF_MIN[Math.min(n - 1, VIDEO_BACKOFF_MIN.length - 1)] * MIN;
const videoDue = (o, now) => !o.video && (o.video_failures ?? 0) < VIDEO_MAX_TRIES && now >= (o.video_next_at ?? 0);
const undecided = (s) => s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT";

// Level-triggered scheduler: a pure function of persisted state, the Manila clock and facts probed from outside
// (child processes alive, files on disk). No timers, so a reboot or a missed tick just resolves on the next call.
// facts: {pipelineAlive, draftReady, renderAlive, mp4Exists, otherRendering}
// The render of the FULL draft (every story) starts as soon as the draft exists and runs while the founder reviews; day.render.dir says which
// folder it lives in ("full" = preview, "cut" = the render of the approved cut). When the last story is decided the gate cuts by itself.
// There is no approval cutoff: the only expiry is the end of the gate day (s.expiresAt). Once the cut is approved every deadline is relative to
// that moment (render timeout from the render start, post time from the render end), so a late approval just runs later.
export function decide(day, now, cfg, facts = {}) {
  const s = buildSchedule(day?.date ?? manilaDate(now), cfg);
  if (!day) {
    if (now < s.preflight) return NOOP;
    return now >= s.startNotAfter ? { do: "create_skip", to: "SKIPPED_MISSED_START", reason: "no state by start_not_after" } : { do: "create_day" };
  }
  if (day.corrupt) return NOOP;
  // A failed publish is not the end of the day while automatic retries (or their escalation) are running: no finalize, no summary until they are done.
  if (day.phase === "PUBLISH_FAILED") { const a = autoRetryStep(day, now); if (a) return a; }
  // PUBLISH_UNKNOWN is announced (finalized) once; after that the day is never "done" for the gate: it polls when due and is otherwise left alone, whatever poll_sec is.
  if (day.phase === "PUBLISH_UNKNOWN") return !day.finalized ? { do: "finalize" } : unknownStep(day, now, cfg) ?? NOOP;
  const stuck = watchdog(day, now);
  if (stuck) return stuck;
  if (isTerminal(day)) return day.finalized ? NOOP : { do: "finalize" };

  const expire = (reason) => ({ do: "expire", reason });
  // Reminders only while a decision is still pending. One message however many are due (gate down for hours); reminders that fell
  // before the cards went out never fire.
  const remind = () => {
    const due = s.reminders.filter((r) => r.at > (day.tg?.request_sent_at ?? 0) && now >= r.at && now < s.expiresAt && !day.reminders_sent.includes(r.key));
    return due.length ? { do: "remind", key: due.at(-1).key, keys: due.map((r) => r.key) } : null;
  };
  // an approval older than render.max_age_h is not trusted to render and post by itself: the founder is asked again
  // (a finished render is exempt: a video that is already done does not go bad)
  const stale = () => day.cut?.approved_at != null && !day.render?.mp4_sha && now - day.cut.approved_at > cfg.render.max_age_h * 3600e3;
  const p = day.pipeline, r = day.render, pub = day.publish, grace = cfg.schedule.publish_grace_min * MIN;
  // Progress of the render job in day.render: an action, NOOP while it runs, or null once it is finished (mp4_sha set).
  // A failure other than a failed check or a timeout gets one automatic re-render per DAY (same cut, approval not stale), however many renders the day has.
  const renderStep = (failTo) => {
    if (facts.renderAlive) return now > r.started_at + (cfg.render.p95_min + cfg.render.safety_min) * MIN ? { do: "kill_render" } : NOOP;
    if (r.exit != null && r.exit !== 0) return r.exit !== CHECK_EXIT && r.exit !== TIMEOUT_EXIT && !day.auto_retries && now < s.expiresAt && !stale() ? { do: "retry_render" } : failTo(`render exit ${r.exit}`);
    if (r.mp4_sha) return null;
    if (r.exit === 0 && facts.mp4Exists) return { do: "finish_render" };
    // dead child, no clean exit on record (restart, crash): trust nothing it wrote, run it once more
    if (stale()) return { do: "reconfirm_cut" };
    return !r.restarts && !day.auto_retries ? { do: "restart_render" } : failTo("render died twice");
  };
  const failTo = (reason) => ({ do: "fail", to: "RENDER_FAILED", reason });
  // review is open: keep the preview render of the full draft moving, tell the founder when it fails, send the video when it is done
  const preview = () => {
    if (!r) return !facts.otherRendering ? { do: "start_full" } : null;
    if (r.failed) return r.failed.notified ? null : { do: "notify_failed" };
    const a = renderStep((reason) => ({ do: "full_failed", reason }));
    if (a) return a.do === "noop" ? null : a;
    return videoDue(r, now) && day.tg?.request_sent_at != null ? { do: "send_video" } : null; // a video that never arrived (or is given up on) is not a "watched" video: the 5-minute path needs r.video
  };

  switch (day.phase) {
    case "IDLE":
      if (now >= s.startNotAfter) return { do: "fail", to: "SKIPPED_MISSED_START", reason: "not started by start_not_after" };
      if (!day.preflight && now >= s.preflight) return { do: "preflight" };
      if (day.preflight?.ok && now >= s.run) return { do: "start_pipeline" };
      return NOOP;
    case "GATHERING":
      if (facts.pipelineAlive) return now > p.started_at + cfg.pipeline.timeout_min * MIN ? { do: "kill_pipeline" } : NOOP;
      if (p.exit != null && p.exit !== 0) return { do: "fail", to: "SKIPPED_PIPELINE", reason: `pipeline exit ${p.exit}` };
      return facts.draftReady ? { do: "mark_drafted" } : { do: "fail", to: "SKIPPED_PIPELINE", reason: "pipeline left no episode" };
    case "DRAFTED":
      if (now >= s.expiresAt) return expire("end of day before the cards went out");
      if (!r && !facts.otherRendering) return { do: "start_full" };
      if (cfg.editor.enabled && !day.editor.checked && now < s.editorDeadline) return { do: "poll_editor" };
      return { do: "send_cards" };
    case "AWAITING_APPROVAL": {
      if (now >= s.expiresAt) return expire("not approved by 23:59:59");
      const lapsed = day.stories.find((x) => x.status === "RED_CONFIRM_WAIT" && now > x.red_wait.wait_until);
      if (lapsed) return { do: "red_wait_lapse", sid: lapsed.sid6 };
      if (!day.stories.some(undecided)) return { do: "propose_cut" };
      return preview() ?? remind() ?? NOOP;
    }
    case "CUT_PROPOSED": {
      if (now >= s.expiresAt) return expire("cut not confirmed by 23:59:59");
      if (!day.cut.msg_id) return { do: "send_cut" };
      return remind() ?? NOOP;
    }
    case "CUT_APPROVED": { // one render at a time on the machine: a day still rendering from before midnight goes first
      // the preview render of the full draft IS the render of this cut when every story was approved
      const same = r?.dir === "full" && r.cut_sha === day.cut.cut_sha;
      if (same && !r.failed && r.mp4_sha) return { do: "mark_rendered" };
      if (stale()) return { do: "reconfirm_cut" };
      if (same && r.failed) return failTo(r.failed.reason);
      if (same) return { do: "adopt_render" }; // running, failed-awaiting-retry or finishing: the RENDERING step owns it from here
      return facts.otherRendering ? NOOP : { do: "start_render" };
    }
    case "RENDERING":
      return renderStep(failTo) ?? { do: "mark_rendered" };
    case "RENDERED": {
      // a /retry time that has gone stale, or a scheduled time the poster could not be given for longer than the grace: give up, never post late
      const base = pub?.when_ms ?? day.phase_started_at; // before the upload is done there is no post time yet: the clock runs from the render
      const late = pub?.retry_when ? now >= pub.retry_when - 30e3 : base != null && now > base + grace;
      if (!late) return { do: "schedule_publish" };
      // a post may exist when the create call was reached: never call that "failed"
      return pub?.intent_at && !pub.post_id ? { do: "fail", to: "PUBLISH_UNKNOWN", reason: "too late to confirm the post; it may exist" } : { do: "fail", to: "PUBLISH_FAILED", reason: "too late to schedule the post" };
    }
    case "SCHEDULED": {
      if (!pub.recheck_at && now >= pub.when_ms - cfg.schedule.recheck_lead_min * MIN && now < pub.when_ms) return { do: "recheck_post" };
      if (!pub.recheck_at && now >= pub.when_ms) return { do: "recheck_skipped" }; // the re-check window passed with the gate down
      if (now >= pub.when_ms && now - (pub.last_poll_at ?? 0) >= cfg.poster.poll_sec * 1e3) return { do: "poll_post" };
      // the cut's own video ("the video that will post") is a courtesy: asked for last, in the background, never delaying or gating a publish step above
      const c = day.cut;
      return c && !c.preview && !c.skip && pub.notified_at != null && now < pub.when_ms && videoDue(c, now) ? { do: "send_cut_video" } : NOOP;
    }
    default:
      return NOOP;
  }
}
