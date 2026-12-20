/** Publish this TUI's owned OpenCode tabs through the shared tmux state helper. */
export type AttentionEvent = {
  readonly type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" | "session.status" | "permission.asked" | "permission.replied" | "form.created" | "form.replied" | "form.cancelled"
  readonly id: string
  readonly created?: number
  readonly durable?: { readonly aggregateID: string; readonly seq: number }
  readonly data: Record<string, unknown>
}

type Outcome = "completion" | "failure" | "interrupted"
type Tab = { readonly sessionID: string; readonly active?: boolean; readonly title?: string }
type SessionInfo = { readonly id: string; readonly title?: string; readonly location?: { readonly directory?: string }; readonly time: { readonly busy?: number; readonly idle?: number; readonly updated?: number }; readonly outcome?: "succeeded" | "failed" | "interrupted" }
type SessionMessage = { readonly id: string; readonly type: string; readonly outcome?: "succeeded" | "failed" | "interrupted"; readonly time?: { readonly created?: number }; readonly content?: readonly { readonly type: string; readonly text?: string }[] }
type FocusRequest = { readonly kind: "focus" | "observe"; readonly operationId: string; readonly sessionID?: string; readonly incarnation?: string; readonly key?: string; readonly deadline: number }

export type PublishedSession = {
  readonly id: string
  readonly incarnation: string
  readonly title: string
  readonly directory: string
  readonly firstSeenMs: number
  readonly latestActivityMs: number
  readonly working: boolean
  readonly inputs: readonly string[]
  readonly terminal?: { readonly id: string; readonly outcome: Outcome }
}

export type SessionSnapshot = { readonly selected: string | null; readonly sessions: readonly PublishedSession[] }
export type AttentionMemory = { readonly nextIncarnation: number; readonly tabs: Record<string, StoredTab> }
type StoredTab = {
  readonly incarnation: string
  readonly firstSeenMs: number
  latestActivityMs: number
  title?: string
  directory?: string
  working: boolean
  inputs: string[]
  terminal?: { id: string; outcome: Outcome }
  lastSeq?: number
  observedBusy?: number
  observedIdle?: number
  observedTerminalID?: string
  terminalAwaitingIdle?: boolean
  lastTerminalAt?: number
  observedStatus?: "idle" | "running"
  baseline?: boolean
}

export type AttentionHost = {
  readonly pane: string
  readonly owner: string
  activationID: string
  tabs: () => readonly Tab[]
  session: (sessionID: string) => SessionInfo | undefined
  root?: (sessionID: string) => string | undefined
  status: (sessionID: string) => "idle" | "running"
  inputs?: (sessionID: string) => { readonly permissions?: readonly string[]; readonly forms?: readonly string[] } | undefined
  messages: (sessionID: string) => readonly SessionMessage[] | undefined
  syncMessages?: (sessionID: string) => Promise<void>
  current: () => { readonly activeID?: string; readonly routeSessionID?: string; readonly fresh: boolean }
  focus: (sessionID: string) => boolean
  now: () => number
  memory?: AttentionMemory
  persist?: (memory: AttentionMemory) => void
  register: () => Promise<unknown>
  publish: (snapshot: SessionSnapshot, revision: number) => Promise<void>
  claimFocus?: () => Promise<FocusRequest | undefined>
  confirmFocus?: (operationID: string, sessionID: string, incarnation: string) => Promise<boolean>
  expireFocus?: (operationID: string) => Promise<void>
  observeTab?: (sessionID: string, incarnation: string, knownAlerts: readonly string[]) => Promise<void>
  dispose: () => Promise<void>
}

