import { randomBytes } from "node:crypto";
import { parseCb, redPrompt, statusText, HELP } from "./cards.mjs";
import { setStory, transition } from "./state.mjs";
import { manilaParts } from "./time.mjs";
import { windowEnd } from "./autoretry.mjs";
import { VIDEO_MAX_TRIES } from "./decide.mjs";

// Pure handlers: (day, event, ctx) -> {day, answer, send, logs, effects}. They never touch the network or disk;
// the gate loop applies the effects (refresh a card, hold, resend, takedown) and writes the logs.
// ctx: {now, sched, cfg}. Every callback gets an answer. Stale or foreign taps change nothing.
export const MAX_RERENDERS = 2;
// /hold and /takedown stop being safe this close to the post time: 1 minute when the video was delivered long before the last decision (cut.preview), else 2.
export const holdLeadMs = (day) => (day?.cut?.preview ? 60e3 : 120e3);
// A red story is approved by typing, after the video of the full draft is out and its length + 15 s have passed since it was delivered.
// Returns the reply to give, or null when the typed approval may go ahead (also when the video never arrives: it then takes the 12-minute path).
export function redVideoGate(day, now) {
  const r = day?.render;
  if (r?.failed || (r?.video_failures ?? 0) >= VIDEO_MAX_TRIES) return null; // the render failed, or the gate GAVE UP on the video (8 failed tries or a hopeless error): the typed approval works, the post takes the 12-minute path. While tries are left the video may still arrive: wait for it.
  if (!r || r.dir !== "full") return "The video of the full draft has not started rendering yet (another render may be using the machine). Type the same text again once it has been delivered and played for its length + 15 s.";
  if (r.video) {
    const open = r.video.sent_at + (r.video.min_s ?? 0) * 1000;
    return now < open ? `The video of the full draft was delivered at ${manilaParts(r.video.sent_at).hhmmss} PHT. This approval opens ${Math.ceil((open - now) / 1000)} s from now (its length + 15 s). Open the video, then type the same text again.` : null;
  }
  if (r.video_failures) return "The video of the full draft has not reached you yet (Telegram upload failed; the gate keeps retrying). Open it when it arrives, then type the same text again.";
  return "The video of the full draft is still rendering. Open it when it arrives, then type the same text again.";
}
export const newNonce = () => randomBytes(2).toString("hex");
const none = (day, answer = "") => ({ day, answer, send: [], logs: [], effects: [] });
// /retry works until publish_grace_min after the day's post time (or after the failure when it never had one).
// A day the automatic retry has taken over keeps that window open for the whole auto-retry window (from the ORIGINAL post time): a late post beats none.
export const retryDeadline = (day, cfg) => (day.auto_retry ? windowEnd(day.auto_retry) : (day.publish?.when_ms ?? day.phase_started_at ?? 0) + cfg.schedule.publish_grace_min * 60e3);
// The ONE way a failed publish goes back to RENDERED for a new attempt: the founder's /retry and the gate's automatic retries both come through here.
// -> {error} (the text to tell the founder) or {day} (reopened, post time 2 minutes from now; schedulePublish re-verifies and never posts blind).
// The founder's "it is NOT live", after the gate has seen a readable poster list with no post for this day: the day is PUBLISH_FAILED, the earlier post is known to be absent.
export function confirmNotPublished(day, now) {
  return { day: transition({ ...day, ...reopen(day), publish: { ...day.publish, confirmed_absent_id: day.publish?.post_id ?? "none" } }, "PUBLISH_FAILED", now, { reason: "confirmed by the founder", auto_retry: stopped(day, "founder confirmed the post is not live", now) }), logs: [{ event: "confirm_not_published", cut_sha: day.cut?.cut_sha, draft_episode_sha: day.draft?.episode_sha, reason: "founder confirmed after checking the Page; the poster lists no post for this day" }] };
}
export const retryLeadMs = (day) => holdLeadMs(day) + 180e3; // a retry posts this far ahead, so /hold still works for 3 minutes after it was set
// "Posting at 07:07 — send /hold before 07:05 to stop it." (the real cutoff)
export const holdNotice = (day, retryWhen) => { const at = Math.ceil(retryWhen / 1000) * 1000; return `Posting at ${manilaParts(at).hhmm} — send /hold before ${manilaParts(at - holdLeadMs(day)).hhmm} to stop it.`; };
export function retryDay(day, now, cfg, { lead = retryLeadMs(day) } = {}) {
  if (day?.phase === "PUBLISH_UNKNOWN") return { error: "Not retrying: the outcome is unconfirmed and the post may be live. Check the Page, then /confirm-published or /confirm-not-published." };
  if (day?.phase !== "PUBLISH_FAILED") return { error: "No failed publish to retry." };
  if (!day.render?.mp4_sha) return { error: "No rendered video to publish." };
  const until = retryDeadline(day, cfg);
  if (now >= until) return { error: `Retry window (${day.auto_retry ? "6 h" : `${cfg.schedule.publish_grace_min} min`} after the scheduled time) is over: not auto-published. Post manually if you still want it.` };
  if (now + lead > until - 120e3) return { error: "Too close to the end of the retry window: a retry would be scheduled too late. Post manually if you still want it." };
  return { day: transition({ ...day, ...reopen(day), publish: { ...day.publish, retry_when: now + lead, result: null, intent_at: null } }, "RENDERED", now) }; // post_id stays: schedulePublish deletes that post before it creates a replacement
}
// A day that already got its end-of-day summary and is reopened by the founder reports its final outcome as an UPDATE.
export const reopen = (day) => ({ finalized: false, summary_sent: null, reopened: !!day.summary_sent || !!day.reopened });
// The founder answered a failed publish: the automatic retry stops (the day stays PUBLISH_FAILED; /retry still works). The gate finalizes it as NOT POSTED.
const stopped = (day, how, now) => ({ attempts: 0, orig_when: day.publish?.when_ms ?? day.phase_started_at ?? now, ...day.auto_retry, stopped: how });
const stopAuto = (day, how, now) => ({ day: { ...day, auto_retry: stopped(day, `the founder sent ${how}`, now) }, logs: [{ event: how === "/skip" ? "skipped" : "hold", reason: `${how} stopped the automatic retry`, draft_episode_sha: day.draft?.episode_sha, cut_sha: day.cut?.cut_sha }] });
const approvedOf = (day) => day.stories.filter((s) => s.status === "APPROVED");

