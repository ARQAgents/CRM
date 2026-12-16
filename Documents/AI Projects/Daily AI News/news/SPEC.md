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
- If fewer than 3 total qualify, produce no episode, exit code 2 with reason. The Haiku path also refuses an episode under 400 words (exit 2). Exit 4 = LLM unavailable (or missing key), exit 5 = spend cap reached. A skipped day beats a bad day.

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
- Haiku path (decided Dec 2026 after a 40-script test: 44/44 seeded errors caught, ~$0.11): the article window is split into numbered sentences [S1..Sn]. Haiku writes {tag, headline, sentences[{text,cite[]}], why{text,cite[]}} (effort medium); a second Haiku call (effort high) labels every line (headline, each sentence, why) supported / unsupported / distorted against the whole article and returns, per line, `support` (the source sentence ids that carry it) and `asserter` (`reporter` | `quoted:<name>` | `unattributed`). The code verifier (numbers, names, dates, figure label, tag, length limits) still runs on the result as a second gate. Article text and title are untrusted: they go to the model only inside per-call random-nonce tags (`<article-3fa9c1...>`, `<title-...>`) with every `<` `>` `[` `]` stripped (no tag breakout, no faked `[S1]`/`[L2]`/`[H]`/`[W]` markers); the title is capped at 200 chars; retry notes are stripped of brackets/tags and capped; all verdict rules live in the system prompt.
- Taglish verifier tolerance (live-run fixes): a brand-like sentence opener in a Taglish sentence ("Target ng ...") and long Tagalog verb forms (Sinusuportahan, Magpapakilala, affix + hyphen "Nag-sign") are not names; Tagalog number words ("daan", "libo") count as numbers only after a multiplier and never inside hyphenated compounds ("magbibigay-daan"); an acronym and its expansion in the source license each other (CEO <-> Chief Executive Officer; map in `src/lexicon.mjs`).
- Length: the Haiku path enforces the 400-500 word rule. If drops leave fewer stories than planned and no reserve can replace them, the survivors are rewritten once for the real count (words per story = 390 / stories). An episode still under 400 words is not written: exit 2 `too_short`, stale outputs cleaned under `--force`. (Reserves come from the shortlist's `reserves_per_region`; the gatherer only fills what it can fetch, so a thin day can legitimately have 0 reserves.)
- Attribution: the checker is given the outlet and any wire credit detected in the article. Wire detection (`src/wire.mjs`) accepts only credit-shaped forms: dateline `CITY (Reuters) -`, `By ... Associated Press` at the start, `Reuters/` or `Reuters - ` at the very start, or an end credit (`- Reuters`, `with reports from Reuters`, `(Reuters)`), matched on word boundaries against the wire list; "a Reuters poll", "source/via/courtesy of X" and outlet-name substrings never count; an outlet that is itself the wire is skipped and detection continues; if in doubt it returns null (credit the outlet only). A wire reprint is written "According to Reuters, via Rappler". Hedges and qualifiers ("could", "some", "eligible", "apparently", "plans to") must be kept. `why` restates one article fact relevant to business; no advice.
- Repair per story: any flagged line -> regenerate once with the checker's reasons. Still flagged: `why` -> neutral template (`why_fallback` in config/templates.json, never an unsupported why); flagged sentences are dropped if the script keeps >=3 sentences, sentence 1 (attribution) and the hard minimum word count (65% of target); a flagged headline, or too little left, drops the story and the next candidate is promoted. Every flag, reason and action is recorded in `episode.meta.json` and `run.log.json` (`write.review`).
- Spend cap (hard, fails closed): `data/llm-spend.json` (git-ignored) logs every call (tokens x price, date, run id, process). Before each call its worst-case cost is RESERVED in the ledger under a lock file (`wx` create, 30 s stale timeout, unique tmp names); after it the reservation is replaced by the real cost. Any call that threw (timeout, connection, parse error after a 200) or returned no usage stays booked at its worst case. If total + reservation would exceed the cap (PHP 50 at 58 PHP/USD = $0.862 for all testing) or the per-run cap ($0.10, counted per PROCESS, so editing `run_id` in gather.json does not reset it), the run aborts with exit 5 "spend cap reached". An unparsable, non-array, shape-corrupt ledger or any entry with a negative/non-finite `usd` is exit 5 "spend ledger unusable (fail closed)"; a missing ledger is accepted only on the first-ever run (sentinel `data/llm-spend.init` is written with the first ledger, so a deleted ledger fails closed; restore the backup or delete the sentinel on purpose). SDK retries are off (`maxRetries: 0`); the client retries transient errors (429/5xx/connection, not timeouts) itself, each attempt reserved and recorded. Exit 5 with `--force` cleans the stale episode like the too-few-stories branch. Dry runs count. `news spend` prints the total. Key: `ANTHROPIC_API_KEY` env only, never logged or written.
- Local models: default `qwen2.5:3b-instruct` (fits 4GB VRAM), alt `gemma3:4b`; configurable. Sequential calls, one model loaded, timeout per call 120s.
- Language: `lang` from CLI flag, default `taglish`. Taglish = conversational mix, English terms for tech/legal names. `en` = plain English.
- Optional Haiku fact-check (flag `--factcheck`, off by default): sends script + source text, returns pass/fail per claim. Cost cap ~PHP 3/day; any fail = drop story. Not required for MVP acceptance.

## Legal controls (dara; implemented in the Haiku writer, word lists in `config/legal.json`)
1. Allegation gate. A deterministic EN + Filipino blocklist (arrest, charged, sued, lawsuit, fraud, scam, plagiarism, bribery, corrupt, leak, breach, fired, bankrupt, harass, convicted, probe, accused, banned, investigation, indicted; kinasuhan, inaresto, estafa, nandaya, kaso, imbestigasyon, sinibak, ninakaw, ...). An output line (headline, script sentence, why) with a blocklist hit AND a named person/company is an allegation story: it is never auto-shipped. It needs corroboration from >=2 independent registrable domains in the story's cluster (wire syndication counts as one: the primary's wire credit, plus members whose RSS text carries a wire credit, collapse to one source); if not corroborated the story is dropped (`allegation_uncorroborated`, matched words recorded). If corroborated it is kept with `allegation:true, red:true` plus the matched words, lines and corroborating domains in `episode.meta.json`, for the human gate. Every allegation line must carry attribution ("according to", "ayon sa", "alleged", "reportedly", "diumano", "said"...), enforced in code (flag -> regenerate -> drop) and in the writer prompt.
2. No private individuals. A person-like name in a line (given name + capitalized word, no org/place word) that the article does not identify with a title/role next to the name is not named: the line is flagged, regenerated, then dropped. Quoted officials, executives and public figures with a role in the article may be named.
3. Support hardening. The checker returns, per line, the supporting sentence ids and the asserter (`reporter` | `quoted:<name>` | `unattributed`). Code verifies the cited ids exist and that the cited sentences contain the line's names, numbers and dates. An unattributed line that names an entity and makes an evaluative claim (best/worst/failed/dangerous/...) is flagged. Independent channel: at least one named entity of the story must also appear in the RSS title/description of the cluster (acronym <-> expansion aware), otherwise the story is dropped (`rss_mismatch`).
4. Verbatim-copy check. Any line containing >=8 consecutive source words (case/punctuation normalised) is rejected and regenerated, except text inside quotation marks that is attributed and <=25 words. The longest run per line is recorded (`copy_overlap`).
5. Disclaimer and credit. `caption.txt` carries the source outlets and "AI-assisted summary. Verify at the source." (Taglish: "AI-assisted na buod. I-verify sa orihinal na source."), still <=600 chars and link-free. `sources.txt` (next to the caption) lists every story's headline and source URLs; the approval message must show it.
6. Evidence archive. At write time each kept story's source window text, sha256, url and fetched_at are saved to `out/<date>/sources/<id>.json` (good-faith record). `episode.meta.json` includes, per line, the verbatim supporting sentence(s) and the asserter, the named entities with a public/private flag, the wire credit evidence, and every DROPPED story with its flags and actions (QA note).
Known limits: person/company detection is heuristic (capitalization, a given-name list, the config lists); wire syndication among members is only detected from the RSS description; the blocklist over-flags scam/fraud-detection product stories (they then need 2 domains), which is the intended direction. The human gate below is the backstop, not an optional extra.