const canonicalTerminalID = (id: string) => id.startsWith("evt_") ? `msg_${id.slice(4)}` : id
const eventSessionID = (data: Record<string, unknown>) => typeof data.sessionID === "string" ? data.sessionID : undefined
const form = (data: Record<string, unknown>) => {
  const value = data.form
  if (!value || typeof value !== "object") return undefined
  const item = value as Record<string, unknown>
  return typeof item.sessionID === "string" && typeof item.id === "string" ? { sessionID: item.sessionID, id: item.id } : undefined
}
const outcome = (value: SessionInfo["outcome"]): Outcome | undefined => value === "succeeded" ? "completion" : value === "failed" ? "failure" : value === "interrupted" ? "interrupted" : undefined
const activity = (item: StoredTab, value: number | undefined) => { if (typeof value === "number" && Number.isFinite(value)) item.latestActivityMs = Math.max(item.latestActivityMs, value) }

/** Public controller boundary: typed TUI events in, per-session snapshots out. */
export async function createTmuxAttention(host: AttentionHost) {
  let registered = false
  let active = true
  let revision = 0
  let published: string | undefined
  let nextIncarnation = host.memory?.nextIncarnation ?? 0
  const tabs = new Map<string, StoredTab>(Object.entries(host.memory?.tabs ?? {}).map(([id, item]) => [id, { ...item, inputs: [...item.inputs] }]))
  let lastActive: string | undefined
  let known = new Map<string, string[]>()

  let saved: string | undefined
  const save = () => {
    const memory = { nextIncarnation, tabs: Object.fromEntries([...tabs].map(([id, item]) => [id, { ...item, inputs: [...item.inputs] }])) }
    const encoded = JSON.stringify(memory)
    if (encoded === saved) return
    host.persist?.(memory)
    saved = encoded
  }
  const restoreRegistration = (value: unknown) => {
    if (!value || typeof value !== "object") return
    const sessions = (value as { sessions?: unknown }).sessions
    if (!Array.isArray(sessions)) return
    for (const candidate of sessions) {
      if (!candidate || typeof candidate !== "object") continue
      const item = candidate as Partial<PublishedSession>
      if (typeof item.id !== "string" || typeof item.incarnation !== "string" || tabs.has(item.id)) continue
      const terminal = item.terminal && typeof item.terminal.id === "string" && (item.terminal.outcome === "completion" || item.terminal.outcome === "failure" || item.terminal.outcome === "interrupted") ? item.terminal : undefined
      tabs.set(item.id, {
        incarnation: item.incarnation,
        firstSeenMs: typeof item.firstSeenMs === "number" ? item.firstSeenMs : host.now(),
        latestActivityMs: typeof item.latestActivityMs === "number" ? item.latestActivityMs : host.now(),
        title: typeof item.title === "string" ? item.title : "", directory: typeof item.directory === "string" ? item.directory : "",
        working: item.working === true, inputs: Array.isArray(item.inputs) ? item.inputs.filter((key): key is string => typeof key === "string") : [], terminal,
      })
    }
  }
  const claim = async () => {
    if (registered || !active) return registered
    try { restoreRegistration(await host.register()); registered = true; return true } catch { return false }
  }
  const own = (id: string) => host.tabs().some((tab) => tab.sessionID === id)
  const state = (id: string) => {
    const current = tabs.get(id)
    if (current) return current
    const created: StoredTab = { incarnation: `tab-${++nextIncarnation}`, firstSeenMs: host.now(), latestActivityMs: host.now(), working: false, inputs: [] }
    tabs.set(id, created)
    return created
  }
  const selected = () => {
    const current = host.current()
    const routed = current.routeSessionID ? host.root?.(current.routeSessionID) ?? current.routeSessionID : undefined
    return routed && own(routed) ? routed : null
  }
  const snapshot = (): SessionSnapshot => ({
    selected: selected(),
    sessions: host.tabs().map((tab) => {
      const item = state(tab.sessionID)
      const info = host.session(tab.sessionID)
      return { id: tab.sessionID, incarnation: item.incarnation, title: info?.title ?? (item.title || tab.title || ""), directory: info?.location?.directory ?? item.directory ?? "", firstSeenMs: item.firstSeenMs, latestActivityMs: item.latestActivityMs, working: item.working, inputs: [...item.inputs].sort(), ...(item.terminal ? { terminal: item.terminal } : {}) }
    }),
  })
  const publish = async (force = false) => {
    if (!(await claim())) return
    const next = snapshot()
    const encoded = JSON.stringify(next)
    if (!force && encoded === published) return
    await host.publish(next, ++revision)
    published = encoded
  }
  const base = (id: string) => {
    const item = state(id)
    const info = host.session(id)
    if (!item.baseline) {
      item.baseline = true
      item.observedBusy = info?.time.busy
      item.observedIdle = info?.time.idle
      item.observedTerminalID = info ? terminalMarker(id, info)?.id : undefined
      item.observedStatus = host.status(id)
      item.working = item.observedStatus === "running"
      item.title = info?.title ?? ""
      item.directory = info?.location?.directory ?? ""
    }
    return item
  }
  const terminalMarker = (id: string, value: SessionInfo) => {
    const expected = outcome(value.outcome)
    if (!expected || value.time.idle === undefined) return undefined
    // Transcript order is authoritative. An older matching idle marker cannot
    // describe the current execution when the newest marker disagrees.
    const marker = (host.messages(id) ?? []).findLast((message) => message.type === "idle")
    if (!marker || marker.type !== "idle" || marker.outcome !== value.outcome || typeof marker.time?.created !== "number" || marker.time.created > value.time.idle) return undefined
    return { id: marker.id, outcome: expected, created: marker.time.created }
  }
  // Ordinary assistant text can ask for input without creating a form. Only
  // the last assistant reply before the matching successful idle is eligible.
  const questionAt = (id: string, markerID: string) => {
    const messages = host.messages(id) ?? []
    const index = messages.findIndex((message) => message.id === markerID)
    for (let i = index - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.type === "idle" || message.type === "user") return false
      if (message.type !== "assistant") continue
      const part = message.content?.findLast((value) => value.type === "text")
      return typeof part?.text === "string" && /[?？]\s*$/u.test(part.text.trim().replace(/[*_`"'”’]+$/u, ""))
    }
    return false
  }
  const clearQuestion = (item: StoredTab) => { item.inputs = item.inputs.filter((key) => !key.startsWith("question:")) }
  const reconcileOne = async (id: string) => {
    const item = base(id)
    const info = host.session(id)
    if (!info) return
    const currentStatus = host.status(id)
    item.title = info.title ?? ""
    item.directory = info.location?.directory ?? ""
    const liveInputs = host.inputs?.(id)
    if (liveInputs) {
      const nextInputs = [
        ...(liveInputs.permissions ? liveInputs.permissions.map((value) => `permission:${value}`) : item.inputs.filter((key) => key.startsWith("permission:"))),
        ...(liveInputs.forms ? liveInputs.forms.map((value) => `form:${value}`) : item.inputs.filter((key) => key.startsWith("form:"))),
        ...item.inputs.filter((key) => key.startsWith("question:")),
      ].sort()
      if (JSON.stringify(nextInputs) !== JSON.stringify([...item.inputs].sort())) item.inputs = nextInputs
    }
    const busy = info.time.busy
    const busyAdvanced = busy !== undefined && (item.observedBusy === undefined || busy > item.observedBusy)
    const starting = currentStatus === "running" && (busyAdvanced || (!item.terminalAwaitingIdle && item.observedStatus === "idle"))
    if (starting) {
      item.working = true; item.terminal = undefined; item.terminalAwaitingIdle = false; clearQuestion(item)
      item.observedStatus = "running"; activity(item, busy)
    }
    if (busyAdvanced) item.observedBusy = busy
    const marker = terminalMarker(id, info)
    if (currentStatus === "idle" && marker) {
      const sameTerminal = marker.id === item.terminal?.id
      const newTerminal = marker.id !== item.observedTerminalID && info.time.idle !== undefined && (item.observedIdle === undefined || info.time.idle > item.observedIdle || item.observedStatus === "running")
      const coherent = !item.terminalAwaitingIdle || sameTerminal || (item.lastTerminalAt !== undefined && marker.created > item.lastTerminalAt)
      if (coherent && (sameTerminal || newTerminal)) {
        if (!sameTerminal) {
          item.terminal = { id: marker.id, outcome: marker.outcome }; activity(item, marker.created)
        }
        item.working = false; item.terminalAwaitingIdle = false; item.observedStatus = "idle"
        if (marker.outcome === "completion" && questionAt(id, marker.id)) {
          const key = `question:${marker.id}`
          clearQuestion(item); item.inputs.push(key)
        } else if (!sameTerminal || marker.outcome !== "completion") clearQuestion(item)
        item.observedIdle = info.time.idle; item.observedTerminalID = marker.id; item.lastTerminalAt = marker.created
      } else if (!item.terminalAwaitingIdle && marker.id === item.observedTerminalID && !item.working) {
        item.observedStatus = "idle"
      }
    } else if (currentStatus === "idle" && !item.terminalAwaitingIdle && !item.working) {
      item.observedStatus = "idle"
    }
    if (currentStatus === "idle" && info.time.idle !== undefined && !marker) {
      const sync = host.syncMessages?.(id)
      if (sync) void sync.catch(() => undefined)
    }
    if (currentStatus === "running" && !item.terminalAwaitingIdle && !item.working) {
      item.working = true; item.observedStatus = "running"; activity(item, busy)
    }
  }
  const manualObservation = async () => {
    const current = host.current()
    const id = current.activeID && current.routeSessionID && current.activeID === (host.root?.(current.routeSessionID) ?? current.routeSessionID) ? current.activeID : undefined
    // Tab changes are reactive ordered observations. Unlike an ordinary pane
    // visit, they can conservatively use the immutable prior tab snapshot.
    if (!id || !tabs.has(id)) return
    if (lastActive && lastActive !== id) {
      const item = tabs.get(id)!
      await host.observeTab?.(id, item.incarnation, known.get(id) ?? [])
    }
    lastActive = id
    known = new Map([...tabs].map(([key, item]) => [key, [...item.inputs, ...(item.terminal ? [item.terminal.id] : [])]]))
  }
  const focus = async () => {
    const request = await host.claimFocus?.()
    if (!request) return
    if (host.now() > request.deadline) return void await host.expireFocus?.(request.operationId)
    // A generic manual-pane observation has no target. It may be confirmed
    // only from a fresh exact active root; it must never focus a tab.
    if (!request.sessionID || !request.incarnation) {
      if (request.kind !== "observe") return void await host.expireFocus?.(request.operationId)
      const current = host.current()
      const observed = current.activeID && current.routeSessionID && current.activeID === (host.root?.(current.routeSessionID) ?? current.routeSessionID) ? current.activeID : undefined
      const item = observed ? tabs.get(observed) : undefined
      if (!current.fresh || !observed || !item) return
      if (!(await host.confirmFocus?.(request.operationId, observed, item.incarnation))) await host.expireFocus?.(request.operationId)
      return
    }
    const item = tabs.get(request.sessionID)
    if (!item || item.incarnation !== request.incarnation) return void await host.expireFocus?.(request.operationId)
    if (request.kind === "focus" && !own(request.sessionID)) return void await host.expireFocus?.(request.operationId)
    if (request.kind === "focus" && !host.focus(request.sessionID)) return void await host.expireFocus?.(request.operationId)
    const current = host.current()
    const root = current.routeSessionID ? host.root?.(current.routeSessionID) ?? current.routeSessionID : undefined
    if (!own(request.sessionID) || tabs.get(request.sessionID)?.incarnation !== request.incarnation || current.activeID !== request.sessionID || root !== request.sessionID || host.now() > request.deadline || (request.kind === "observe" && !current.fresh)) return void await host.expireFocus?.(request.operationId)
    if (!(await host.confirmFocus?.(request.operationId, request.sessionID, request.incarnation))) {
      await host.expireFocus?.(request.operationId)
      return
    }
    // The confirmed explicit selection owns its acknowledgement. Do not send
    // a later manual-tab observation for this same focus transition.
    lastActive = request.sessionID
    known = new Map([...tabs].map(([key, value]) => [key, [...value.inputs, ...(value.terminal ? [value.terminal.id] : [])]]))
  }
  const deliver = async (event: AttentionEvent) => {
    const raw = eventSessionID(event.data) ?? form(event.data)?.sessionID
    const id = raw ? host.root?.(raw) ?? raw : undefined
    if (!id || !own(id)) return
    const item = base(id)
    const sequence = event.durable?.seq
    if (sequence !== undefined && (item.lastSeq ?? -1) >= sequence) return
    const when = event.created
    switch (event.type) {
      case "session.execution.started":
        if (sequence === undefined) return
        item.lastSeq = sequence; item.working = true; item.terminal = undefined; item.terminalAwaitingIdle = false; clearQuestion(item)
        item.observedStatus = "running"; if (when !== undefined) item.observedBusy = when; activity(item, when); break
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        if (sequence === undefined || (event.type === "session.execution.interrupted" && event.data.reason === "shutdown")) return
        item.lastSeq = sequence; item.working = false; clearQuestion(item)
        item.terminalAwaitingIdle = true; item.lastTerminalAt = when
        item.terminal = { id: canonicalTerminalID(event.id), outcome: event.type.endsWith("succeeded") ? "completion" : event.type.endsWith("failed") ? "failure" : "interrupted" }
        activity(item, when); break
      case "permission.asked":
        if (typeof event.data.id !== "string") return
        if (!item.inputs.includes(`permission:${event.data.id}`)) { item.inputs.push(`permission:${event.data.id}`); activity(item, when) }
        break
      case "permission.replied":
        if (typeof event.data.requestID !== "string") return
        item.inputs = item.inputs.filter((key) => key !== `permission:${event.data.requestID}`); item.working = host.status(id) === "running"; activity(item, when); break
      case "form.created": {
        const request = form(event.data); if (!request) return
        if (!item.inputs.includes(`form:${request.id}`)) { item.inputs.push(`form:${request.id}`); activity(item, when) }
        break
      }
      case "form.replied":
      case "form.cancelled":
        if (typeof event.data.id !== "string") return
        item.inputs = item.inputs.filter((key) => key !== `form:${event.data.id}`); item.working = host.status(id) === "running"; activity(item, when); break
      case "session.status":
        { const type = (event.data.status as { type?: string } | undefined)?.type; item.working = type === "busy" || type === "retry"; break }
    }
    save(); await publish()
  }
  const reconcile = async () => {
    const owned = new Set(host.tabs().map((tab) => tab.sessionID))
    for (const id of tabs.keys()) if (!owned.has(id)) tabs.delete(id)
    for (const id of owned) await reconcileOne(id)
    save()
    await publish()
    await manualObservation()
    await focus()
  }
  // Registration is also the hot-reload recovery boundary.  It must happen
  // before a new tab is allocated, so the helper's incarnation is retained.
  await claim()
  let chain = Promise.resolve()
  return {
    event(event: AttentionEvent) { chain = chain.then(() => active ? deliver(event) : undefined).catch(() => undefined); return chain },
    reconcile() { chain = chain.then(() => active ? reconcile() : undefined).catch(() => undefined); return chain },
    dispose() { active = false; chain = chain.then(() => registered ? host.dispose() : undefined).catch(() => undefined); return chain },
  }
}

async function processIdentity() {
  const child = Bun.spawn(["/bin/ps", "-p", String(process.pid), "-o", "lstart="], { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } })
  const text = (await new Response(child.stdout).text()).trim(); await child.exited
  const [, month, day, time, year] = text.split(/\s+/)
  const months: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" }
  return months[month] && day && time && year ? `${process.pid}-${year}${months[month]}${day.padStart(2, "0")}T${time.replace(/:/g, "")}` : undefined
}
async function helper(args: string[], input?: unknown) {
  const config = process.env.XDG_CONFIG_HOME ?? `${process.env.HOME}/.config`
  const child = Bun.spawn(["/bin/sh", `${config}/tmux/scripts/codex-next-waiting.sh`, ...args], { stdin: input === undefined ? "ignore" : new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "ignore" })
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error("tmux attention helper failed")
  return output.trim()
}
const pluginModule = await import("@opencode/plugin/tui").catch(() => undefined)
export default pluginModule?.Plugin.define({
  id: "tmux.attention",
  async setup(context: any) {
    const pane = process.env.TMUX_PANE; const owner = pane ? await processIdentity() : undefined
    if (!pane || !owner) return
    const activationID = crypto.randomUUID()
    const [memory, updateMemory] = context.storage.memory("tmux-attention", { initial: { nextIncarnation: 0, tabs: {} } })
    const root = (id: string) => context.data.session.root(id)
    const attention = await createTmuxAttention({
      pane, owner, activationID, now: () => Date.now(), memory,
      tabs: () => context.ui.tabs.list(), root,
      session: (id) => context.data.session.get(id), status: (id) => context.data.session.status(id),
      inputs: (id) => {
        const permissions = context.data.session.permission.list(id)
        const forms = context.data.session.form.list(id, context.location)
        return permissions === undefined && forms === undefined ? undefined : { ...(permissions ? { permissions: permissions.map((request: { id: string }) => request.id) } : {}), ...(forms ? { forms: forms.map((request: { id: string }) => request.id) } : {}) }
      },
      messages: (id) => context.data.session.message.list(id), syncMessages: async (id) => { await context.data.session.message.sync?.(id) },
      // The public v2.5.1 carrier has no request-scoped fresh read.  Keep manual
      // visits fail-closed; explicit focus still validates tab and route together.
      current: () => { const route = context.ui.router.current(); const list = context.ui.tabs.list(); const active = list.find((tab: Tab) => tab.active)?.sessionID; return { activeID: active, routeSessionID: route.type === "session" ? route.sessionID : undefined, fresh: false } },
      focus: (id) => context.ui.tabs.focus(id),
      persist: (next) => updateMemory((draft: any) => { draft.nextIncarnation = next.nextIncarnation; draft.tabs ??= {}; for (const key of Object.keys(draft.tabs)) delete draft.tabs[key]; Object.assign(draft.tabs, next.tabs) }),
      register: async () => JSON.parse(await helper(["--register", pane, owner, activationID, "opencode"])),
      publish: async (snapshot, revision) => helper(["--publish-sessions", pane, owner, activationID, String(revision)], snapshot),
      claimFocus: async () => { const raw = await helper(["--claim-focus-request", pane, owner, activationID]); return raw ? JSON.parse(raw) : undefined },
      confirmFocus: async (operation, sessionID, incarnation) => {
        const result = JSON.parse(await helper(["--confirm-session-focus", pane, owner, activationID, operation, sessionID, incarnation]))
        return result === true || result?.confirmed === true
      },
      expireFocus: async (operation) => { await helper(["--expire-focus-request", pane, owner, activationID, operation]) },
      observeTab: async (sessionID, incarnation, alerts) => { await helper(["--observe-tab", pane, owner, activationID, sessionID, incarnation], alerts) },
      dispose: async () => { await helper(["--dispose", pane, owner, activationID]) },
    })
    const names: AttentionEvent["type"][] = ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.status", "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled"]
    const stop = names.map((name) => context.data.on(name, (event: AttentionEvent) => void attention.event(event)))
    let reconciling = false
    const interval = setInterval(() => { if (!reconciling) { reconciling = true; void attention.reconcile().finally(() => { reconciling = false }) } }, 1_000)
    return () => { clearInterval(interval); stop.forEach((unsubscribe: () => void) => unsubscribe()); return attention.dispose() }
  },
})
