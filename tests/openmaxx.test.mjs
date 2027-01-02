import test from "node:test"
import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import vm from "node:vm"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import plugin from "../plugins/openmaxx/index.js"

test("the example resolves the Desktop plugin, worker models and local findings tool", async t => {
  const config = JSON.parse(await readFile(new URL("../opencode.example.json", import.meta.url), "utf8"))
  const base = new URL(`../${config.plugins[0]}/`, import.meta.url)
  const pkg = JSON.parse(await readFile(new URL("package.json", base), "utf8"))
  for (const entry of Object.values(pkg.exports)) await readFile(new URL(entry, base))
  for (const role of ["process", "detective", "coordinator", "title"]) {
    const body = await readFile(new URL(`../agents/${role}.md`, import.meta.url), "utf8")
    const [, id, level] = body.match(/^model: "coralbricks\/([^#"]+)(?:#([^"]+))?"/m)
    const model = config.providers.coralbricks.models[id]
    assert.ok(model && (!level || model.variants.some(v => v.id === level)))
  }
  const dir = await mkdtemp(join(tmpdir(), "openmaxx-report-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, ".opencode-findings", "test.md")
  const script = fileURLToPath(new URL("../mcp/findings-mcp.cjs", import.meta.url))
  const input = [file, join(dir, "outside.md")].map((path, id) => JSON.stringify({
    jsonrpc: "2.0", id: id + 1, method: "tools/call", params: { name: "findings", arguments: { path, body: "test" } },
  })).join("\n") + "\n"
  const run = spawnSync(process.execPath, [script], { input, encoding: "utf8", env: { ...process.env, MIND_REPO: "" } })
  assert.equal(run.status, 0, run.stderr)
  const replies = run.stdout.trim().split("\n").map(line => JSON.parse(line))
  assert.match(replies[0].result.content[0].text, /^WRITTEN:/)
  assert.equal(replies[1].result.isError, true)
  assert.equal(await readFile(file, "utf8"), "test")
})

const catalog = [
  { providerID: "demo", id: "org/test", name: "Test", variants: [{ id: "high" }, { id: "low" }] },
  { providerID: "demo", id: "plain", name: "Plain" },
]
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "openmaxx-"))
  const previous = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  await cp(new URL("../agents", import.meta.url), join(dir, "agents"), { recursive: true })
  const hooks = {}, store = new Map()
  const register = { hook: (key, fn) => { hooks[key] = fn } }
  register.get = ({ sessionID }) => ({ data: { parentID: sessionID === "ses_child" ? "ses_test" : null } })
  let rpc
  await plugin.setup({
    storage: { get: k => store.get(k), set: (k,v) => store.set(k,v), remove: k => store.delete(k) },
    model: { list: () => ({ data: catalog }) }, agent: { reload() {}, transform() {} }, session: register, tool: register,
    rpc: { register: (_, methods) => { rpc = methods } },
  })
  return { hooks, rpc, session: register, store, read: role => readFile(join(dir, `agents/${role}.md`), "utf8") }
}