## Phase 2 (approval gate) must show
For each story, separately approvable/rejectable:
- final text (headline, script, why) and the caption + `sources.txt` links
- per line: the verbatim supporting source sentence(s), the asserter (reporter / quoted:<name> / unattributed) and the source URL
- named entities with a public/private flag (private names should never appear)
- RED banner for `allegation:true` stories, with the matched words and the corroborating domains; approving one requires a typed confirmation
- the wire credit evidence line (form + matched text) when a wire was detected
- the copy-overlap result (longest copied run, limit 8)
- dropped stories with their flags (so the approver can see what the machine refused)
Gate rules: a story timeout = NO publish (never auto-approve); every decision is logged (who, when, what text was approved, archive sha256).

## Go-live blockers (not built in this phase; nothing publishes until they exist)
- Correction/takedown runbook: who receives a complaint, how a published post is corrected or removed within a stated time, how the ledger and archive entry are marked, and how the correction is announced.
- Archive retention: `out/<date>/sources/`, `episode.meta.json` and the approver log are kept for 2 years (access-restricted), then deleted.
- The Phase 2 gate above, including typed confirmation for red-banner stories.

## Output files (per run, in `out/YYYY-MM-DD/`)
- `episode.json` - exactly the renderer schema: `{date, lang, intro, bridge, outro, stories:[{region, tag, headline, script, why, figure?, source}]}`. `source` = primary outlet name + URL.
- `caption.txt` - FB caption, <= 600 chars: hook line, 3-4 bullet headlines, source outlets + AI-assisted disclaimer, link-free, 3 hashtags max, in same `lang`.
- `sources.txt` - headline + source URLs per story (the approval message must show it); `sources/<id>.json` - archived source text + sha256 + url + fetched_at per kept story. `episode.meta.json` also holds per-line support + asserter, allegation/red flags and dropped stories.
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
- Data privacy: feeds and public articles only; no personal data is collected. Stories can name public figures, so the Legal controls section applies (dara review Dec 2026: allegation gate, no private individuals, attribution, evidence archive, human gate before publish).

