// Closing the loop on a failed publish. Pure: decide() calls these, the gate performs what they return.
// An approved episode must never die waiting for a human: when a day is PUBLISH_FAILED the gate retries by itself
// (the same /retry transition), at most 3 times, then keeps shouting until the day posts, the founder answers or the window ends.
const MIN = 60e3;
export const AUTO_DELAYS_MIN = [2, 10, 30]; // after each failure: attempt 1 at +2, attempt 2 at +10, attempt 3 at +30
export const AUTO_WINDOW_MS = 6 * 60 * MIN; // from the ORIGINAL scheduled time: a late post beats none, but not forever
export const ESCALATE_EVERY_MS = 60 * MIN;
export const WATCHDOG_AFTER_MS = 15 * MIN;
export const UNKNOWN_ALERT_EVERY_MS = 60 * MIN;
const NOOP = { do: "noop" };

// The ONE predicate that says a poster record proves "nothing went out" (so a retry may replace it). Real poster semantics: "missed" is set only when its ticker skips
// a post that is >30 min late WITHOUT trying it (no results: nothing was sent); a real "failed" always carries an explicit {ok:false} for every platform it tried.
// Anything else (failed with empty or partial results, partial, done, publishing, scheduled) is not proof.
const hasId = (r) => r?.id != null || r?.post_id != null || r?.permalink != null;
export function cleanFailure(post) {
  const rs = post?.results ?? {};
  if (post?.status === "missed") return Object.values(rs).every((r) => r?.ok !== true && !hasId(r));
  if (post?.status === "failed") return Array.isArray(post.platforms) && post.platforms.length > 0 && post.platforms.every((p) => rs[p]?.ok === false && !hasId(rs[p]));
  return false;
}
export const windowEnd = (ar) => ar.orig_when + AUTO_WINDOW_MS;

// PUBLISH_FAILED, not finalized. An action, NOOP while retries are pending or being escalated, null once the automation is done with the day.
export function autoRetryStep(day, now) {
  const ar = day.auto_retry;
  if (ar?.stopped) return null;
  if (!ar || ar.handled_for !== day.phase_started_at) return { do: "auto_retry_arm" }; // a new failure: plan the next attempt (or say that none is left)
  if (now >= windowEnd(ar)) return { do: "auto_retry_stop", why: "window" };
  if (ar.next_at != null) return now >= ar.next_at ? { do: "auto_retry" } : NOOP;
  return now - (ar.alert_at ?? 0) >= ESCALATE_EVERY_MS ? { do: "auto_retry_escalate" } : NOOP;
}

// PUBLISH_UNKNOWN: a post may exist. Never re-POSTed; the poster is asked (rate-limited) whether it went out, the founder is reminded hourly.
export function unknownStep(day, now, cfg) {
  const base = day.publish?.when_ms;
  if (!day.finalized || base == null) return null;
  if (now >= base + AUTO_WINDOW_MS) return day.unknown?.final_at ? null : { do: "unknown_final" }; // one last "still unconfirmed" when the 6 h are over
  return now - (day.unknown?.polled_at ?? 0) >= cfg.poster.poll_sec * 1e3 ? { do: "poll_unknown" } : null;
}

// The state-machine-independent invariant: an approved cut whose post time is 15+ min past and that has not reached
// PUBLISHED / a founder's cancel is a bug or an unforeseen failure, whatever the phase says. One action per (day, phase).
// repair: a day that sits in a final phase the publish path cannot have produced (a post is not even scheduled) is pushed into PUBLISH_FAILED
// (PUBLISH_UNKNOWN when a create call may have gone out), where the normal auto-retry takes over.
export function watchdog(day, now) {
  const pub = day.publish, ph = day.phase;
  if (!day.cut?.approved_at || day.cut.void || pub?.when_ms == null) return null;
  if (["PUBLISHED", "SKIPPED_BY_FOUNDER", "HELD", "TAKEN_DOWN", "PUBLISH_FAILED", "PUBLISH_UNKNOWN"].includes(ph)) return null; // the last two have their own machinery
  if (ph === "RENDERED" && pub.retry_when != null) return null; // a retry is being scheduled
  if (now < pub.when_ms + WATCHDOG_AFTER_MS || day.watchdog?.phase === ph) return null;
  const repair = !["SCHEDULED", "RENDERED", "CUT_APPROVED", "RENDERING"].includes(ph) && !!day.render?.mp4_sha;
  return { do: "watchdog_stuck", repair, to: pub.intent_at && !pub.post_id ? "PUBLISH_UNKNOWN" : "PUBLISH_FAILED" };
}
