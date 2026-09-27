# OpenMaxx — multi-model subagent setup for OpenCode

Routes each kind of work to the cheapest model that can do it well: paid
models orchestrate, free-tier models search and edit (default model for
unspecified agents: `camelai/auto#max`). The primary agent never touches
code — it forwards every task to `process`; research fans out through
detective, implementation flows through Execution, and every finding lands
on disk via a deterministic tool.

Detective:

<img width="290" height="108" alt="image" src="https://github.com/user-attachments/assets/6422c671-440c-4a8a-88b0-3a79b0efcac3" />

Researching:

<img width="377" height="160" alt="image" src="https://github.com/user-attachments/assets/213e28da-c8ea-4a07-bd7e-42adc7d8fcd8" />

Editing:

<img width="298" height="107" alt="image" src="https://github.com/user-attachments/assets/4485f9ec-571a-4c5f-821a-149fa089a3eb" />

## Quick start

1. Add API keys in `opencode.json`: `agnes-research` + `agnes-execute`
   (https://apihub.agnes-ai.com/v1, separate keys for reads vs writes),
   `hypercharm` (https://hyper.charm.land/v1), `tinyproxy`.
2. Copy this repo over `%USERPROFILE%\.config\opencode\` (Windows).
3. Requires OpenCode V2 (`subagent` tool). Restart opencode after any change.

## Routing

| Role | Model |
|---|---|
| default (unspecified agents) | camelai/auto#max |
| process (primary orchestrator) | hypercharm/deepseek-v4-pro-0813#high |
| detective (research orchestrator) | hypercharm/glm-5.3-flash#high |
| Execution (implementation orchestrator) | hypercharm/deepseek-v4.1-flash#high |
| title (session titles) | hypercharm/gemma-4-26b-a4b-it |
| edit (code edits + builds) | opencode/longcat-2.5-preview-free |
| research (small lookups / fallback) | tinyproxy/mimo-v2.6-flash-free |
| research-worker (parallel lookups) | tinyproxy/mimo-v2.6-flash-free |
| explore (nested lookups) | tinyproxy/meta/muse-spark-1.3-contributor |
| findings saving | write_findings tool (local, zero cost) |

```
Primary                                  forwards the parsed payload to process
  └── process (hypercharm/deepseek-v4-pro-0813#high)   sole orchestrator: only it spawns detective + Execution
      ├── detective (hypercharm/glm-5.3-flash#high)   research orchestrator
      │   └── research-worker (tinyproxy/mimo-v2.6-flash-free)   parallel lookups
      └── Execution (hypercharm/deepseek-v4.1-flash#high)   plans + delegates, cannot edit/shell
          ├── edit (opencode/longcat-2.5-preview-free)   applies edits + builds
          │   └── explore (tinyproxy/meta/muse-spark-1.3-contributor)   nested lookups inside edit
          └── research (tinyproxy/mimo-v2.6-flash-free)   small lookups + fallback gaps
```

Rules that matter: primary never spawns `edit` or `detective` and never
researches itself — its only spawn is `process`. `process` is the sole spawner
of `detective` and `Execution`; `Execution` can't edit — it fans out `edit` and
may spawn `research`; `edit` may spawn `explore`. Workers save findings
to `.opencode-findings/` and return path + one-line summary.

## Proxies (all inline, no extra processes)

- `tinyproxy` (:17300) forwards HyperCharm AND tinyproxy-provider traffic (loopback providers point at 127.0.0.1:17300/v1; `camelai`, `qwenapi` and `airouter` call upstream directly), `agnes-proxy` (:8090)
  rotates Agnes keys. Both forward the Bearer header and route through Sleev
  when its gateway is up, direct otherwise.
- `sleev-gateway` plugin manages the Sleev gateway (:17321, compresses
  history to save tokens). Quirk: the gateway strips leading `/v1` from the
  request path, so `sleeve-base-url` must include `/v1`.

## Layout

```
~/.config/opencode/
├── AGENTS.md            # global instructions (snapshot may lag; the LIVE ~/.config/opencode/AGENTS.md is authoritative)
├── opencode.json        # providers, agents, permissions, MCP servers
├── cli.json             # CLI metadata
├── package.json         # tooling metadata
├── agents/              # process, Execution, research, research-worker, detective, edit, explore, title
├── plugins/            # dir plugins: tinyproxy, mimocode, muse, agnes-proxy, edit-tool-fix, sleev-gateway, mind-automation, grep-fix, rg-fix, task-args-fixer; loose modules: agnes-bridge.js, k2-reasoning-proxy.js, mimo-bridge.js, sse-toolcall-fix.js, zen-bridge.js, zen-responses.js
├── mcp/                 # findings-mcp.cjs (write_findings MCP server, reaches subagents)
├── tools/              # edit-ops.js (batch edits), write.js (schema-safe write)
├── skills/mind-management/ # memory protocol skill
└── instructions/       # AGENTS.md + mind-memory-protocol.md + opencode-v1-v2-setup.md
```

Plugin fixes worth knowing: `edit-tool-fix` fuzzy-matches oldString
(whitespace/line-endings); `rg-fix` normalizes Windows globs to forward
slashes and promotes bare `rg --files path/**` to `--glob`; `grep-fix`
validates regex balance. `sse-toolcall-fix.js` repairs SSE tool-call framing
shared by tinyproxy/agnes-proxy; `zen-responses.js` normalizes Zen-style responses.
Findings also exist as MCP tool `findings_write_findings` because plugin tools don't propagate to subagents.

## Verify

```powershell
opencode agent list
Select-String "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Pattern 'message=stream' |
  Select-String 'agent=edit'
# expect: providerID=opencode modelID=longcat-2.5-preview-free
```

Child (subagent) session titles come VERBATIM from the spawn call's `description` at creation time — there is no auto-retitle, and resume calls never retitle. Always prefix `description` with the type tag so the session tree stays scannable; never tag the primary session itself:

- `[✏️Edit]` — edit
- `[🤖Coordinate]` — Execution
- `[🔎Research]` — research
- `[🕵🏼‍♂️Detective]` — detective
- `[🔎Explore]` — explore
- `[🤖General]` — general

If a spawn went out untagged, fix it retroactively with `tools.opencode.session_rename({ sessionID, title })` — include the real emoji in the title string.

## Data note

Free-tier routing (research, research-worker, explore) runs through the
`tinyproxy` provider; orchestration runs on HyperCharm, edits on the `opencode` provider — review their terms for
training-data policies. Mind MCP memory is optional and off by default.

> **NOTE:** This mirror is a sanitized snapshot: all API keys and Authorization headers are REDACTED placeholders (opencode.json apiKey fields — camelai, hypercharm, tinyproxy included — and plugins/agnes-proxy AGNES_KEYS). No real key values appear anywhere in this repo. Model routing per the live setup: default `camelai/auto#max`; orchestration and titles on HyperCharm; research/explore on the `tinyproxy` provider. Restore real values from ~/.config/opencode when deploying.
