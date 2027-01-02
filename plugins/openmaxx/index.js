import { readFile, writeFile, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const roles = new Set(["process", "detective", "coordinator", "general", "research", "research-worker", "edit", "explore", "title"])
const tags = {
  process: "⚡ Process", detective: "🕵️ Detective", coordinator: "🤖 Coordinator",
  Execution: "🤖 Execution", general: "🤖 General", research: "🔎 Research",
  "research-worker": "🔎 Research Worker", edit: "✏️ Edit", explore: "🔎 Explore",
}
const rolePrefix = /^\s*\[\s*(?:\p{Extended_Pictographic}\uFE0F?\s*)?(?:process|detective|coordinator|execution|general|research(?:[ -]?worker)?|edit|explore)\s*\]\s*/iu
const roleIcon = /^(?:[⚡🤖🔎🔍✏]|🕵\uFE0F?(?:\u200D[♀♂])?)\uFE0F?\s*/u
function taskLabel(description) {
  let label = description.trim()
  while (label) {
    const next = label.replace(rolePrefix, "").replace(roleIcon, "")
    if (next === label) break
    label = next
  }
  return label
}
const obj = { type: "object", additionalProperties: true }
const method = { input: obj, output: obj }
const rpc = { id: "openmaxx.panel", events: {}, methods: { state: method, save: method, sessionModels: method, inject: method } }
const reminders = {
  process: "Coordinate the task. Send investigation to detective. For implementation, pass consolidated evidence to coordinator. Return verified results to the main session.",
  detective: "Split independent lookups among research-worker agents. Consolidate their evidence and return it to your caller.",
  coordinator: "Assign disjoint edits to edit agents, ask research for missing evidence, then review and return verification to your caller.",
  research: "Investigate the assigned question read-only and return evidence to your caller.",
  "research-worker": "Complete the assigned read-only lookup and return evidence to your caller.",
  explore: "Locate the requested code and return references to your caller.",
  edit: "Make only the assigned changes, verify them and report results to your caller.",
  general: "Complete only your assigned independent task and return the result to your caller.",
}
function orchestrationPrompt(info) {
  const role = info.agent === "Execution" ? "coordinator" : info.agent
  const instruction = reminders[role] || "Stay within your assigned role and return findings to your caller."
  const routing = info.parentID || roles.has(role)
    ? `You are the ${role || "assigned"} agent. ${instruction} ${delegationRule(role)} Do not spawn process or yourself.`
    : "You are the main orchestrator. Route research, implementation and multi-step work through process only. Reuse an existing Process for this task; create one only if needed. Process sends investigations to detective and implementation to coordinator. Review the results and report to the user. Do not independently implement delegated work or spawn downstream workers yourself. Answer simple questions directly."
  return `[OpenMaxx orchestration reminder] ${routing} Preserve the current request, constraints and progress. Check existing work before delegating; never duplicate active or completed tasks. Use native subagent calls with configured models and respect tool permissions. If blocked, report the gap. This reminder adds no new task.`
}
function modelRef(value) {
  const [base, variant] = value.split("#")
  const slash = base.indexOf("/")
  if (slash < 1 || slash === base.length - 1) throw Error("Invalid configured model")
  return { providerID: base.slice(0, slash), id: base.slice(slash + 1), ...(variant ? { variant } : {}) }
}
const matches = (a, b) => a?.providerID === b.providerID && a?.id === b.id && (a?.variant || "") === (b.variant || "")
const inherited = value => value === "inherit" || value.startsWith("inherit#")
const chat = m => m.enabled !== false && (!m.type || m.type === "chat")
const variants = m => m.variants?.length
  ? m.variants.filter(v => !v.disabled && v.enabled !== false).map(v => v.id)
  : m.capabilities?.reasoning?.effort || []
const inheritKey = role => `inherit:${role}`
const researchChildren = new Map([
  ["detective", ["research-worker", "research", "explore"]],
  ["research", ["research-worker"]],
  ["research-worker", []],
  ["explore", []],
])
function delegationRule(caller) {
  const children = researchChildren.get(caller)
  if (!children) return ""
  const rule = children.length
    ? `Delegate only to ${children.join(", ")}. Omit model overrides.`
    : "Do not delegate further."
  return `${caller}: ${rule} Never call general. Consolidate findings and return them to your caller for any implementation.`
}
const directKey = id => `direct:${id}`
const overridesKey = id => `roles:${id}`
const globalDirect = "default:direct"
const toolKey = id => `tools:${id}`
const toolGroups = {
  "Read files": ["read"],
  "Search files": ["grep", "glob", "list", "lsp"],
  "Edit files": ["edit", "write", "patch", "apply_patch", "multiedit"],
  "Shell": ["shell", "bash"],
  "Web": ["websearch", "webfetch", "codesearch"],
  "Delegate": ["subagent", "task"],
  "Code Mode": ["execute"],
  "Skills": ["skill"],
  "Ask user": ["question"],
  "Findings": ["write_findings"],
  "Image generation": ["prism_generate_image"],
}
const groups = Object.keys(toolGroups)
// Stored settings are lists of disabled groups. An explicit [] means All.
const allowed = {
  process: ["Read files", "Delegate", "Ask user", "Findings"],
  detective: ["Read files", "Search files", "Delegate", "Findings"],
  coordinator: ["Read files", "Search files", "Delegate"],
  research: ["Read files", "Search files", "Web", "Delegate", "Skills", "Findings"],
  "research-worker": ["Read files", "Search files", "Web", "Findings"],
  edit: ["Read files", "Search files", "Edit files", "Shell", "Skills", "Findings"],
  explore: ["Read files", "Search files"],
  general: ["Read files", "Search files", "Edit files", "Shell", "Web", "Delegate", "Code Mode", "Skills", "Ask user", "Findings"],
  title: [],
}
const roleDefaults = Object.fromEntries([...roles].map(role => [
  role, groups.filter(group => !allowed[role].includes(group)),
]))
const toolGroup = new Map(Object.entries(toolGroups).flatMap(([group, names]) => names.map(name => [name, group])))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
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
    async function catalog() {
      const result = await ctx.model.list()
      const models = result.data ?? result.models ?? result
      if (!Array.isArray(models)) throw Error("Unexpected model catalog")
      return models.filter(chat)
    }
    async function resolve(value, parent, getModels = catalog) {
      if (!value) return parent
      if (!inherited(value)) return modelRef(value)
      if (!parent?.providerID || !parent.id) throw Error("Cannot inherit without a parent model")
      const effort = value.split("#")[1]
      if (!effort) return parent
      const m = (await getModels()).find(m => m.providerID === parent.providerID && m.id === parent.id)
      if (!m || !variants(m).includes(effort)) {
        const error = Error(`${parent.providerID}/${parent.id} has no exact '${effort}' variant. Choose another level or inherit reasoning.`)
        error.reason = "unsupported-variant"
        error.available = m ? variants(m) : []
        throw error
      }
      return { providerID: parent.providerID, id: parent.id, variant: effort }
    }
    async function selection(sessionID, role) {
      const local = (await overrides(sessionID))[role]
      const value = local || await store.get(inheritKey(role))
      if (!value || (!local && (await agent(role)).model)) return
      if (!inherited(value)) return modelRef(value)
      const result = await ctx.session.get({ sessionID })
      return resolve(value, (result.data ?? result).model)
    }
    // Agent reload rebuilds the registry but can reuse cached Markdown.
    // Read the same files on each rebuild so the next child sees the edit.
    await ctx.agent.transform(async editor => {
      for (const role of [...roles, "Execution"]) {
        if (!editor.get(role)) continue
        const { model } = await agent(role)
        editor.update(role, draft => {
          if (!model) delete draft.model
          else draft.model = modelRef(model)
        })
      }
    })
    const parents = new Map()
    async function overrides(sessionID, key = overridesKey) {
      const merged = {}
      let id = sessionID
      for (let depth = 0; id && depth <= 4; depth++) {
        const values = await store.get(key(id))
        for (const [role, value] of Object.entries(values || {})) {
          if (roles.has(role) && !(role in merged)) merged[role] = value
        }
        if (values?.followGlobal) break
        if (!parents.has(id)) {
          try {
            const result = await ctx.session.get({ sessionID: id })
            const info = result.data ?? result
            parents.set(id, info.parentID || info.parentId || null)
          } catch { break }
        }
        id = parents.get(id)
      }
      return Object.fromEntries(Object.entries(merged).filter(([, value]) => value))
    }
    const isDirect = async id => (await store.get(directKey(id))) ?? !!await store.get(globalDirect)
    const toolDefaults = async () => ({ ...roleDefaults, ...await store.get("default:tools") })
    const disabled = async (id, name) => {
      const role = name === "Execution" ? "coordinator" : name
      if (!roles.has(role)) return []
      return (await overrides(id, toolKey))[role] ?? (await toolDefaults())[role]
    }
    async function state({ sessionID }) {
      if (!/^ses_[\w-]+$/.test(sessionID)) throw Error("Select an active session")
      const models = {}, originals = {}
      for (const role of roles) {
        models[role] = (await agent(role)).model || await store.get(inheritKey(role)) || ""
        const original = await store.get(`original:${role}`)
        if (typeof original === "string") originals[role] = original
      }
      const local = await overrides(sessionID)
      const defaultTools = await toolDefaults()
      const tools = { ...defaultTools, ...await overrides(sessionID, toolKey) }
      return { sessionID, direct: await isDirect(sessionID), defaultDirect: !!await store.get(globalDirect),
        defaults: models, models: { ...models, ...local }, originals, local, groups, tools, defaultTools }
    }
    // A role is selected by its spawning parent. Inheriting grandchildren
    // follow the parent's planned model, even when both need a switch.
    async function sessionModels({ sessionID, running, apply = false, expected, preview }) {
      // Desktop gets the live process list from /api/session/active. Never
      // infer activity from historical timestamps alone after a restart.
      const active = new Set(Array.isArray(running) ? running : [])
      if (!active.size) return { sessionID, count: 0 }
      const busy = child => active.has(child.id) && child.time?.busy > (child.time?.idle ?? 0)
      const { models, defaults } = await state({ sessionID })
      // Draft values are for display only. Writes always use saved settings.
      if (!apply && preview) {
        for (const role of roles) if (typeof preview[role] === "string") models[role] = preview[role]
      }
      if (apply && [...roles].some(role => expected?.[role] !== models[role]))
        throw Error("Configuration changed. Refresh before syncing.")
      const result = await ctx.session.get({ sessionID })
      let root = result.data ?? result
      if (root.id !== sessionID || root.time?.archived) throw Error("Select an active session")
      // Desktop can route directly to a running worker. Only the actual
      // main session is exempt from model changes.
      const path = new Map([[sessionID, root]])
      while (root.parentID) {
        const id = root.parentID
        if (path.has(id)) throw Error("Invalid session ancestry")
        const parent = await ctx.session.get({ sessionID: id })
        root = parent.data ?? parent
        if (root.id !== id || root.time?.archived) throw Error("Cannot resolve main session")
        path.set(id, root)
      }
      if (active.size === 1 && active.has(root.id)) return { sessionID, count: 0 }
      // Follow running sessions up to their parents. Long-lived sessions may
      // have thousands of idle descendants; never scan those on a timer.
      const children = new Map()
      const linked = new Set()
      for (const id of active) {
        let current = id
        while (current && current !== root.id && !linked.has(current)) {
          linked.add(current)
          let info = path.get(current)
          if (!info) {
            try {
              const result = await ctx.session.get({ sessionID: current })
              info = result.data ?? result
            } catch { break } // A session may disappear between list and get.
          }
          if (info.id !== current || !info.parentID || info.time?.archived) break
          if (!children.has(info.parentID)) children.set(info.parentID, [])
          children.get(info.parentID).push(info)
          current = info.parentID
        }
      }
      const config = root.id === sessionID ? models : { ...defaults, ...await overrides(root.id) }
      const queue = [{ id: root.id, model: root.model, config }]
      const changes = []
      const blocked = []
      let registry
      const getModels = () => registry ??= catalog()
      for (const parent of queue) {
          for (const child of children.get(parent.id) || []) {
            const role = child.agent === "Execution" ? "coordinator" : child.agent
            const setting = child.id === sessionID ? models[role] : parent.config[role]
            let target = child.model
            if (busy(child) && roles.has(role)) {
              try { target = await resolve(setting, parent.model, getModels) }
              catch (error) {
                if (error.reason !== "unsupported-variant") throw error
                blocked.push({ role, level: setting.split("#")[1], model: parent.model.id, available: error.available })
              }
            }
            if (target && !matches(child.model, target)) changes.push({ child, model: target })
            const local = await store.get(overridesKey(child.id))
            const config = { ...(local?.followGlobal ? defaults : parent.config) }
            for (const key of Object.keys(local || {})) {
              if (roles.has(key)) config[key] = local[key] || defaults[key]
            }
            queue.push({ id: child.id, model: target, config })
          }
      }
      const issues = blocked.length ? { blocked } : {}
      if (!apply) return { sessionID, count: changes.length + blocked.length, ...issues }
      let failed = 0, updated = 0
      for (const { child, model } of changes) {
        try {
          const result = await ctx.session.get({ sessionID: child.id })
          const latest = result.data ?? result
          if (!busy(latest) || latest.time.archived || latest.time.busy !== child.time.busy ||
              latest.parentID !== child.parentID || latest.agent !== child.agent || matches(latest.model, model)) continue
          await ctx.session.switchModel({ sessionID: child.id, model })
          updated++
        }
        catch { failed++ }
      }
      return { sessionID, count: failed + blocked.length, updated, ...issues }
    }
    await ctx.session.hook("context", async event => {
      const blocked = await disabled(event.sessionID, event.agent)
      for (const name of Object.keys(event.tools)) {
        if (blocked.includes(toolGroup.get(name))) delete event.tools[name]
      }
      if (blocked.length) event.system.push({ type: "text", text: `OpenMaxx disabled these tool groups for this role: ${blocked.join(", ")}. Respect these restrictions. If a required tool is unavailable, report the limitation.` })
      const rule = delegationRule(event.agent)
      if (rule) event.system.push({ type: "text", text: rule })
      if (!await isDirect(event.sessionID) && researchChildren.get(event.agent)?.length !== 0) return
      delete event.tools.subagent
      delete event.tools.task
      if (researchChildren.get(event.agent)?.length === 0) return
      event.system.push({ type: "text", text: "OpenMaxx is OFF for this session. Perform work directly. Skip all delegation instructions and do not create child sessions." })
    })
    await ctx.tool.hook("execute.before", async event => {
      const group = toolGroup.get(event.tool)
      let caller = event.agent
      if (group) {
        if (!caller && event.sessionID && ctx.session.get) {
          const result = await ctx.session.get({ sessionID: event.sessionID })
          caller = (result.data ?? result).agent
        }
        if ((await disabled(event.sessionID, caller)).includes(group)) throw Error(`${group} disabled for ${caller} by OpenMaxx`)
      }
      if (!["subagent", "task"].includes(event.tool)) return
      if (await isDirect(event.sessionID)) throw Error("OpenMaxx is off for this session. Work directly.")
      const input = event.input || {}
      const children = researchChildren.get(caller)
      if (children) {
        const target = input.agent ?? input.subagent_type
        if (!children.includes(target) || (input.subagent_type && input.subagent_type !== target) || input.model)
          throw Error(delegationRule(caller))
        if (input.sessionID) {
          const result = await ctx.session.get({ sessionID: input.sessionID })
          const child = result.data ?? result
          if (child.parentID !== event.sessionID || child.agent !== target)
            throw Error(`Resume only your own matching child. ${delegationRule(caller)}`)
        }
      }
      if (input.sessionID) return
      const agentID = input.agent ?? input.subagent_type
      const role = agentID === "Execution" ? "coordinator" : agentID
      if (!roles.has(role)) return
      const tag = tags[agentID]
      if (tag && typeof input.description === "string" && input.description.trim()) {
        const label = taskLabel(input.description)
        event.input = { ...input, description: `[${tag}] ${label}`.trim() }
      }
      if (input.model) return
      const model = await selection(event.sessionID, role)
      if (model) event.input = { ...event.input, model: `${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}` }
    })
    await ctx.session.hook("experimental.model.resolve", async event => {
      if (event.kind !== "title") return
      const model = await selection(event.sessionID, "title")
      if (model) event.model = model
    })
    let saving = false
    async function apply(input) {
        const { sessionID, direct, expected, makeDefault = false, sync = false } = input
        if (typeof makeDefault !== "boolean" || typeof sync !== "boolean" || (sync && makeDefault)) throw Error("Invalid save scope")
        const before = await state({ sessionID })
        if ((typeof direct === "boolean" || makeDefault || sync) && expected?.direct !== before.direct) throw Error("Session changed. Abort and refresh.")
        if (makeDefault || sync) {
          if (before.defaultDirect !== expected.defaultDirect || [...roles].some(role =>
            before.models[role] !== expected.models?.[role] || before.defaults[role] !== expected.defaults?.[role]))
            throw Error("Defaults or session changed. Abort and refresh.")
        }
        const changes = { ...(makeDefault ? before.local : {}), ...input.changes }
        const child = parents.get(sessionID)
        const local = sync || makeDefault ? (child ? { followGlobal: true } : {}) : { ...await store.get(overridesKey(sessionID)) }
        const resetRole = role => {
          if (child && !local.followGlobal) local[role] = ""
          else delete local[role]
        }
        const files = [], settings = []
        const edits = input.toolChanges || {}
        if (makeDefault || sync || Object.keys(edits).length) {
          const next = makeDefault ? { ...before.tools } : sync ? (child ? { followGlobal: true } : {}) : { ...await store.get(toolKey(sessionID)) }
          for (const role of Object.keys(edits)) {
            const list = edits[role]
            if (!roles.has(role) || !Array.isArray(list) || list.some(g => !groups.includes(g))) throw Error("Invalid tool selection")
          }
          for (const role of roles) {
            if (!makeDefault && !sync && !(role in edits)) continue
            if (!same(expected?.tools?.[role], before.tools[role]) || !same(expected?.defaultTools?.[role], before.defaultTools[role]))
              throw Error("Tool settings changed. Abort and refresh.")
            if (!(role in edits)) continue
            const list = groups.filter(g => edits[role].includes(g))
            if (!makeDefault && !child && same(list, before.defaultTools[role] || [])) delete next[role]
            else next[role] = list
          }
          if (makeDefault) settings.push(["default:tools", Object.fromEntries(
            Object.entries(next).filter(([role, list]) => !same(list, roleDefaults[role]))
          )])
          settings.push([toolKey(sessionID), makeDefault ? (child ? { followGlobal: true } : undefined) : next])
        }
        const models = Object.keys(changes).length ? await catalog() : []
        for (const [role, model] of Object.entries(changes)) {
          if (!roles.has(role) || typeof model !== "string" || model.length > 300 ||
              (model && !/^(?:inherit|[^/\s#]+\/[^\s#]+)(#[^\s#]+)?$/.test(model))) throw Error("Invalid role or model")
          const entry = await agent(role)
          const current = entry.model || await store.get(inheritKey(role)) || ""
          if (expected?.models?.[role] !== before.models[role] || expected?.defaults?.[role] !== current) throw Error(`${role} changed. Abort and refresh.`)
          const key = `original:${role}`
          const original = before.originals[role]
          if (model) {
            const [base, effort] = model.split("#")
            const candidates = base === "inherit" ? models : models.filter(item => `${item.providerID}/${item.id}` === base)
            if (!candidates.length && base !== "inherit") throw Error("Model unavailable")
            if (effort && !candidates.some(m => variants(m).includes(effort))) throw Error("Unsupported reasoning level")
            if (makeDefault && typeof original !== "string" && current !== model) settings.push([key, current])
          } else if (!makeDefault || before.local[role]) {
            resetRole(role)
            continue
          } else {
            if (typeof original !== "string" || original !== expected?.originals?.[role]) throw Error("Reset target changed. Abort and refresh.")
            settings.push([key, undefined])
          }
          const target = model || original
          if (!makeDefault) {
            if (target === current) resetRole(role)
            else local[role] = target
            continue
          }
          // Keep the internal inheritance marker out of OpenCode's model field.
          settings.push([inheritKey(role), inherited(target) ? target : undefined])
          const fixed = inherited(target) ? "" : target
          files.push([role, entry, fixed])
          if (role === "coordinator") files.push(["Execution", await agent("Execution"), fixed])
        }
        settings.push([overridesKey(sessionID), Object.keys(local).length ? local : undefined])
        if (makeDefault) settings.push([globalDirect, (direct ?? before.direct) || undefined])
        if (makeDefault || sync || typeof direct === "boolean") {
          settings.push([directKey(sessionID), makeDefault || direct === before.defaultDirect ? undefined : direct])
        }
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
      async inject({ sessionID }) {
        try {
          if (!/^ses_[\w-]+$/.test(sessionID)) throw Error("Select an active session")
          if (await isDirect(sessionID)) throw Error("Enable orchestration and save first.")
          const result = await ctx.session.get({ sessionID })
          const info = result.data ?? result
          if (info.id !== sessionID || info.time?.archived) throw Error("Select an active session")
          await ctx.session.prompt({ sessionID, text: orchestrationPrompt(info), delivery: "steer", resume: false })
          return { sessionID, queued: true }
        } catch (error) { return { error: error.message } }
      },
      async sessionModels(input) {
        if (input.apply !== undefined && typeof input.apply !== "boolean") return { error: "Invalid sync request" }
        if (saving) return { error: "Another save is in progress." }
        if (input.apply) saving = true
        try { return await sessionModels(input) }
        catch (error) { return { error: error.message } }
        finally { if (input.apply) saving = false }
      },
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
