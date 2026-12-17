import { validateEpisode } from "../../video/validate.mjs";
import { countWords } from "./verify.mjs";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const WORDS = { hardMin: 300, hardMax: 560, min: 400, max: 500 };
// 6 stories (v6: one ~200-word lead + five 55-70 word briefs, one of the six may be the model release) need a longer episode; n<=5 is unchanged
export const WORDS6 = { hardMin: 300, hardMax: 700, min: 500, max: 640 };
export const wordsFor = (n) => (n >= 6 ? WORDS6 : WORDS);
export const CAPTION_MAX = 600;

const fill = (tpl, d) => tpl.replace("{weekday}", d.weekday).replace("{month}", d.month).replace("{day}", d.day);

function dateParts(date, tpl) {
  const dt = new Date(`${date}T00:00:00Z`); // a calendar date: UTC day-of-week is the right one
  return { weekday: tpl.weekdays[dt.getUTCDay()], month: MONTHS[dt.getUTCMonth()], day: String(dt.getUTCDate()) };
}

// stories: verified story objects {region, tag, headline, script, why, figure?, sources}. Returns {episode, caption, words, warnings}.
// band: optional word limits (a cut of a 6-story draft keeps the 6-story band). enforceMin: an episode under the 400-word target is an error (err.tooShort) instead of a warning.
export function assemble({ date, lang, stories, templates, enforceMin = false, band = null }) {
  const tpl = templates[lang];
  if (!tpl) throw new Error(`no templates for lang "${lang}"`);
  const global = stories.filter((s) => s.region === "global"), ph = stories.filter((s) => s.region === "ph");
  const ordered = [...global, ...ph];
  const d = dateParts(date, tpl);
  const episode = {
    date, lang,
    intro: fill(global.length ? tpl.intro : tpl.intro_ph_only, d),
    ...(global.length && ph.length ? { bridge: tpl.bridge } : {}),
    outro: tpl.outro,
    stories: ordered.map(({ region, tag, headline, script, why, figure, sources }) => ({ region, tag, headline, script, why, ...(figure ? { figure } : {}), sources })),
  };
  validateEpisode(episode);

  const W = band ?? wordsFor(stories.length);
  const warnings = [];
  const wc = { intro: countWords(episode.intro), bridge: episode.bridge ? countWords(episode.bridge) : 0, outro: countWords(episode.outro), stories: ordered.map((s) => countWords(s.script)) };
  wc.total = wc.intro + wc.bridge + wc.outro + wc.stories.reduce((a, b) => a + b, 0);
  if (enforceMin && wc.total < W.min) throw Object.assign(new Error(`episode has ${wc.total} spoken words, below the ${W.min} minimum`), { tooShort: true, total: wc.total });
  if (wc.total < W.hardMin || wc.total > W.hardMax) throw new Error(`episode has ${wc.total} spoken words, hard limits ${W.hardMin}-${W.hardMax}`);
  if (wc.total < W.min || wc.total > W.max) warnings.push(`episode words ${wc.total} outside target ${W.min}-${W.max}`);

  // every story gets a bullet. Too long for 600 chars: shorter hook first, then the longest headlines fall back to their tags.
  // legal footer: source outlets + the AI-assisted disclaimer (links go in sources.txt)
  // every outlet a story used is credited; the first story's (the lead's) outlets are never trimmed, whatever the caption length
  const outlets = [...new Set(ordered.flatMap((s) => s.sources))];
  const protectedOutlets = new Set(ordered[0].sources);
  const build = (hook, lines) => {
    const credit = tpl.caption_sources && outlets.length ? `${tpl.caption_sources.replace("{sources}", outlets.join(", "))}\n` : "";
    return `${hook}\n\n${lines.map((l) => `• ${l}`).join("\n")}\n\n${credit}${tpl.caption_disclaimer ? `${tpl.caption_disclaimer}\n` : ""}${tpl.caption_corrections ? `${tpl.caption_corrections}\n` : ""}${tpl.caption_disclaimer || tpl.caption_corrections ? "\n" : ""}${tpl.caption_hashtags}\n`;
  };
  const lines = ordered.map((s) => s.headline);
  let hook = fill(tpl.caption_hook, d);
  let caption = build(hook, lines);
  if (caption.length > CAPTION_MAX) { hook = fill(tpl.caption_hook_short ?? tpl.caption_hook, d); caption = build(hook, lines); }
  while (caption.length > CAPTION_MAX) {
    let k = -1;
    lines.forEach((l, i) => { if (l !== ordered[i].tag && (k < 0 || l.length > lines[k].length)) k = i; });
    if (k < 0) break;
    lines[k] = ordered[k].tag;
    caption = build(hook, lines);
  }
  while (caption.length > CAPTION_MAX) { // extra credits stay in sources.txt
    const k = outlets.findLastIndex((o) => !protectedOutlets.has(o));
    if (k < 0) break;
    outlets.splice(k, 1);
    caption = build(hook, lines);
  }
  if (caption.length > CAPTION_MAX) throw new Error(`caption is ${caption.length} chars, max ${CAPTION_MAX}`);
  return { episode, caption, words: wc, warnings };
}
