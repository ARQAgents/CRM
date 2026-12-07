# Daily AI News Phase 2 architecture (aris)

This overrides SPEC-phase2 where they conflict. **[EXP]** marks decisions that are expensive to reverse. Everything else is cheap.

## Decisions

| # | Decision | Cost |
|---|---|---|
| D1 | One PM2 app, `news-gate`, with an internal 30 s tick loop. No cron apps and no PM2 `cron_restart`. | **[EXP]** |
| D2 | The scheduler is level-triggered. Each tick runs a pure function `decide(dayState, now, config)` against the Manila clock and the persisted state. There are no `setTimeout`s to 05:00, so reboots and missed runs resolve themselves. | **[EXP]** |
| D3 | State is per-day JSON with a single writer and atomic writes (tmp, fsync, rename, keep `.bak`). I rejected SQLite: it needs a native addon build on Windows under Avast, and the state is one day with one writer. If both the file and `.bak` fail to parse, the day goes to `CORRUPT`, the gate alerts and does nothing. | moderate |
| D4 | Every side effect follows intent, effect, result. The intent is persisted first. On restart the gate verifies externally before acting. | **[EXP]** |
| D5 | Approvals bind to content hashes, not message ids. Each story has a `story_sha`. The re-assembled cut has a `cut_sha`. The approver log needs `draft_episode_sha` and `cut_sha` as separate fields. SPEC's single `episode_sha256` is ambiguous, and the log is a legal record. | **[EXP]** |
| D6 | The editor pass is a strict-schema `notes.json` file. Whatever produces it can be swapped. | cheap |
| D7 | Deploy is `git pull` on the G7. Secrets live in `.env` on the G7 only. | cheap |

## Layout on the G7

```
D:\Server\news-gate\
  app\       git checkout (news/, video/, tts/). Code only.
  .env       TELEGRAM_BOT_TOKEN, TELEGRAM_APPROVER_ID, ANTHROPIC_API_KEY, HC_URL_*
  data\      ledger.jsonl, llm-spend.json   (--data-dir)
  out\<date>\ and out\<date>\cut\            (--out-dir)
  gate\<date>.json, gate\<date>.json.bak, gate\tg-offset.json, gate\.lock
  approvals\<date>.jsonl
  editor\<date>\in\, editor\<date>\notes.json
  logs\
```

- The news CLI already accepts `--data-dir` and `--out-dir`, so no new path plumbing is needed.
- The pipeline and render run as spawned child processes, with an argv array and no shell.
- A timeout must kill the whole process tree with `taskkill /T /F`. `child.kill()` leaves Chromium and ffmpeg orphaned on Windows.
- Children get an env allowlist. The render child gets no secrets. The pipeline child gets only `ANTHROPIC_API_KEY`.

## Scheduling

- Schedule math uses `Intl` with `timeZone: Asia/Manila` and a fixed +08:00 offset, in one function. Test it with the machine zone mocked to UTC and UTC+7.
- Every action has a `notBefore` and a `notAfter`. Outside that window the result is skip and alert, never catch up.
- If no state exists for today and it is past 05:30 (a reboot, say), set `SKIPPED_MISSED_START` and alert. Do not start a late pipeline.
- `RENDERING` with a dead pid: restart the render once if it is before `renderDeadline`, otherwise `RENDER_FAILED`.
- At most one action is in flight at a time. The lock file also stops a manual `node gate.mjs` from mutating state while the bot runs. Read-only subcommands (`verify-log`, `whoami`) are exempt.

## State

- The day file holds: `phase`, `phase_started_at`, `lang`, `run_id`, `draft{episode_sha, meta_sha}`, per-story `{status, story_sha, card_msg_ids, nonce, red.wait_until}`, `cut{cut_sha, msg_id, nonce, approved_at}`, `render{pid, mp4_sha}`, `publish{intent_at, upload_file, poster_post_id, when, caption_sha, result}`, `editor{notes_sha}` and `tg.request_sent_at`.
- The transition table is data, and `transition()` throws on any move not in it.
- The Telegram `getUpdates` offset is saved after the update is handled. Handlers are idempotent, so a crash just replays harmlessly.

## Telegram bot

