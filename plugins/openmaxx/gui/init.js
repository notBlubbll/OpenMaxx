const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const toolLabels = {
  Delegate: "Delegate (spawn subagents)",
  Shell: "Shell (execute commands etc)",
  Findings: "Findings (write_findings)",
}
const groups = [
  ["Workflow", [
    ["process", 0, "Plans and reviews the task"],
    ["detective", 1, "Combines findings"],
    ["research-worker", 2, "Shared with Research"],
    ["coordinator", 1, "Assigns changes"],
    ["research", 2, "Traces missing details"],
    ["research-worker", 3, "Shared with Detective", "research-worker-linked"],
    ["edit", 2, "Edits and runs checks"],
  ]],
  ["Other agents", [
    ["general", 0, "Handles independent tasks"],
    ["explore", 0, "Locates files and symbols"],
    ["title", 0, "Names sessions"],
  ]],
]

module.exports = plugin.defineWindow(ctx => {
  const sessions = ctx.GetService("Sessions")
  const timeline = ctx.GetService("Timeline")
  const i18n = ctx.GetService("I18n")
  const clock = typeof Intl !== "undefined" && Intl.DateTimeFormat
    ? new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })
    : null
  function localTime(ms) {
    if (clock) return clock.format(ms)
    // Desktop runtimes without Intl supply a localized, sometimes minute-only, clock.
    const time = i18n.Date(ms, "time")
    const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, "0")
    return time.replace(/(\d{1,2})([:.])(\d{2})(?:\2\d{2})?/, `$1$2$3$2${seconds}`)
  }
  let turnIndex
  timeline.Changed.Connect(() => { turnIndex = undefined })
  ctx.AddSlot({
    id: "reply-time", at: "session.message.footer",
    render(_, { sessionId, messageId, completed }) {
      if (!completed || !messageId || !sessionId) return null
      if (turnIndex?.sessionId !== sessionId || !turnIndex.times.has(messageId)) {
        const times = new Map()
        for (const turn of timeline.Turns(sessionId)) {
          if (turn.timestamp > 0) times.set(turn.messageId, turn.timestamp)
        }
        turnIndex = { sessionId, times }
      }
      const timestamp = turnIndex.times.get(messageId)
      if (!timestamp) return null
      return ui.frame({ w: "full", h: 1, clip: false }, [
        ui.text(localTime(timestamp), { pin: { right: 0, top: -36 }, size: 12, color: "text-weak" }),
      ])
    },
  })
  const server = ctx.GetService("Server")
  const search = ctx.CreateEditor()
  const popup = ctx.GetService("Popover")
  const favorites = ctx.GetService("Store").Value("favorites", [])
  const recent = ctx.GetService("Store").Value("recent", [])
  const quickbtn = ctx.GetService("Store").Value("quickbtn", true)
  let picker = null
  const layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()
  let state, error, generation = 0, pending = false
  const drafts = new Map()
  let expanded = ""
  const tabKey = tab => JSON.stringify([tab?.serverId, tab?.id])
  const draftFor = tab => drafts.get(tabKey(tab))
  function stage(role, value) {
    if (picker) { picker = null; popup.Close() }
    const key = tabKey(sessions.Routed())
    const draft = drafts.get(key) || { expected: state, changes: {} }
    if (role === "tools") {
      const { agent, blocked } = value
      const initial = (draft.sync ? draft.expected.defaultTools : draft.expected.tools)[agent] || []
      draft.toolChanges ??= {}
      if (JSON.stringify(initial) === JSON.stringify(blocked)) delete draft.toolChanges[agent]
      else draft.toolChanges[agent] = blocked
    } else if (role === "restoreOriginal") {
      draft.makeDefault = true
      draft.changes[value] = ""
    } else if (role === "makeDefault") {
      draft.makeDefault = value
      if (draft.sync && value) {
        for (const id of Object.keys(state.models)) {
          if (state.local[id] && !(id in draft.changes)) draft.changes[id] = ""
        }
        draft.toolChanges = { ...state.defaultTools, ...draft.toolChanges }
        draft.direct ??= state.defaultDirect
      }
      draft.sync = false
    } else if (role === "direct") {
      if (value === (draft.sync ? draft.expected.defaultDirect : draft.expected.direct)) delete draft.direct
      else draft.direct = value
    } else if (value === (draft.sync ? draft.expected.defaults : draft.expected.models)[role] && value !== "") delete draft.changes[role]
    else draft.changes[role] = value
    if (draft.makeDefault && !differsFromDefaults(draft)) draft.makeDefault = false
    if (!draft.makeDefault && !draft.sync) {
      for (const id of Object.keys(draft.changes)) {
        if (draft.changes[id] === "" && !state.local[id]) delete draft.changes[id]
      }
    }
    if (draft.sync || draft.makeDefault || Object.keys(draft.changes).length || Object.keys(draft.toolChanges || {}).length || draft.direct !== undefined) drafts.set(key, draft)
    else drafts.delete(key)
    error = ""
    changed.Fire()
    if (role !== "tools" && role !== "direct") scheduleCheck()
  }
  function displayedModel(role, draft) {
    const proposed = draft?.changes[role]
    if (proposed === "") return draft.makeDefault && !state.local[role] ? state.originals[role] : state.defaults[role]
    return proposed ?? (draft?.sync ? draft.expected.defaults[role] : state.models[role])
  }
  function differsFromDefaults(draft) {
    const direct = draft?.direct ?? (draft?.sync ? draft.expected.defaultDirect : state.direct)
    if (direct !== state.defaultDirect) return true
    const tools = draft?.sync ? draft.expected.defaultTools : state.tools
    const normalize = value => value || "inherit"
    return Object.keys(state.models).some(role => {
      if (normalize(displayedModel(role, draft)) !== normalize(state.defaults[role])) return true
      const blocked = draft?.toolChanges?.[role] ?? tools[role] ?? []
      const defaults = state.defaultTools[role] ?? []
      return state.groups.some(group => blocked.includes(group) !== defaults.includes(group))
    })
  }
  let defaults = {}, catalog = []
  const current = tab => tab && sessions.Routed()?.id === tab.id && sessions.Routed()?.serverId === tab.serverId
  let mismatches = 0, checking = false, queued = false, syncing = false, syncError = ""
  let checkID = 0
  let blockedModels = []
  const rpcOptions = tab => ({ server: tab.serverId, directory: tab.directory })
  const injecting = new Set()
  let injectionNotice = ""
  function inject(tab) {
    const key = tabKey(tab)
    if (!current(tab) || !state || state.direct || injecting.has(key)) return
    injecting.add(key)
    injectionNotice = ""
    changed.Fire()
    task.spawn(async () => {
      try {
        const result = await server.RpcAsync("openmaxx.panel", "inject", { sessionID: tab.id }, rpcOptions(tab))
        const next = result.json?.output ?? result.json
        if (next?.error) throw Error(next.error)
        if (!result.ok || !next?.queued || next.sessionID !== tab.id) throw Error("Could not inject prompt")
        if (current(tab)) injectionNotice = "Orchestration reminder queued for the next model call."
      } catch (e) {
        if (current(tab)) injectionNotice = String(e)
      } finally {
        injecting.delete(key)
        changed.Fire()
      }
    })
  }
  async function checkModels(tab, apply = false) {
    if (!current(tab) || !state || state.sessionID !== tab.id || pending) return
    if (checking && !apply) { queued = true; return }
    if (apply && (draftFor(tab) || mismatches <= blockedModels.length)) return
    const token = generation
    const request = ++checkID
    const valid = () => token === generation && request === checkID && current(tab)
    checking = true
    syncing = apply
    syncError = ""
    if (apply) { pending = true; changed.Fire() }
    try {
      const active = await server.RequestAsync("GET", "/api/session/active", undefined, rpcOptions(tab))
      if (!valid()) return
      if (!active.ok || !active.json?.data) throw Error("Cannot check running sessions")
      const running = Object.keys(active.json.data).filter(id => active.json.data[id]?.type === "running")
      if (!running.length) { mismatches = 0; blockedModels = []; return }
      const draft = draftFor(tab)
      const preview = {}
      if (!apply && draft) {
        for (const role of Object.keys(state.models)) preview[role] = displayedModel(role, draft)
      }
      const result = await server.RpcAsync("openmaxx.panel", "sessionModels",
        { sessionID: tab.id, running, apply, ...(apply ? { expected: state.models } : { preview }) }, rpcOptions(tab))
      if (!valid()) return
      const next = result.json?.output ?? result.json
      if (next?.error) throw Error(next.error)
      if (!result.ok || next?.sessionID !== tab.id) throw Error("Cannot check subagent models")
      mismatches = next.count
      blockedModels = next.blocked || []
      const failed = mismatches - blockedModels.length
      if (apply && failed) syncError = `${failed} model changes failed. Retry or refresh.`
      if (apply && !mismatches) queued = true
    } catch (e) {
      if (valid()) syncError = String(e)
    } finally {
      if (token === generation && request === checkID) {
        checking = syncing = false
        if (apply) pending = false
        changed.Fire()
        if (queued) { queued = false; scheduleCheck() }
      }
    }
  }
  let scheduled = false
  // Execution events can be missed across retries and server reconnects.
  // Re-arm from panel renders so a hidden panel doesn't keep polling.
  let refreshScheduled = false
  function watchRunning(tab) {
    if (!tab || refreshScheduled) return
    refreshScheduled = true
    task.delay(5, async () => {
      refreshScheduled = false
      const selected = sessions.Routed()
      if (!selected || pending || checking || scheduled) return
      if (state?.sessionID === selected.id) await checkModels(selected)
      else if (!state && !error) load()
    })
  }
  function scheduleCheck() {
    if (scheduled || !state || pending) return
    if (checking) { queued = true; return }
    scheduled = true
    task.delay(0.75, async () => {
      scheduled = false
      await checkModels(sessions.Routed())
    })
  }
  function load(update, sync = false) {
    if (picker) { picker = null; popup.Close() }
    const tab = sessions.Routed()
    const token = ++generation
    injectionNotice = ""
    checking = queued = syncing = false
    mismatches = 0
    blockedModels = []
    syncError = ""
    error = ""
    if (!update) state = null
    pending = !!tab
    changed.Fire()
    if (!tab) return
    task.spawn(async () => {
      try {
        const result = await server.RpcAsync("openmaxx.panel", update ? "save" : "state", { sessionID: tab.id, ...update }, rpcOptions(tab))
        const next = result.json?.output ?? result.json
        if (next?.error) throw Error(next.error)
        if (!result.ok || next?.sessionID !== tab.id) throw Error("OpenMaxx server plugin unavailable")
        if (update && draftFor(tab) === update) drafts.delete(tabKey(tab))
        if (token !== generation || !current(tab)) return
        if (!update) {
          const get = path => server.RequestAsync("GET", path, undefined, { server: tab.serverId, directory: tab.directory })
          const [agents, models] = await Promise.all([get("/api/agent"), get("/api/model")])
          if (token !== generation || !current(tab)) return
          if (!agents.ok || !models.ok) throw Error("Cannot load agents or models")
          defaults = {}
          for (const a of agents.json.data) {
            const m = a.model
            if (m) defaults[a.id] = `${m.providerID}/${m.id}${m.variant ? "#" + m.variant : ""}`
          }
          catalog = models.json.data.filter(m => m.enabled !== false && (!m.type || m.type === "chat"))
        }
        if (sync) drafts.set(tabKey(tab), { expected: next, changes: {}, sync: true })
        state = next
      } catch (e) {
        if (token === generation) error = String(e)
      } finally {
        if (token === generation) {
          pending = false
          changed.Fire()
          await checkModels(tab)
        }
      }
    })
  }
  const ref = m => `${m.providerID}/${m.id}`
  function levels(m, includeDefault = false) {
    if (!m) return []
    const variants = (m.variants || []).filter(v => v.enabled !== false && !v.disabled).map(v => v.id)
    return [...new Set((m.variants?.length ? variants : m.capabilities?.reasoning?.effort || []).filter(v => v && (includeDefault || v !== "default")))]
  }
  function open(role, base, effort, anchorKey, reasoning = false) {
    search.SetText("")
    picker = { role, base, effort, reasoning, tab: sessions.Routed() }
    changed.Fire()
    popup.Open({ id: "models", anchorKey, side: "bottom", align: "start", gap: 5 })
  }
  const label = v => ({ medium: "Med", xhigh: "XHigh" }[v] || (v ? v[0].toUpperCase() + v.slice(1) : ""))
  ctx.AddPopover({
    id: "models", title: "Choose model", width: 460,
    render(view) {
      const p = picker
      if (!p) return null
      const version = `${p.role}:${search.Version()}:${changed.Version()}`
      return view.Memo("picker", version, () => {
        const inherit = level => {
          if (p === picker && current(p.tab)) stage(p.role, level ? `inherit#${level}` : "inherit")
        }
        if (p.reasoning) {
          const options = ["", ...Array.from(new Set(catalog.flatMap(m => levels(m, true)))).sort()]
          return ui.frame({ direction: "col", w: 460, px: 7, py: 7, gap: 5, radius: 8, shadow: "floating", fill: "surface-1" }, [
            ui.text("Reasoning · exact match required on the parent model", { size: 12, color: "text-weak" }),
            ui.virtualList({ key: "inherit-options", w: 446, h: Math.min(290, options.length * 29),
              count: options.length, estimatedRowHeight: 29, version, scrollToIndex: 0,
              renderRow(i) {
                const level = options[i], active = level === (p.effort || "")
                const title = level || "Inherit parent reasoning"
                return ui.frame({ key: `inherit-level-${level}`, direction: "row", align: "center", h: 29, px: 8, gap: 6,
                  radius: 5, hover: "surface-hover", fill: active ? "surface-selected" : undefined, focusable: true,
                  label: title, onPress: view.Handler(() => inherit(level)) }, [
                  ui.text(title, { size: 13, color: "text-base" }), active && ui.icon("check", { size: 13, color: "icon-base" }),
                ])
              },
            }),
          ])
        }
        const query = search.Text().trim().toLowerCase().split(/\s+/)
        const selected = catalog.find(m => ref(m) === p.base)
        const levelsFor = m => levels(m).includes(p.effort) ? p.effort : ""
        const choose = (m, level) => {
          if (!m || p !== picker || !current(p.tab)) return
          const id = ref(m)
          recent.Set([id, ...recent.Get().filter(x => x !== id)].slice(0, 5))
          stage(p.role, id + (level ? "#" + level : ""))
        }
        const matches = catalog.filter(m => query.every(q => `${ref(m)} ${m.name || ""}`.toLowerCase().includes(q)))
        const rows = [], seen = new Set()
        const stars = favorites.Get()
        const group = (heading, items, showProvider) => {
          const rest = items.filter(m => m && !seen.has(ref(m)))
          if (!rest.length) return
          rows.push({ heading })
          for (const m of rest) { seen.add(ref(m)); rows.push({ m, showProvider }) }
        }
        const byID = id => matches.find(m => ref(m) === id)
        group("Favorites", stars.map(byID), true)
        const used = [...new Set([p.base, ...recent.Get(), ...Object.values(state.models).map(x => x.split("#")[0])])]
        group("Recent", used.map(byID).filter(Boolean).slice(0, 5), true)
        const providers = new Map()
        for (const m of matches) {
          if (!providers.has(m.providerID)) providers.set(m.providerID, [])
          providers.get(m.providerID).push(m)
        }
        for (const [provider, items] of providers) group(items[0].providerName || provider, items, false)
        const first = rows.find(r => r.m)?.m
        const small = str => ui.text(str, { size: 12, color: "text-weak", truncate: true, shrink: true, minW: 0 })
        const variants = levels(selected)
        const w = 446
        return ui.frame({ direction: "col", w: 460, minW: 460, shrink: false, radius: 8, shadow: "floating",
          px: 7, pt: 7, pb: 4, gap: 4, fill: "surface-1" }, [
          ui.frame({ direction: "row", w, h: 32, align: "center", px: 10, fill: "surface-2", radius: 6 }, [
            ui.field({ editor: search, key: "search", grow: 1, variant: "bare", placeholder: "Search models",
              onSubmit: view.Handler(() => { if (first) choose(first, levelsFor(first)) }) }),
          ]),
          query.every(q => "inherit parent model".includes(q)) && ui.button({ key: "inherit-model", text: "Inherit parent model",
            size: "small", variant: "outline", onPress: view.Handler(() => inherit(p.base ? "" : p.effort)) }),
          !draftFor(p.tab) && !state.local[p.role] && !differsFromDefaults() &&
            typeof state.originals[p.role] === "string" && state.originals[p.role] !== state.models[p.role] &&
            query.every(q => "restore original default".includes(q)) && ui.button({
              key: `restore-${p.role}`, text: "Restore original default", size: "small", variant: "outline",
              onPress: view.Handler(() => { if (p === picker && current(p.tab)) stage("restoreOriginal", p.role) }),
            }),
          rows.length ? ui.virtualList({ key: "results", w, h: Math.min(310, rows.length * 31),
            count: rows.length, estimatedRowHeight: 31, version, scrollToIndex: 0,
            renderRow(i) {
              const { heading, m, showProvider } = rows[i]
              if (heading) return ui.row({ w, h: 31, px: 8, align: "center" }, [small(heading)])
              const id = ref(m), star = stars.includes(id), active = p.base === id
              return ui.row({ key: "row-" + id, w, h: 31, align: "center", gap: 2 }, [
                ui.frame({ key: "star-" + id, w: 24, h: 26, center: true, radius: 4, hover: "surface-hover",
                  focusable: true, label: star ? "Unfavorite" : "Favorite", onPress: view.Handler(() => {
                    favorites.Set(star ? stars.filter(x => x !== id) : [id, ...stars])
                    changed.Fire()
                  }) }, [small(star ? "★" : "☆")]),
                ui.frame({ key: id, direction: "row", h: 30, grow: 1, minW: 0, gap: 6, align: "center", px: 6,
                  radius: 5, hover: "surface-hover", fill: active ? "surface-selected" : undefined, focusable: true,
                  label: id, help: id, onPress: view.Handler(() => choose(m, levelsFor(m))) }, [
                  ui.text(m.name || m.id, { size: 13, color: "text-base", minW: 0, shrink: true, truncate: true }),
                  !!levelsFor(m) && small(label(levelsFor(m))),
                  showProvider && small("· " + m.providerID),
                  active && ui.icon("check", { size: 13, color: "icon-base" }),
                ]),
              ])
            },
          }) : small("No matching models"),
          variants.length > 0 && ui.frame({ w, h: 1, fill: "border-weak" }),
          variants.length > 0 && ui.row({ w, h: 34, gap: 2, align: "center" }, variants.map(v =>
            ui.frame({ key: "level-" + v, h: 26, grow: 1, minW: 0, shrink: true, center: true, radius: 5,
              fill: p.effort === v ? "surface-selected" : undefined, hover: "surface-hover", focusable: true,
              label: label(v), help: p.effort === v ? "Use provider default" : `Set ${v} reasoning`,
              onPress: view.Handler(() => choose(selected, p.effort === v ? "" : v)) }, [small(label(v))]))),
        ])
      })
    },
  })
  sessions.RoutedChanged.Connect(() => load())
  for (const name of ["session.created", "session.updated", "session.deleted", "session.status", "session.idle", "session.execution.", "session.model.selected", "session.agent.selected"]) {
    server.OnEvent(name, { allServers: true }).Connect(event => {
      const tab = sessions.Routed()
      if (tab && (!tab.serverId || event.serverId === tab.serverId)) scheduleCheck()
    })
  }
  ctx.AddCommand({ id: "open", title: "OpenMaxx: Agent models", run: () => layout.OpenPanel("main") })
  ctx.AddSlot({ id: "shortcut", at: "sidebar.footer", render: view => quickbtn.Get()
    ? ui.button({ key: "openmaxx", text: "OpenMaxx", size: "small", onPress: view.Handler(() => layout.OpenPanel("main")) })
    : null })
  ctx.AddPanel({
    id: "main", title: "OpenMaxx", icon: "models",
    render(view) {
      const tab = sessions.Routed()
      watchRunning(tab)
      return view.Memo("controls", `${tab?.id}:${changed.Version()}:${search.Version()}:${quickbtn.Version()}`, () => {
        const text = (s, strong = false) => ui.text(s, { size: strong ? 12 : 11, weight: strong ? "medium" : "regular",
          color: strong ? "text-strong" : "text-weak", truncate: true, minW: 0, shrink: true })
        const row = children => ui.row({ w: "full", gap: 6, align: "center" }, children)
        const spacer = () => ui.frame({ grow: 1 })
        const handler = fn => view.Handler(() => { if (!pending && current(tab)) fn() })
        const button = (key, label, action, disabled = false) => ui.button({ key, text: label, size: "small", variant: "outline", disabled: pending || disabled, onPress: handler(() => { if (!disabled) action() }) })
        const select = (key, label, action, help) => ui.frame({
          key, direction: "row", align: "center", h: 25, radius: 5, px: 6, gap: 3, minW: 0,
          grow: 1, shrink: true, fill: "surface-2",
          hover: "surface-hover", press: "surface-press", focusable: true, label: help, help, onPress: handler(action),
        }, [text(label, true), spacer(), ui.icon("chevron-down", { size: 12, color: "icon-weak" })])
        const rows = []
        rows.push(row([spacer(), ui.button({
          key: "quickbtn", text: quickbtn.Get() ? "On · Quickbtn" : "Off · Quickbtn",
          size: "small", variant: "outline",
          onPress: view.Handler(() => quickbtn.Set(!quickbtn.Get())),
        }), spacer()]))
        const draft = draftFor(tab)
        const count = draft ? Object.keys(draft.changes).length + Object.keys(draft.toolChanges || {}).length + Number(draft.direct !== undefined) + Number(!!(draft.sync || draft.makeDefault)) : 0
        const footer = []
        if (draft && state) {
          footer.push(row([
            text(pending ? "Saving…" : draft.makeDefault ? "Update global defaults" : draft.sync ? "Sync from defaults" : `${count} unsaved ${count === 1 ? "change" : "changes"}`, true), spacer(),
            button("abort", "Abort", () => { drafts.delete(tabKey(tab)); load() }),
            ui.button({ key: "save", text: "Save", size: "small", disabled: pending, onPress: handler(() => load(draft)) }),
          ]))
        }
        if (!tab) rows.push(text("Open a session to manage agents."))
        if (error) rows.push(text(error))
        const status = []
        if (syncError) status.push(text(syncError))
        if (state && tab?.id === state.sessionID) {
          const direct = draft?.direct ?? (draft?.sync ? draft.expected.defaultDirect : state.direct)
          rows.push(row([text("Configuration", true), spacer(),
            button("sync", "Sync ↓", () => load(undefined, true)),
            button("default", draft?.makeDefault ? "✓ Make default" : "Make default", () => stage("makeDefault", !draft?.makeDefault), !differsFromDefaults(draft))]))
          rows.push(text(draft?.makeDefault ? "Save publishes these settings for all sessions." : draft?.sync ? "Save replaces session overrides with global defaults." : "Sync loads global defaults into this draft."))
          if (mismatches) status.push(ui.row({ key: "sync-status", w: "full", shrink: false, gap: 6, align: "center" }, [
            text(`${mismatches} out of sync${draft ? " · Save or abort first" : ""}`, true), spacer(),
            ui.button({ key: "sync-session", text: syncing ? "Syncing…" : "Sync session", size: "small",
              disabled: pending || !!draft || mismatches <= blockedModels.length,
              onPress: handler(() => task.spawn(() => checkModels(tab, true))) }),
          ]))
          if (blockedModels.length) {
            const issue = blockedModels[0]
            const more = blockedModels.length > 1 ? ` (+${blockedModels.length - 1} more)` : ""
            status.push(text(`${issue.role}: ${issue.model} has no '${issue.level}'${more}`, true))
            status.push(text(`Choose ${issue.available.length ? issue.available.join(", ") + " or " : ""}Inherit reasoning.`))
          }
          rows.push(row([ui.col({ gap: 2, grow: 1 }, [text("Orchestration", true), text(draft?.makeDefault ? "Global default" : "This session")]),
            button("inject", injecting.has(tabKey(tab)) ? "Injecting…" : "Inject prompt", () => inject(tab), direct || state.direct || injecting.has(tabKey(tab))),
            button("direct", direct ? "Off · Enable" : "On · Disable", () => stage("direct", !direct))]))
          if (injectionNotice) rows.push(text(injectionNotice))
        }
        rows.push(row([text(draft?.makeDefault ? "Agent models · global" : "Agent models · this session"), spacer(), button("refresh", pending ? "Loading…" : "Refresh", () => load())]))
        if (state && tab?.id === state.sessionID) {
          for (const [group, roles] of groups) {
            rows.push(row([text(group, true), ui.frame({ grow: 1, h: 1, fill: "border-weak" })]))
            for (const [role, depth, description, rowID = role] of roles) {
              const proposed = draft?.changes[role]
              const reset = draft?.makeDefault && !state.local[role] ? state.originals[role] : state.defaults[role]
              const saved = displayedModel(role, draft)
              const [id, effort] = (saved ?? defaults[role] ?? "").split("#")
              const base = id === "inherit" ? "" : id
              const model = catalog.find(m => ref(m) === base)
              const name = model?.name || base.slice(base.indexOf("/") + 1) || "Inherit parent model"
              const key = `model-${rowID}`
              const title = role === "research-worker" ? "Research worker" : role[0].toUpperCase() + role.slice(1)
              const names = state.groups || []
              const blocked = draft?.toolChanges?.[role] ?? (draft?.sync ? draft.expected.defaultTools : state.tools)?.[role] ?? []
              const dirty = saved !== state.models[role] || JSON.stringify(blocked) !== JSON.stringify(state.tools?.[role] || [])
              const header = [text((dirty ? "• " : "") + title, true), text("· " + description), spacer()]
              const toolsLabel = `Tools ${names.length - blocked.length}/${names.length}`
              header.push(ui.frame({
                key: `tools-${rowID}`, role: "button", focusable: true, disabled: pending,
                label: toolsLabel, help: `${title} · ${toolsLabel}`, h: 19, px: 5, radius: 4, center: true,
                fill: expanded === rowID ? "surface-selected" : "surface-2", hover: "surface-hover",
                onPress: handler(() => {
                  expanded = expanded === rowID ? "" : rowID
                  changed.Fire()
                }),
              }, [ui.text(blocked.length ? toolsLabel : "Tools", { size: 11, color: "text-base" })]))
              if (!draft?.sync && typeof reset === "string" && reset !== saved && proposed !== "") header.push(button(`reset-${rowID}`, "Reset", () => stage(role, "")))
              const display = base ? `${base.split("/")[0]} / ${name.replace(/Abliterated Value/i, "AV")}  ${label(effort)}` : name
              const controls = [select(key, display, () => open(role, base, effort, key), base || "Choose model")]
              if (!base) {
                const levelKey = `reasoning-${rowID}`
                controls.push(select(levelKey, effort || "Inherit reasoning", () => open(role, base, effort, levelKey, true),
                  effort ? `Require exact variant: ${effort}` : "Inherit parent reasoning"))
              }
              const card = [row(header), row(controls)]
              if (expanded === rowID) {
                const set = list => stage("tools", { agent: role, blocked: list })
                card.push(text("Checked tools follow OpenCode permissions."))
                const checkbox = group => {
                  const checked = !blocked.includes(group)
                  const caption = toolLabels[group] || group
                  return ui.frame({
                    key: `tool-${rowID}-${group}`, direction: "row", align: "center", gap: 5,
                    grow: 1, w: 0, minW: 0, h: 26, px: 5, radius: 5, hover: "surface-hover",
                    focusable: true, label: `${caption}: ${checked ? "enabled" : "disabled"}`, help: caption,
                    onPress: handler(() => set(names.filter(g => g === group ? checked : blocked.includes(g)))),
                  }, [ui.text(checked ? "☑" : "☐", { size: 15, color: checked ? "text-strong" : "text-weak" }), text(caption, checked)])
                }
                for (let i = 0; i < names.length; i += 2) {
                  card.push(row([checkbox(names[i]), names[i + 1] ? checkbox(names[i + 1]) : ui.frame({ grow: 1, w: 0 })]))
                }
                card.push(row([button(`all-${rowID}`, "All", () => set([])),
                  button(`none-${rowID}`, "None", () => set(names)),
                  button(`defaults-${rowID}`, "Defaults", () => set(state.defaultTools[role] || []))]))
              }
              rows.push(ui.col({ key: rowID, w: "full", shrink: false, pl: depth * 14 }, [
                ui.col({ w: "full", gap: 3, px: 6, py: 4, radius: 6, fill: "surface-1" }, card),
              ]))
            }
          }
        }
        return ui.col({ key: "openmaxx-models", w: "full", h: "full", pad: 8, gap: 6 }, [
          ...status,
          ui.col({ key: "roles", w: "full", grow: 1, minH: 0, gap: 4, scrollY: true }, rows),
          ...footer,
        ])
      })
    },
  })
  load()
})
