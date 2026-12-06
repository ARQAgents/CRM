# Daily AI News - Gatherer + Writer (MVP Spec)

Owner: pia. Consumers: aris (architecture), cody (build), queenie (test).

## Problem
Filipino small-business owners get no daily, trustworthy, plain-language AI news tied to their world. We need to automatically pick the right stories each day and write the episode JSON and FB caption, using only free local AI, with zero invented facts.

## Scope (this phase)
1. Gatherer: fetch RSS, filter, dedupe against a ledger, rank, select.
2. Writer: local LLM turns selected stories into `episode.json` + `caption.txt`.

Output feeds the existing renderer (schema below). Nothing else.

## Story count per episode
- Target 4 stories: 2 global + 2 PH. Hard range 3-5.
- Total voice ~450 words (intro+bridge+outro ~60; ~85-95 words per story script).
- If fewer than 2 PH qualify, run 3 global + 1 PH. If 0 PH qualify, run 3 global and flag `ph_gap:true` in the run log. Never pad with weak stories.
- If fewer than 3 total qualify, produce no episode, exit code 2 with reason. Exit 4 = LLM unavailable (or missing key), exit 5 = spend cap reached. A skipped day beats a bad day.

## Freshness window
- Default: published within last 30h (covers overnight plus slack for the 7:00 PHT run; gather runs ~5:00 PHT).
- Backfill: if the 30h pool yields fewer than 2 global candidates, widen to 5 days, but only stories NOT in the ledger.
- PH stories: same 30h, widen to 5 days under the same rule.
- Items with no parseable date: discard.
- Ledger check always applies, regardless of window.

## Selection and ranking
Score 0-100, deterministic code (no LLM) for the first pass, LLM only for final tie-break classification:
- Business relevance to PH SMEs (keyword/topic match: tools, pricing, jobs, regulation, cost, payments, telco, power): 35
- Recency: 20 (linear decay across window)
- Source corroboration (same story seen in 2+ distinct outlets after clustering): 20
- Source tier (tier 1 primary/official 10, tier 2 major outlet 6, tier 3 aggregator 2): 10
- Concreteness (contains a number, date, peso/dollar amount, named policy/company): 10
- Hype penalty: -15 for "could/may/rumor/leak", funding-round-only, benchmark-only, celebrity/drama items with no business angle.
Selection: top N per region after dedupe; max 1 story per company/topic cluster per episode; at least 1 story must be actionable (a tool, price change, rule, or deadline a business owner can act on).

## What qualifies as a PH story
Direct: PH news mentioning AI, data centers, automation, or generative tools.
Indirect (qualifies only if the article ties to one of these, matched by keyword list in `config/ph_topics.json`):
- Power: ERC/DOE/NGCP rates, supply, renewable/green energy auctions, Meralco (data center load)
- Land/real estate: zoning, land conversion, foreign ownership, economic-zone land, data center/hyperscale site news
- Regulators/agencies: DICT, DTI, BSP, SEC, NPC (data privacy), PEZA, BOI, CICT, DOST, DepEd/CHED/TESDA AI or digital skills
- Telco/connectivity: fiber, submarine cables, 5G, spectrum, Globe/PLDT/Converge/DITO, Starlink PH, internet speed rules
- Jobs: BPO/IT-BPM (IBPAP), freelancing, automation layoffs/hiring, upskilling
- Payments/fintech: BSP e-payment, QR Ph, e-wallet rules (only when AI/automation/fraud-detection angle or SME cost impact)
Test: "Would a PH SME owner's costs, rules, tools, customers, or jobs change because of this?" If the writer can't answer in one sentence for the `why` field, drop it.
Non-qualifying: general politics, crime, entertainment, stock-price-only items.

