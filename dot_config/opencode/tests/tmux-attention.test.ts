import { beforeEach, describe, expect, test } from "bun:test"
import {
  createTmuxAttention,
  type AttentionEvent,
  type AttentionHost,
  type SessionSnapshot,
} from "../plugins/tmux-attention/tui"

const pane = "%42"
const owner = "4242-20261219T173747"

let host: AttentionHost
let tabs: string[]
let sessions: Record<string, AttentionHost["session"] extends (id: string) => infer T ? Exclude<T, undefined> : never>
let published: SessionSnapshot[]
let focused: string[]
let now: number

const event = (type: AttentionEvent["type"], sessionID: string, seq: number, created = seq * 1000): AttentionEvent => ({
  type,
  id: `evt_${seq}`,
  created,
  durable: type.startsWith("session.execution") ? { aggregateID: sessionID, seq } : undefined,
  data: { sessionID },
})

beforeEach(() => {
  tabs = ["session-a"]
  sessions = {
    "session-a": { id: "session-a", title: "A title", location: { directory: "/work/a" }, time: { busy: 10, updated: 10 } },
  }
  published = []
  focused = []
  now = 100
  host = {
    pane,
    owner,
    activationID: "activation-a",
    tabs: () => tabs.map((sessionID) => ({ sessionID, active: sessionID === "session-a" })),
    session: (id) => sessions[id],
    status: (id) => sessions[id]?.time.idle === undefined && sessions[id]?.time.busy !== undefined ? "running" : "idle",
    messages: () => [],
    current: () => ({ activeID: "session-a", routeSessionID: "session-a", fresh: true }),
    focus: (id) => { focused.push(id); return true },
    now: () => now,
    register: async () => ({ pane, owner, activation: "activation-a", harness: "opencode", selected: null, sessions: [], revision: 0 }),
    publish: async (snapshot) => { published.push(snapshot) },
    persist: (memory) => { host.memory = memory },
    dispose: async () => undefined,
  }
})

const latest = () => published.at(-1)!
const row = (id = "session-a") => latest().sessions.find((item) => item.id === id)!

