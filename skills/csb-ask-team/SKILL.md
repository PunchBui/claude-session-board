---
name: csb-ask-team
description: "Ask the team to review one of the user's own open GitLab merge requests by posting the board's review request in its Slack review channel, mentioning the review user group, and recording it so the board's Reviewers column shows Asked or Ask again. Use when the user says 'ask team to review', 'ask the team for review', 'ping the team about this MR', or when the board's Ask team to review button needs the same thing from a session. Trigger: /csb-ask-team [merge request url]"
trigger: /csb-ask-team
---

# /csb-ask-team

Post one review request for one merge request, through the board, so the same message, channel and mention are used as by the Ask team to review button and the board remembers it.

The argument is the MR URL (`https://<gitlab host>/<project>/-/merge_requests/<iid>`). With no argument, find the MR of the current branch with `glab mr list --source-branch <branch>` from the repository folder. If there is none or more than one, say so and stop. Use only `glab` for GitLab, never the GitLab MCP tools.

The channel, the user group mention and the message text belong to the board's settings (`data/review-channel.json`, or `REVIEW_SLACK_CHANNEL` and `REVIEW_SLACK_MENTION`). Never post to Slack yourself, never guess a channel or a group, and never type an `@handle` by hand: Slack only notifies a user group through its ID, which the board already holds.

## 1. Check what the board knows

```bash
curl -s http://localhost:4747/api/mrs | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const url=process.argv[1];const mr=[...d.authored,...d.merged??[]].find((m)=>m.url===url);console.log(JSON.stringify({channel:d.reviewChannel,mention:d.reviewMention,afterMs:d.pingAfterMs,found:Boolean(mr),merged:Boolean(mr?.mergedAt),draft:Boolean(mr?.draft),askedAt:mr?.channelPinged??null,reviewers:mr?.reviewers??[]}))' '<mr url>'
```

- Connection refused: the board is not running. Say so and stop; do not post by another route.
- `channel` is null: no review channel is set. Tell the user to press Review channel on the board's Merge requests page, and stop.
- `found` is false: the board only lists the user's own MRs. Say the MR is not one of theirs, or has not been scanned yet (a refresh on the Merge requests page loads it), and stop.
- `merged` is true: only open merge requests can be asked about. Say so and stop.
- `askedAt` is within `afterMs` and the user did not say "again": say when the team was last asked and stop. Posting a second message that soon only adds noise.
- `mention` is null: carry on, and tell the user at the end that nobody was mentioned because no user group is set.

State of the MR (draft, reviewers, approvals, labels) does not matter. Ask even when reviewers are already set.

## 2. Post it

```bash
curl -s -X POST http://localhost:4747/api/mrs/ping-channel \
  -H 'content-type: application/json' -H 'origin: http://localhost:4747' \
  -d '{"url":"<mr url>"}'
```

A `200` with `pingedAt` means the message was posted and recorded. Any other answer carries an `error`: report it as it is. Do not retry on `502`, since the message may or may not have reached Slack; ask the user to check the channel first.

## 3. Report

One short line: the channel, the MR, and that the board now shows Asked. Add the mention note from step 1 when it applies.