const storyLog = (day, s, event, extra = {}) => ({ event, story_id: s.id, text_sha256: s.story_sha, archive_sha256: s.archive_sha, draft_episode_sha: day.draft?.episode_sha, ...extra });

function decide1(day, s, to, ctx, evMsg, event, extraLog = {}) {
  const d = setStory(day, s.sid6, to, { nonce: newNonce(), decided_at: ctx.now, red_wait: null });
  return { day: d, answer: to === "APPROVED" ? "Approved" : to === "REJECTED" ? "Rejected" : "Undone", send: [], logs: [storyLog(day, s, event, { message_id: evMsg, ...extraLog })], effects: [{ type: "refresh_card", sid: s.sid6 }] };
}

export function handleCallback(day, ev, ctx) {
  const p = parseCb(ev.data);
  if (!p) return none(day, "Unknown button");
  if (!day) return none(day, "No active day");
  if (p.sid === "cut") return cutAction(day, p, ev, ctx);
  const s = day.stories.find((x) => x.sid6 === p.sid);
  if (!s || ev.messageId !== s.card_msg_ids?.b) return none(day, "Stale card. Send /pending.");
  if (p.vh !== s.story_sha.slice(0, 6)) return none(day, "Stale card (text changed). Send /pending.");
  const target = { a: "APPROVED", r: "REJECTED", u: "PENDING", rq: "RED_CONFIRM_WAIT" }[p.act];
  if (!target) return none(day, "Unknown button");
  if (p.nonce !== s.nonce) return none(day, s.status === target ? `Already ${target.toLowerCase()}` : "Stale button. Send /pending.");
  // Undo stays open until the upload starts (the gate cuts and renders by itself once every story is decided); after that only /hold stops the post.
  const open = p.act === "u" ? ["AWAITING_APPROVAL", "CUT_PROPOSED", "CUT_APPROVED", "RENDERING", "RENDERED"] : ["AWAITING_APPROVAL"];
  if (p.act === "u" && day.phase === "RENDERED" && (day.publish?.upload_file || day.publish?.intent_at)) return none(day, "Already uploading: use /hold to stop the post");
  if (!open.includes(day.phase)) return none(day, "Decisions are closed for today");
  if (ctx.now >= ctx.sched.expiresAt) return none(day, "Approval window closed");

  switch (p.act) {
    case "a":
      if (s.is_private) return none(day, "Private name present: reject only");
      if (s.is_red) return none(day, "Red story: use Approve (type to confirm)");
      if (s.status !== "PENDING") return none(day, `Already ${s.status.toLowerCase()}`);
      return decide1(day, s, "APPROVED", ctx, ev.messageId, "approve");
    case "r":
      if (!["PENDING", "RED_CONFIRM_WAIT"].includes(s.status)) return none(day, `Already ${s.status.toLowerCase()}`);
      return decide1(day, s, "REJECTED", ctx, ev.messageId, "reject");
    case "rq": {
      if (!s.is_red || s.is_private || s.status !== "PENDING") return none(day, "Not available");
      if (day.stories.some((x) => x.status === "RED_CONFIRM_WAIT")) return none(day, "Finish or reject the other red story first");
      const wait = { wait_started_at: ctx.now, wait_until: ctx.now + ctx.cfg.red_wait_min * 60e3 };
      return { day: setStory(day, s.sid6, "RED_CONFIRM_WAIT", { nonce: newNonce(), red_wait: wait }), answer: "Type the confirmation", send: [{ text: redPrompt(s.sid6, ctx.cfg.red_wait_min), redPrompt: true }], logs: [storyLog(day, s, "red_confirm_requested", { message_id: ev.messageId })], effects: [{ type: "refresh_card", sid: s.sid6 }] };
    }
    case "u": {
      if (!["APPROVED", "REJECTED"].includes(s.status)) return none(day, "Nothing to undo");
      const r = decide1(day, s, "PENDING", ctx, ev.messageId, "undo", { reason: `was ${s.status}` });
      if (day.phase !== "AWAITING_APPROVAL") { // the cut is void: its button dies with the old cut id, a render made only for it stops, a scheduled post is not possible yet
        r.day = transition({ ...r.day, cut: { ...day.cut, void: true, nonce: null }, publish: null }, "AWAITING_APPROVAL", ctx.now);
        r.effects.push({ type: "unwind_cut" }, { type: "refresh_cut" });
      }
      return r;
    }
  }
  return none(day, "Unknown button");
}