## Outside draft import (optional)

Enabled only when `<data-dir>/draft-source.json` exists (`dir`: absolute local path, no UNC; `max_age_hours`: capped at 48; `min_stories` 3-6). A draft file `arq-draft-<date>.json` replaces only Haiku's first writing call; the draft is untrusted input and every other gate runs unchanged.

- Each draft URL must be on a tier 1-2, non-lead source's own domains. The article and page fetches honour robots.txt and stay on one host; the stored URL is the cleaned final URL and is re-checked against the source domains. Title and date come from the page, the page must pass the source's topic gate, and duplicate articles (canonical URL) are used once.
- Freshness: `generated_at` and the file's modified time must both be within `max_age_hours`.
- `release: true` counts only for a global story whose page title passes the `config/releases.json` release pattern.
- RSS cross-check: if the draft URL matches an item of the source's own feed, that item's summary is the independent channel. If it does NOT match, the cross-check is NOT independent (it reads the article page's own description); such stories carry `draft_note` in `episode.meta.json` and a DRAFT NOTE line on the approval card for the human gate.
- Fixed lines: no band rewrite runs in draft mode (a short episode fails the length floor instead).
- Fallback: any problem before the first Haiku call (draft problems, too few usable stories) removes the partial outputs and runs the normal pipeline. Once any Haiku call was made, or an episode/ledger row was written, the error is raised instead (no double spend, no half-written state).
