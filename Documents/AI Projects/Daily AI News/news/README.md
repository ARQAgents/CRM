# Daily AI News: gatherer + writer

Picks the day's AI stories (global + Philippines) from RSS, verifies every claim against the article text, and writes
`episode.json` for the renderer in `../video`, plus a Facebook caption. Local LLM only (Ollama). See `SPEC.md` (product)
and `ARCHITECTURE.md` (design, overrides the spec).

## Setup

```
npm install                       # only dependency: fast-xml-parser
ollama pull qwen2.5:7b            # profile acer (default); qwen2.5:3b for profile g7
```

## Usage

```
node bin/news.mjs gather [flags]  # feeds -> candidates -> shortlist with article text   (no LLM needed)
node bin/news.mjs write  [flags]  # gather.json -> verified episode.json + caption.txt
node bin/news.mjs run    [flags]  # both
node bin/news.mjs ledger mark 2026-12-06 published|rejected
```

| Flag | Meaning |
|---|---|
| `--date YYYY-MM-DD` | Episode date (default: today in Manila) |
| `--lang taglish\|en` | Default `taglish` |
| `--n 3\|4\|5` | Stories per episode (default 4 = 2 global + 2 PH) |
| `--dry-run` | Never writes the ledger; output goes to `out/DATE-dry/` |
| `--force` | Re-run a date that already has an episode (replaces its drafted ledger rows) |
| `--force-published` | Also allow `--force` over a date whose rows are `published` (otherwise refused) |
| `--now <iso>` | Pretend it is this time (testing) |
| `--from-fixtures` | Offline: `test/fixtures` feeds and articles |
| `--profile acer\|g7` | Model profile (`NEWS_MODEL` / `OLLAMA_HOST` env override) |
| `--factcheck` | P2 stub, ignored with a warning |

Output in `out/YYYY-MM-DD/`: `gather.json`, `candidates.json`, `run.log.json`, `episode.json`, `caption.txt`,
`episode.meta.json` (source URLs, verified claims, model, run id). Render with `node ../video/build.mjs out/DATE/episode.json`.

Daily routine: `run` at ~05:00 PHT, review `episode.json` + `episode.meta.json`, render, post, then
`ledger mark DATE published` (or `rejected` to free the stories again).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Bug, bad arguments, or refused re-run without `--force` |
| 2 | Fewer than 3 verified stories: no `episode.json`, no ledger rows |
| 3 | Fewer than 3 working feeds in a region |
| 4 | Ollama unreachable or model not installed (checked before any work) |

## Known gap: what verification cannot catch

Verification is code, not an LLM. It proves that every number (with currency and percent), date and name in the script
exists in the source text and that every claim is a verbatim quote. It cannot catch swapped relations ("A acquires B"
vs "B acquires A"), negations, wrong attribution between two real names, spelled-out numbers up to ten, or
lowercase brand names. A human reads every episode before it is posted; the optional Haiku
`--factcheck` (P2, not built) is the second line.

## Tests

`npm test` runs 95 offline tests: unit tests, security regressions (`test/security.test.mjs`), tuning regressions from real-model output (`test/tuning.test.mjs`), and end-to-end runs
through the real CLI against fixture feeds and a fake Ollama server (no network, no GPU).

## Security model

- `src/net.mjs`: every fetch is http/https on ports 80/443, DNS-resolved and rejected if loopback/private/link-local/CGNAT/ULA,
  connected to the pinned IP, redirects handled manually (max 3, revalidated), final host must match the source's
  `domains` in `sources.json`, and only HTML/XML content types are accepted.
- `src/html.mjs`: only visible text is used (hidden, aria-hidden, template, comments dropped); JSON-LD is never used as text.
- `src/text.mjs`, `src/verify.mjs`, `src/bans.mjs`: linear-time parsing with input caps, NFKC and invisible/bidi stripping,
  mixed-script rejection, output bans (links, handles, emails, hashtags, emoji, scam vocabulary), strict number/date/name/
  claim-verb checks. Source `tz` in `sources.json` is used for feed dates without a timezone.
- Stories from a single tier 1/2 outlet are flagged `single_source: true` in `episode.meta.json`.

## Feeds

