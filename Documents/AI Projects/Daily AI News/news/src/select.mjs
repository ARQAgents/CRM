// Episode selection: pure and deterministic. No LLM tie-break; ties go to tier, then recency, then id.
export const rankCmp = (a, b) => b.score - a.score || a.tier - b.tier || b.newest - a.newest || (a.id < b.id ? -1 : 1);

export function quota(n) {
  const ph = Math.floor(n / 2);
  return { ph, global: n - ph };
}

// pool: [{id, region, score, tier, newest, topic, theme, actionable}]. Returns {picks, ph_gap, no_actionable, theme_relaxed}.
// Constraints: region quota with spill-over, max one story per topic (company), at most opts.maxPerTheme per theme (opts.themes = themes
// already taken, e.g. by the release slot), at least one actionable. A short pool relaxes the theme cap last rather than ship fewer stories.
export function pickEpisode(pool, n, { maxPerTheme = 0, themes: taken = [], lead = null } = {}) {
  const sorted = [...pool].sort(rankCmp);
  const picks = [];
  const topics = new Set();
  const themeN = new Map();
  for (const t of taken) if (t) themeN.set(t, (themeN.get(t) ?? 0) + 1);
  const capped = (c) => maxPerTheme > 0 && c.theme && (themeN.get(c.theme) ?? 0) >= maxPerTheme;
  let relax = false;
  const free = (c) => !picks.includes(c) && !(c.topic && topics.has(c.topic)) && (relax || !capped(c));
  const take = (c) => { picks.push(c); if (c.topic) topics.add(c.topic); if (c.theme) themeN.set(c.theme, (themeN.get(c.theme) ?? 0) + 1); };
  const fill = (region, k) => { for (const c of sorted) { if (k <= 0) break; if (c.region === region && free(c)) { take(c); k--; } } return k; };
  const q = quota(n);
  const forced = lead ? sorted.find((c) => c.id === lead) : null;
  if (forced) take(forced); // the lead story is in whatever else the caps do
  // the PH half is kept before anything else: if the theme cap (the lead counts toward it) would cost a PH slot, the cap yields for PH
  let phRelaxed = false;
  const phLeft = fill("ph", q.ph - (forced?.region === "ph" ? 1 : 0));
  if (phLeft > 0 && maxPerTheme > 0) { relax = true; phRelaxed = fill("ph", phLeft) < phLeft; relax = false; }
  fill("global", q.global - (forced?.region === "global" ? 1 : 0));
  // a short region spills into the other: best remaining candidates fill up to n
  for (const c of sorted) { if (picks.length >= n) break; if (free(c)) take(c); }
  let theme_relaxed = false;
  if (picks.length < n) { const had = picks.length; relax = true; for (const c of sorted) { if (picks.length >= n) break; if (free(c)) take(c); } theme_relaxed = picks.length > had; }
  if (phRelaxed) theme_relaxed = true;

  let no_actionable = false;
  if (picks.length && !picks.some((c) => c.actionable)) {
    const alt = sorted.find((c) => c.actionable && free(c));
    if (alt) {
      const swappable = picks.filter((c) => c !== forced);
      const victims = swappable.filter((c) => c.region === alt.region);
      const out = (victims.length ? victims : swappable).reduce((lo, c) => (rankCmp(c, lo) > 0 ? c : lo));
      picks.splice(picks.indexOf(out), 1, alt);
    } else no_actionable = true;
  }
  return { picks, ph_gap: !picks.some((c) => c.region === "ph"), no_actionable, theme_relaxed };
}
