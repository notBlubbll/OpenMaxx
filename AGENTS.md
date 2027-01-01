# OpenMaxx delegation

For research, implementation and multi-step tasks, the primary agent delegates to `process`. If OpenMaxx is switched off for this session or the subagent tool is unavailable, work directly. Answer simple questions directly.

- `process` sends investigations to `detective` and passes the findings to `coordinator` for implementation.
- `detective` delegates only to `research-worker`, `research` or `explore`. It returns consolidated evidence to its caller, including the main session when called directly. Process passes implementation tasks to Coordinator.
- `coordinator` assigns disjoint changes to `edit` and calls `research` for missing details. `Execution` is a compatibility alias for `coordinator`.
- `research` handles focused questions and can share `research-worker` with `detective`. Research workers do not delegate further.
- Outside the research branch, `general` handles independent tasks using the parent model by default. Workers follow their assigned role and never route back to `process`.

Use the native `subagent` tool with `agent`, a descriptive `description` and a self-contained `prompt`. Match the tag to the agent, regardless of task. For example, use `[⚡ Process] Verify SQL test availability` for Process and `[🔎 Research] Trace config loading` for Research. Omit `model` to use the configured role. Only use `sessionID` to resume a real child session. Respect disabled tools and avoid recursive delegation.

Keep related edits together. Parallelize independent tasks, with at most ten calls per batch and four levels of nesting. Verify results before reporting completion.

Save reports with `write_findings` using an absolute `path` under the project's `.opencode-findings` directory and a Markdown `body`. Include file:line citations and short source excerpts. Return the path and a one-line summary. Never include secrets.