test("inherited reasoning follows the live parent, requires an exact variant and survives publishing", async t => {
  const { rpc, session, hooks, read } = await setup(t)
  const sessionID = "ses_test"
  const parent = { id: sessionID, model: { providerID: "demo", id: "org/test", variant: "low" } }
  const child = { id: "ses_live", parentID: sessionID, agent: "general", model: parent.model, time: { busy: 1 } }
  session.get = ({ sessionID: id }) => ({ data: id === child.id ? child : parent })
  session.list = ({ parentID }) => ({ data: parentID === sessionID ? [child] : [] })
  session.switchModel = ({ model }) => { child.model = model }
  const save = async (changes, makeDefault = false) => rpc.save({ sessionID, changes, makeDefault, expected: await rpc.state({ sessionID }) })
  const spawn = async () => {
    const event = { sessionID, tool: "subagent", input: { agent: "general" } }
    await hooks["execute.before"](event)
    return event.input.model
  }
  assert.match((await save({ general: "inherit#High" })).error, /Unsupported/)
  const saved = await save({ general: "inherit#high", title: "inherit#high" })
  assert.equal(saved.models.general, "inherit#high")
  assert.equal(await spawn(), "demo/org/test#high")
  const title = { sessionID, kind: "title" }
  await hooks["experimental.model.resolve"](title)
  assert.deepEqual(title.model, { ...parent.model, variant: "high" })
  const sync = await rpc.sessionModels({ sessionID, running: [child.id], expected: saved.models, apply: true })
  assert.equal(sync.updated, 1)
  assert.deepEqual(child.model, title.model)
  assert.equal(parent.model.variant, "low")
  await save({}, true)
  assert.doesNotMatch(await read("general"), /^model:/m)
  assert.equal((await rpc.state({ sessionID: "ses_other" })).models.general, "inherit#high")
  assert.equal(await spawn(), "demo/org/test#high")
  parent.model = { providerID: "demo", id: "plain" }
  await assert.rejects(spawn(), /demo\/plain has no exact 'high'/)
  await save({ general: "inherit" })
  assert.equal(await spawn(), "demo/plain")
  await save({ general: "" })
  await save({ general: "" }, true)
  assert.equal((await rpc.state({ sessionID })).models.general, "")
})

test("unsupported inherited effort stays visible without blocking other running roles", async t => {
  const { rpc, session, store } = await setup(t)
  const sessionID = "ses_root"
  const model = { providerID: "demo", id: "org/test", variant: "high" }
  const children = ["general", "edit"].map(agent => ({ id: `ses_${agent}`, agent, parentID: sessionID, model, time: { busy: 1 } }))
  session.get = ({ sessionID: id }) => children.find(c => c.id === id) || { id: sessionID, model }
  session.list = ({ parentID }) => ({ data: parentID === sessionID ? children : [] })
  const calls = []
  session.switchModel = input => calls.push(input)
  store.set("roles:ses_root", { general: "inherit#medium", edit: "demo/plain" })
  const input = { sessionID, running: children.map(c => c.id) }
  const check = await rpc.sessionModels(input)
  assert.equal(check.count, 2)
  assert.deepEqual(check.blocked, [{ role: "general", model: "org/test", level: "medium", available: ["high", "low"] }])
  const preview = { general: "inherit#high", edit: "demo/org/test#high" }
  assert.equal((await rpc.sessionModels({ ...input, preview })).count, 0)
  const result = await rpc.sessionModels({ ...input, preview, apply: true, expected: (await rpc.state(input)).models })
  assert.equal(result.count, 1)
  assert.equal(result.updated, 1)
  assert.deepEqual(calls, [{ sessionID: "ses_edit", model: { providerID: "demo", id: "plain" } }])
})

test("viewing a nested Coordinator syncs that worker and running siblings but never the main session", async t => {
  const { rpc, session, store } = await setup(t)
  const model = { providerID: "demo", id: "org/test", variant: "low" }
  const make = (id, parentID, agent) => ({ id, parentID, agent, model, time: { busy: 10 } })
  const main = make("ses_main", undefined, "general")
  const process = make("ses_process", main.id, "process")
  process.time.idle = 12
  const coord = make("ses_coord", process.id, "coordinator")
  const sibling = make("ses_sibling", process.id, "edit")
  const other = make("ses_other", "ses_elsewhere", "edit")
  const tree = [main, process, coord, sibling, other]
  session.get = ({ sessionID }) => ({ data: tree.find(s => s.id === sessionID) })
  session.list = ({ parentID }) => ({ data: tree.filter(s => s.parentID === parentID) })
  store.set("roles:ses_main", { edit: "demo/plain", general: "demo/plain" })
  store.set("roles:ses_coord", { coordinator: "demo/org/test#high" })
  const calls = []
  session.switchModel = input => { calls.push(input) }
  const input = { sessionID: coord.id, running: [main.id, coord.id, sibling.id, other.id] }
  const { models } = await rpc.state(input)
  assert.equal((await rpc.sessionModels(input)).count, 2)
  assert.equal((await rpc.sessionModels({ ...input, apply: true, expected: models })).updated, 2)
  assert.deepEqual(calls, [
    { sessionID: coord.id, model: { ...model, variant: "high" } },
    { sessionID: sibling.id, model: { providerID: "demo", id: "plain" } },
  ])
})

