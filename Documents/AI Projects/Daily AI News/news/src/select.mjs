// Episode selection: pure and deterministic. No LLM tie-break; ties go to tier, then recency, then id.
export const rankCmp = (a, b) => b.score - a.score || a.tier - b.tier || b.newest - a.newest || (a.id < b.id ? -1 : 1);

export function quota(n) {
  const ph = Math.floor(n / 2);
  return { ph, global: n - ph };
}

// pool: [{id, region, score, tier, newest, topic, actionable}]. Returns {picks, ph_gap, no_actionable}.
// Constraints: region quota with spill-over, max one story per topic (company), at least one actionable.
export function pickEpisode(pool, n) {
  const sorted = [...pool].sort(rankCmp);
  const picks = [];
  const topics = new Set();
  const free = (c) => !picks.includes(c) && !(c.topic && topics.has(c.topic));
  const take = (c) => { picks.push(c); if (c.topic) topics.add(c.topic); };
  const fill = (region, k) => { for (const c of sorted) { if (k <= 0) break; if (c.region === region && free(c)) { take(c); k--; } } };
  const q = quota(n);
  fill("ph", q.ph);
  fill("global", q.global);
  // a short region spills into the other: best remaining candidates fill up to n
  for (const c of sorted) { if (picks.length >= n) break; if (free(c)) take(c); }

  let no_actionable = false;
  if (picks.length && !picks.some((c) => c.actionable)) {
    const alt = sorted.find((c) => c.actionable && free(c));
    if (alt) {
      const victims = picks.filter((c) => c.region === alt.region);
      const out = (victims.length ? victims : picks).reduce((lo, c) => (rankCmp(c, lo) > 0 ? c : lo));
      picks.splice(picks.indexOf(out), 1, alt);
    } else no_actionable = true;
  }
  return { picks, ph_gap: !picks.some((c) => c.region === "ph"), no_actionable };
}
