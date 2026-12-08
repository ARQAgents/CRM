# news-gate on the G7: deploy runbook

Everything below runs ON the G7, in a local console or RDP session. Never run `pm2 start` or `pm2 restart` over SSH or any remote shell: the founder does the PM2 steps himself.
Nothing secret travels through git, a Claude session or Telegram. Secrets are typed into `D:\Server\news-gate\.env` on the G7 only.

## Layout

```
D:\Server\news-gate\
  app\       git checkout, code only (repo root = app; the gate is app\Documents\AI Projects\Daily AI News\news)
  .env       secrets (see .env.example). Outside the checkout on purpose: the gate refuses to read a .env inside a git tree.
  data\      ledger.jsonl, llm-spend.json
  out\<date>\ , out\<date>\cut\
  gate\<channel>\<date>.json(.bak), gate\tg-offset.json, gate\.lock
  approvals\<channel>\<date>.jsonl         the approver log (legal record)
  editor\  run\  logs\  dryrun\
```

In the commands below `$NEWS` is `D:\Server\news-gate\app\Documents\AI Projects\Daily AI News\news`.

## 1. First install (once)

```powershell
# code (sparse: only the Daily AI News folder)
git clone --filter=blob:none --sparse https://github.com/ARQAgents/CRM.git D:\Server\news-gate\app
cd D:\Server\news-gate\app
git sparse-checkout set "Documents/AI Projects/Daily AI News"
git fetch --tags
git checkout news-gate-v1          # always a tag, never a moving branch
$NEWS = "D:\Server\news-gate\app\Documents\AI Projects\Daily AI News\news"
cd $NEWS;                          npm ci
cd "$NEWS\..\tts";                 npm ci

# data folders (the gate creates them too, but make them before the ACL step)
mkdir D:\Server\news-gate\data, D:\Server\news-gate\out, D:\Server\news-gate\gate, D:\Server\news-gate\approvals, D:\Server\news-gate\logs

# ACL: only the G7 user (and nobody inherited). Run AFTER the folders exist so new files inherit it.
whoami                                               # prints MACHINE\user
icacls D:\Server\news-gate /inheritance:r /grant:r "MACHINE\user:(OI)(CI)F"
icacls D:\Server\news-gate                           # check: one line, your user
```

Prerequisites to confirm once: `node -v` (20 or newer; the Acer runs 25), `ffmpeg -version`, `pm2 -v`, `D:\Server\models\kokoro` exists.
Avast: if it quarantines Chromium during a render, whitelist `D:\Server\news-gate` and the HyperFrames cache.

## 2. Secrets: `.env`

```powershell
copy "$NEWS\.env.example" D:\Server\news-gate\.env
notepad D:\Server\news-gate\.env
```

Fill in by hand: `TELEGRAM_BOT_TOKEN` (BotFather bot "ARQ News Gate"), `ANTHROPIC_API_KEY` (a dedicated key with a monthly cap set in the Anthropic console), `KOKORO_CACHE`, the five `HC_URL_*` (healthchecks.io: five checks, see section 6).
Then get your Telegram id without typing it:

```powershell
cd $NEWS
node bin/gate.mjs whoami --root D:/Server/news-gate
```

Send any message to the bot from your private chat, then send back the 6-digit code the console prints. Paste the printed `TELEGRAM_APPROVER_ID=<number>` line into `.env`.

## 3. Poster: token health endpoint

The gate holds no Facebook credentials, so it asks the poster whether the Page token works. The poster at `D:\Server\social-poster` (port 3100) needs `GET /api/health/facebook`.

```powershell
cd D:\Server\social-poster
git apply --check "$NEWS\docs\poster-health.patch"   # must print nothing. If it complains, the live server.js differs from the copy the patch was made on: stop and send it to Cody.
git apply "$NEWS\docs\poster-health.patch"
.\restart.ps1                                        # or however you restart the poster
curl.exe -s http://127.0.0.1:3100/api/health/facebook
```