## Source categories (candidates; cody verifies each feed URL live at build and records failures in `config/sources.json`)
Global tier 1 (official): OpenAI blog (openai.com/news/rss.xml), Anthropic news, Google DeepMind/Google AI blog, Microsoft AI blog, Meta AI, NVIDIA blog.
Global tier 2 (press): TechCrunch AI (techcrunch.com/category/artificial-intelligence/feed/), The Verge AI (theverge.com/rss/ai-artificial-intelligence/index.xml), Ars Technica AI, VentureBeat AI, MIT Technology Review AI, Wired AI, Reuters Technology.
Global tier 3 (aggregator, discovery only, never sole source): Hacker News front page (hnrss.org/frontpage), Techmeme.
PH tier 1 (official): DICT, DTI, BSP, PEZA, DOE, NPC press pages (RSS if present, else skip; no scraping in MVP).
PH tier 2 (press): Rappler Technology/Business, Inquirer Business/Tech, Philstar Business, BusinessWorld, GMA News Money/SciTech, Manila Bulletin Tech/Business, PNA (pna.gov.ph), Newsbytes.PH, Tech in Asia PH, Yugatech.
Google News RSS search queries (`news.google.com/rss/search?q=...&hl=en-PH&gl=PH`) as a fallback for PH agencies lacking feeds. Queries kept in config.
Rules: config-driven list; a dead feed is logged, never fatal; min 3 working feeds per region or run aborts loudly.

## Dedupe rules
- Ledger: `data/ledger.json`, append-only entries `{id, canonical_url, title, title_norm, cluster_keys[], first_posted:"YYYY-MM-DD", sources[]}`. Written only after a successful episode.json write (not at gather).
- Normalize URL: strip utm/ref params, fragments, trailing slash, amp/mobile variants; resolve Google News redirects.
- Same story across outlets = one cluster. Cluster if (a) same canonical URL, or (b) title token-Jaccard >= 0.6, or (c) shares >= 2 named entities AND a number/date within the 5-day window. Cluster keeps highest-tier source as primary; others listed in `also_reported_by`.
- Ledger match against ANY url/cluster key in the past 30 days = skip. Follow-up with a materially new development (new number, new official action) is allowed once if flagged `followup:true` and the script states what is new. MVP: followup detection is conservative; when unsure, skip.
- Dry runs never write to the ledger.

## Writer rules (accuracy-critical)
- Input to LLM per story: title, cleaned article text (first ~1,500 chars, trimmed), source name, date. Nothing else; no web knowledge.
- Pipeline: extract facts (list of atomic claims with the source sentence) -> write script from claims only -> verify.
- Every number, name, date, peso amount in script/headline/why/figure must appear verbatim (after normalization) in the source text. Code check, not LLM check. Violation = regenerate once, then drop story and promote next candidate.
- `figure` is optional; only emit when a number exists in source. Else omit.
- `why` must be generic reasoning about PH business, no new factual claims.
- Hard limits enforced by code: tag <= 34, headline <= 110, why <= 120, total words 400-500; truncate never, regenerate instead.
- Provider (config/llm.json `provider`, or `--provider` / env `NEWS_PROVIDER`): **anthropic (default) = Claude Haiku writer + fact-checker; ollama = local qwen fallback** (the pipeline above, unchanged).
- Haiku path (decided Dec 2026 after a 40-script test: 44/44 seeded errors caught, ~$0.11): the article window is split into numbered sentences [S1..Sn]. Haiku writes {tag, headline, sentences[{text,cite[]}], why{text,cite[]}} (effort medium); a second Haiku call (effort high) labels every line (headline, each sentence, why) supported / unsupported / distorted against the whole article. The code verifier (numbers, names, dates, figure label, tag, length limits) still runs on the result as a second gate.
- Attribution: the checker is given the outlet and any wire byline detected in the article (Reuters, AFP, AP, Bloomberg...). A wire reprint is written "According to Reuters, via Rappler". Hedges and qualifiers ("could", "some", "eligible", "apparently", "plans to") must be kept. `why` restates one article fact relevant to business; no advice.
- Repair per story: any flagged line -> regenerate once with the checker's reasons. Still flagged: `why` -> neutral template (`why_fallback` in config/templates.json, never an unsupported why); flagged sentences are dropped if the script keeps >=3 sentences, sentence 1 (attribution) and the hard minimum word count (65% of target); a flagged headline, or too little left, drops the story and the next candidate is promoted. Every flag, reason and action is recorded in `episode.meta.json` and `run.log.json` (`write.review`).
- Spend cap (hard): `data/llm-spend.json` (git-ignored) logs every call (tokens x price, date, run id). Before each call, if total + a conservative worst-case estimate would exceed the cap (PHP 50 at 58 PHP/USD = $0.862 for all testing) or the per-run cap ($0.10), the run aborts with exit 5 "spend cap reached". Dry runs count. `news spend` prints the total. Key: `ANTHROPIC_API_KEY` env only, never logged or written.
- Local models: default `qwen2.5:3b-instruct` (fits 4GB VRAM), alt `gemma3:4b`; configurable. Sequential calls, one model loaded, timeout per call 120s.
- Language: `lang` from CLI flag, default `taglish`. Taglish = conversational mix, English terms for tech/legal names. `en` = plain English.
- Optional Haiku fact-check (flag `--factcheck`, off by default): sends script + source text, returns pass/fail per claim. Cost cap ~PHP 3/day; any fail = drop story. Not required for MVP acceptance.

