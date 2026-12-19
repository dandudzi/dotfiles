/** Publish this TUI's local OpenCode attention state to the shared tmux queue. */
export type AttentionEvent = {
  readonly type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" | "session.status" | "permission.asked" | "permission.replied" | "form.created" | "form.replied" | "form.cancelled"
  readonly id: string
  readonly durable?: { readonly aggregateID: string; readonly seq: number }
  readonly data: Record<string, unknown>
}

export type AttentionHost = {
  readonly pane: string
  readonly clientID: string
  activationID: string
  tabs: () => readonly string[]
  status?: (sessionID: string) => "idle" | "running"
  snapshot?: (sessionID: string) => { working?: boolean; permissions?: readonly string[]; forms?: readonly string[] } | undefined
  memory?: Readonly<AttentionMemory>
  persist?: (memory: AttentionMemory) => void
  register: () => Promise<readonly string[]>
  publish: (working: boolean, alerts: readonly string[]) => Promise<void>
  dispose: () => Promise<void>
}

type TabState = {
  startSeq?: number
  lastSeq?: number
  working: boolean
  permissions: Set<string>
  forms: Set<string>
  completion?: { readonly id: string; readonly type: "completion" | "failure" }
}

export type AttentionMemory = Record<string, {
  startSeq?: number
  lastSeq?: number
  working: boolean
  permissions: string[]
  forms: string[]
  completion?: { id: string; type: "completion" | "failure" }
}>

const safe = (value: unknown) => String(value).replace(/[^A-Za-z0-9._-]/g, "_")
const alertID = (clientID: string, sessionID: string, type: string, id: string) => `${safe(clientID)}--${safe(sessionID)}--${safe(type)}--${safe(id)}`
const createState = (): TabState => ({ working: false, permissions: new Set(), forms: new Set() })

function sessionID(data: Record<string, unknown>) {
  return typeof data.sessionID === "string" ? data.sessionID : undefined
}

function form(data: Record<string, unknown>) {
  const value = data.form
  if (!value || typeof value !== "object") return undefined
  const result = value as Record<string, unknown>
  return typeof result.sessionID === "string" && typeof result.id === "string" ? result as { sessionID: string; id: string } : undefined
}

/** Public controller boundary: typed TUI events in, serialized helper state out. */
export async function createTmuxAttention(host: AttentionHost) {
  const tabs = new Map<string, TabState>()
  for (const [id, saved] of Object.entries(host.memory ?? {})) {
    tabs.set(id, { ...saved, permissions: new Set(saved.permissions), forms: new Set(saved.forms) })
  }
  let active = true
  let registered = false
  const claim = async () => {
    if (!active || registered) return registered
    try {
      for (const current of await host.register()) restore(tabs, host.clientID, current)
      registered = true
      return true
    } catch {
      return false
    }
  }
  await claim()
  let chain = Promise.resolve()
  let publishedSnapshot: string | undefined
  const own = (id: string) => host.tabs().includes(id)
  const tab = (id: string) => {
    const current = tabs.get(id) ?? createState()
    tabs.set(id, current)
    return current
  }
  const publish = async (force = false) => {
    // A temporary missing tmux server is retried before publishing. A disposed
    // generation never re-registers and therefore cannot reclaim a replacement.
    if (!(await claim())) return
    const owned = host.tabs()
    if (owned.length === 0 && tabs.size === 0 && !force) return
    const current = owned.map((id) => [id, tabs.get(id)] as const)
    const blocked = current.some(([, item]) => item && (item.permissions.size > 0 || item.forms.size > 0))
    const working = !blocked && current.some(([, item]) => item?.working)
    const alerts = current.flatMap(([id, item]) => item ? [
      ...[...item.permissions].map((request) => alertID(host.clientID, id, "permission", request)),
      ...[...item.forms].map((request) => alertID(host.clientID, id, "form", request)),
      ...(item.completion ? [alertID(host.clientID, id, item.completion.type, item.completion.id)] : []),
    ] : [])
    const snapshot = JSON.stringify([working, alerts])
    if (snapshot === publishedSnapshot) return
    await host.publish(working, alerts)
    publishedSnapshot = snapshot
  }
  const save = () => {
    if (!host.persist) return
    const snapshot: AttentionMemory = {}
    for (const [id, item] of tabs) snapshot[id] = {
      startSeq: item.startSeq, lastSeq: item.lastSeq, working: item.working,
      permissions: [...item.permissions], forms: [...item.forms], completion: item.completion,
    }
    host.persist(snapshot)
  }
  const deliver = async (event: AttentionEvent) => {
    const id = sessionID(event.data) ?? form(event.data)?.sessionID
    if (!id || !own(id)) {
      if (host.tabs().length === 0 && tabs.size > 0) await publish()
      return
    }
    const current = tab(id)
    switch (event.type) {
      case "session.execution.started":
        if (!event.durable || (current.lastSeq ?? -1) >= event.durable.seq) return
        current.startSeq = event.durable.seq
        current.lastSeq = event.durable.seq
        current.working = true
        current.completion = undefined
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
        if (!event.durable || (current.startSeq !== undefined && event.durable.seq <= current.startSeq) || (current.lastSeq ?? -1) >= event.durable.seq) return
        current.lastSeq = event.durable.seq
        current.working = false
        current.completion = { id: event.id, type: event.type.endsWith("succeeded") ? "completion" : "failure" }
        break
      case "session.execution.interrupted":
        if (!event.durable || (current.startSeq !== undefined && event.durable.seq <= current.startSeq) || (current.lastSeq ?? -1) >= event.durable.seq) return
        current.lastSeq = event.durable.seq
        current.working = false
        current.completion = undefined
        break
      case "permission.asked":
        if (typeof event.data.id !== "string") return
        current.permissions.add(event.data.id)
        break
      case "permission.replied":
        if (typeof event.data.requestID !== "string") return
        current.permissions.delete(event.data.requestID)
        current.working = host.status?.(id) === "running"
        break
      case "form.created": {
        const request = form(event.data)
        if (!request) return
        current.forms.add(request.id)
        break
      }
      case "form.replied":
      case "form.cancelled":
        if (typeof event.data.id !== "string") return
        current.forms.delete(event.data.id)
        current.working = host.status?.(id) === "running"
        break
      case "session.status": {
        const status = (event.data.status as { type?: string } | undefined)?.type
        current.working = status === "busy" || status === "retry"
        break
      }
    }
    save()
    await publish()
  }
  const reconcile = async () => {
    const owned = new Set(host.tabs())
    let changed = false
    for (const id of tabs.keys()) {
      if (!owned.has(id)) {
        tabs.delete(id)
        changed = true
      }
    }
    for (const id of owned) {
      const latest = host.snapshot?.(id)
      if (!latest) continue
      const current = tab(id)
      if (latest.permissions && JSON.stringify([...current.permissions]) !== JSON.stringify(latest.permissions)) {
        current.permissions = new Set(latest.permissions)
        changed = true
      }
      if (latest.forms && JSON.stringify([...current.forms]) !== JSON.stringify(latest.forms)) {
        current.forms = new Set(latest.forms)
        changed = true
      }
      if (latest.working !== undefined && current.working !== latest.working) {
        current.working = latest.working
        changed = true
      }
    }
    if (changed) save()
    await publish(true)
  }
  return {
    event(event: AttentionEvent) {
      chain = chain.then(() => active ? deliver(event) : undefined).catch(() => undefined)
      return chain
    },
    dispose() {
      active = false
      chain = chain.then(() => registered ? host.dispose() : undefined).catch(() => undefined)
      return chain
    },
    reconcile() {
      chain = chain.then(() => active ? reconcile() : undefined).catch(() => undefined)
      return chain
    },
  }
}

