# Daily AI News - Phase 2: Approval Gate + Publish (MVP Spec)

Owner: pia. Consumers: aris (review), cody (build), queenie (test), dara (go-live sign-off).
Builds on `SPEC.md` (Legal controls, "Phase 2 must show", Go-live blockers are mandatory here) and `ARCHITECTURE.md`.

## Problem
The Haiku pipeline writes a legally-sensitive daily news episode; nothing may reach the ARQAgents Page until the founder has seen each story with its evidence and approved it, and a mistake can be removed fast.

## Decisions (final unless founder overrides)
| Topic | Decision |
|---|---|
| Writer | API pipeline (Haiku) on the G7. Claude Desktop = read-only second editor, advisory only. |
| Language default | **EN for launch, Taglish after a voice test.** SPEC.md says taglish; override because Kokoro speaks Taglish via a homemade G2P (unvalidated listener quality) and the Filipino allegation list is the weakest legal control. Flip `lang` in `config/gate.json` after 5 consecutive approved EN days AND the founder approves a Taglish sample voice. |
| Platform | Facebook Page only (ARQAgents). No IG/TikTok in this phase. |
| Edits | **Reject-only.** No typed text replacement: any edit invalidates the claim check, support ids, and archive hash. A bad story is rejected, not fixed. |
| Timeout | No decision by 23:59:59 of the gate day = no publish, ever. Never auto-approve, never "approve on silence". |
| Partial approval | Approved stories >= 3 -> re-assemble the cut from approved stories only (code, no LLM) and ask for one final confirm. < 3 -> skip the day. |
| Human-rejected stories | Stay blocked in the ledger 30 days (reappearing tomorrow is the worst outcome). Expired/skipped day frees its stories. |
| Runtime | One Node app under PM2 on the G7: `news-gate` (scheduler + Telegram long-poll bot + poster client). No PowerShell jobs, no webhook (G7 is behind NAT). |
| Timezone | All times computed in `Asia/Manila` via Intl, never machine-local time (the Acer clock is on UTC+7; do not trust either box's zone). |

## Daily timeline (PHT, all configurable in `config/gate.json`)
There is **no approval cutoff and no fixed publish slot** (founder decision, Dec 2026: "no expiry on the approval, let the dependencies adjust on the approval time; the only expiry is when it was not approved on the day (11:59pm)"). Everything after the approval is relative to the approval moment.
| Time | Step | If it fails |
|---|---|---|
| 04:55 | Preflight: poster up (`GET /api/status`), FB token valid, Telegram reachable, free disk on D:, API spend cap OK | Telegram alert, day = SKIPPED_PREFLIGHT |
| 05:00 | `node bin/news.mjs run --lang en` (child process, 20 min timeout) | exit 2/3/4/5 -> alert with reason, day SKIPPED |
| 05:30 | Claude editor pass window closes (task runs ~05:15-05:30) | no notes by 05:40 -> proceed, card says "Editor pass: not received" |
| ~05:03-05:45 | Approval request sent as soon as the draft exists (per-story cards, see below) | send failure retried 3x then alert via log + PM2 |
| `schedule.reminders` (default 06:30, 09:00, 12:00, 17:00, 21:00, 23:00) | One-line reminder, only while a decision or the cut confirm is still pending, and only for times after the cards went out. If the gate was down and several are due, one message is sent. | - |
| any time until 23:59:58 | The approval window is open. The approved set is final when every story is decided, at least `min_approved` (3) are approved, any red-story typed confirmation is resolved, and the founder taps **Approve cut & render**. | - |
| **23:59:59** | **The only expiry.** Still undecided stories = REJECTED(timeout); day EXPIRED if the cut was not confirmed; summary sent | notify "No publish today (timeout)" |
| one review round (supersedes the cut tap below) | The full draft renders from the moment the cards go out; its video is sent to the founder when done. The last story decision cuts by itself: every story approved + no red story + the last decision >= video length + 15 s after delivery -> that exact video posts at upload done + `publish.lead_after_preview_min` (5 min, `/hold` until 1 min before); a red story is approved by typing only after the video is delivered and its length + 15 s have passed; some rejected (>= 3 approved) -> the subset renders and posts at upload done + `publish.lead_min` with /hold; all approved but video not delivered yet -> wait for the render, then `lead_min`. Undo on a story card works until the upload starts. A failed render is retried once, then reported with its reason; `/rerender` (2 a day) tries again. The older text of this row: Render starts immediately (if the approval is older than `render.max_age_h`, 6 h, because the gate was down, the founder gets a fresh "Approved at HH:MM, now HH:MM: still post?" cut card and nothing renders until he taps it; the 23:59:59 expiry still applies). `/skip` while rendering kills the render: `node video/build.mjs <approved episode.json> <outDir> --render`. Timeout = `render.p95_min + render.safety_min` counted from the render start. One render at a time on the machine. | fail/overrun -> no publish, alert |
| video delivery (incident 2026-12-12: a 15 min outage ate 3 back-to-back uploads) | Both videos (the full-draft preview, and the cut's own "The video that will post.") are retried SPACED: after failure n the next try is due 2, 5, 10, 20, 30 min later, then every 30 (`render.video_next_at` / `cut.video_next_at`, `*_failures`); `decide` only asks for a try when the clock has reached it. The preview retries while the day is still in review; it stops when the day moves on (cut, render of a cut, scheduled, closed). The cut video retries while the post is scheduled and not yet due. Both give up after 8 failures. The founder gets one alert at the 3rd failure ("still retrying, next try at HH:MM PHT") and one at the give-up. A hopeless error (Telegram 4xx, over 50 MB, the file changed) gives up at once with one alert. A red story is typed-approved only after the video has arrived and played for its length + 15 s, or after the gate has GIVEN UP on it (the render failed, 8 failed tries, a hopeless error). A video that never arrived is never a "watched" video (no 5-minute path); publishing never waits for either video. An ALERT Telegram cannot take is queued in `data/alert-queue.json` (max 20, oldest dropped, identical text once) and redelivered in the background (one flush at a time, one single-attempt probe per flush, none within 5 min of a failed one; next_at saved before the send) with 1, 2, 5, 10, 30 min backoff, prefixed "(delayed, first raised HH:MM PHT)" ("Dec 12 05:46" when raised on another day); an entry Telegram refuses with a 4xx, or older than 48 h, is dropped and logged; malformed entries are ignored, an unreadable file is set aside as .corrupt (logged); the healthchecks fallback ping still fires at once. | gives up quietly after the alert; post unaffected |
| render done | Telegram: "Render done. Uploading; it will post at about HH:MM. /hold to stop." The video is uploaded, then the post time is set to **upload done + `publish.lead_min`** (default 12, at least 10, so `/hold` always has time; `render.upload_min` is only the estimate quoted in the message). "Scheduled for HH:MM. /hold until HH:MM." follows. The video is never held back for a slot. | poster failure -> alert, retried for `publish_grace_min`, then PUBLISH_FAILED (PUBLISH_UNKNOWN if the create call may have gone out) |
| scheduled time - `recheck_lead_min` | Pre-publish re-check of the scheduled poster post (still there, same caption/media/time) | mismatch -> post deleted, alert |
| scheduled time + `publish_grace_min` (30) | A post not confirmed by then is PUBLISH_UNKNOWN (never auto-retried; founder checks the Page) | founder `/confirm-published` or `/confirm-not-published` |

An approval at 05:10 posts at about 06:05 (render, upload, 12 min lead); at 09:30 at about 10:25; at 23:58 after midnight (about 00:50). Expiry concerns the approval only: a render or publish already under way when the clock passes midnight is allowed to finish.

**The day after.** Each gate day has its own state file, output directory, run records, approver log and poster post, all keyed by its date, so a day still rendering or scheduled at 04:55 does not touch the new day. The gate keeps advancing yesterday and today every tick. Two rules keep them apart: only one render runs at a time (a day waiting to render lets the other day's render finish first), and a Telegram tap is routed to the day that owns the message (commands such as `/hold` go to yesterday's day while it is still in flight). The summary is sent once, the moment the day reaches a terminal state (published, expired, skipped, failed, held), not at a fixed time; a `/retry` or `/confirm-*` reopens the day and the final outcome follows as an `UPDATE` line (not a second `SUMMARY`). `/confirm-published`, `/confirm-not-published` and `/retry` go to whichever of yesterday/today is in the state they act on; when both are, the founder adds the date (`/confirm-published 2026-12-07`).

**A failed publish closes its own loop** (incident 2026-12-10: a re-check mismatch deleted the gate's own post and the approved episode only went out because the founder happened to ask). The gate, not the founder, retries:
- A day entering PUBLISH_FAILED (re-check mismatch, post gone, poster 4xx, a poster status of failed/missed, "too late to schedule") is retried by the gate: at most 3 attempts, at +2, +10 and +30 min after each failure, until 6 h after the ORIGINAL scheduled time (past midnight is fine). Every attempt goes through the same transition as `/retry` (`retryDay`) and `schedulePublish`, so the hash checks and the no-duplicate rules apply. Before every attempt the cut (cut_sha, caption_sha, mp4 sha, approvals, draft) is verified from disk again, and the poster is asked for a live post with this caption at any time; if one exists (scheduled, publishing, done) it is adopted instead of posting. Each attempt is one `auto_retry` line in the approver log (attempt n, the failure it answers).
- Never retried automatically: the founder's `/hold` or `/skip` on the failed day (stops it), a takedown, a cut that no longer verifies (DraftChanged, changed video or caption), a founder's `/confirm-not-published`, and PUBLISH_UNKNOWN, which is never retried by the gate and never concluded from absence. The poster is polled (every poll_sec) for positive evidence only: a post of this cut that is `done` -> PUBLISHED; one that is `scheduled`, still in the future and with the uploaded media -> adopted (the pre-publish re-check then runs on it). Anything else (no post listed, poster unreachable, overdue, partial, other media) stays UNCONFIRMED with an hourly ALERT, one last ALERT 6 h after the post time, and only the founder resolves it (`/confirm-*`). Principle: an automatic retry needs POSITIVE evidence that nothing is live; a post missing from a list is not evidence (an unreadable list is an error, not an empty list). Before any create (the gate's retries and the founder's `/retry` alike) `schedulePublish` first looks for a post of this cut at ANY time (adopt it, media-checked, or refuse; never create next to it). The poster's `DELETE` removes the record whatever its status and never touches Facebook, so a delete proves nothing: a retry keeps the old post id, READS that record, and replaces it only if it is a failed/missed post of this day with every result an explicit `ok:false` (then DELETE, 200 or 404). An absent record is accepted only if the gate deleted it itself while it was scheduled and still more than 60 s away, or the founder removed it / confirmed it gone; unreadable, done, publishing, partial, past-due, or another caption -> PUBLISH_UNKNOWN or needs-human, never a create. A "scheduled post is gone" at the re-check is PUBLISH_UNKNOWN. `/confirm-not-published` is believed only when the poster's list is readable and holds no post with this day's caption. A poster status of failed/missed whose results show any success or post id is PUBLISH_UNKNOWN; only explicit `ok:false` on every platform is a failure. Every retry, automatic or the founder's `/retry`, posts holdLead + 3 min ahead (5 min) and the Telegram notice names the real `/hold` cutoff.
- Telegram: every failure and every attempt is announced (what failed, attempt n of 3, when the next one is, `/hold` stops it). After the last attempt an ALERT repeats every 60 min until the day is PUBLISHED, the founder answers (`/retry`, `/hold`) or the window ends, then a final "NOT POSTED". The healthchecks PUBLISH check gets `/fail` exactly once per day (flag `hc_fail_sent`), when the day needs the founder: no automatic attempt left, the automation stopped, or PUBLISH_UNKNOWN (not at the first failure). The day is not finalized and no summary is sent while retries or the escalation run.
- Watchdog, every tick, today and yesterday: a day with an approved cut whose post time is more than 15 min past and whose phase is not PUBLISHED / SKIPPED_BY_FOUNDER / HELD / TAKEN_DOWN and has no retry pending is logged (`watchdog_stuck`) and alerted once per phase. A day in a final phase the publish path cannot have produced (rendered cut, never posted) is moved to PUBLISH_FAILED (PUBLISH_UNKNOWN when a create call may have gone out) and the automatic retry takes over. SCHEDULED / RENDERED days are only alerted.
- The end-of-day summary of a day with an approved cut starts with POSTED, NOT POSTED or UNCONFIRMED (PUBLISH_UNKNOWN).

`render.p95_min` is still measured on the G7 (`render.measured`), now only to size the render timeout, not to derive a cutoff.

## Telegram flow
Bot: its own BotFather bot ("ARQ News Gate"). Token + approver id in `D:\Server\news-gate\.env` on the G7 only (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_APPROVER_ID`). Never logged, never committed, never sent to Claude.
Auth: private chat only; every update checked against `TELEGRAM_APPROVER_ID` (numeric user id, not username). Anyone else: ignored silently, logged (id only). Setup helper `node gate.mjs whoami` prints the sender id of the next message so the founder can fill the .env himself.
Rendering: plain text, no parse_mode (article/editor text is untrusted; no markdown/HTML injection). Messages split at 3,800 chars.

### Per story, 2 messages (all stories are sent before any decision matters)
**Message A: the card**
```
STORY 2/4  [GLOBAL|PH]   id:7aee   v:3fa91c   (v = first 6 hex of text sha256)
[RED BANNER if allegation:true - see below]
HEADLINE: ...
SCRIPT: ... (full script, as it will be spoken)
WHY: ...
FIGURE: value - label (if any)
SOURCES (from sources.txt):
  Outlet: URL     (every URL for this story)
WIRE: <form + matched text>        (only if a wire was detected)
COPY OVERLAP: longest run 5 words (limit 8)  OK
NAMED ENTITIES: Globe Telecom [org/public], Vince Yamat [person/public: "President and CEO" per article]
  (any entity flagged private -> "PRIVATE NAME PRESENT - do not approve" and Approve is hidden)
EDITOR (Claude): none | note | concern + <=2 lines
```
**Message B: evidence + buttons**
```
EVIDENCE (per line: source sentence verbatim, asserter, URL)
H  "headline text"
   asserter: reporter | support: "<verbatim sentence S2>" (<url>)
S1 "..." asserter: quoted:Vince Yamat | support: "..."
...
WHY "..." support: "..."
```
Buttons are only on message B, so the approver must scroll past the evidence: `[Approve] [Reject]` (inline keyboard). Callback data = `act:storyId:vhash`; a tap whose `vhash` does not match the current story text is refused ("stale card, resend /pending"). Taps are idempotent; a decision can be changed until the day's final confirm (`[Undo]` shows after a decision; undo is logged).

**RED banner (allegation:true):** top of card A: `RED - ALLEGATION STORY. Matched: [words]. Lines: [..]. Corroborated by: domainA, domainB.` No Approve button. Buttons: `[Reject] [Approve (type to confirm)]`. The second sends: `Type exactly: APPROVE RED 7aee` (id = first 4 of story id). Exact, case-sensitive text from the approver within 10 min = approved; anything else is ignored with a reply; a button tap alone never approves a red story. Attribution words ("according to", "alleged") shown highlighted in the lines.

### After all stories decided (or at 23:59:59)
Message C: the cut. Shows: approved count, rejected list (with reason: rejected / timeout), the final caption.txt text, final sources.txt, estimated duration, language. Buttons: `[Approve cut & render] [Cancel day]`. Since the one-round flow this card exists only when fewer than 3 approved (skip card) or an approval went stale (render.max_age_h): it is no longer a normal step. Fewer than 3 approved: message says "Only N approved: day will be skipped", button is `[Skip day]`.
Then: dropped stories digest (message D, sent right after the cards, informational): each dropped story, its flags and actions from `episode.meta.json`, so the approver sees what the machine refused. No buttons.

### Commands
`/status` (today's state, per-story decisions, scheduled time) | `/pending` (resend undecided cards) | `/hold` (cancel the scheduled publish; allowed until 2 minutes before its scheduled time, calls `DELETE /api/posts/:id` on the poster; on a PUBLISH_FAILED day it stops the automatic retry) | `/skip` (skip today) | `/retry` (retry a failed publish now; works for 6 h after the scheduled time once the gate's own retries have started, else for publish_grace_min) | `/rerender [YYYY-MM-DD]` (render the same cut again after RENDER_FAILED, or restart a failed preview during review; 2 a day, before 23:59:59) | `/takedown <YYYY-MM-DD>` (runbook, below) | `/help`.

## State machine (persisted to `data/gate/<date>.json`, atomic write + `.bak`; resumes after PM2 restart; expired by time on resume)
Day:
`IDLE -> GATHERING -> DRAFTED -> AWAITING_APPROVAL -> CUT_APPROVED (made by the gate itself) -> RENDERING -> RENDERED -> SCHEDULED -> PUBLISHED` (the full-draft render runs during AWAITING_APPROVAL; CUT_PROPOSED is only the skip card or a stale approval; undo goes back to AWAITING_APPROVAL until the upload starts; RENDER_FAILED -> CUT_APPROVED only through `/rerender`)
Terminal alternatives: `SKIPPED_PREFLIGHT | SKIPPED_PIPELINE (exit 2/3/4/5) | EXPIRED (23:59:59, < 3 approved or cut unconfirmed) | SKIPPED_BY_FOUNDER | HELD | RENDER_FAILED | PUBLISH_FAILED | TAKEN_DOWN`.
Story: `PENDING -> APPROVED | REJECTED | REJECTED_TIMEOUT` (red: `PENDING -> RED_CONFIRM_WAIT -> APPROVED | REJECTED`).
Rules: only forward transitions plus founder Undo before CUT_APPROVED; every transition is one approver-log line; a second `run` for the same date is refused unless founder issues `/skip` first (no silent re-draft after cards were sent; `--force` on gate days requires a fresh request message and invalidates old buttons through the `vhash`).
Ledger: PUBLISHED -> `ledger mark published`; individually rejected stories keep `drafted` (blocked 30d); EXPIRED/SKIPPED day -> stories freed (`rejected` state). Cody: current ledger CLI marks per date; add a per-story mark.

## Publish via social-poster (read from `server.js`; poster listens 127.0.0.1:3100, local-only, CSRF: no `Origin` header, JSON `Content-Type`)
1. `POST /api/upload`, raw mp4 body, header `x-filename: arq-daily-ai-news-<date>.mp4` -> `{file}` (uuid.mp4, 2 GB cap).
2. `POST /api/post` JSON: `{platforms:["facebook"], caption:<approved caption.txt>, media:{file}, page:<ARQAgents Page id>, when:<ISO of render done + upload_min, PHT>}` -> post `{id, status:"scheduled"}`. `when` must be in the future or the poster rejects it. Poster tick = 20 s, so publish lands within 20 s of `when`. Poster rule: >30 min late becomes `missed`, never auto-published (matches publish_grace_min).
3. Store poster `post.id` in the gate state (idempotency: on restart, never POST twice for the same date; check `GET /api/posts` for the id first).
4. Poll `GET /api/posts` after the scheduled time until status `done|failed|partial|missed`; Telegram message with result and FB post id/permalink from `results.facebook`. Cody confirms the result shape in the poster's `fbPost`; if no permalink is returned, compose from page id + post id.
5. Takes the artifacts from `out/<date>/` only after re-checking that the sha256 of the episode.json being rendered equals the approved cut hash (render and publish refuse otherwise).
6. Poster is a separate PM2 app; the gate holds no Facebook credentials. Poster production path on the G7 and its Page id must be recorded in `config/gate.json` (the copy found on the Acer is a worktree, not the live one). Known blocker: the poster's FB Page token expired 2026-10-29 per the build log; preflight must prove it valid before this phase is called done.
7. Poster does not delete from Facebook (its DELETE only removes its own record). Takedown from Facebook is manual in MVP (see runbook).
Renderer: `video/build.mjs` (`--render`) = Kokoro TTS + HyperFrames, output `arq-daily-ai-news-<date>.mp4`, 1920x1080. `episode.json` must not carry `sample:true`. On the G7 set `KOKORO_CACHE=D:\Server\models\kokoro` (C: is nearly full). Re-assembly with fewer stories must regenerate intro rundown, bridge (drop it if only one region remains), caption and sources.txt from the existing templates and pass `video/validate.mjs`. The 400-word floor is relaxed to 300 for an approved-subset cut (3 stories ~ 330 words). Deviation from SPEC, intentional: a short true episode beats a skipped day.

## Approver log (go-live blocker: "who, when, what text, archive sha256")
`D:\Server\news-gate\approvals\<date>.jsonl`, append-only, one JSON per line, hash-chained (`prev_hash` = sha256 of previous line) so edits are detectable. Fields: `ts_utc`, `ts_pht`, `approver_telegram_id`, `approver_name_at_time`, `event` (card_sent | approve | reject | undo | red_confirm_typed | cut_approved | timeout | skipped | hold | render_start | scheduled | published | takedown), `story_id`, `text_sha256` (sha256 of canonical `{headline, script, why, figure}` as shown), `archive_sha256` (from `sources/<id>.json`), `episode_sha256`, `typed_text` (red only), `editor_notes_sha256`, `message_id`, `gate_version`. The log is the only record of approval; the Telegram chat is not.

## Archive retention (go-live blocker)
Keep 2 years then delete: `out/<date>/sources/`, `episode.json`, `episode.meta.json`, `caption.txt`, `sources.txt`, `editor-notes.*`, `approvals/<date>.jsonl`, takedown/correction records. Keep 90 days then delete: mp4 (and the poster's uploaded copy), `candidates.json`, run logs. Storage on D:, folder ACL limited to the G7 user, not git, not web-served, not synced to a public cloud. Nightly copy to a second local drive (P1). Purge job: monthly, PM2 cron, dry-run log first month. The approver log contains the founder's Telegram id only; no reader/customer personal data is collected (dara: confirm).

## Correction / takedown runbook (go-live blocker; text goes in the Page About and the caption)
- Intake: every caption ends with `Corrections: ryan@arqagents.com` (code template, caption must stay <= 600 chars, link-free). Also Page Messenger. Owner: founder (single person; no backup exists, so a complaint sits unread when he is unreachable - accepted risk, noted for dara).
- SLA: acknowledge within 24 h. **Credible complaint about a named person/company (defamation, privacy, wrong allegation): remove the post within 4 h of reading it, investigate afterwards.** Factual error without a person-harm angle: correct within 24 h.
- Remove: Facebook Page UI, delete the post (a video with 4 stories cannot be partly edited; whole post goes). Then `/takedown <date>` in Telegram: bot asks which story/reason, writes `out/<date>/takedown.json` (`{requested_at, reporter_contact, story_ids, reason, removed_at, announced_at}`), marks the day `TAKEN_DOWN`, marks involved stories in the ledger as `taken_down` (blocked, never re-ran), appends the approver-log event, and leaves the archive intact (it is the defence record; never delete on complaint).
- Correct: after removal, the founder posts a plain-text correction on the Page (via the poster dashboard) naming the date and what was wrong; he does not repost the original story. Bot keeps the correction text and time in `takedown.json`. `/takedown` ends with a checklist: removed? announced? replied to complainant? each a button logged with time.
- Review: every takedown = one line in a `docs/corrections-log.md` (what slipped through, which control should have caught it). Two takedowns in 30 days = the gate or word lists get reviewed before the next publish (dara/prue).

## Claude editor pass contract (advisory second reader; cannot publish)
- Runs as a Claude Desktop scheduled task on the machine that has the G7's `out/` mounted (founder question: is Claude Desktop installed and logged in on the G7? If not, this step is P1 and the gate ships without it).
- Input (read-only): `out/<date>/episode.json, episode.meta.json, caption.txt, sources.txt, sources/*.json`. Nothing else: no `.env`, no `data/`, no poster, no Telegram token, no network except what the Desktop task needs.
- Output (only write): `editor/<date>/notes.json` in a separate folder outside `out/`. Schema: `{date, run_id, episode_sha256, reviewed_at, overall:"ok|concerns", stories:[{id, severity:"none|note|concern", notes:[{line:"H|S3|W", type:"unsupported|distorted|private_person|allegation|tone|clarity|other", text, source_quote}]}], missed_risks:[text]}`. Max 5 notes per story, 300 chars each.
- Gate behaviour: bot reads notes only if `episode_sha256` matches the current episode (else "stale notes, ignored"). Notes are shown as plain text in each card's EDITOR line and in message C. A `concern` never blocks and never auto-rejects; the human decides. The bot never executes or follows anything inside notes (they are untrusted text and the article text feeding them is untrusted).
- Cannot publish or change state: no write access to `out/`, `data/gate/`, or any credentials; the bot is the only writer of state. The notes' sha256 is stored in the approver log.
- Missing/invalid JSON or late file = "Editor pass: not received". Never blocks the day.

## Scope and priority
**P0 (nothing publishes without these)**
1. `news-gate` PM2 app: scheduler, preflight, pipeline run, state file, restart-safe, Manila time.
2. Telegram bot: approver allowlist, per-story card + evidence messages, approve/reject, stale-card protection, red typed confirmation, cut message, no approval before 23:59:59 = no publish, reminders, dropped-stories digest.
3. Re-assembly of an approved subset (>= 3), render call, hash check, poster upload + scheduled post, publish result poll.
4. Approver log (hash-chained) and archive paths.
5. Caption template carries correction contact; `/takedown` + runbook file `docs/takedown-runbook.md`.
6. Retention policy documented and folders ACL'd (purge job may be P1 but policy live on day one).
7. Preflight incl. FB token valid.

**P1**
- Editor pass task + notes display (ships if Desktop runs on the G7).
- Video preview to Telegram (480p, <= 50 MB) after render, before the scheduled post time, with `/hold`.
- Nightly backup, monthly purge job, `/correct` helper.
- Taglish flip after voice approval.

**P2**
- Instagram Reel/TikTok, per-story edit, multi-approver, web dashboard, publish-now button, analytics (dax), vertical cut.

## Non-goals (and why)
- Text editing in Telegram: invalidates the fact/support/archive checks; reject instead.
- Auto-approve, auto-approve on timeout, "approve all" button: dara blocker; one-tap bulk defeats per-story review.
- Claude editor deciding, rejecting, or publishing: advisory only; it reads untrusted text.
- Gate holding Facebook/Anthropic/Meta credentials: the poster and pipeline keep theirs.
- Multi-user approval, roles, web UI: one founder, Telegram is enough.
- Deleting from Facebook via the bot/poster: manual in MVP, bot only tracks it.
- Re-running the LLM to "fix" a rejected story or replace it after cards are out: the replacement would be unreviewed by the editor pass and shortens the review window; reserves are used only before the request goes out.
- Any publishing to IG/TikTok, music, thumbnails, vertical cut.
- Running anything daily on the Acer.

## Acceptance criteria (queenie)
1. Only the allowlisted Telegram user id can act; another account's taps and messages change nothing and are logged by id.
2. For each story the cards show: headline, script, why, source URLs (match sources.txt), per-line verbatim support + asserter + URL, named entities with public/private flag, wire evidence line when present, copy-overlap value vs limit 8, editor line. A fixture with a private-name entity shows no Approve button.
3. An `allegation:true` fixture shows the RED banner with matched words and corroborating domains; button tap alone does not approve; typing a wrong string does not approve; `APPROVE RED <id4>` does; the log records the typed text.
4. A tap on a card whose text changed (stale `vhash`) is refused.
5. No decision by 23:59:59 -> state EXPIRED (and not one second earlier), no render, no poster call, notification sent. Reproduce with a mocked clock. A story without a decision at expiry is REJECTED_TIMEOUT.
6. 4 stories, 3 approved -> cut message lists 3, re-assembled episode passes `validate.mjs`, caption/sources.txt match the 3 stories, rendered video has 3 stories. 2 approved -> day skipped, no render.
7. Render starts only after the cut approval; episode sha256 changed after approval -> render/publish refused.
8. Publish: poster receives upload + `POST /api/post` with `when` = render done + upload_min (PHT), platform `facebook` only, caption = approved caption; no duplicate post after a PM2 restart mid-day; `/hold` deletes the scheduled poster post; a post not confirmed publish_grace_min after its time is PUBLISH_UNKNOWN, never auto-retried.
9. Preflight failure (poster down, FB token invalid, spend cap) sends an alert and skips the day.
10. Approver log: every action present with ts, user id, story id, text sha256, archive sha256; editing a past line breaks the chain verification (`node gate.mjs verify-log <date>`).
11. Restart `news-gate` at each state: resumes without resending cards or double-posting; restart after 23:59:59 -> EXPIRED; restart earlier resumes the open approval window.
12. `/takedown` produces `takedown.json`, marks ledger, keeps archive, logs the event; a taken-down story does not return within 30 days.
13. Editor notes: valid file shown, stale hash ignored, missing file does not delay the 05:45 request, notes with markup/injection text render as plain text and change no state.
14. Times are correct when the machine zone is UTC+7 or UTC (mock both).
15. Bot token appears in no log, state file, or message; `.env` not in git.
16. Retention doc present, folder ACLs set, caption <= 600 chars with correction contact and no links.
17. Live dry-run on the G7: one real day from 05:00 to a scheduled (not published) post, then one real published day watched by the founder before dara signs off.

## Open questions for the founder (decide before build)
1. Is Claude Desktop installed and left running on the G7? If not, editor pass = P1.
2. Confirm EN-at-launch default (overrides SPEC taglish).
3. Confirm render.p95_min after cody's G7 render timing (it sizes the render timeout only).
4. Confirm the Page id and the live poster install path on the G7; renew the FB Page token if still expired.
5. Accept the single-person correction SLA risk (no backup responder) or name one.

## Model-release slot (6-story episodes)

Production runs `--n 6` (`config/gate.json` `pipeline.n`): 5 regular stories (2 PH + 3 global, or 3 + 3 when no release) plus one dedicated "Model release" story, ordered first and tagged `MODEL RELEASE`. Detection, lists and expiry live in `config/releases.json` (verb + model family in a title, no hype/funding/benchmark terms, and a tier-1 lab feed or 2+ tier<=2 outlets). Global only. Extra releases wait in `data/release-backlog.json` (oldest first, expire after 5 days); an entry leaves it only when written into a draft or when it fails verification for a non-LLM reason (deterministic failures are dropped, not retried; LLM transport errors keep the entry). Stored entries are re-validated against the current sources config on every run. A cut of a 6-story draft (gate subset) keeps the 6-story word band with a relaxed floor (150). Backlog entries are re-fetched and run through the same article fetch, verification, legal gates and Haiku fact-check as any story. No usable release = the 6th slot is the best regular reserve. For n=6 the spoken-word targets are 470-590 (hard 300-670); n<=5 is unchanged (400-500, hard 300-560). Code: `src/releases.mjs`, `gather.json` `release_pool`, `writeStage`. Tests: `test/releases.test.mjs`.

## Tip feed (ranking hint, never a source)

`src/tips.mjs`, `config/tips.json`. Gather reads The AI Daily Brief's machine endpoints (`/agent.json`, `/e/YYYY-MM-DD.json`; robots.txt allows them) through the normal `net.mjs` guards (domain `aidailybrief.ai` only, same-host redirects, robots checked, 1 MB caps, 15 s total, <= 60 nuggets, capped strings). Editions dated within 3 days of the run date (the show skips weekends), at most 2. Nuggets of type `take` are skipped. Its text is copyrighted and has no source URLs, so it is never a story, outlet, citation, caption credit or LLM input: it is matched in memory and dropped; only nugget id + edition date reach `candidates.json` (`tip`), `breakdown.tip` and `run.log.json` (`gather.tips`: editions, nuggets seen/used, boosts, release confirmations, errors).
- Boost: a global cluster built from our own tier 1-2 feeds that names a configured personality (nugget attribution or headline) gets `person_boost`; one that shares >= 2 entities with a nugget headline gets `topic_boost`. One boost per cluster, capped by `max_boost`, at most `max_boosted` clusters per run. Applied after the ledger, tier-3-only and relevance drops, so it can lift a cluster over `min_score` but bypasses no gate and never creates a cluster.
- Releases: a `models` nugget whose headline matches the release title pattern counts as one extra confirmation, so a cluster with ONE tier<=2 outlet title-matching the same model name qualifies (tier-1 lab rule unchanged); the entry carries `tip: {nugget_id, edition_date}`. It still goes through fetch, verification, legal gates and the Haiku fact-check.
- Any failure (network, 404, robots, off-domain redirect, bad JSON/shape, over size, timeout) logs one warning and the run continues without tips. Dry runs fetch but write nothing (tips never write files). `enabled: false` turns it off. Tests: `test/tips.test.mjs`.

Tip feed review fixes: the site's nugget ids are never kept (`<edition date>#<position>` only; backlog `tip` is whitelisted to `{nugget_id <= 40, edition_date}`). `person_boost` and `topic_boost` are 8; topic needs 3 shared entities after `topic_ignore` (company names and generic words never count); hype-penalised clusters get no boost. A tip confirms a release only on the exact model name (`gpt 6` does not confirm `gpt 6 mini`) and a tipped cluster must score >= `min_score` and not be dropped. The release pool is fetched before the regular pool, and only entries that actually made `release_pool` leave the regular pool (queued but not pooled stay regular stories; the backlog still records them). A tip fetch that finishes after the 15 s budget cannot change the result or the log.
