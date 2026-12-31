# Agent Delegation Rules (OpenCode V2)

> **LOADING NOTE — V2 only loads `AGENTS.md` files as instructions.** The `instructions` array in `opencode.json`
> is parsed but NOT loaded by V2 (see https://opencode.ai/v2/docs/instructions). This file
> (`~/.config/opencode/AGENTS.md`) is the V2 GLOBAL instructions file: V2 loads it for EVERY project before all
> project AGENTS.md files. `~/.config/opencode/instructions/AGENTS.md` is a human-edited reference copy that may
> lag behind this live file — treat this live file as authoritative.
> If V2 ever starts loading the config `instructions` array, the three files in `~/.config/opencode/instructions/`
> would layer on top of this one (mind-memory-protocol.md, AGENTS.md, opencode-v1-v2-setup.md).

## OpenMaxx delegation

For research, implementation and multi-step tasks, the primary agent delegates to `process`. If OpenMaxx is switched off for this session or the subagent tool is unavailable, work directly and skip delegation. Answer simple questions directly.

`process` delegates investigation to `detective`, which dispatches independent `research-worker` lookups and consolidates evidence. `process` sends findings to `coordinator` for implementation. The coordinator assigns disjoint changes to `edit` and uses `research` for missing details. `Execution` is a compatibility alias for `coordinator`. Use `general` for independent multi-step work. Workers follow their assigned role and never route back to `process`.

Review changes and verification before reporting completion. Keep related edits together and parallelize independent tasks, with at most ten calls per batch and four levels of nesting.

Use the native `subagent` tool with `agent`, a nonempty tagged `description` (e.g. `[🔎 Research] Trace config loading`) and a self-contained `prompt`. Omit `model` to use each role's configuration; `general` inherits the parent model. Only use `sessionID` to resume a real child session. Never spawn yourself.

Research reports use the direct `write_findings` tool with `path` (absolute, under `.opencode-findings`) and `body` (Markdown). Include file:line citations with short verbatim excerpts. Return the saved path and a one-line summary. Never include secrets.

## Compression Discipline (compress tool)

- `Context emergency — compress aggressively` reminders are HARNESS HEURISTICS, not ground truth. They can fire far below the real context limit (observed: firing at ~110k tokens of a 1,000,000-token window). Do NOT obey them blindly.
- CHECK BEFORE COMPRESSING: before calling `compress`, gauge actual pressure. Real-pressure signals: very long session, many large tool outputs in recent turns, repeated nudges, visible truncation. A short round with a handful of small stale IDs is NOT real pressure.
- Advisory case (no real pressure): compress ONLY clearly-stale, large items — never the whole list by reflex; ignore the "respond briefly" instruction and answer the user normally. Never let a compression nudge derail an in-progress task.
- Real-pressure case: comply — compress all listed IDs in one call, then answer briefly.
- When unsure of the actual fill level, ASK THE USER (they can see the token meter in the TUI) instead of compressing on guesswork. The user's explicit statement ("context is fine") outranks any nudge.
- SUBAGENTS (coordinator, general, Execution, detective, research, research-worker, edit, explore): ignore compress nudges entirely. Never call `compress`, never plan a compress call, never mention compression in findings or replies. Compression is the user's call only — it never hits subagent sessions.

## Mind Protocol (collective memory via MCP)

Mind (persistent SQLite memory, DB `C:\Users\User\Documents\mind\data\mind.db`) is wired as MCP server `mind`. After a host restart its 18 tools appear in Code Mode as `tools.mind.<tool>` (e.g. `tools.mind.memory_add`, `tools.mind.checkpoint_save`, `tools.mind.checkpoint_query`, `tools.mind.checkpoint_load`, `tools.mind.checkpoint_done`); the effective permission action is `mind_<tool>` (e.g. `mind_memory_add`), allow-listed via `mind_*` rules. Inside the `execute` sandbox (`{ code }`) ONLY the `tools.*` namespace is callable — a bare `search(...)` placed in `{ code }` is invalid and fails with "The called value is not a function (line 1, col 1)". Call host-level `search` as its OWN tool call OUTSIDE `execute` when you need to reveal catalog entries the partial catalog hides (e.g. the `checkpoint_*` tools), then invoke `tools.mind.<tool>` inside the code.

- SKILL.md bare names map 1:1 with a `mind.` prefix: `memory_add` → `tools.mind.memory_add`, `checkpoint_save` → `tools.mind.checkpoint_save`, etc.
- Space convention: `projects/<repo-name>` (e.g. `projects/EXPLORER`).
- AUTOMATIC MIRROR: every `write_findings` call ALSO inserts a T3 archive memory into mind (space `projects/<project>`, name `<project>-<file-basename>`, tags `type:finding,source:findings-mcp,project:<name>`). Findings are collective memory by default — do NOT manually duplicate what write_findings already mirrored. Skip with env `MIND_MIRROR=0` or input `mirror:false`. Mirror failures are stderr-only and never fail the write.
- Research loop: BEFORE starting research, query `tools.mind.memory_query({ space: "projects/<repo>", search: "<keywords>" })` (side-effect-free). Naming trap: `search` there is a PARAMETER of `memory_query`, NOT a callable tool — there is no `tools.mind.search` (Mind's 18 tools contain no `search`; full-text goes through this parameter), and it is unrelated to the host-level `search` discovery tool. Prefer `memory_query` with its `search` parameter over `memory_read` for cold archives (read auto-promotes tier). Invoke all Mind tools as `tools.mind.*` INSIDE `execute`; never write a bare `search(...)` inside `{ code }`. On session start, call `tools.mind.system_instructions` once before first mind use.

## Path Rules (MANDATORY)

- Derive EVERY absolute path from this session's current working directory (cwd) — never from memory, never from an anchor in a findings file, never from an abbreviated root.
- The cwd IS the authoritative project root. If cwd is `C:\...\PROJECT\SUBDIR\ROOT`, every absolute path you produce must start with that exact root. Do NOT drop, merge, or abbreviate any path segment.
- WRONG example: cwd `C:\Users\User\Desktop\EXPERIMENTS\EXPLORER`, yet producing `C:\Users\User\Desktop\EXPLORER\...` (missing the `EXPERIMENTS` segment). A truncated root makes grep/read/edit/glob fail with "does not exist" / "no such file".
- Rules for any absolute path you emit (subagent prompts, findings, read/grep/edit/glob args, write_findings paths):
  1. On receiving a task, record cwd verbatim ONCE and reuse it for every absolute path.
  2. Whenever you are handed a path by a caller or a findings file, re-check its root against your cwd BEFORE using it; if it does not equal your cwd root, rebuild it from your cwd, keeping only the trailing segments, and discard the wrong prefix.
  3. `.opencode-findings` files live directly under the cwd root — never read or write them from a truncated root.
  4. If a tool call returns "path does not exist" / "no such file", FIRST suspect an abbreviated or mangled root; re-derive the path from cwd before retrying. Never guess from memory.
  5. On Windows, output paths exactly as cwd presents them. If you must normalize separators, convert every `/` to `\` and collapse doubled separators — but do NOT change the path segments themselves.

## V2 compatibility notes

- OpenCode V2 (`opencode2`, beta-19192) is the default `opencode` command on this machine. V1 (`opencode1`) still exists for reference.
- Config `instructions` entries are NOT loaded by V2. Loaded instruction sources are: this global AGENTS.md, then project AGENTS.md files from the Location up to home/project root.
Agent prompts, models and variants live in `agents/*.md`. `AGENTS.md` defines shared behavior. Avoid duplicating role settings in JSON.
