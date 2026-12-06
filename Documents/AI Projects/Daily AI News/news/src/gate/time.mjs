// All gate clock math lives here. Manila is a fixed +08:00 zone (no DST); the machine zone is never consulted.
const MIN = 60e3;
const FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function manilaParts(ms) {
  const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, hhmmss: `${p.hour}:${p.minute}:${p.second}` };
}
export const manilaDate = (ms) => manilaParts(ms).date;
export const manilaTime = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+08:00`);
export const pht = (ms) => `${manilaParts(ms).date} ${manilaParts(ms).hhmmss} PHT`;
export const isoManila = (ms) => { const p = manilaParts(ms); return `${p.date}T${p.hhmmss}+08:00`; };
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Every deadline of one gate day, in epoch ms. cutoff is derived: publishAt - render p95 - upload - safety.
export function buildSchedule(date, cfg) {
  const t = (k) => manilaTime(date, cfg.schedule[k]);
  const r = cfg.render;
  const publishAt = t("publish_at");
  const cutoff = publishAt - (r.p95_min + r.upload_min + r.safety_min) * MIN;
  return {
    preflight: t("preflight"), run: t("run"), startNotAfter: t("start_not_after"), editorDeadline: t("editor_deadline"),
    publishAt, hardStop: t("hard_stop"), cutoff,
    recheckAt: publishAt - cfg.schedule.recheck_lead_min * MIN,
    renderStartNotAfter: publishAt - (r.p95_min + r.upload_min) * MIN, // a render started later cannot finish and upload in time
    renderDoneBy: publishAt - r.upload_min * MIN,
    reminders: cfg.schedule.reminders_before_cutoff_min.map((m) => ({ key: `T-${m}`, at: cutoff - m * MIN })),
  };
}

// Refuse to run when the human review window is too short. If it is, move publish_at later; never shorten the review.
export function assertReviewWindow(cfg, date = "2026-01-01") {
  const s = buildSchedule(date, cfg);
  const requestBy = cfg.editor.enabled ? s.editorDeadline : s.run + cfg.pipeline.timeout_min * MIN;
  const window = (s.cutoff - requestBy) / MIN;
  if (window < cfg.min_review_window_min) throw new Error(`review window is ${window} min (cutoff ${pht(s.cutoff)}), need ${cfg.min_review_window_min}: move schedule.publish_at later`);
  return window;
}