Expected: `{"ok":true,"expires_at":null,"page_id":"..."}` (`expires_at` is a date for tokens that expire). The answer never contains the token. `{"ok":false,...}` = renew the token (`fb-token.mjs`) before anything else.
If this poster already answers `/api/status` with an `fbToken` block, the gate can fall back to it, but it will say so in the preflight log. Apply the patch anyway.
Without a health answer the gate calls the token state "unknown": live mode refuses to run, `--dry-run-day` alerts and continues.

## 4. Measure the render time (blocks live mode, not the dry-run day)

```powershell
$env:KOKORO_CACHE = "D:\Server\models\kokoro"
cd "$NEWS\..\video"
1..5 | ForEach-Object { (Measure-Command { node build.mjs episode.sample.json D:\Server\news-gate\scratch\r$_ --render | Out-Null }).TotalMinutes }
```

Send the five numbers (and the Facebook Page id) to Cody. The p95 goes into `render.p95_min` in `config/gate.json`, `render.measured` becomes `true` and `poster.page_id` is set; that is a commit and a new tag, not a local edit, so `git pull --ff-only` keeps working. The review window is derived from the p95 and the gate refuses to start if it would be under 30 minutes.

## 5. PM2 entry (the founder adds it)

`D:\Server\news-gate\ecosystem.config.cjs`, outside the checkout:

```js
module.exports = {
  apps: [{
    name: "news-gate",
    script: "bin/gate.mjs",
    args: "run --root D:/Server/news-gate --dry-run-day",   // first live day only; remove --dry-run-day for real publishing
    cwd: "D:/Server/news-gate/app/Documents/AI Projects/Daily AI News/news",
    autorestart: true, min_uptime: "30s", max_restarts: 10, restart_delay: 5000,
    kill_timeout: 30000,            // the gate drains the action in flight on stop
    shutdown_with_message: true,    // PM2 on Windows sends no signals; bin/gate.mjs stops on the "shutdown" message
    windowsHide: true, time: true, merge_logs: true,
    out_file: "D:/Server/news-gate/logs/pm2-out.log", error_file: "D:/Server/news-gate/logs/pm2-err.log",
  }],
};
```

```powershell
cd D:\Server\news-gate
pm2 start ecosystem.config.cjs
pm2 save
pm2 logs news-gate --lines 30      # expect {"evt":"started",...}; a refusal prints "news-gate: <reason>" and PM2 retries 10 times
```

A second copy cannot run: the lock file `gate\.lock` holds the pid, and a manual `node bin/gate.mjs run` is refused while PM2's copy lives. Read-only commands (`verify-log`, `whoami`, `purge` dry run) are always allowed.

## 6. healthchecks.io

Five checks, paste each ping URL into `.env`: `HC_URL_PREFLIGHT` (expected daily ~04:55), `HC_URL_DRAFT` (~05:05), `HC_URL_REQUEST` (~05:10), `HC_URL_PUBLISH`, `HC_URL_ALIVE` (every 5 min). Set grace times to 30 minutes except PUBLISH and ALIVE, and send email on failure.

