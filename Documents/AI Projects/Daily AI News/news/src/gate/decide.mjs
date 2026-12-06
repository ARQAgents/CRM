import { buildSchedule, manilaDate } from "./time.mjs";
import { isTerminal } from "./state.mjs";

const NOOP = { do: "noop" };
const MIN = 60e3;
const undecided = (s) => s.status === "PENDING" || s.status === "RED_CONFIRM_WAIT";

// Level-triggered scheduler: a pure function of persisted state, the Manila clock and facts probed from outside
// (child processes alive, files on disk). No timers, so a reboot or a missed tick just resolves on the next call.
// facts: {pipelineAlive, draftReady, renderAlive, mp4Exists}
export function decide(day, now, cfg, facts = {}) {
  const s = buildSchedule(day?.date ?? manilaDate(now), cfg);
  if (!day) {
    if (now < s.preflight) return NOOP;
    return now >= s.startNotAfter ? { do: "create_skip", to: "SKIPPED_MISSED_START", reason: "no state by start_not_after" } : { do: "create_day" };
  }
  if (day.corrupt) return NOOP;
  if (isTerminal(day)) return day.finalized ? NOOP : { do: "finalize" };

  const expire = (reason) => ({ do: "expire", reason });
  const remind = () => s.reminders.find((r) => now >= r.at && now < s.cutoff && !day.reminders_sent.includes(r.key));
  const p = day.pipeline, r = day.render, pub = day.publish;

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
      if (now >= s.cutoff) return expire("cutoff before the cards went out");
      if (cfg.editor.enabled && !day.editor.checked && now < s.editorDeadline) return { do: "poll_editor" };
      return { do: "send_cards" };
    case "AWAITING_APPROVAL": {
      if (now >= s.cutoff) return expire("approval cutoff");
      const lapsed = day.stories.find((x) => x.status === "RED_CONFIRM_WAIT" && now > x.red_wait.wait_until);
      if (lapsed) return { do: "red_wait_lapse", sid: lapsed.sid6 };
      if (!day.stories.some(undecided)) return { do: "propose_cut" };
      const rm = remind();
      return rm ? { do: "remind", key: rm.key } : NOOP;
    }
    case "CUT_PROPOSED": {
      if (now >= s.cutoff) return expire("cut not confirmed by cutoff");
      if (!day.cut.msg_id) return { do: "send_cut" };
      const rm = remind();
      return rm ? { do: "remind", key: rm.key } : NOOP;
    }
    case "CUT_APPROVED":
      return now > s.renderStartNotAfter ? { do: "fail", to: "RENDER_FAILED", reason: "too late to render and upload before publish" } : { do: "start_render" };
    case "RENDERING":
      if (facts.renderAlive) return now > s.renderDoneBy ? { do: "kill_render" } : NOOP;
      if (r.exit != null && r.exit !== 0) return { do: "fail", to: "RENDER_FAILED", reason: `render exit ${r.exit}` };
      if (r.mp4_sha) return { do: "mark_rendered" };
      if (r.exit === 0 && facts.mp4Exists) return { do: "finish_render" };
      // dead child, no clean exit on record (restart, crash): trust nothing it wrote, run it once more if there is still time
      return !r.restarts && now <= s.renderStartNotAfter ? { do: "restart_render" } : { do: "fail", to: "RENDER_FAILED", reason: "render died and there is no time to retry" };
    case "RENDERED": {
      const when = pub?.retry_when ?? s.publishAt;
      if (now >= when - 30e3) return { do: "fail", to: "PUBLISH_FAILED", reason: "too late to schedule the post" };
      return { do: "schedule_publish" };
    }
    case "SCHEDULED": {
      if (!pub.recheck_at && now >= s.recheckAt && now < s.publishAt) return { do: "recheck_post" };
      if (!pub.recheck_at && pub.when_ms === s.publishAt && now >= s.publishAt) return { do: "recheck_skipped" }; // the 06:55 window passed with the gate down
      if (now >= pub.when_ms && now - (pub.last_poll_at ?? 0) >= cfg.poster.poll_sec * 1e3) return { do: "poll_post" };
      return NOOP;
    }
    default:
      return NOOP;
  }
}