test("Sync session follows active ancestry, nested overrides and inherited models without scanning idle history", async t => {
  const { rpc, session, store } = await setup(t)
  const sessionID = "ses_root"
  const old = { providerID: "demo", id: "org/test", variant: "low" }
  const high = { ...old, variant: "high" }
  const plain = { providerID: "demo", id: "plain" }
  store.set("roles:ses_root", { process: "demo/org/test#high", coordinator: "demo/plain", edit: "demo/plain" })
  store.set("roles:ses_p", { edit: "demo/org/test#high" })
  const child = (id, agent, parentID = sessionID, model = old) => ({ id, agent, parentID, model, time: { busy: 10 } })
  const children = [
    child("ses_p", "process"), child("ses_ok", "process", sessionID, high),
    child("ses_c", "Execution"), child("ses_inherit", "general", "ses_p"),
    child("ses_edit", "edit", "ses_p"), child("ses_custom", "custom"),
    child("ses_other", "process", "ses_unrelated"), { ...child("ses_archived", "process"), time: { busy: 10, archived: 11 } },
    child("ses_stale", "process"), { ...child("ses_idle", "process"), time: { busy: 2, idle: 5 } },
    child("ses_nested", "edit", "ses_idle"), child("ses_finishing", "process"),
  ]
  const running = children.map(c => c.id).filter(id => id !== "ses_stale")
  let finishingReads = 0
  session.get = ({ sessionID: id }) => {
    const data = children.find(c => c.id === id) || { id: sessionID, model: plain }
    if (id === "ses_finishing" && ++finishingReads === 3) data.time.idle = 12
    return { data }
  }
  session.list = () => assert.fail("must not scan idle history")
  const calls = []
  session.switchModel = ({ sessionID, model }) => {
    calls.push(sessionID)
    if (sessionID === "ses_c" && calls.length === 2) throw Error("unavailable")
    children.find(c => c.id === sessionID).model = model
  }
  const expected = (await rpc.state({ sessionID })).models
  assert.equal((await rpc.sessionModels({ sessionID })).count, 0)
  assert.equal((await rpc.sessionModels({ sessionID, running })).count, 6)
  assert.match((await rpc.sessionModels({ sessionID, running, apply: true, expected: {} })).error, /changed/)
  assert.deepEqual(calls, [])
  const sync = () => rpc.sessionModels({ sessionID, running, apply: true, expected })
  assert.deepEqual(await sync(), { sessionID, updated: 4, count: 1 })
  assert.deepEqual(calls, ["ses_p", "ses_c", "ses_inherit", "ses_edit", "ses_nested"])
  assert.deepEqual(await sync(), { sessionID, updated: 1, count: 0 })
  assert.deepEqual(children.slice(0, 5).map(c => c.model), [high, high, plain, high, high])
  assert.equal((await rpc.sessionModels({ sessionID, running })).count, 0)
})

test("direct mode is isolated and reversible", async t => {
  const { hooks, rpc } = await setup(t)
  const sessionID = "ses_one"
  await rpc.save({ sessionID, direct: true, expected: { direct: false } })
  const event = id => ({ sessionID: id, system: [], tools: { subagent: {}, task: {}, read: {} } })
  const a = event(sessionID), b = event("ses_other")
  await hooks.context(a)
  await hooks.context(b)
  assert.deepEqual(Object.keys(a.tools), ["read"])
  assert.ok(b.tools.subagent)
  await assert.rejects(hooks["execute.before"]({ sessionID, tool: "subagent" }))
  await rpc.save({ sessionID, direct: false, expected: { direct: true } })
  assert.equal((await rpc.state({ sessionID })).direct, false)
})