function cutAction(day, p, ev, ctx) {
  const c = day.cut;
  if (day.phase !== "CUT_PROPOSED" || !c || c.void || !c.nonce) return none(day, "That cut is no longer open");
  if (ev.messageId !== c.msg_id) return none(day, "Stale cut message");
  if (p.vh !== c.cut_sha?.slice(0, 6) && !c.skip) return none(day, "Stale cut");
  if (p.nonce !== c.nonce) return none(day, "Stale button");
  if (ctx.now >= ctx.sched.expiresAt) return none(day, "Approval window closed");
  if (p.act === "cx") return { day: transition({ ...day, cut: { ...c, nonce: null } }, "SKIPPED_BY_FOUNDER", ctx.now), answer: "Day skipped", send: [], logs: [{ event: "skipped", cut_sha: c.cut_sha, draft_episode_sha: day.draft?.episode_sha, reason: "founder skipped at the cut" }], effects: [{ type: "refresh_cut" }] };
  if (p.act === "ca") {
    if (c.skip || approvedOf(day).length < ctx.cfg.min_approved) return none(day, "Not enough approved stories");
    return { day: transition({ ...day, cut: { ...c, nonce: null, approved_at: ctx.now } }, "CUT_APPROVED", ctx.now), answer: "Cut approved. Rendering.", send: [], logs: [{ event: "cut_approved", cut_sha: c.cut_sha, draft_episode_sha: day.draft?.episode_sha, message_id: ev.messageId }], effects: [{ type: "refresh_cut" }] };
  }
  return none(day, "Unknown button");
}

