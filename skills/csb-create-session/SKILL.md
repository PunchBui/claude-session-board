---
name: csb-create-session
description: "Start a new board session in the Claude Session Board (the local app on http://localhost:4747, repo ~/repos/claude-session-board) from the current conversation: a fresh `claude` run in a project folder with a self-contained first prompt, shown in Focus. Use when the user says 'create a new csb session to ...', 'start a new board session for ...', 'open a session to investigate/fix/review ...', or wants a task handed to its own session without leaving this one. Trigger: /csb-create-session <what the new session should do, and where>"
trigger: /csb-create-session
---

# /csb-create-session

Starts one new board session through the board's local API and reports its id. The new session knows nothing about this conversation, so the first prompt is the whole handoff.

## 1. Work out the inputs

| Field | Rule |
|---|---|
| `prompt` | The complete first message for the new session (see "Write the prompt"). Max 8000 characters. `/clear`, `/reset` and `/new` are refused; a skill or command is fine, written as `/skill-name args`. |
| `folder` | Absolute path of an existing folder. Resolve a project name against `~/repos/<name>`; with none given, use the current working directory. If it is ambiguous or missing, ask once. |
| `model` | Optional: `fable`, `opus`, `sonnet`, `haiku` or a full model name. |
| `effort` | Optional: `low`, `medium`, `high`, `xhigh`, `max`. |
| `permissionMode` | Optional: `default`, `manual`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`. |
| `chrome` | Optional: `"on"` only when the task needs Claude in Chrome. |
| `focus` | Optional, default true: the session is starred into Focus. Send `false` to start it without starring. |

Leave `model`, `effort` and `permissionMode` unset unless the user asked or the task clearly needs one: the board's defaults are then used. Read them with `curl -s http://localhost:4747/api/new-defaults`. For an investigation the user wants kept read-only, prefer `permissionMode` `plan` over relying on the prompt alone, and say so in the reply.

Ask only for what is missing and cannot be inferred. Do not ask the user to confirm values they already gave.

If the prompt starts with a slash command, check it exists for that folder first, because a typo would run as plain text:

```bash
curl -s "http://localhost:4747/api/commands?folder=<url-encoded folder>" | python3 -c "import sys,json;print([i['name'] for i in json.load(sys.stdin)['items']])"
```

## 2. Write the prompt

State, in this order, everything the new session needs and nothing it can look up faster itself:

1. The goal in one sentence, and whether it is investigate-only, fix, or review. Name what it must not do without asking: commit, push, post comments, change labels, start pipelines, edit files.
2. Links and ids: merge request, note, ticket, pipeline, job, branch, commit. Give the exact command or tool to read each one.
3. What is already established in this conversation, with the evidence, and what is already ruled out, so it does not redo it.
4. The questions to answer, numbered, and the shape of the answer wanted (a short ranked list with evidence, a recommendation, a stop for a decision).
5. Rules that apply there: the repository's own instructions are read automatically from the folder, so only add the ones that matter for this task or that you learned the hard way in this conversation.

Never put tokens, passwords, cookies or private keys in the prompt. Do not paste large logs; give the path or the command that fetches them.

## 3. Create it

The board rejects POSTs without a same-origin header, so always send `Origin`. Build the JSON with Python so quotes and newlines in the prompt are safe:

```bash
python3 - <<'PY'
import json, urllib.request
body = {
  "folder": "/Users/you/repos/project",
  "prompt": open("/tmp/new-session-prompt.txt").read(),
}
req = urllib.request.Request("http://localhost:4747/api/new-session", json.dumps(body).encode(),
  {"content-type": "application/json", "origin": "http://localhost:4747"})
try:
    r = json.load(urllib.request.urlopen(req))
    print("started", r["id"], r["run"]["state"])
except urllib.error.HTTPError as e:
    print(e.code, e.read().decode())
PY
```

Write the prompt to a file first (for example `/tmp/new-session-prompt.txt`) and read it from there. Add `"model"`, `"effort"`, `"permissionMode"`, `"chrome": "on"` or `"focus": false` to `body` only when needed.

- `403 forbidden`: the `Origin` header is missing or wrong.
- `400` with a message: bad folder, empty or too long prompt, blocked command, or an invalid model, effort or permission mode. Fix the input and retry once; if it still fails, report the message.
- `409`: the board already keeps 200 sessions and none can be cleared. Tell the user to remove some from Focus.
- Connection refused: the board is not running. Start it with `launchctl kickstart -k gui/$(id -u)/com.user.claude-session-board` (or `npm start` in `~/repos/claude-session-board`) and retry.

## 4. Verify and report

```bash
curl -s http://localhost:4747/api/sessions -H 'Sec-Fetch-Site: same-origin' | python3 -c "import sys,json;[print(s['id'],'|',s['title'],'|',s['cwd']) for s in json.load(sys.stdin) if s['id']=='<id>']"
```

Reply in a few lines: the session id, the folder, the model, effort and permission mode it runs with (the defaults if none were set), that it is running and visible on the board at http://localhost:4747 (in Focus unless `focus` was false), and what the prompt asked it to do and not do.

## Notes

- Each call starts a real session with its own cost. Do not create one to "test" the skill, and do not create a second one for the same task unless the user asks.
- This skill only starts the session. Follow its progress and answer its questions on the board; do not poll it from here.
- To run something later or on a repeat, use `/csb-create-schedule` instead.
- To message a session that already exists, use the board's prompt box or `POST /api/prompt`, not this skill.
