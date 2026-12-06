# Daily AI News: correction and takedown runbook

Status: final text for go-live. dara's sign-off is still required before the first real publish. Go-live blocker per SPEC-phase2. Owner: the founder (single responder, no backup; accepted risk, noted for dara).

## 1. How a complaint reaches you

- Every caption ends with `Corrections: ryan@arqagents.com` (added by the caption template, link-free, caption stays at or under 600 characters).
- Also the Facebook Page Messenger inbox.
- Put the same address in the Page About section before the first real publish.

## 2. Clock

| Complaint type | Acknowledge | Act |
|---|---|---|
| Credible complaint about a named person or company (defamation, privacy, wrong allegation) | within 24 h | **Remove the post within 4 h of reading it. Investigate afterwards.** |
| Factual error with no harm to a person | within 24 h | Correct within 24 h |

Credible means: a named person or company says the story is false, private, or harmful, and you cannot disprove it in a few minutes. When unsure, remove first.

## 3. Remove

1. Facebook Page: open the post and delete it. A 4-story video cannot be edited partly; the whole post goes. The poster only removes its own record, it never deletes from Facebook.
2. In the Telegram chat with the gate bot: `/takedown <YYYY-MM-DD> <short reason>`. The bot:
   - writes `out/<date>/takedown.json` (`requested_at`, `story_ids`, `reason`, `removed_at`, `announced_at`; reporter contact is filled by hand),
   - marks the stories `taken_down` in the ledger (blocked, they never run again),
   - marks the day `TAKEN_DOWN` when that is safe (see the replies below),
   - appends a `takedown` line to the approver log,
   - **keeps the archive**: `episode.json`, `episode.meta.json`, `sources/`, `caption.txt`, `sources.txt`, the approver log. The archive is the good-faith record. Never delete it because of a complaint.
   What the bot replies, and what you do about it:
   - "scheduled post deleted, day marked TAKEN_DOWN": the post was still scheduled; the gate deleted it in the poster and checked it is gone. Nothing was ever on Facebook.
   - "day marked TAKEN_DOWN": it was already published (or held). Delete the post on the Facebook Page yourself (step 1).
   - "day NOT marked: the post goes live within 2 minutes or already has": too late for the poster. Delete it on Facebook now. The ledger block is already in place.
   - "day NOT marked: the post may be live": the day is PUBLISH_UNKNOWN. Look at the Page, delete the post if it is there, then send /confirm-published or /confirm-not-published.
   - "day NOT marked: the scheduled post could not be verified as deleted": open the poster dashboard and delete the scheduled post yourself.
   - "Nothing found for <date>": wrong date; the ledger was not touched.
   The stories are blocked in the ledger before anything else happens, so they cannot come back whatever the reply says.
3. Fill in `removed_at` and `reporter_contact` in `takedown.json` by hand (P1 adds buttons for this).

## 4. Correct

After removal, post a plain-text correction on the Page (poster dashboard): the date, what was wrong, one sentence. Do not repost the original story. Record the correction text and time in `takedown.json` (`announced_at`).

## 5. Reply

Reply to the complainant: removed, what you did, when. No argument, no admission beyond the facts. Keep their message.

## 6. Review

Add one line to `docs/corrections-log.md`: date, what slipped through, which control should have caught it (allegation word list, private-name check, wire detection, human review).
Two takedowns within 30 days: stop publishing and review the gate and the word lists (dara, prue) before the next publish.

## 7. If the gate or Telegram is down

Everything above except the `/takedown` step works by hand. Delete the post on Facebook first. Run `/takedown` when the bot is back; the ledger block is what stops the story returning, so do not skip it. If the whole G7 is unreachable, the story can still return the next morning only if the pipeline runs, so also send `/skip` as soon as the bot is back, or stop the PM2 app (`pm2 stop news-gate`, locally) until the block is in.

## 8. Checklist (copy per incident)

- [ ] Read at: ____ (clock starts)
- [ ] Post removed on Facebook at: ____ (within 4 h for person-harm)
- [ ] `/takedown` run, `takedown.json` filled in
- [ ] Complainant answered at: ____
- [ ] Correction posted at: ____
- [ ] `docs/corrections-log.md` line added