const RED_RE = /^APPROVE RED ([0-9a-f]{6})$/;
export function handleText(day, ev, ctx) {
  const text = ev.text.trim();
  if (text.startsWith("/")) return command(day, text, ctx);
  const waiting = day?.stories.find((s) => s.status === "RED_CONFIRM_WAIT");
  if (!waiting) return { ...none(day), send: [{ text: RED_RE.test(text) ? "No red approval is waiting for confirmation." : "Unknown input. /help" }] };
  const base = { event: "red_confirm_typed", story_id: waiting.id, typed_text: ev.text, message_id: ev.messageId, text_sha256: waiting.story_sha, archive_sha256: waiting.archive_sha, draft_episode_sha: day.draft?.episode_sha };
  const reject = (why, say) => ({ day, answer: "", send: [{ text: say }], logs: [{ ...base, result: why }], effects: [] });
  const m = RED_RE.exec(ev.text); // exact: no trim, no case folding
  if (!m || m[1] !== waiting.sid6) return reject(m ? "wrong_story" : "mismatch", `Not matched. Type exactly: APPROVE RED ${waiting.sid6}`);
  const gateReply = redVideoGate(day, ctx.now);
  if (gateReply) return reject("video_first", gateReply);
  const r = waiting.red_wait;
  // Both timestamps must come from Telegram's clock: the typed message's date against the date of our request message.
  // (Fallback to the local clock only when the request's Telegram date was not recorded.)
  const ref = r.tg_request_ms ?? Math.floor(r.wait_started_at / 1000) * 1000;
  const until = r.tg_request_ms != null ? r.tg_request_ms + ctx.cfg.red_wait_min * 60e3 : r.wait_until;
  if (ev.date < ref) return reject("sent_before_wait", "That message was sent before the request. Tap Approve (type to confirm) again.");
  if (ctx.now > r.wait_until || ev.date > until) return reject("expired", "Too late: the 10 minute window passed. Tap Approve (type to confirm) again.");
  if (day.phase !== "AWAITING_APPROVAL" || ctx.now >= ctx.sched.expiresAt) return reject("closed", "Decisions are closed for today.");
  const d = setStory(day, waiting.sid6, "APPROVED", { nonce: newNonce(), decided_at: ctx.now, red_wait: null });
  return { day: d, answer: "", send: [{ text: `Approved red story ${waiting.sid6}.` }], logs: [{ ...base, result: "accepted" }, storyLog(day, waiting, "approve", { message_id: ev.messageId, typed_text: ev.text })], effects: [{ type: "refresh_card", sid: waiting.sid6 }] };
}