test("save, validate, sync alias and restore Markdown", async t => {
  const { read, rpc } = await setup(t)
  for (const role of ["process", "general", "coordinator", "title"]) {
    const before = await read(role)
    const change = async model => rpc.save({sessionID:"ses_test", makeDefault: true, changes: { [role]: model }, expected: await rpc.state({ sessionID: "ses_test" })})
    assert.match((await change("demo/org/test#max")).error, /Unsupported/)
    assert.match((await change("demo/missing")).error, /unavailable/)
    await change("demo/org/test#high")
    assert.ok((await read(role)).includes('model: "demo/org/test#high"'))
    if (role === "coordinator") assert.ok((await read("Execution")).includes("demo/org/test#high"))
    await change("")
    assert.equal(await read(role), before)
  }
})

test("validate the entire draft before writing and reject stale edits", async t => {
  const { rpc, read } = await setup(t)
  const sessionID = "ses_test"
  const expected = await rpc.state({ sessionID })
  const before = await read("edit")
  const save = changes => rpc.save({ sessionID, expected, changes, direct: true, makeDefault: true })
  assert.ok((await save({ edit: "demo/plain", research: "demo/plain#invalid" })).error)
  assert.equal(await read("edit"), before)
  assert.equal((await rpc.state({sessionID})).direct, false)
  assert.equal((await save({ edit: "demo/plain", general: "demo/org/test#high" })).direct, true)
  assert.ok((await rpc.save({ sessionID, expected, changes: { edit: "demo/org/test" } })).error)
  assert.match(await read("edit"), /demo\/plain/)
})

test("Detective can only start and resume its own research roles; no General fallback", async t => {
  const { hooks, session, store } = await setup(t)
  const sessionID = "ses_detective"
  session.get = ({ sessionID: id }) => ({ data: {
    id, agent: id === sessionID ? "detective" : id === "ses_general" ? "general" : "research",
    parentID: id === sessionID ? null : id === "ses_other" ? "ses_elsewhere" : sessionID,
  } })
  const call = (input, agent = "detective", tool = "subagent") =>
    hooks["execute.before"]({ sessionID, agent, tool, input })
  for (const agent of ["general", "process", "edit", "Execution", "coordinator", "detective", "unknown"])
    await assert.rejects(call({ agent }), /Delegate only/)
  for (const agent of ["research", "explore", "research-worker"]) await call({ agent })
  await assert.rejects(call({ agent: "general" }, null), /Delegate only/)
  await assert.rejects(call({ subagent_type: "general" }, "detective", "task"), /Delegate only/)
  await call({ subagent_type: "research" }, "detective", "task")
  await assert.rejects(call({ agent: "research", model: "demo/plain" }), /Omit model/)
  await assert.rejects(call({ agent: "research", sessionID: "ses_general" }), /Resume only/)
  await assert.rejects(call({ agent: "research", sessionID: "ses_other" }), /Resume only/)
  await call({ agent: "research", sessionID: "ses_own" })
  await call({ agent: "research-worker" }, "research")
  store.set("tools:ses_detective", { detective: [], research: [], explore: [], "research-worker": [] })
  for (const agent of ["detective", "research", "explore", "research-worker"])
    await assert.rejects(call({ agent: "general" }, agent), /Never call general/)
  await call({ agent: "general" }, "build")
  const event = { sessionID, agent: "detective", system: [], tools: { subagent: {} } }
  await hooks.context(event)
  assert.match(event.system.at(-1).text, /research-worker, research, explore/)
})

test("spawn labels follow the agent even for research tasks", async t => {
  const { hooks } = await setup(t)
  const spawn = async (agent, description, extra = {}) => {
    const event = { sessionID: "ses_test", tool: "subagent", input: { agent, description, ...extra } }
    await hooks["execute.before"](event)
    return event.input.description
  }
  assert.equal(await spawn("process", "[🔎 Process] Verify SQL"), "[⚡ Process] Verify SQL")
  assert.equal(await spawn("process", "[🤖Process] Launch", { model: "demo/plain" }), "[⚡ Process] Launch")
  assert.equal(await spawn("research", "[🔎 Research] Trace"), "[🔎 Research] Trace")
  assert.equal(await spawn("detective", "🕵️ Investigate wallpaper"), "[🕵️ Detective] Investigate wallpaper")
  assert.equal(await spawn("coordinator", "[🤖 Coordinator] 🤖 Coordinate edits"), "[🤖 Coordinator] Coordinate edits")
  assert.equal(await spawn("detective", "🕵 [🕵️ Detective] 🕵️‍♂️ Check"), "[🕵️ Detective] Check")
  assert.equal(await spawn("edit", "✏️ [Edit] Fix 🤖 icon"), "[✏️ Edit] Fix 🤖 icon")
  assert.equal(await spawn("general", "🎨 Review colors"), "[🤖 General] 🎨 Review colors")
  assert.equal(await spawn("research-worker", "[SQL] Check"), "[🔎 Research Worker] [SQL] Check")
  assert.equal(await spawn("custom", "Check"), "Check")
  assert.equal(await spawn("process", "Continue", { sessionID: "ses_child" }), "Continue")
})