`config/sources.json`. Dead feeds are kept with `enabled:false` and a reason. A dead feed never fails a run; fewer than 3
working per region does. Some outlets (for example business.inquirer.net) answer 403 to our honest user agent; those
stories are dropped as `no_source_text`, never fetched around.

## Verifier tuning notes

- The tag is a code-owned enum (`tags` in `config/templates.json`); the model picks one, free text is rejected.
- Capitalized words that are ordinary English (an-array-of-english-words) or Tagalog (`src/lexicon.mjs`) are not names, except `brand_words` in `config/stoplist.json` (brands, people, places), which must still appear in the source. Trade-off: an invented person whose surname is a plain word (e.g. "Cook") passes unless it is listed in `brand_words`.
- The script comes back as `sentences[]`; code joins and counts. Word-count-only misses get 2 regenerates, verification failures 1; a too-long `why` is fixed by one repair call.
- Quotes match ignoring quote marks/apostrophes; `...` splits a quote into verbatim pieces.
- Ollama timeouts/5xx are retried once; drops record the HTTP status and message.

## v6: lead story + briefs (Haiku, `--n 6`)

- Story #1 is the lead (~200 words: what happened, background, what it means, what to watch); the other five are briefs (55-70 words) ending in a plain why-it-matters sentence. Episode band for 6 stories: 500-640 spoken words (hard 300-700). Below 6 stories, or on the Ollama path, the old uniform split applies.
- The lead is the highest-ranked viable global story (score, tier, recency, id), the model release included (it normally wins on its +25 bonus). It needs >= 1500 chars of source text; if none has, no lead and everything is written uniform. If the lead fails verification, the next story is promoted and re-written as the lead (one extra Haiku call).
- Gather fetches a second outlet's excerpt (1800 chars, same fetch rules) for the top `lead_second_max` candidates. Only the lead sees it. Sentences from it are numbered after the primary's; any line that cites one must name that outlet (code check `second_attribution`), and line 1's attribution never covers it.
- Openers: one of "According to X" / "X reports that" / "Per X," / "In a report from X," (Taglish equivalents), chosen from the story id. `attribution_openers` in `config/legal.json` lists the accepted shapes; the outlet name must be in them.
- PH gate: a Philippine anchor AND real AI vocabulary (`ph_topics.json`; `weak_ai_terms` such as "automation" do not count alone). Roundup/newsletter/digest titles (`roundup_patterns`) are skipped before scoring.
- Themes (`scoring.themes`, `max_per_theme`: 2): the picker pulls the next reserve when a theme is full; the cap relaxes only if the pool cannot fill the episode.
- A cut (gate "approve subset") that drops the lead keeps the remaining stories exactly as written; the next story simply opens the video.
- Review fixes: the lead is forced into the picks (theme cap/topic rule cannot drop it); a lead that fails verification is retried once as a brief while the next story is promoted; line 1 must open (anchored at the start of the line) with a recognised opener naming the primary outlet; second-outlet use is detected from the writer's cites, the checker's support ids and second-only names/numbers, and such lines must attribute it (whole-word, opener or marker + name) and name both outlets if they mix; outlet names are masked only inside attribution phrases (a company that is its own outlet stays an entity); a wire-copy or one-sentence second excerpt is ignored; theme cap and the second fetch apply only at n >= 6.
- Leads are global stories only (intended for now): a PH story never leads, even if it outranks every global one. Roundup patterns are explicit bundle signals only (roundup, this week in, the download, daily/weekly digest, news in brief...).
- Round 2 (legal wins over "n<=5 unchanged"): the strict rules below apply at EVERY n, not only 6 (only the lead/brief format, the theme cap and the second-outlet fetch are n >= 6). Line 1 must open with a recognised opener naming the outlet. A strong allegation word about a named or referred-to party ("the company", "it") needs its own hedge (alleged, reportedly, accused of, umano...) or an opener naming the story's outlet/wire/second outlet or the checker's quoted party inside that very sentence; line 1 no longer covers later lines, bare said/says/told does not count, and a third outlet ("according to Bloomberg") does not count. Weak words need attribution or a hedge in the line (the line fails, not the story). A named person in a line with any allegation word fails unless the source gives a title right next to the name AND the sentence attributes it. Person detection no longer needs the first-name list (non-ordinary capitalized runs) and is unioned with the checker's `persons`. Generic job words (head, director, analyst...) count as a role only with "of/at/for <Org>". What-it-means / what-to-watch / why-it-matters sentences fail when the checker calls them unattributed and are listed on the Telegram card (MEANS/WATCH). Attributed quotes are capped (25 words per outlet, 40 per story). The caption credits every outlet a story used; the lead's outlets are never trimmed. Article URLs in the post/first comment are a separate queued feature, not part of this.
- Round 3: these stay in force for ALL n (they are legal decisions, not part of the n>=6 format): the D9 credit rule (only outlets whose sentences a kept line used are credited; other cluster members appear only in sources.txt), the attributed-quote cap (25 words per outlet, 40 per story; straight, curly and guillemet quotes all count), strict line-1 attribution, the allegation/person rules. Hedges: only alleged/allegedly/reportedly/"accused of" count on English lines; daw/raw/umano/diumano/sinasabing/inaakusahan only on Taglish lines. Persons: a 2-3 capital-word run is a person with a given-name start or a cue in the source (title next to it, "said <name>", Mr./Sen./Atty., he/she in the next sentence); not a person if any word is a brand/place/org word or the source uses it as a product ("X's model", "X app"); uncertain runs in an allegation line become a soft POSSIBLE PERSON flag on the approval card (no drop). Connectors (dela, de la, van, bin...), ALL-CAPS names and a lone surname after a full name are handled. A role does not count when followed by a possessive/relation ("CEO's neighbor", "CEO fan") or a small body ("of the homeowners association"). Pronouns make a line entity-bearing only for strong allegation words; "the company/firm/bank" also for weak ones. An interpretive line (evaluative or impact words) the checker calls "reporter" is downgraded to unattributed when its support sentence has no quote or attribution. The approval card lists every unattributed line.
- v6.1: listicles ("These 10 charts...", "N ways/things/trends...", "year in review") are roundups and skipped. PH items need an AI term in the title or 2+ distinct AI terms in title+summary. Briefs are only warned about outside 45-80 words (hard range unchanged; word count alone never triggers a repair). A failed Anthropic call logs `HTTP <status> (<error type>) after <ms> ms`. `run.log.json` write.stories lists each story's role, LLM calls, flag kinds, actions and drop reason; "no lead: no eligible story" is logged when no story has 1500+ chars of source. Per-call timeout is 120 s (`llm.json`); transient errors (408/409/429/5xx/connection) retry up to 2 times with 0.8 s * attempt backoff, timeouts and parse failures are not retried more than once.
- v6.1 QA fixes: roundup/listicle patterns are limited to clearly multi-item recaps at the title start ("These/Here are N charts|stories|moments|headlines|trends|takeaways|predictions", "The N biggest/best/top ... of 20xx", digits or words one-twenty) and anchored "year in review"; "N ways/things/reasons" explainers are real stories. A structured-output parse error is logged as `Anthropic error: invalid_json (<Name>) after N ms` only (its message can quote article text). An aborted write stage still writes `write.stories` (result "aborted") to run.log.json. Per-story `calls` come from an in-memory counter on the spend object (failed calls included, kept across rewrites); a story that failed as lead keeps `lead_attempt` in its outcome.
- v6.2: the Haiku cap is PHP 200 per calendar month (`cap_period: "month"` in `llm.json`; spend entries are grouped by their run date's YYYY-MM, undated entries always count). The gate preflight needs only `preflight_reserve_usd` ($0.10) of headroom to start a day; the per-run hard cap stays `run_cap_usd` ($0.25). Summaries say "this month".
- v6.3: prompt-only change. A brief's last ("why it matters") line is built only from a consequence the article states and names who says it in that sentence (the quoted party, or the outlet for its own reporting); the writer is told to write each sentence from scratch instead of trimming article sentences. Gates (copy, attribution, allegation, person) are unchanged. Measured on the Dec 18 briefs: 4/6 kept vs 3/6, 28 vs 46 calls (one sample). `scripts/exp-briefs.mjs` reruns the briefs of a past run against the current prompts (books spend under run_id exp-briefs).
- Cost guard: at most 2 stories are tried as the lead per run (`MAX_LEAD_ATTEMPTS`). After that there is no promotion and no story already written as a brief is rewritten; the rest are written uniform (length compensated so the episode still reaches its band) and the run logs "no lead: 2 lead attempts failed". "N things to know" stays a roundup pattern.
