import { readFile, writeFile, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const roles = new Set(["process", "detective", "coordinator", "general", "research", "research-worker", "edit", "explore", "title"])
const obj = { type: "object", additionalProperties: true }
const method = { input: obj, output: obj }
const rpc = { id: "openmaxx.panel", events: {}, methods: { state: method, save: method } }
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
    const next = /^model:/m.test(header)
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
      const models = {}, originals = {}
      for (const role of roles) {
        models[role] = (await agent(role)).model
        const original = await store.get(`original:${role}`)
        if (typeof original === "string") originals[role] = original
      }
      return { sessionID, direct: !!await store.get(directKey(sessionID)), models, originals }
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
    let saving = false
    async function apply(input) {
        const { sessionID, changes = {}, direct, expected } = input
        const before = await state({ sessionID })
        if (typeof direct === "boolean" && expected?.direct !== before.direct) throw Error("Session changed. Abort and refresh.")
        const files = [], settings = []
        const result = Object.keys(changes).length ? await ctx.model.list() : []
        const models = result.data ?? result.models ?? result
        for (const [role, model] of Object.entries(changes)) {
          if (!roles.has(role) || typeof model !== "string" || model.length > 300 ||
              (model && !/^[^/\s#]+\/[^\s#]+(#[^\s#]+)?$/.test(model))) throw Error("Invalid role or model")
          const entry = await agent(role)
          if (expected?.models?.[role] !== entry.model) throw Error(`${role} changed. Abort and refresh.`)
          const key = `original:${role}`
          const original = before.originals[role]
          if (model) {
            const [base, effort] = model.split("#")
            if (!Array.isArray(models)) throw Error("Unexpected model catalog: " + Object.keys(result).slice(0,5).join(","))
            const m = models.find(item => `${item.providerID}/${item.id}` === base &&
              item.enabled !== false && (!item.type || item.type === "chat"))
            if (!m) throw Error("Model unavailable")
            const variants = m.variants?.length ? m.variants.filter(v => !v.disabled && v.enabled !== false).map(v => v.id) : m.capabilities?.reasoning?.effort || []
            if (effort && !variants.includes(effort)) throw Error("Unsupported reasoning level")
            if (typeof original !== "string") settings.push([key, entry.model])
          } else {
            if (typeof original !== "string" || original !== expected?.originals?.[role]) throw Error("Reset target changed. Abort and refresh.")
            settings.push([key, undefined])
          }
          const target = model || original
          files.push([role, entry, target])
          if (role === "coordinator") files.push(["Execution", await agent("Execution"), target])
        }
        if (typeof direct === "boolean") settings.push([directKey(sessionID), direct || undefined])
        const undo = []
        const set = (key, value) => value === undefined ? store.remove(key) : store.set(key, value)
        try {
          for (const [role, entry, target] of files) {
            await entry.save(target)
            undo.push(async () => {
              const current = await agent(role)
              if (current.model !== target) throw Error("Concurrent change")
              await current.save(entry.model)
            })
          }
          for (const [key, value] of settings) {
            const old = await store.get(key)
            await set(key, value)
            undo.push(() => set(key, old))
          }
          if (files.length) await ctx.agent.reload()
          return await state(input)
        } catch (error) {
          let failed = false
          for (const restore of undo.reverse()) {
            try { await restore() } catch { failed = true }
          }
          if (files.length) await ctx.agent.reload()
          if (failed) throw Error("Rollback incomplete. Check the agent files before retrying.")
          throw error
        }
    }
    await ctx.rpc.register(rpc, {
      state,
      async save(input) {
        if (saving) return { error: "Another save is in progress." }
        saving = true
        try { return await apply(input) }
        catch (error) { return { error: error.message } }
        finally { saving = false }
      },
    })
  },
}
