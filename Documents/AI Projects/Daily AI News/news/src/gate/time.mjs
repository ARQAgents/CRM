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

// The deadlines of one gate day, in epoch ms. There is NO approval cutoff and NO fixed publish slot: approval stays open until
// expiresAt (23:59:59 PHT of the gate day); a render starts the moment the cut is approved and the post goes out upload_min
// after the render is done (see schedulePublish). Everything after approval is relative to the approval, never to a clock time.
export function buildSchedule(date, cfg) {
  const t = (k) => manilaTime(date, cfg.schedule[k]);
  return {
    preflight: t("preflight"), run: t("run"), startNotAfter: t("start_not_after"), editorDeadline: t("editor_deadline"),
    expiresAt: Date.parse(`${date}T23:59:59+08:00`),
    reminders: cfg.schedule.reminders.map((hhmm) => ({ key: `R-${hhmm}`, at: manilaTime(date, hhmm) })),
  };
}

// Startup check of the timeline in config/gate.json. Throws one readable Error.
export function assertSchedule(cfg) {
  const hhmm = (v, k) => { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v))) throw new Error(`config schedule.${k} must be HH:MM, got ${JSON.stringify(v)}`); return v; };
  const s = cfg.schedule ?? {};
  const order = ["preflight", "run", "start_not_after", "editor_deadline"].map((k) => hhmm(s[k], k));
  if (order.some((v, i) => i && v <= order[i - 1])) throw new Error("config schedule must satisfy preflight < run < start_not_after < editor_deadline");
  if (!Array.isArray(s.reminders)) throw new Error("config schedule.reminders must be a list of HH:MM times");
  s.reminders.forEach((v, i) => { hhmm(v, `reminders[${i}]`); if (i && v <= s.reminders[i - 1]) throw new Error("config schedule.reminders must be ascending"); });
  for (const k of ["recheck_lead_min", "publish_grace_min"]) if (!(s[k] > 0)) throw new Error(`config schedule.${k} must be a positive number`);
  if (!(cfg.publish?.lead_min >= 10)) throw new Error("config publish.lead_min must be at least 10 (minutes between the finished upload and the post: time for /hold)");
  if (cfg.publish.lead_after_preview_min != null && !(cfg.publish.lead_after_preview_min >= 2)) throw new Error("config publish.lead_after_preview_min must be at least 2 (minutes between the upload and the post when the video was delivered long enough before the last decision; /hold stops at 1 minute before)");
  if (!(cfg.render?.max_age_h > 0)) throw new Error("config render.max_age_h must be a positive number of hours");
  for (const k of ["p95_min", "upload_min", "safety_min"]) if (!(cfg.render?.[k] > 0)) throw new Error(`config render.${k} must be a positive number`);
}
