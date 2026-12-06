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
