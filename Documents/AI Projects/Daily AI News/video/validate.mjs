// Episode schema check shared by build.mjs (renderer) and news/src/assemble.mjs (writer).
export function validateEpisode(e) {
  const need = (cond, msg) => { if (!cond) throw new Error(`episode.json: ${msg}`); };
  need(/^\d{4}-\d{2}-\d{2}$/.test(e.date), "date must be YYYY-MM-DD");
  need(e.intro && e.outro, "intro and outro are required");
  need(Array.isArray(e.stories) && e.stories.length >= 1, "at least one story");
  for (const [i, s] of e.stories.entries()) {
    need(["global", "ph"].includes(s.region), `story ${i + 1}: region must be global or ph`);
    for (const k of ["tag", "headline", "script", "why"]) need(s[k], `story ${i + 1}: missing ${k}`);
    need(s.headline.length <= 110, `story ${i + 1}: headline over 110 chars`);
    need(s.why.length <= 120, `story ${i + 1}: why over 120 chars`);
    need(s.tag.length <= 34, `story ${i + 1}: tag over 34 chars`);
  }
}
