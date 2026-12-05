import { validateEpisode } from "../../video/validate.mjs";
import { countWords } from "./verify.mjs";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const WORDS = { hardMin: 300, hardMax: 560, min: 400, max: 500 };
export const CAPTION_MAX = 600;

const fill = (tpl, d) => tpl.replace("{weekday}", d.weekday).replace("{month}", d.month).replace("{day}", d.day);

function dateParts(date, tpl) {
  const dt = new Date(`${date}T00:00:00Z`); // a calendar date: UTC day-of-week is the right one
  return { weekday: tpl.weekdays[dt.getUTCDay()], month: MONTHS[dt.getUTCMonth()], day: String(dt.getUTCDate()) };
}

// stories: verified story objects {region, tag, headline, script, why, figure?, sources}. Returns {episode, caption, words, warnings}.
export function assemble({ date, lang, stories, templates }) {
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

  const warnings = [];
  const wc = { intro: countWords(episode.intro), bridge: episode.bridge ? countWords(episode.bridge) : 0, outro: countWords(episode.outro), stories: ordered.map((s) => countWords(s.script)) };
  wc.total = wc.intro + wc.bridge + wc.outro + wc.stories.reduce((a, b) => a + b, 0);
  if (wc.total < WORDS.hardMin || wc.total > WORDS.hardMax) throw new Error(`episode has ${wc.total} spoken words, hard limits ${WORDS.hardMin}-${WORDS.hardMax}`);
  if (wc.total < WORDS.min || wc.total > WORDS.max) warnings.push(`episode words ${wc.total} outside target ${WORDS.min}-${WORDS.max}`);

  // 3-4 headline bullets; 4 x 110 chars plus hook and hashtags always fits, the check guards template edits
  const bullets = ordered.slice(0, 4).map((s) => `• ${s.headline}`).join("\n");
  const caption = `${fill(tpl.caption_hook, d)}\n\n${bullets}\n\n${tpl.caption_hashtags}\n`;
  if (caption.length > CAPTION_MAX) throw new Error(`caption is ${caption.length} chars, max ${CAPTION_MAX}`);
  return { episode, caption, words: wc, warnings };
}
