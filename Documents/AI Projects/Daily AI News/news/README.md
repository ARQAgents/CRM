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
vs "B acquires A"), negations, wrong attribution between two real names, spelled-out numbers above ten, or a
capitalized word at the very start of a sentence. A human reads every episode before it is posted; the optional Haiku
`--factcheck` (P2, not built) is the second line.

## Tests

`npm test` runs 43 offline tests: unit tests plus end-to-end runs through the real CLI against fixture feeds and a fake
Ollama server (no network, no GPU).

## Feeds

`config/sources.json`. Dead feeds are kept with `enabled:false` and a reason. A dead feed never fails a run; fewer than 3
working per region does. Some outlets (for example business.inquirer.net) answer 403 to our honest user agent; those
stories are dropped as `no_source_text`, never fetched around.