- **Transport:** long-poll `getUpdates` with plain `fetch`, no bot framework, and exponential backoff to 60 s.
- **Auth, before any parsing:** `from.id`, `chat.id` and `chat.type == private` must all match the approver. Anything else is dropped and logged by id only.
- **Callback data:** `v1:<act>:<sid6>:<vh6>:<n4>`. The gate checks the sender, that the `message_id` matches the recorded `card_msg_ids`, that `vh6` matches the current `story_sha`, that the nonce matches, and that the story and day state allow the action. Every callback gets an `answerCallbackQuery`.
- **Spec correction on signing:** do not build HMAC signing. Telegram already authenticates the sender, so a forger would have to be the approver or hold the bot token. The sender allowlist, state checks, `vh` and nonce are the real replay protection. The cut-approve nonce is single use.
- **Red typed confirm:**
  - Accept only a private-chat text message, sent after the wait began, within 10 min and before the end of the gate day (23:59:59 PHT), that exactly equals `APPROVE RED <sid6>`.
  - Only one red wait can be active at a time.
  - Use 6 characters of the story id, not 4. A wrong-story approval is the one error you can't undo, and the extra characters cost nothing.
  - Log the typed text.
- **Send path:**
  - Plain text only. Strip control and bidi characters from article-derived strings. Split at 3,800 characters.
  - Retry 3 times, and store the message id only after a successful send.
  - `/pending` re-sends with new nonces, so old buttons die.
  - Node's fetch errors can embed the URL, and the URL contains the bot token. Scrub error messages and test for this (acceptance criterion 15).

## Idempotency table

| Effect | Recovery |
|---|---|
| Pipeline run | Child dead and no `episode.json`: `SKIPPED_PIPELINE`. `episode.json` and drafted ledger rows present: go to `DRAFTED`. Never re-run. |
| Cards | If `request_sent_at` is set, never auto-resend. After a partial send, send only the missing cards. |
| Cut re-assembly | Deterministic. Recompute and compare `cut_sha`. A mismatch refuses. |
| Render | Write `render.tmp.mp4`, then rename. Skip if the final file exists with the recorded sha. |
| Poster upload | Persist the returned `file` immediately and reuse it on restart. |
| Poster `POST /api/post` | The poster has no idempotency key, so this is the dangerous step. Before POSTing, `GET /api/posts` and look for a live post with the same `when` and `caption_sha`. If one exists, adopt its id. If the GET is unreachable, do not POST. Alert instead. |
| `/hold` | `DELETE`, then `GET` to confirm it is gone, then `HELD`. |
| Ledger mark | A pure state set, so safe to repeat. |

I added one check that SPEC lacks. `recheck_lead_min` (5) before the scheduled post time the gate re-fetches the poster post and checks it is still `scheduled`, the `when` is right, and the media matches the recorded mp4. On any mismatch it deletes the post and alerts.

## Render and publish

1. A new `assemble-subset` writes `out/<date>/cut/{episode.json, caption.txt, sources.txt, meta.json}` and never touches the draft files. The draft stays as evidence of what the cards showed.
2. Message C is built from the `cut/` files, so the approved text is exactly what gets rendered.
3. Render runs `node video/build.mjs cut/episode.json out/<date>/cut --render` with `KOKORO_CACHE` set. Re-hash `cut/episode.json` before spawning and again before upload.
4. Upload and schedule per the spec. The caption is re-hashed against what message C showed.
5. Poll the poster every 30 s from the scheduled post time until `publish_grace_min` (30) later. Mark the ledger published only on `done`.
6. **SUPERSEDED (Dec 2026): there is no approval cutoff and no fixed publish time; see SPEC-phase2.md, Daily timeline. Approval is open until 23:59:59, render starts at the cut approval (an approval older than `render.max_age_h` is asked for again), and the post time is set after the upload: upload done + `publish.lead_min` (12, at least 10). The text below is the original design.** **Timing is derived, not hardcoded:** `cutoff = publishAt - renderP95 - 5 (upload) - 10 (safety)`. At startup the gate asserts the review window (request time to cutoff) is at least 30 min, and refuses to start otherwise. If the window is too short, move `publishAt` later. Do not shorten the review.

## Editor pass (P1)