function command(day, text, ctx) {
  const [raw, ...args] = text.split(/\s+/);
  const cmd = raw.split("@")[0].toLowerCase();
  const say = (t, extra = {}) => ({ day, answer: "", send: [{ text: t }], logs: [], effects: [], ...extra });
  switch (cmd) {
    case "/start": case "/help": return say(HELP);
    case "/status": return say(day ? statusText(day, ctx.sched) : "No day started yet.");
    case "/pending":
      if (!day || !["AWAITING_APPROVAL", "CUT_PROPOSED"].includes(day.phase)) return say("Nothing is waiting for a decision.");
      return say("Resending. Old buttons no longer work.", { effects: [{ type: "resend_pending" }] });
    case "/hold":
      if (day?.phase === "PUBLISH_FAILED" && !day.auto_retry?.stopped) return say("Automatic retry stopped. Nothing more will be posted unless you send /retry.", stopAuto(day, "/hold", ctx.now));
      if (day?.phase === "RENDERED" && !day.publish?.intent_at) return say("Held before anything was posted. Day skipped.", { day: transition(day, "SKIPPED_BY_FOUNDER", ctx.now), logs: [{ event: "hold", reason: "/hold before the post was created", draft_episode_sha: day.draft?.episode_sha, cut_sha: day.cut?.cut_sha }] });
      if (day?.phase === "RENDERED") return say("A post may already exist (it is being created). Check the Facebook Page and the poster; /takedown if it is live.");
      if (day?.phase !== "SCHEDULED") return say("Nothing is scheduled.");
      if (ctx.now >= day.publish.when_ms - holdLeadMs(day)) return say(`Too late to cancel safely: the post goes live within ${holdLeadMs(day) / 60e3} minute${holdLeadMs(day) > 60e3 ? "s" : ""} (or already has). Delete it on the Facebook Page yourself and check it.`);
      return say("Cancelling the scheduled post...", { effects: [{ type: "hold" }] });
    case "/skip": {
      if (day?.phase === "PUBLISH_FAILED" && !day.auto_retry?.stopped) return say("Automatic retry stopped. Nothing more will be posted today.", stopAuto(day, "/skip", ctx.now));
      if (!day || day.phase === "SCHEDULED") return say(day ? "Use /hold to cancel a scheduled post." : "No day started yet.");
      if (day.phase === "RENDERED" && day.publish?.intent_at) return say("A post may already exist (it was being created). Do not /skip: check the Facebook Page and the poster, use /hold if it is still scheduled, /takedown if it is live.");
      try { return say("Today is skipped. No post.", { day: transition(day, "SKIPPED_BY_FOUNDER", ctx.now), logs: [{ event: "skipped", reason: "/skip", draft_episode_sha: day.draft?.episode_sha }], effects: day.render?.pid != null ? [{ type: "kill_render" }] : [] }); } catch { return say(`Cannot skip from ${day.phase}.`); }
    }
    case "/rerender": {
      const reviewing = day?.phase === "AWAITING_APPROVAL" && day.render?.failed; // the preview render failed while the founder is still reviewing
      if (day?.phase !== "RENDER_FAILED" && !reviewing) return say("No failed render to retry.");
      if (ctx.now >= ctx.sched.expiresAt) return say("Too late: the gate day is over (23:59:59 PHT). Nothing more is rendered for it.");
      if ((day.rerenders ?? 0) >= MAX_RERENDERS) return say(`Already re-rendered ${MAX_RERENDERS} times today. Not trying again.`);
      return { day, answer: "", send: [], logs: [], effects: [{ type: "rerender" }] }; // the gate checks the cut on disk and answers
    }
    case "/retry": {
      const r = retryDay(day, ctx.now, ctx.cfg);
      if (r.error) return say(r.error);
      // the founder's retry gives the automation a fresh start (3 attempts), inside the same window
      const ar = day.auto_retry ? { ...day.auto_retry, stopped: null, attempts: 0, next_at: null, handled_for: null, alert_at: null } : undefined;
      return say(`Retrying. ${holdNotice(day, r.day.publish.retry_when)}`, { day: ar ? { ...r.day, auto_retry: ar } : r.day, logs: [{ event: "retry", reason: "/retry" }] });
    }
    case "/confirm-published": case "/confirm-not-published": {
      if (day?.phase !== "PUBLISH_UNKNOWN") return say("Nothing is waiting for that confirmation.");
      const live = cmd === "/confirm-published";
      if (!live) return say("Checking the poster's list first...", { effects: [{ type: "confirm_not_published" }] }); // only a readable list without a post of this day makes "not live" believable
      return say(live ? "Recorded: the post is live." : "Recorded: the post is NOT live.", { day: transition({ ...day, ...reopen(day) }, live ? "PUBLISHED" : "PUBLISH_FAILED", ctx.now, { reason: "confirmed by the founder", ...(live ? {} : { auto_retry: stopped(day, "founder confirmed the post is not live", ctx.now) }) }), logs: [{ event: live ? "confirm_published" : "confirm_not_published", cut_sha: day.cut?.cut_sha, draft_episode_sha: day.draft?.episode_sha, reason: "founder confirmed after checking the Page" }] });
    }
    case "/takedown": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args[0] ?? "")) return say("Usage: /takedown YYYY-MM-DD reason");
      return say("Recording the takedown...", { effects: [{ type: "takedown", date: args[0], reason: args.slice(1).join(" ").slice(0, 500) }] });
    }
    default: return say("Unknown command. /help");
  }
}