describe("tmux attention OpenCode adapter", () => {
  test("publishes per-tab metadata and canonical terminal alerts", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", "session-a", 1, 1_000))
    await attention.event(event("session.execution.succeeded", "session-a", 2, 2_000))

    expect(latest().selected).toBe("session-a")
    expect(row()).toMatchObject({
      id: "session-a", title: "A title", directory: "/work/a", working: false,
      latestActivityMs: 2_000,
      terminal: { id: "msg_2", outcome: "completion" },
    })
    expect(row().inputs).toEqual([])
  })

  test("interruptions are terminal alerts and a later turn retires only its own terminal", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", "session-a", 1))
    await attention.event(event("session.execution.interrupted", "session-a", 2))
    expect(row().terminal).toEqual({ id: "msg_2", outcome: "interrupted" })

    await attention.event(event("session.execution.started", "session-a", 3))
    expect(row().terminal).toBeUndefined()
    expect(row().working).toBe(true)
  })

  test("keeps independent blocked and working tab state and resolves one request only", async () => {
    tabs = ["session-a", "session-b"]
    sessions["session-b"] = { id: "session-b", title: "B title", location: { directory: "/work/b" }, time: { updated: 10 } }
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", "session-a", 1))
    await attention.event({ type: "permission.asked", id: "permission-a", created: 2_000, data: { sessionID: "session-a", id: "permission-a" } })
    await attention.event({ type: "form.created", id: "form-b", created: 3_000, data: { form: { sessionID: "session-b", id: "form-b" } } })
    await attention.event({ type: "permission.replied", id: "reply-a", created: 4_000, data: { sessionID: "session-a", requestID: "permission-a" } })

    expect(row("session-a")).toMatchObject({ working: true, inputs: [] })
    expect(row("session-b")).toMatchObject({ working: false, inputs: ["form:form-b"] })
  })

  test("ignores late durable transitions and persists a stable reload snapshot", async () => {
    const first = await createTmuxAttention(host)
    await first.event(event("session.execution.started", "session-a", 4, 4_000))
    await first.event(event("session.execution.failed", "session-a", 5, 5_000))
    const saved = host.memory
    expect(row().terminal).toEqual({ id: "msg_5", outcome: "failure" })

    host = { ...host, memory: saved }
    const replacement = await createTmuxAttention(host)
    await replacement.event(event("session.execution.succeeded", "session-a", 4, 6_000))
    expect(row().terminal).toEqual({ id: "msg_5", outcome: "failure" })
    expect(row().firstSeenMs).toBe(100)
  })

  test("uses the helper registration snapshot before allocating a hot-reload tab identity", async () => {
    host.register = async () => ({
      pane, owner, activation: "activation-a", harness: "opencode", selected: "session-a", revision: 7,
      sessions: [{ id: "session-a", incarnation: "tab-restored", title: "old", directory: "/old", firstSeenMs: 11, latestActivityMs: 22, working: false, inputs: ["permission:old"] }],
    })
    const attention = await createTmuxAttention(host)
    await attention.reconcile()

    expect(row()).toMatchObject({ incarnation: "tab-restored", firstSeenMs: 11, inputs: ["permission:old"] })
  })

  test("reconciliation recovers a missed start and terminal from actual execution metadata", async () => {
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 1_000, idle: 2_000, updated: 2_000 }, outcome: "succeeded" }
    host.messages = () => [{ id: "msg_done", type: "idle", outcome: "succeeded", time: { created: 2_000 } }]
    const attention = await createTmuxAttention(host)
    await attention.reconcile() // Initial discovery is a historical baseline.
    expect(row().terminal).toBeUndefined()

    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 3_000, updated: 3_000 } }
    await attention.reconcile()
    expect(row()).toMatchObject({ working: true, latestActivityMs: 3_000 })

    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 3_000, idle: 4_000, updated: 4_000 }, outcome: "failed" }
    host.messages = () => [{ id: "msg_failed", type: "idle", outcome: "failed", time: { created: 4_000 } }]
    await attention.reconcile()
    expect(row().terminal).toEqual({ id: "msg_failed", outcome: "failure" })
    expect(row().latestActivityMs).toBe(4_000)
  })

  test("does not make terminal alerts from an incomplete or contradictory projection", async () => {
    const attention = await createTmuxAttention(host)
    await attention.reconcile()
    sessions["session-a"] = { ...sessions["session-a"], time: { idle: 2_000, updated: 2_000 }, outcome: "failed" }
    await attention.reconcile()
    expect(row().terminal).toBeUndefined()
  })

  test("marks a completed conversational question until the next execution begins", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", "session-a", 1, 1000))
    await attention.event(event("session.execution.succeeded", "session-a", 2, 2000))
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 1000, idle: 2000 }, outcome: "succeeded" }
    host.messages = () => [
      { id: "msg_answer", type: "assistant", content: [{ type: "text", text: "Which hobby do you prefer?" }] },
      { id: "msg_2", type: "idle", outcome: "succeeded", time: { created: 2000 } },
    ]
    host.inputs = () => ({ permissions: [], forms: [] })
    await attention.reconcile()
    expect(row().inputs).toEqual(["question:msg_2"])
    await attention.reconcile()
    expect(row().inputs).toEqual(["question:msg_2"])
    await attention.event(event("session.execution.started", "session-a", 3, 3000))
    expect(row()).toMatchObject({ working: true, inputs: [] })
  })

  test("rejects an older matching terminal when the newest idle marker disagrees", async () => {
    const attention = await createTmuxAttention(host)
    await attention.reconcile()
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 1_000, idle: 3_000, updated: 3_000 }, outcome: "failed" }
    host.messages = () => [
      { id: "msg_old_failure", type: "idle", outcome: "failed", time: { created: 2_000 } },
      { id: "msg_new_success", type: "idle", outcome: "succeeded", time: { created: 3_000 } },
    ]
    await attention.reconcile()

    expect(row().terminal).toBeUndefined()
  })

  test("accepts busy and retry status only, and ignores malformed status payloads", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event({ type: "session.status", id: "status-1", data: { sessionID: "session-a" } })
    expect(row().working).toBe(false)
    await attention.event({ type: "session.status", id: "status-2", data: { sessionID: "session-a", status: { type: "retry" } } })
    expect(row().working).toBe(true)
    await attention.event({ type: "session.status", id: "status-3", data: { sessionID: "session-a", status: { type: "idle" } } })
    expect(row().working).toBe(false)
  })

  test("ignores events from unowned tabs without publishing a row", async () => {
    tabs = []
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.succeeded", "other", 1))
    await attention.event({ type: "permission.asked", id: "other-request", data: { sessionID: "other", id: "other-request" } })

    expect(published).toEqual([])
  })

  test("retries a failed registration before its next publication", async () => {
    let attempts = 0
    host.register = async () => { attempts++; if (attempts === 1) throw new Error("helper unavailable"); return { sessions: [] } }
    const attention = await createTmuxAttention(host)
    await attention.event({ type: "permission.asked", id: "request-a", data: { sessionID: "session-a", id: "request-a" } })

    expect(attempts).toBe(2)
    expect(row().inputs).toEqual(["permission:request-a"])
  })

  test("retries a failed publication on an unchanged session snapshot", async () => {
    let attempts = 0
    const publish = host.publish
    host.publish = async (snapshot, revision) => {
      if (++attempts === 1) throw new Error("temporary helper failure")
      await publish(snapshot, revision)
    }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()
    expect(published).toHaveLength(0)
    await attention.reconcile()
    expect(row().title).toBe("A title")
    expect(attempts).toBe(2)
  })

  test("preserves input state while snapshot lists are unavailable, then applies an explicit empty list", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event({ type: "permission.asked", id: "request-a", data: { sessionID: "session-a", id: "request-a" } })
    host.inputs = () => undefined
    await attention.reconcile()
    expect(row().inputs).toEqual(["permission:request-a"])

    host.inputs = () => ({ permissions: [], forms: [] })
    await attention.reconcile()
    expect(row().inputs).toEqual([])
  })

  test("recovers a same-millisecond start after an observed terminal without restoring the old alert", async () => {
    let status: "idle" | "running" = "running"
    host.status = () => status
    const attention = await createTmuxAttention(host)
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 1_000 } }
    await attention.event(event("session.execution.started", "session-a", 1, 1_000))
    await attention.event(event("session.execution.succeeded", "session-a", 2, 1_000))
    // A residual running snapshot from the original execution is not a new start.
    await attention.reconcile()
    expect(row().terminal?.id).toBe("msg_2")
    status = "idle"
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 1_000, idle: 1_000 }, outcome: "succeeded" }
    host.messages = () => [{ id: "msg_2", type: "idle", outcome: "succeeded", time: { created: 1_000 } }]
    await attention.reconcile()
    const replacement = await createTmuxAttention({ ...host, memory: host.memory })
    status = "running"
    await replacement.reconcile()
    expect(row()).toMatchObject({ working: true, latestActivityMs: 1_000 })
    expect(row().terminal).toBeUndefined()
    await replacement.reconcile()
    expect(row().terminal).toBeUndefined()
  })

  test("recovers a terminal whose transcript marker arrives after the execution summary", async () => {
    const attention = await createTmuxAttention(host)
    await attention.reconcile()
    sessions["session-a"] = { ...sessions["session-a"], time: { busy: 10, idle: 2_000 }, outcome: "succeeded" }
    await attention.reconcile()
    expect(row().terminal).toBeUndefined()
    host.messages = () => [{ id: "msg_done", type: "idle", outcome: "succeeded", time: { created: 2_000 } }]
    await attention.reconcile()
    expect(row().terminal).toEqual({ id: "msg_done", outcome: "completion" })
  })

  test("confirms a claimed focus only after active root tab and route both match", async () => {
    const confirms: unknown[][] = []
    host.claimFocus = async () => ({ kind: "focus", operationId: "op-1", sessionID: "session-a", incarnation: "tab-1", deadline: 9_999 })
    host.confirmFocus = async (...args) => { confirms.push(args); return true }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()

    expect(focused).toEqual(["session-a"])
    expect(confirms).toEqual([["op-1", "session-a", "tab-1"]])
  })

  test("expires a focus request when the native effect closes the target or the route proof disagrees", async () => {
    const confirms: string[] = []
    const expires: string[] = []
    host.claimFocus = async () => ({ kind: "focus", operationId: "op-1", sessionID: "session-a", incarnation: "tab-1", deadline: 9_999 })
    host.confirmFocus = async (operation) => { confirms.push(operation); return true }
    host.expireFocus = async (operation) => { expires.push(operation) }
    host.focus = () => { tabs = []; return true }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()

    expect(confirms).toEqual([])
    expect(expires).toEqual(["op-1"])
  })

  test("leaves a delayed native focus unacknowledged without an immediate active-tab and route match", async () => {
    tabs = ["session-a", "session-b"]
    sessions["session-b"] = { id: "session-b", time: {} }
    const confirms: string[] = []
    const expires: string[] = []
    host.current = () => ({ activeID: "session-b", routeSessionID: "session-b", fresh: false })
    host.claimFocus = async () => ({ kind: "focus", operationId: "op-late", sessionID: "session-a", incarnation: "tab-1", deadline: 9_999 })
    host.confirmFocus = async (operation) => { confirms.push(operation); return true }
    host.expireFocus = async (operation) => { expires.push(operation) }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()

    expect(focused).toEqual(["session-a"])
    expect(confirms).toEqual([])
    expect(expires).toEqual(["op-late"])
  })

  test("rejects an absent target without focus and observation-only requests never focus", async () => {
    host.claimFocus = async () => ({ kind: "focus", operationId: "op-1", sessionID: "missing", incarnation: "tab-1", deadline: 9_999 })
    const expires: string[] = []
    host.expireFocus = async (operation) => { expires.push(operation) }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()
    expect(focused).toEqual([])
    expect(expires).toEqual(["op-1"])

    host.claimFocus = async () => ({ kind: "observe", operationId: "op-2", sessionID: "session-a", incarnation: row().incarnation, deadline: 9_999 })
    await attention.reconcile()
    expect(focused).toEqual([])
  })

  test("confirms a fresh generic observe request for the observed root without focusing", async () => {
    tabs = ["session-a", "session-b"]
    sessions["session-b"] = { id: "session-b", time: {} }
    const confirms: unknown[][] = []
    host.current = () => ({ activeID: "session-b", routeSessionID: "session-b", fresh: true })
    host.claimFocus = async () => ({ kind: "observe", operationId: "op-observe", deadline: 9_999 })
    host.confirmFocus = async (...args) => { confirms.push(args); return true }
    const attention = await createTmuxAttention(host)
    await attention.reconcile()

    expect(focused).toEqual([])
    expect(confirms).toEqual([["op-observe", "session-b", "tab-2"]])
  })

  test("manual tab observations use only prior identities even with v2.5.1's non-fresh route carrier", async () => {
    const observed: unknown[][] = []
    let active = "session-a"
    tabs = ["session-a", "session-b"]
    sessions["session-b"] = { id: "session-b", title: "B", location: { directory: "/b" }, time: {} }
    host.current = () => ({ activeID: active, routeSessionID: active, fresh: false })
    host.observeTab = async (...args) => { observed.push(args) }
    const attention = await createTmuxAttention(host)
    await attention.event({ type: "permission.asked", id: "request-b", created: 1, data: { sessionID: "session-b", id: "request-b" } })
    await attention.reconcile()
    await attention.event({ type: "permission.asked", id: "later-b", created: 2, data: { sessionID: "session-b", id: "later-b" } })
    active = "session-b"
    await attention.reconcile()
    expect(observed).toHaveLength(1)
    expect(observed[0][2]).toEqual(["permission:request-b"])

    host.current = () => ({ activeID: "session-a", routeSessionID: "session-a", fresh: false })
    await attention.reconcile()
    expect(observed).toHaveLength(2)
  })
})
