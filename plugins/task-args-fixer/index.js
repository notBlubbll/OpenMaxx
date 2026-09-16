// task-args-fixer — OpenCode V2.
// Guarantees a non-empty `description` on every `subagent` spawn.
// Missing or empty-string descriptions are replaced with a deterministic
// placeholder so SchemaError(Missing key at ["description"]) can never abort
// a spawn. Backstop for prompt hardening — not a substitute for it.
//
// Key facts (proven by the sibling edit-tool-fix / grep-fix plugins):
//  - Hook surface is `ctx.tool.hook("execute.before", cb)`; the event carries
//    { tool, input }.
//  - In-place mutation of `input` is NOT enough: the handler MUST reassign
//    `event.input = { ...input }` for the change to propagate to the runtime.
//  - The tool is exposed as both "subagent" (V2 config/prompt name) and "task"
//    (internal wire name), so both are matched.

const TOOL_NAMES = new Set(["subagent", "task"]);
const PLACEHOLDER = "subagent task";

const TAG_PREFIX = {
  edit: "[✏️Edit] ",
  coordinator: "[🤖Coordinate] ",
  research: "[🔎Research] ",
  detective: "[🕵🏼‍♂️Detective] ",
  explore: "[🔎Explore] ",
};

export default {
  id: "task-args-fixer",
  async setup(ctx) {
    if (!ctx || !ctx.tool || typeof ctx.tool.hook !== "function") return;

    await ctx.tool.hook("execute.before", async (event) => {
      if (!event || !TOOL_NAMES.has(event.tool)) return;

      const input = event.input || {};
      const raw = typeof input.description === "string" ? input.description.trim() : "";

      if (raw.length === 0) {
        const agentName = typeof input.agent === "string" ? input.agent : "";
        const prefix = TAG_PREFIX[agentName];
        input.description = prefix ? prefix + "auto task" : "[auto] " + PLACEHOLDER;
        // Propagate mutations back to the runtime (required - see header).
        event.input = { ...input };
        console.log(
          "[task-args-fixer] injected placeholder description for " +
            event.tool +
            " (agent=" + (agentName || "unknown") + ")"
        );
      }
    });

    console.log("[task-args-fixer] execute.before hook registered (subagent description fallback active)");
  },
};