- **Input:** after `DRAFTED`, the gate copies the review inputs to `editor/<date>/in/` and drops a `READY` file. The Desktop task works only in `editor/`.
- **Output and validation:**
  - The gate polls for `notes.json` until 05:40, then proceeds regardless.
  - Validation uses a hand-written schema check, 5 notes per story, 300 characters per note, a file under 64 KB, `episode_sha` matching, and control and bidi characters stripped. It is rendered as plain text.
  - If the file fails any check or is late, the card says "Editor pass: not received". Late notes are ignored.
- **Bot behaviour:** the bot never feeds notes to an LLM and never lets them change state. The notes hash goes in the log.
- **Flag:** Claude Desktop runs as the same Windows user, so "cannot write state" is policy, not enforcement. It also reads untrusted article text. Mitigations: the copy-in folder, the gate re-hashing everything it consumes before render and publish, and restricting the task to `editor/` with no connectors.
- **Recommendation:** a no-tools Sonnet call from the gate, using the same schema and the existing spend ledger, is safer and removes the "is Desktop running" failure mode. Build the file contract first. Swapping the producer later is about an hour of work.

## Observability

- Healthchecks.io gets distinct pings for `preflight`, `draft`, `request_sent` and `publish`, plus a 5-min `alive` ping from the tick loop.
- A deliberately skipped day pings success with `skipped:<reason>`, so skipped and broken look different.
- Alerts go to Telegram. If Telegram is down, a `/fail` ping on healthchecks.io emails you as the independent channel.
- Logs are JSON lines. They never contain the token or text from non-approvers.
- A summary line gives the day's outcome and the API spend, sent once when the day reaches a terminal state (a later /retry or /confirm-* outcome comes as an `UPDATE` line).

## Security boundaries

- **Gate:** state, approvals, `out/`, `editor/`, the poster on :3100, Telegram and healthchecks. It has no Facebook credentials. It passes the Anthropic key only to the pipeline child.
- **Pipeline child:** `out/`, `data/`, Anthropic, and the RSS and article hosts. It has no Telegram token and no poster access.
- **Render child:** `out/<date>/cut` and the Kokoro cache only.
- **Poster:** the Facebook token and its own store.
- **Editor producer:** `editor/` only.
- **Poster auth:** any local process can call the poster API, because it has no auth. I'm accepting that for the MVP. dara should see it.
- **Env check:** at startup the gate fails if `.env` sits inside the repo tree.
- **Hash chain limits:** the chain only detects edits. Someone with disk write access can recompute it. As a cheap off-box anchor, send the chain head hash to Telegram with every final result message. Add this to P0.

## Deployment and secrets

- **Code:** `git clone` once into `D:\Server\news-gate\app`. Updates are `git pull --ff-only` plus `npm ci`, then you run `pm2 restart news-gate` locally. Never run `pm2 start` over SSH. Deploy from a tag, such as `news-gate-vX`, so rollback is a checkout.
- **Deploy window:** don't deploy between 04:50 and the cards going out, nor while a render or publish runs (waiting for approval is safe to restart). This goes in the runbook.
- **Secrets:** you type them into `D:\Server\news-gate\.env` on the G7, and `gate.mjs whoami` helps with the approver id. Commit only `.env.example`, which has names and no values. Nothing travels via git, Claude sessions or Telegram.
- **Anthropic key:** use a dedicated key with a monthly cap in the Anthropic console. The in-code spend cap is the second layer.
- **ACL:** run `icacls D:\Server\news-gate /inheritance:r /grant:r "<g7user>:(OI)(CI)F"`.
- **Avast:** everything is Node, with no PowerShell. Whitelist the folder if Chromium gets quarantined.

## Spec items that are wrong or over-scoped

1. **Callback HMAC.** If SPEC meant signing, skip it (see the Telegram section). Keep the nonce and state checks.
2. **`<id4>` for the red confirm.** Use 6 characters.
3. **Ambiguous `episode_sha256`.** Split it into draft and cut hashes now, per D5.
4. **Ledger semantics collide.** Today `rejected` means free again, but SPEC needs human-rejected stories blocked for 30 days, and takedowns blocked too.
   - Add `blocked` (counts as seen for 30 days) and `taken_down` states.
   - Update `STATES`, `validRow`, `seenRows` and add `markStory`.
   - Expired or skipped days keep using `rejected`.
   - The change is additive and old rows stay valid.