test("session overrides reach nested spawns, Sync clears them and Make default publishes them", async t => {
  const { rpc, hooks, read } = await setup(t)
  const sessionID = "ses_test"
  const save = async input => rpc.save({ sessionID, expected: await rpc.state({ sessionID }), ...input })
  const spawn = async id => {
    const event = { sessionID: id, tool: "subagent", input: { agent: "edit" } }
    await hooks["execute.before"](event)
    return event.input.model
  }
  const before = await read("edit")
  const changes = { edit: "demo/org/test#low", title: "demo/plain" }
  await save({ changes })
  assert.equal(await spawn("ses_child"), changes.edit)
  assert.equal(await spawn("ses_other"), undefined)
  const title = { sessionID, kind: "title" }
  await hooks["experimental.model.resolve"](title)
  assert.deepEqual(title.model, { providerID: "demo", id: "plain" })
  assert.equal(await read("edit"), before)
  await save({ sync: true })
  assert.equal(await spawn("ses_child"), undefined)
  await save({ changes, direct: true })
  await save({ makeDefault: true })
  const other = await rpc.state({ sessionID: "ses_other" })
  assert.equal(other.models.edit, changes.edit)
  assert.equal(other.direct, true)
  assert.match(await read("edit"), /org\/test#low/)
})

test("fresh installs display and enforce the same role-specific defaults", async t => {
  const { hooks, rpc } = await setup(t)
  const sessionID = "ses_defaults"
  const initial = await rpc.state({ sessionID })
  const tools = ["read", "grep", "patch", "shell", "websearch", "subagent", "execute", "skill", "question", "write_findings", "prism_generate_image"]
  const expected = {
    process: ["read", "subagent", "question", "write_findings"],
    detective: ["read", "grep", "subagent", "write_findings"],
    coordinator: ["read", "grep", "subagent"],
    research: ["read", "grep", "websearch", "subagent", "skill", "write_findings"],
    "research-worker": ["read", "grep", "websearch", "write_findings"],
    edit: ["read", "grep", "patch", "shell", "skill", "write_findings"],
    explore: ["read", "grep"],
    general: tools.slice(0, -1),
    title: [],
  }
  for (const [agent, enabled] of Object.entries(expected)) {
    const event = { agent, sessionID, tools: Object.fromEntries(tools.map(t => [t, {}])), system: [] }
    await hooks.context(event)
    assert.deepEqual(Object.keys(event.tools), enabled, agent)
    assert.deepEqual(initial.tools[agent], initial.groups.filter((_, i) => !enabled.includes(tools[i])))
  }
  await assert.rejects(hooks["execute.before"]({ sessionID, agent: "Execution", tool: "bash" }), /disabled/)
  await assert.rejects(hooks["execute.before"]({ sessionID, agent: "research-worker", tool: "task" }), /disabled/)
  await assert.rejects(hooks["execute.before"]({ sessionID, agent: "explore", tool: "write" }), /disabled/)
  await hooks["execute.before"]({ sessionID, agent: "edit", tool: "shell" })
  const all = await rpc.save({sessionID, expected: initial, makeDefault: true, toolChanges: { explore: [] }})
  assert.deepEqual(all.defaultTools.explore, [])
  assert.deepEqual(all.defaultTools.title, initial.defaultTools.title)
})

test("role tools filter calls in child sessions and respect sync, alias and global defaults", async t => {
  const { hooks, rpc } = await setup(t)
  const sessionID = "ses_test"
  const save = async input => rpc.save({ sessionID, expected: await rpc.state({ sessionID }), ...input })
  const tools = async (id, agent) => {
    const event = { sessionID: id, agent, tools: { patch: {}, edit: {}, shell: {}, read: {}, subagent: {} }, system: [] }
    await hooks.context(event)
    return Object.keys(event.tools)
  }
  const toolChanges = { coordinator: ["Edit files", "Shell", "Delegate"], "research-worker": ["Delegate"] }
  assert.ok((await save({ toolChanges: { edit: ["unknown"] } })).error)
  await save({ toolChanges })
  assert.deepEqual(await tools("ses_child", "Execution"), ["read"])
  assert.ok((await tools("ses_other", "coordinator")).includes("subagent"))
  assert.ok(!(await tools("ses_child", "research-worker")).includes("subagent"))
  await assert.rejects(hooks["execute.before"]({ sessionID, agent: "coordinator", tool: "patch" }), /disabled/)
  await save({ sync: true })
  assert.ok((await tools(sessionID, "coordinator")).includes("subagent"))
  await save({ makeDefault: true, toolChanges })
  assert.deepEqual(await tools("ses_other", "coordinator"), ["read"])
  await save({ toolChanges: { coordinator: [] } })
  assert.ok((await tools(sessionID, "coordinator")).includes("shell"))
})

test("Desktop stages model, effort, reset and direct mode until Save; Abort discards them", async t => {
  const { rpc, read, session } = await setup(t)
  const events = {}
  const root = { id: "ses_gui", model: { providerID: "demo", id: "plain" } }
  const child = { id: "ses_existing", parentID: root.id, agent: "general", model: root.model, time: { busy: 1 } }
  const active = {}
  const prompts = []
  session.prompt = input => prompts.push(input)
  session.get = ({ sessionID }) => sessionID === child.id ? child : root
  session.list = ({ parentID }) => ({ data: parentID === root.id ? [child] : [] })
  session.switchModel = ({ model }) => { child.model = model }
  const jobs = []
  const timers = []
  let panel, popup, shortcut, replyTime, query = "", visible = false
  const editor = { SetText: s => { query = s }, Version: () => query, Text: () => query }
  const ui = new Proxy({}, { get: (_, kind) => (props, children) => {
    if (kind === "text" && children.weight !== undefined) assert.ok(["medium", "regular"].includes(children.weight))
    return { props, children }
  } })
  const services = {
    Timeline: {
      Changed: { Connect: fn => { events.timeline = fn } },
      Turns: () => [{ messageId: "msg_reply", timestamp: new Date(2027, 0, 2, 23, 12, 32).getTime() }],
    },
    I18n: { Date: () => "11:12 PM" },
    Popover: { Open() { visible = true }, Close() { visible = false } },
    Store: { Value: (_, value) => ({ Get: () => value, Set: v => { value = v }, Version: () => JSON.stringify(value) }) },
    Sessions: { Routed: () => ({ id: "ses_gui" }), RoutedChanged: { Connect(fn) { events.route = fn } } },
    Server: {
      OnEvent: name => ({ Connect: fn => { events[name] = fn } }),
      RpcAsync: async (_, name, input) => ({ ok: true, json: { output: await rpc[name](input) } }),
      RequestAsync: async (_, path) => ({ ok: true, json: { data: path === "/api/model" ? catalog : path === "/api/session/active" ? active : [] } }),
    },
  }
  const ctx = {
    GetService: name => services[name], CreateEditor: () => editor, CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    AddSlot: s => { if (s.at === "session.message.footer") replyTime = s; else shortcut = s },
    AddCommand() {}, AddPanel: p => { panel = p }, AddPopover: p => { popup = p },
  }
  vm.runInNewContext(await readFile(new URL("../plugins/openmaxx/gui/init.js", import.meta.url), "utf8"), {
    module: {}, require: id => id === "@opencode/ui" ? ui : { defineWindow: fn => fn(ctx) },
    task: { spawn: fn => jobs.push(fn()), delay: (seconds, fn) => seconds === 5 ? timers.push(fn) : jobs.push(fn()) },
  })
  function find(key) {
    const stack = [(visible ? popup : panel).render({ Memo: (_, __, fn) => fn(), Handler: fn => fn })]
    while (stack.length) {
      const item = stack.pop()
      if (!item) continue
      if (item.props.renderRow) for (let i=0; i<item.props.count; i++) stack.push(item.props.renderRow(i))
      if (item.props.key === key) return item.props
      if (Array.isArray(item.children)) stack.push(...item.children)
    }
  }
  async function press(key) {
    assert.ok(find(key), key)
    find(key).onPress()
    await Promise.all(jobs)
  }
  await Promise.all(jobs)
  const shortcutView = { Handler: fn => fn }
  const footer = { sessionId: root.id, messageId: "msg_reply", completed: true }
  const expectedTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })
  const timestamp = replyTime.render({}, footer)
  assert.equal(timestamp.props.h, 1)
  assert.equal(timestamp.children[0].props, expectedTime.format(services.Timeline.Turns()[0].timestamp))
  assert.equal(timestamp.children[0].children.pin.right, 0)
  assert.ok(timestamp.children[0].children.pin.top < 0)
  assert.equal(replyTime.render({}, { ...footer, completed: false }), null)
  assert.equal(replyTime.render({}, { ...footer, messageId: "unknown" }), null)
  await press("inject")
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionID, root.id)
  assert.equal(prompts[0].delivery, "steer")
  assert.equal(prompts[0].resume, false)
  assert.match(prompts[0].text, /through process only/)
  assert.equal(find("save"), undefined)
  assert.equal(find("default").disabled, true)
  await press("default")
  assert.equal(find("save"), undefined)
  await press("direct")
  assert.equal(find("default").disabled, false)
  await press("direct")
  assert.equal(find("default").disabled, true)
  assert.equal(shortcut.render(shortcutView).props.key, "openmaxx")
  assert.equal(find("quickbtn").text, "On · Quickbtn")
  await press("quickbtn")
  assert.equal(shortcut.render(shortcutView), null)
  assert.equal(find("quickbtn").text, "Off · Quickbtn")
  assert.equal(find("save"), undefined)
  await press("quickbtn")
  assert.equal(shortcut.render(shortcutView).props.key, "openmaxx")
  assert.equal(find("sync-session"), undefined)
  child.model = { ...root.model, variant: "high" }
  events["session.updated"]({})
  await Promise.all(jobs)
  assert.equal(find("sync-session"), undefined)
  active[child.id] = { type: "running" }
  events["session.status"]({})
  await Promise.all(jobs)
  assert.equal(find("sync-session").text, "Sync session")
  delete active[child.id]
  await press("sync-session")
  assert.equal(find("sync-session"), undefined)
  assert.equal(child.model.variant, "high")
  // Open the running child directly, with no other active sessions.
  services.Sessions.Routed = () => ({ id: child.id })
  events.route()
  await Promise.all(jobs)
  await press("inject")
  assert.equal(prompts[1].sessionID, child.id)
  assert.match(prompts[1].text, /general agent/)
  assert.match(prompts[1].text, /Do not spawn process/)
  assert.equal(find("sync-session"), undefined)
  // Resume without a status event, as happens after reconnecting.
  active[child.id] = { type: "running" }
  assert.equal(timers.length, 1)
  await timers.shift()()
  assert.equal(find("sync-session").text, "Sync session")
  assert.equal(find("sync-session").disabled, false)
  assert.equal(timers.length, 1)
  delete active[child.id]
  await timers.shift()()
  assert.equal(find("sync-session"), undefined)
  active[child.id] = { type: "running" }
  await timers.shift()()
  await press("sync-session")
  assert.equal(find("sync-session"), undefined)
  assert.deepEqual(child.model, root.model)
  services.Sessions.Routed = () => ({ id: root.id })
  events.route()
  await Promise.all(jobs)
  await press("reasoning-general")
  assert.ok(find("inherit-level-low"))
  assert.equal(find("inherit-level-max"), undefined)
  await press("inherit-level-high")
  assert.equal(find("reasoning-general").help, "Require exact variant: high")
  assert.equal(find("default").disabled, false)
  assert.equal(find("sync-session").disabled, true)
  await press("default")
  assert.equal(find("sync-session").disabled, true)
  await press("abort")
  assert.equal(find("reasoning-general").help, "Inherit parent reasoning")
  await press("model-edit")
  await press("inherit-model")
  await press("reasoning-edit")
  await press("inherit-level-high")
  await press("save")
  assert.equal((await rpc.state({ sessionID: "ses_gui" })).models.edit, "inherit#high")
  await press("reset-edit")
  await press("save")
  assert.equal(find("reasoning-edit"), undefined)
  await press("tools-research-worker-linked")
  await press("tool-research-worker-linked-Shell")
  assert.equal(find("default").disabled, false)
  assert.equal(find("tools-research-worker").label, "Tools 5/11")
  await press("abort")
  assert.equal(find("tools-research-worker").label, "Tools 4/11")
  assert.equal(find("default").disabled, true)
  assert.equal(find("tools-research-worker").h, 19)
  await press("tools-edit")
  assert.equal(find("tool-edit-Delegate").help, "Delegate (spawn subagents)")
  assert.equal(find("tool-edit-Shell").help, "Shell (execute commands etc)")
  assert.equal(find("tool-edit-Findings").help, "Findings (write_findings)")
  await press("none-edit")
  await press("save")
  assert.equal(find("tools-edit").label, "Tools 0/11")
  await press("defaults-edit")
  await press("save")
  assert.equal(find("tools-edit").label, "Tools 6/11")
  await press("model-research-worker-linked")
  await press("demo/plain")
  assert.equal(find("model-research-worker").help, "demo/plain")
  await press("model-research-worker")
  await press("demo/org/test")
  assert.equal(find("model-research-worker-linked").help, "demo/org/test")
  await press("abort")
  assert.equal(find("model-research-worker-linked").help, "subq/subq-savant-1.5")
  await press("model-general")
  editor.SetText("demo test")
  assert.equal(find("demo/plain"), undefined)
  await press("demo/org/test")
  await press("model-general")
  assert.equal(find("level-max"), undefined)
  await press("level-high")
  assert.doesNotMatch(await read("general"), /^model:/m)
  await press("direct")
  assert.equal((await rpc.state({ sessionID: "ses_gui" })).direct, false)
  await press("abort")
  assert.equal(find("save"), undefined)
  assert.doesNotMatch(await read("general"), /^model:/m)
  await press("model-general")
  await press("demo/org/test")
  await press("model-general")
  await press("level-high")
  await press("direct")
  await press("save")
  assert.equal((await rpc.state({ sessionID: "ses_gui" })).direct, true)
  assert.equal(find("inject").disabled, true)
  assert.match((await rpc.inject({ sessionID: root.id })).error, /Enable orchestration/)
  assert.equal(prompts.length, 2)
  assert.equal(find("sync-session").text, "Sync session")
  assert.deepEqual(child.model, root.model)
  assert.doesNotMatch(await read("general"), /^model:/m)
  await press("sync")
  assert.equal(find("sync-session"), undefined)
  assert.equal(find("default").disabled, true)
  assert.equal((await rpc.state({ sessionID: "ses_gui" })).direct, true)
  await press("abort")
  await press("default")
  assert.equal(find("sync-session").disabled, true)
  assert.doesNotMatch(await read("general"), /^model:/m)
  await press("save")
  assert.match(await read("general"), /org\/test#high/)
  await press("model-general")
  await press("demo/plain")
  await press("model-general")
  assert.equal(find("level-high"), undefined)
  await press("demo/plain")
  await press("save")
  assert.match(await read("general"), /org\/test#high/)
  await press("reset-general")
  await press("save")
  assert.equal((await rpc.state({ sessionID: "ses_gui" })).models.general, "demo/org/test#high")
  assert.equal(find("default").disabled, true)
  await press("model-general")
  await press("restore-general")
  assert.equal(find("default").text, "✓ Make default")
  await press("save")
  assert.doesNotMatch(await read("general"), /^model:/m)
})