**PUBLISH check (changed: there is no 07:00 slot).** The gate pings it when the post is really published (or "skip:expired" at 23:59:59 when nothing was approved, or /fail on a broken day; a dry-run day pings "dry-run: nothing posted", so a rehearsal never alerts), so the ping can come at any time from about 05:30 to about 01:00 the next night. Set the check to a **Cron schedule `0 7 * * *`, time zone Asia/Manila, grace time 18 hours** (it alerts at 01:00 if the day's ping has not arrived). A plain period works too: period 1 day, grace 18 hours. PREFLIGHT (04:55), DRAFT (~05:05), REQUEST (~05:10) and ALIVE are unchanged.
A day that was skipped on purpose (`/skip`, expired, held, the dry run) sends a success ping whose text starts `skip:` (or `dry-run:`); a broken day sends `/fail`. If Telegram cannot deliver an alert the gate sends `/fail` on the ALIVE check, which emails you.

## 7. Dry-run day, then the real thing

1. Dry-run day: the PM2 entry above, with `--dry-run-day`. Real Telegram, real pipeline, real render, real poster reads; nothing is uploaded or scheduled. At 04:55 the preflight runs; the cards arrive at about 05:05; approve, confirm the cut; the render runs; the day ends with "DRY RUN COMPLETE" right after the would-be post time (render done + 5 min). Check: `node bin/gate.mjs verify-log <date> --root D:/Server/news-gate` prints OK, and `D:\Server\news-gate\logs\*.jsonl`/PM2 log has a `dry_run_would_post` line with the caption.
2. Hold drill against the real poster (the safety net after approval must be proven before the first real day). Needs `$PAGE` (the Page id) and ffmpeg:
   ```powershell
   ffmpeg -y -f lavfi -i color=c=black:s=640x360:d=2 -pix_fmt yuv420p D:\Server\news-gate\scratch\drill.mp4
   $f = (curl.exe -s -X POST http://127.0.0.1:3100/api/upload -H "x-filename: drill.mp4" --data-binary "@D:\Server\news-gate\scratch\drill.mp4" | ConvertFrom-Json).file
   $when = (Get-Date).ToUniversalTime().AddDays(6).ToString("yyyy-MM-ddTHH:mm:ssZ")
   $body = @{ platforms=@("facebook"); caption="drill - delete me"; media=@{file=$f}; page=$PAGE; when=$when } | ConvertTo-Json -Compress
   $post = curl.exe -s -X POST http://127.0.0.1:3100/api/post -H "content-type: application/json" -d $body | ConvertFrom-Json
   curl.exe -s -X DELETE "http://127.0.0.1:3100/api/posts/$($post.id)"
   curl.exe -s http://127.0.0.1:3100/api/posts          # the id must be gone
   ```
   The post is dated 6 days ahead and deleted within seconds. If the list still shows it, delete it in the poster dashboard before closing the console.
3. Real mode: after the dry run looked right, dara has signed off the runbook and retention docs, and the p95 / Page id commit is tagged: deploy (section 8) with `--dry-run-day` removed from `args`. The first real day is watched by the founder.

## 8. Deploys, rollback

**One review round:** the full draft renders while you review (the video arrives in Telegram when done) and the last Approve/Reject cuts and renders by itself; there is no cut tap. If every story is approved, none is red, and the last decision came at least the video's length + 15 s after it was delivered, it posts 5 minutes after the upload (/hold until 1 minute before); otherwise 12 minutes after, with /hold. The approver log's final hash is repeated in each day's SUMMARY message. A failed render is retried once by itself, then the bot says why and `/rerender` tries again (2 a day, before 23:59:59). Logs: `logsender-<date>.log` (the last error line is what Telegram quotes), `out<date>ullendercheck-failed.json` / `heal.json` for check problems and auto-fixes.

**Deploy window: do not deploy between 04:50 and the cards going out (about 05:45), nor while a render or publish is running.** Waiting for the approval is safe to restart (the window stays open until 23:59:59); the safest time is after the day's summary line. A restart at any other time is safe too: state is on disk, the Telegram offset is saved after each handled update, a child already running is picked up by its pid.

```powershell
cd D:\Server\news-gate\app
git fetch --tags
git checkout news-gate-v2
cd $NEWS; npm ci
cd "$NEWS\..\tts"; npm ci
pm2 restart news-gate
pm2 logs news-gate --lines 20
```

Rollback = the same with the previous tag (`git checkout news-gate-v1`, `npm ci`, `pm2 restart news-gate`). Day files carry `"v": 1`; a rollback within v1 reads them fine. Never edit files inside `app\`: a dirty checkout makes the next checkout fail, which is the point.

## 9. Daily glance, and what the founder does when it goes wrong

- Telegram line the moment the day ends (published, expired at 23:59:59, skipped or failed): `SUMMARY <date>: <outcome>... API spend today $x`. There is no fixed 07:30 line any more.
- Healthchecks dashboard green. A red ALIVE = the gate or Telegram polling is down: `pm2 logs news-gate`, then restart outside the deploy window above.
- Wrong post live or a complaint: `docs/takedown-runbook.md`.
- Hold a scheduled post: `/hold` in Telegram until 2 minutes before the post time.
- Retention: the monthly purge only writes `logs\purge-YYYY-MM.jsonl` until `retention.apply` is turned on, see `docs/retention.md`.
