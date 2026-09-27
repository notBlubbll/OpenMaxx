# task_id RULE additions

## Files updated

| File | Change |
|---|---|
| `C:\Users\User\.config\opencode\agents\explore.md` | Added task_id RULE after line 12 (first body paragraph). explore.md was the only agent with `task: summarizer: allow` that was missing the rule. |
| `C:\Users\User\.config\opencode\agents\edit.md` | Added task_id RULE after line 13 (first body paragraph). edit.md has `task: {}` (cannot spawn) — added for consistency per instructions. |
| `C:\Users\User\AppData\Local\Temp\opencode-repo\agents\edit.md` | Added task_id RULE after line 12 (first body paragraph). Same reasoning as LIVE copy. |

## Files NOT changed (rule already present)

- `coordinator.md` — rule present at line 17 (LIVE & REPO)
- `detective.md` — rule present at line 16 (LIVE & REPO)
- `research.md` — rule present at line 15 (LIVE & REPO)

## Files skipped

- `summarizer.md` — `task: {}`, cannot spawn subagents, no rule needed
- `title.md` — no task permission, no rule needed

## REPO copy note

`C:\Users\User\AppData\Local\Temp\opencode-repo\agents\explore.md` does **not exist** in the repo. Only LIVE had it.

## Build agent

No `build.md` exists in either:
- `C:\Users\User\.config\opencode\agents\`
- `C:\Users\User\AppData\Local\Temp\opencode-repo\agents\`

Build is configured only via `opencode.json`.