function restore(tabs: Map<string, TabState>, clientID: string, id: string) {
  const prefix = `${safe(clientID)}--`
  if (!id.startsWith(prefix)) return
  const [session, type, request] = id.slice(prefix.length).split("--")
  if (!session || !type || !request) return
  const current = tabs.get(session) ?? createState()
  tabs.set(session, current)
  if (type === "permission") current.permissions.add(request)
  else if (type === "form") current.forms.add(request)
  else if (type === "completion" || type === "failure") current.completion = { id: request, type }
}

async function processIdentity() {
  const child = Bun.spawn(["/bin/ps", "-p", String(process.pid), "-o", "lstart="], { stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } })
  const text = (await new Response(child.stdout).text()).trim()
  await child.exited
  const [, month, day, time, year] = text.split(/\s+/)
  const months: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" }
  if (!months[month] || !day || !time || !year) return undefined
  return `${process.pid}-${year}${months[month]}${day.padStart(2, "0")}T${time.replace(/:/g, "")}`
}

async function helper(...args: string[]) {
  const config = process.env.XDG_CONFIG_HOME ?? `${process.env.HOME}/.config`
  const child = Bun.spawn(["/bin/sh", `${config}/tmux/scripts/codex-next-waiting.sh`, ...args], { stdout: "pipe", stderr: "ignore" })
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error("tmux attention helper failed")
  return output.trim()
}

const pluginModule = await import("@opencode/plugin/tui").catch(() => undefined)

export default pluginModule?.Plugin.define({
  id: "tmux.attention",
  async setup(context: any) {
    const pane = process.env.TMUX_PANE
    const clientID = pane ? await processIdentity() : undefined
    if (!pane || !clientID) return
    const activationID = crypto.randomUUID()
    const [memory, updateMemory] = context.storage.memory("tmux-attention", { initial: {} })
    const attention = await createTmuxAttention({
      pane,
      clientID,
      activationID,
      tabs: () => {
        const tabs = context.ui.tabs.list().map((tab: { sessionID: string }) => tab.sessionID)
        const route = context.ui.router.current()
        return route.type === "session" ? [...new Set([...tabs, route.sessionID])] : tabs
      },
      status: (sessionID) => context.data.session.status(sessionID),
      snapshot: (sessionID) => {
        const permissions = context.data.session.permission.list(sessionID)
        const forms = context.data.session.form.list(sessionID, context.location)
        return {
          working: context.data.session.status(sessionID) === "running",
          ...(permissions ? { permissions: permissions.map((request: { id: string }) => request.id) } : {}),
          ...(forms ? { forms: forms.map((request: { id: string }) => request.id) } : {}),
        }
      },
      memory,
      persist: (next) => updateMemory((draft: AttentionMemory) => {
        for (const key of Object.keys(draft)) delete draft[key]
        Object.assign(draft, next)
      }),
      register: async () => (await helper("--register", pane, clientID, activationID)).split(",").filter(Boolean),
      publish: async (working, alerts) => helper("--publish", pane, clientID, activationID, working ? "1" : "0", alerts.join(",")),
      dispose: async () => helper("--dispose", pane, clientID, activationID),
    })
    const names: AttentionEvent["type"][] = [
      "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
      "session.status", "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
    ]
    const stop = names.map((name) => context.data.on(name, (event: AttentionEvent) => void attention.event(event)))
    let reconciling = false
    const interval = setInterval(() => {
      if (reconciling) return
      reconciling = true
      void attention.reconcile().finally(() => { reconciling = false })
    }, 1_000)
    return () => {
      clearInterval(interval)
      stop.forEach((unsubscribe: () => void) => unsubscribe())
      return attention.dispose()
    }
  },
})

