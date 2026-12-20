import { readSpend, totalUsd, periodEntries } from "../spend.mjs";
import { oneLine } from "./text.mjs";

// The end-of-day line: what the day ended as, how many stories, what the API cost. Spend is read from the ledger the pipeline writes.
export function buildSummary(day, { spendPath, llm, dryRun = false }, { update = false } = {}) {
  let spend;
  try {
    const { entries } = readSpend(spendPath);
    const a = llm.anthropic;
    const today = totalUsd(entries.filter((e) => e.date === day.date)), total = totalUsd(periodEntries(entries, day.date, a.cap_period)), cap = a.cap_php / a.php_per_usd;
    spend = `API spend today $${today.toFixed(4)} (PHP ${(today * a.php_per_usd).toFixed(2)}), ${a.cap_period === "month" ? "this month" : "total"} $${total.toFixed(4)} of cap $${cap.toFixed(2)}`;
  } catch (e) { spend = `API spend unreadable (${oneLine(e.message, 80)})`; }
  const st = day.stories ?? [];
  const n = (s) => st.filter((x) => x.status === s).length;
  const stories = st.length ? `stories ${st.length}: ${n("APPROVED")} approved, ${n("REJECTED")} rejected, ${n("REJECTED_TIMEOUT")} timed out` : "no stories";
  // a day whose cut was approved says plainly whether it went out: the first word(s) are POSTED or NOT POSTED (UNCONFIRMED when a post may exist and nobody has confirmed it)
  const word = day.phase === "PUBLISHED" ? "POSTED" : day.phase === "TAKEN_DOWN" && day.was_published ? "POSTED, then TAKEN DOWN" : day.phase === "PUBLISH_UNKNOWN" ? "UNCONFIRMED" : "NOT POSTED";
  const verdict = day.cut?.approved_at != null && !day.cut.void ? `${word} ` : "";
  // a day that waits for the founder says so
  const needs = day.phase === "PUBLISH_UNKNOWN" ? " NEEDS YOU: check the Facebook Page, then /confirm-published or /confirm-not-published."
    : day.phase === "PUBLISH_FAILED" && day.publish?.undeleted_post_id ? ` NEEDS YOU: post ${day.publish.undeleted_post_id} could not be removed from the poster; remove it, then /retry.`
    : day.phase === "PUBLISH_FAILED" && day.auto_retry?.stopped ? " NEEDS YOU: the automatic retry is stopped; /retry posts it." : "";
  return `${verdict}${update ? "UPDATE" : "SUMMARY"} ${day.date}${dryRun ? " (dry-run-day)" : ""}: ${day.phase}${day.reason ? ` (${oneLine(day.reason, 100)})` : ""}.${needs} ${stories}. ${spend}.`;
}
