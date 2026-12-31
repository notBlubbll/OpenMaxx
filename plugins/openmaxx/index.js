import { readFile, writeFile, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const roles = new Set(["process", "detective", "coordinator", "general", "research", "research-worker", "edit", "explore", "title"])
const obj = { type: "object", additionalProperties: true }
const method = { input: obj, output: obj }
const rpc = { id: "openmaxx.panel", events: {}, methods: { state: method, change: method } }
const directKey = id => `direct:${id}`
const folder = () => join(process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"), "agents")

async function agent(role) {
  const file = join(folder(), role + ".md")
  const raw = await readFile(file, "utf8")
  const parts = /^(\uFEFF?---\r?\n)([\s\S]*?)(^---\r?$)/m.exec(raw)
  if (!parts || parts.index !== 0) throw Error(`Missing header in ${role}.md`)
  const header = parts[2]
  const model = /^model:[ \t]*(.+)$/m.exec(header)?.[1].trim().replace(/^["']|["']$/g, "") || ""
  async function save(value) {
    const line = value ? `model: ${JSON.stringify(value)}${parts[1].endsWith("\r\n") ? "\r\n" : "\n"}` : ""
    const next = header.includes("model:") && /^model:/m.test(header)
      ? header.replace(/^model:.*\r?\n/m, () => line) : header + line
    const output = parts[1] + next + raw.slice(parts[1].length + header.length)
    if (output === raw) return
    const tmp = file + "." + randomUUID() + ".tmp"
    try {
      await writeFile(tmp, output, { flag: "wx" })
      if (await readFile(file, "utf8") !== raw) throw Error("Agent changed. Refresh first.")
      await rename(tmp, file)
    } finally { await rm(tmp, { force: true }) }
  }
  return { model, save }
}

export default {
  id: "openmaxx",
  async setup(ctx) {
    const store = ctx.storage
    // Agent reload rebuilds the registry but can reuse cached Markdown.
    // Read the same files on each rebuild so the next child sees the edit.
    await ctx.agent.transform(async editor => {
      for (const role of [...roles, "Execution"]) {
        if (!editor.get(role)) continue
        const { model } = await agent(role)
        const [base, variant] = model.split("#")
        const slash = base.indexOf("/")
        editor.update(role, draft => {
          if (!model) delete draft.model
          else draft.model = { providerID: base.slice(0, slash), id: base.slice(slash + 1), ...(variant ? { variant } : {}) }
        })
      }
    })
    async function state({ sessionID }) {
      if (!/^ses_[\w-]+$/.test(sessionID)) throw Error("Select an active session")
      const models = {}, modified = {}
      for (const role of roles) {
        models[role] = (await agent(role)).model
        modified[role] = typeof await store.get(`original:${role}`) === "string"
      }
      return { sessionID, direct: !!await store.get(directKey(sessionID)), models, modified }
    }
    await ctx.session.hook("context", async event => {
      if (!await store.get(directKey(event.sessionID))) return
      delete event.tools.subagent
      delete event.tools.task
      event.system.push({ type: "text", text: "OpenMaxx is OFF for this session. Perform work directly. Skip all delegation instructions and do not create child sessions." })
    })
    await ctx.tool.hook("execute.before", async event => {
      if (!["subagent", "task"].includes(event.tool)) return
      if (await store.get(directKey(event.sessionID))) throw Error("OpenMaxx is off for this session. Work directly.")
    })
    await ctx.rpc.register(rpc, {
      state,
      async change(input) {
        const { sessionID, role, model, direct } = input
        if (!/^ses_[\w-]+$/.test(sessionID)) throw Error("Invalid session")
        if (typeof direct === "boolean") {
          if (direct) await store.set(directKey(sessionID), true)
          else await store.remove(directKey(sessionID))
        } else {
          if (!roles.has(role) || typeof model !== "string" || model.length > 300 ||
              (model && !/^[^/\s#]+\/[^\s#]+(#[^\s#]+)?$/.test(model))) throw Error("Invalid role or model")
          const entry = await agent(role)
          const key = `original:${role}`
          const original = await store.get(key)
          if (model) {
            const [base, effort] = model.split("#")
            const result = await ctx.model.list()
            const models = result.data ?? result.models ?? result
            if (!Array.isArray(models)) throw Error("Unexpected model catalog: " + Object.keys(result).slice(0,5).join(","))
            const m = models.find(item => `${item.providerID}/${item.id}` === base &&
              item.enabled !== false && (!item.type || item.type === "chat"))
            if (!m) throw Error("Model unavailable")
            const variants = m.variants?.length ? m.variants.filter(v => !v.disabled && v.enabled !== false).map(v => v.id) : m.capabilities?.reasoning?.effort || []
            if (effort && !variants.includes(effort)) throw Error("Unsupported reasoning level")
            if (typeof original !== "string") await store.set(key, entry.model)
          } else if (typeof original !== "string") return state(input)
          const target = model || original
          const alias = role === "coordinator" && await agent("Execution")
          await entry.save(target)
          if (alias) await alias.save(target)
          if (!model) await store.remove(key)
          await ctx.agent.reload()
        }
        return state(input)
      },
    })
  },
}