## Output files (per run, in `out/YYYY-MM-DD/`)
- `episode.json` - exactly the renderer schema: `{date, lang, intro, bridge, outro, stories:[{region, tag, headline, script, why, figure?, source}]}`. `source` = primary outlet name + URL.
- `caption.txt` - FB caption, <= 600 chars: hook line, 3-4 bullet headlines, link-free, 3 hashtags max, in same `lang`.
- `candidates.json` - all scored candidates, cluster membership, selected flag, drop reasons (for audit).
- `run.log.json` - feeds ok/failed, counts per stage, model, durations, `ph_gap`, `verify_failures`.
- Global: `data/ledger.json`.
CLI: `gather`, `write`, `run` (both), flags `--date`, `--lang`, `--dry-run`, `--factcheck`.

## Priority order
P0: feed fetch + normalize, ledger + clustering, scoring/selection, schema-valid episode.json.
P1: number/entity verification gate, caption.txt, candidates/run logs.
P2: Haiku fact-check, followup detection, Google News fallback.

## Acceptance criteria (queenie)
1. `run` on a fixture feed set produces schema-valid `episode.json` (validated against renderer schema) with 3-5 stories and 400-500 spoken words.
2. Re-running same day with ledger written yields zero repeats; stories from the previous episode never reappear within 30 days.
3. Same story from 3 outlets in fixtures yields exactly 1 story; primary is highest tier.
4. A story older than 30h is excluded unless the backfill condition is met; undated items excluded.
5. Injecting a fixture where the LLM output contains a number not in source causes regenerate, then drop; final JSON contains no unverified number.
6. All field length limits hold across 20 consecutive fixture runs.
7. One dead feed does not fail the run; <3 working feeds per region aborts with nonzero exit.
8. Fewer than 3 qualifying stories exits code 2 and writes no episode.json and no ledger entry.
9. `--dry-run` writes no ledger entry.
10. Indirect PH fixtures (power rate hike mentioning data centers, DICT fiber rule) qualify; a PH celebrity/crime fixture does not.
11. Runs end-to-end on the target box (1050 Ti 4GB, 8GB RAM) in under 15 minutes without OOM.
12. `caption.txt` <= 600 chars, matches episode lang, headlines match episode stories.
13. Manual spot check of 5 real-run episodes: 0 invented facts.

## Non-goals (and why)
- Approval gate (Telegram), publishing, scheduling, music: next phases; this phase must be testable on its own.
- Article scraping beyond RSS summary + a plain fetch of the article page for text; no headless browser, no paywall bypass: fragile and legal risk.
- Image/thumbnail selection, video generation changes: renderer exists.
- Social/X/Reddit/YouTube sourcing: noisy, unverifiable.
- Multi-language beyond en/taglish; Tagalog-only deep.
- Sentiment, trends, personalization, analytics: dax later, after launch.
- Auto-translation of non-English sources.
- Learning/ML ranking; weights stay hand-tuned in config until we have post data.
- Local LLM as primary: superseded. Haiku is the primary writer + checker (approved after test); qwen stays as the offline fallback. Testing spend is capped at PHP 50 total.
- Data privacy: no personal data handled; feeds and public articles only (dara review not needed unless that changes).
