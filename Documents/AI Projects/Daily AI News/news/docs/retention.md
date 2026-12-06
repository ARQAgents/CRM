# Daily AI News: retention policy

Go-live blocker per SPEC-phase2. Owner: the founder. Review: dara.

## What is kept and for how long

| Class | What | Where | Kept |
|---|---|---|---|
| Archive (long) | `episode.json`, `episode.meta.json`, `caption.txt`, `sources.txt`, `sources/` (verbatim source archive per story), `editor-notes.*`, `takedown.json`; the approved cut text `cut/episode.json`, `cut/caption.txt`, `cut/sources.txt`, `cut/meta.json` | `out\<date>\` | **2 years** |
| Approver log | one hash-chained file per day: who approved what, when, text and archive hashes | `approvals\<channel>\<date>.jsonl` | **2 years** |
| Day state | the gate's state file for the day (and its `.bak`) | `gate\<channel>\<date>.json` | **2 years** (it is part of the record of what happened) |
| Editor folder | copy of the review inputs and the editor notes | `editor\<date>\` | **2 years** |
| Media and working files (short) | every `.mp4` (including the render in `cut\`), the render staging folder `cut\render\`, `candidates.json`, `gather.json`, `run.log.json`, the child process logs `logs\pipeline-<date>.log` and `logs\render-<date>.log`, the run records `run\<date>-*.json`, and the poster's uploaded copy of the video | `out\`, `logs\`, `run\`, the poster's uploads folder | **90 days** |

Everything is counted from the day's date (Manila). Nothing else is ever deleted by the purge: a file that is not in the table is left alone (and so is its folder).

**Legal hold.** A day with a `takedown.json` keeps its archive, approver log, state and editor folder until 2 years after the latest takedown request, even if the day itself is older. The archive of a complaint is the defence record: it is never deleted because of the complaint.

## Where it lives

`D:\Server\news-gate` on the G7, folder ACL limited to the G7 user (`icacls`, see `docs/deploy-g7.md`). Not in git, not served by any web server, not synced to a public cloud. A nightly copy to a second local drive is P1 and is not built yet: until it exists, a disk failure loses the record. The poster's own upload copy lives in the poster's `uploads` folder; its purge needs `retention.poster_uploads_dir` set in `config/gate.json` and only removes the exact file name a gate day recorded, nothing else in that folder.

## Personal data

The approver log holds the founder's Telegram user id and first name at the time of each action, and nothing about readers or customers. The bot rejects every other Telegram user and logs only that sender's numeric id, never what they wrote. Article text and source archives are public news content. Complaint intake (`reporter_contact` in `takedown.json`) holds the complainant's contact details, entered by hand; it follows the 2-year class and the legal hold. dara: please confirm this reading.

## The purge job

```powershell
cd $NEWS
node bin/gate.mjs purge --root D:/Server/news-gate             # dry run (the default): prints one JSON line per candidate and a summary
node bin/gate.mjs purge --root D:/Server/news-gate --apply     # deletes exactly those candidates
```

- The daemon runs the same pass once a month, between 03:00 and 04:30 PHT (never inside the 04:50-07:30 window), and writes `logs\purge-YYYY-MM.jsonl`. It only logs while `retention.apply` in `config/gate.json` is `false` (the shipped value). Read the first month's log, then flip it to `true` in a commit and a new tag.
- A delete is refused if the path is outside `D:\Server\news-gate` (or the configured uploads folder). Links and junctions are skipped, never followed.
- The first real deletion cannot happen before the oldest day is 90 days old, so a fresh install purges nothing for 3 months.