5. **The review window is thin.** Cards went out at 05:45 with a 06:15 cutoff in the first design (30 minutes to review up to 4 legally sensitive stories from a phone at dawn: the real risk of lost days). Resolved: cards go out as soon as `DRAFTED` (editor notes wait until 05:40 only) and the approval has no cutoff, only the 23:59:59 expiry.
6. **Hardcoded 30 min render budget and 06:15 cutoff.** Resolved: the render timeout is `p95_min + safety_min` from the render start; there is no cutoff.
7. **FB token preflight.** The gate has no Facebook credentials, so it can only ask the poster. Confirm the poster can report token health. If it can't, add a small debug_token endpoint to the poster. Without it, a dead token surfaces at the post time, after approval. Add the pre-publish re-check too.
8. **`/takedown` bot flow.** P0 is `/takedown <date>` writing `takedown.json`, marking the ledger and logging the event. The checklist buttons move to P1. The runbook document protects you more than the bot does.
9. **`--force` on gate days.** Remove it. The only path is `/skip`, then a manual `news run --force` outside gate hours.
10. **`/hold` is the only safety net after approval,** so test it against the real poster before anything else touches Facebook.
11. **Purge job.** Make it a subcommand, `gate.mjs purge --dry-run`, called monthly from the tick loop. Don't add a second PM2 app.
12. **SPEC.md still defaults to Taglish.** The gate must always pass `--lang` explicitly from `config/gate.json`.
13. **Channel-keyed paths.** Use `gate/<channel>/<date>.json` with `channel=arq-en` from day one. That's cheap now and expensive later if you add a second language or Page.

## Build order for cody

Steps 1 to 8 need no G7, no network and no Facebook, so do them on the Acer.

0. **Measure on the G7:**
   - Time 5 renders of the 4-story sample with `KOKORO_CACHE` set, and record p95 in `config/gate.json`.
   - Confirm the poster install path, the Page id, the token-health endpoint and the post result shape.
1. `lib/time.mjs` with Manila helpers and the `decide()` skeleton. Test under mocked UTC and UTC+7.
2. `lib/state.mjs` with atomic save, `.bak`, `CORRUPT` fail-closed, the transition table and the lock. Test a kill mid-write.
3. `lib/approvals.mjs` with the hash chain and `verify-log`. Test that editing a line breaks the chain.
4. Ledger additions: `blocked`, `taken_down`, `markStory`. Test that old rows still validate.
5. `assemble-subset`: pure, uses `validate()` with the relaxed 300-word floor. Test 4 to 3 stories, 4 to 2 refused, and the bridge dropped when one region remains.
6. `lib/tg.mjs` with fetch, token redaction, long-poll against a fake server, the auth filter and `whoami`.
7. Pure card and message builders, the sanitiser and splitter. Include red and private-name fixtures.
8. Callback and typed-confirm handlers. Test stale `vh`, wrong nonce, wrong message, other sender and an expired red wait.
9. Wire the gate loop to a stub pipeline, a stub renderer and a fake poster server. Run a full day under a mocked clock, restarting at every state (acceptance 5, 7, 8, 11).
10. Real pipeline and render children (tree kill, timeout, tmp then rename, sha check). Dry-run on the G7 with real Telegram and a fake poster.
11. Poster client: upload, pre-check, schedule, poll, `/hold`, the pre-publish re-check. First real test is a throwaway post scheduled and then held, never published.
12. Preflight, healthchecks, alerts and the end-of-day summary.
13. Minimal `/takedown`, `docs/takedown-runbook.md`, the retention doc, the ACL script, `.env.example`, the deploy runbook and the PM2 entry (you start it).
14. G7 dry-run day through to `SCHEDULED` (acceptance 17a). Then one watched real publish (17b). dara signs off.
15. P1, in this order:
    1. Editor notes reader.
    2. Editor producer.
    3. Preview video.
    4. Nightly backup.
    5. Purge job.
    6. Takedown checklist buttons.
    7. Taglish flip.

## Scale note

This is one Page with one approver, so "5 to 500 clients" doesn't apply. The first thing to break is the human review window, not the code.