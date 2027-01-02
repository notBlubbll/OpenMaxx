# OpenMaxx

**Choose a model for each OpenCode agent. Switch delegation off for a single conversation.**

[Install](#install) · [Desktop controls](#desktop-controls) · [Agent defaults](#agent-defaults) · [Troubleshooting](#troubleshooting)

OpenMaxx pairs a set of Markdown agents with an OpenCode Desktop sidebar. You can put a larger model in charge of planning, run focused lookups in parallel on a smaller model, and choose a separate model for edits. Each research report includes source locations so you can check what led to a change.

## Desktop controls

Open **OpenMaxx** in the sidebar or run **OpenMaxx: Agent models** from the command palette.

Click **On · Quickbtn** to hide the sidebar shortcut. To restore it, open the panel from the command palette and click **Off · Quickbtn**. Desktop remembers the choice immediately across sessions.

![OpenMaxx sidebar showing the agent hierarchy, model selections, reasoning levels, and Tools buttons](openmaxx-sidebar.png)

Changes stay in a draft for the selected session in this window. A dot marks each edited role. **Save** applies the draft to this session. **Abort** discards it. Switching sessions keeps each draft separate until you close the window. Favorites and recent choices update immediately.

| Control | What changes | Scope |
|---|---|---|
| **Sync ↓** | Replace the draft with the latest global settings. Save to clear session overrides, or Abort to keep the previously saved session settings. | Global → session |
| **Sync session** | Appears above the scrolling list when running subagents differ from the displayed models or reasoning levels. Drafts preview mismatches. Save or abort before switching. | Running subagents in the current main session, including the one you’re viewing |
| **Make default** | Enabled only when the displayed models, reasoning, tool selections or orchestration differ from global defaults. Select it before Save to publish those changes. Other sessions keep explicit overrides. | Session → global |
| **Orchestration** | Off removes the delegation tools from subsequent model calls. Turn it back on to restore the workflow. | Current session |
| **Inject prompt** | Send a one-time reminder to follow the OpenMaxx workflow. Main sessions route work through Process; subagents get their own role instructions. Delivered before the next model call without waking an idle session. Requires orchestration enabled and saved. | Selected session only |
| **Model picker** | Search by name, ID or provider. Star a model to pin it above recent choices. | Future uses of that role |
| **Reasoning bar** | Open the same picker and choose a level along the bottom. Click the active level again for the provider default. | Future uses of that role |
| **Inherit parent model** | Use the adjacent reasoning dropdown to inherit the parent’s level or require an exact variant ID from the enabled chat catalog. | Re-evaluated for each parent at spawn or sync |
| **Tools** | Expand a role to check individual tool groups. Use **All**, **None** or **Defaults**, then **Save**. Both Research Worker rows share one selection. | Session, or global with Make default |
| **Reset** | Clear a session override. When everything matches global defaults, open a model picker and choose **Restore original default** to stage a previously saved original model. | One role |
| **Refresh** | Read the agent files and model catalog again. | Current panel |

For example, open **Research worker**, search for `savant`, choose **SubQ Savant 1.5**, select **low**, then click **Save**. New workers launched from the session or its children use the override. To reuse it globally, click **Make default → Save**. The plugin writes `model: "subq/subq-savant-1.5#low"` in `agents/research-worker.md` and reloads the agent registry. The prompt body and shared `AGENTS.md` stay intact.

**Sync session** keeps the main session’s model unchanged. Even from a nested agent, it checks the entire main session tree. OpenMaxx checks activity again on click and skips idle, completed and archived sessions. The open agent uses the settings shown in the panel. Other agents use their spawning parent’s saved role settings. Roles set to inherit follow their parent’s model. A switch leaves in-flight responses alone, and you can retry failed switches.

For example, set **General → Inherit parent model → high** and save. A parent using `max` will spawn General on the same provider and model with `high`. If that model only offers `xhigh`, OpenMaxx reports the missing `high` variant and stops the spawn. Sync skips that agent and can still update compatible agents. Choose **Inherit parent reasoning** to follow the parent’s level again.

Turning off orchestration leaves running children alone. Session settings, inherited reasoning defaults and the default orchestration switch use OpenCode plugin storage. Fixed model defaults live in the Markdown files.

Tool choices also use plugin storage. Unchecking a group hides the corresponding tools and blocks direct calls. Checking a group leaves OpenCode's existing permissions in force. This controls tool names, not every possible action: for example, Shell can still write files when Edit files is off. Code Mode controls `execute` and its integrations together. Title generation may have no tools available. Keep Delegate enabled for agents that need workers.

### Local reply time

OpenMaxx shows the reply’s local time, including seconds, at the right end of the model and token statistics row. The clock follows the system locale.

**With model statistics**

![Reply time of 3:57:50 PM aligned with the model, duration and token rate](reply-time-after.png)

**With statistics hidden**

![Reply time of 3:57:50 PM aligned with the copy button](reply-time-compact.png)

### Default tool access

![Process Tools panel with Read files, Delegate, and Ask user checked out of eleven tool groups](openmaxx-tools.png)

| Role | Enabled groups |
|---|---|
| Process | Read files, delegate, ask user, findings |
| Detective | Read and search files, delegate, findings |
| Coordinator / Execution | Read and search files, delegate |
| Research | Read and search files, web, delegate, skills, findings |
| Research worker | Read and search files, web, findings |
| Edit | Read, search and edit files, shell, skills, findings |
| Explore | Read and search files |
| General | All groups except image generation |
| Title | None |

These defaults apply to the eleven managed groups. Explicit session settings take precedence over saved global settings, which take precedence over this table. **All** is an explicit choice. **Defaults** restores the current global selection for a role. Tools from other plugins outside these groups follow OpenCode permissions.

## How a task moves through OpenMaxx

```mermaid
flowchart TD
    A[Primary session] -->|Direct mode or simple question| B[Answer directly]
    A -->|Delegate| P[Process]
    P --> D[Detective]
    D --> W[Research workers]
    W -->|Source excerpts and locations| D
    D -->|Findings| P
    P -->|Implementation needed| C[Coordinator]
    C --> R[Research a missing detail]
    R -->|Independent lookups| W
    W -->|Focused findings| R
    C --> E[Edit and verify]
    E -->|Changes and tests| C
    C -->|Results| P
```

Detective can delegate only to `research-worker`, `research` and `explore`. Research can delegate only to `research-worker`. Explore and Research Worker cannot delegate. The server checks new calls and resumes, even when **Tools → All** is selected. These roles cannot call General or supply a model override.

Detective consolidates the evidence and returns it to its caller. A direct request from the main session gets the consolidated answer there. For implementation, Process passes the findings to Coordinator (Execution). Detective and Research share the same Research Worker settings in both sidebar rows.

Independent edits can run together. Changes to the same file stay with one editor. Research and edit reports live under `.opencode-findings/` in the working directory. The primary session can answer a read-only request without starting an edit.

## Agent defaults

| Agent | Provider | Model | Reasoning |
|---|---|---|---|
| [Process](agents/process.md) | Coralbricks | GLM 5.4 AV | max |
| [Detective](agents/detective.md) | Coralbricks | Qwen4 35B A3B AV | max |
| [Coordinator](agents/coordinator.md) | Coralbricks | DeepSeek V4.1 Flash AV | high |
| [Research](agents/research.md) | SubQ | Savant 1.5 | high |
| [Research worker](agents/research-worker.md) | SubQ | Savant 1.5 | low |
| [Edit](agents/edit.md) | SubQ | Savant 1.5 | high |
| [General](agents/general.md) | Parent session | Inherited, e.g. GPT-6.3 Astra | Inherited |
| [Explore](agents/explore.md) | Parent session | Inherited | Inherited |
| [Title](agents/title.md) | Coralbricks | DeepSeek V4.1 Flash AV | Provider default |

AV means *Abliterated Value*. `Execution` is the legacy name for `coordinator`; the sidebar updates both files together.

## Install

Use OpenCode V2 with Desktop plugin support and Node.js. Back up your global OpenCode configuration first. The default directory is `~/.config/opencode` (`%USERPROFILE%\.config\opencode` on Windows).

> [!IMPORTANT]
> Merge [opencode.example.json](opencode.example.json) into your global `opencode.json`. Replace `C:/Users/YOU/...` with the actual absolute path. Keep existing plugins, permissions and credentials. OpenMaxx uses OpenCode's built-in plugin host and Node's standard library; no `npm install` is required.

1. Copy the [agent files](agents/) into the global `agents/` directory. Merge the **OpenMaxx delegation** section of [AGENTS.md](AGENTS.md) into your global `AGENTS.md`. Remove duplicate JSON definitions for these roles and old instructions that force one model on every child.
2. Connect SubQ and your primary provider in OpenCode. For the supplied Coralbricks IDs, set up [coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy) on `127.0.0.1:17332` and merge `providers.coralbricks` from the example if needed. Alternatively, select models you already have access to.
3. Copy [plugins/openmaxx](plugins/openmaxx/) into your global `plugins/` directory and [findings-mcp.cjs](mcp/findings-mcp.cjs) into `mcp/`. Merge these entries into your configuration, replacing the example paths with absolute paths on the machine running OpenCode:

```json
{
  "plugins": ["C:/Users/YOU/.config/opencode/plugins/openmaxx"],
  "experimental": { "subagent_depth": 4 },
  "mcp": {
    "servers": {
      "write": {
        "type": "local",
        "command": ["node", "C:/Users/YOU/.config/opencode/mcp/findings-mcp.cjs"],
        "codemode": false
      }
    }
  }
}
```

4. Run `/reload`, open a session and check the sidebar. Try **“Trace where the app loads its configuration. Include file and line references. Make no changes.”** Compare the session tree with orchestration on and off.

Reports are local by default. To enable the optional Mind mirror, set `MIND_REPO` to the Mind checkout containing `src/mind.ts` and make Bun available on `PATH` or set `BUN_EXE`.

**Upgrading an older install?** The [previous snapshot](https://github.com/notBlubbll/OpenMaxx/tree/9b23851efd7eefdba79fddb529680b37fcd6981f) contains the standalone provider bridges, tool workarounds, Mind automation and old CLI settings. OpenMaxx itself does not depend on them. Keep any that your other workflows use.

## Troubleshooting

- **A model is missing:** check the provider connection, then refresh. The picker lists enabled chat models.
- **No reasoning bar:** select a model first. Models without advertised variants have no explicit level to select.
- **A selection appears stale:** check the `model:` line in `agents/<role>.md`, run `/reload`, and start a fresh child. Project configuration and explicit spawn overrides can change the effective model.
- **The sidebar cannot connect:** confirm the server and GUI files come from the same plugin version. The GUI uses OpenCode's `server-rpc` capability.

### Development

Run `node --test tests/openmaxx.test.mjs` from the repository root. The tests use temporary agent files and a simulated Desktop host. No provider credentials are needed.

The [server plugin](plugins/openmaxx/index.js) handles file changes and session controls. The [Desktop panel](plugins/openmaxx/gui/init.js) reads the active model catalog. [OpenCode's agent documentation](https://opencode.ai/docs/agents/) explains Markdown frontmatter and inheritance.
