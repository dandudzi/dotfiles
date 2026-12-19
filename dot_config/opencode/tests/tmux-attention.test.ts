import { beforeEach, describe, expect, test } from "bun:test"
import { createTmuxAttention, type AttentionEvent, type AttentionHost } from "../plugins/tmux-attention/tui"

const clientID = "4242-20261219T173747"
const pane = "%42"

let host: AttentionHost
let published: Array<{ working: boolean; alerts: string[] }>
let registered: string[]
let disposed: number

beforeEach(() => {
  published = []
  registered = []
  disposed = 0
  host = {
    pane,
    clientID,
    activationID: "activation-a",
    tabs: () => ["session-a"],
    register: async () => {
      registered.push("register")
      return []
    },
    publish: async (working, alerts) => published.push({ working, alerts }),
    dispose: async () => {
      disposed++
    },
  }
})

const latest = () => published.at(-1) ?? { working: false, alerts: [] }
const event = (type: AttentionEvent["type"], data: Record<string, unknown>, seq: number): AttentionEvent => ({
  type,
  id: `event-${seq}`,
  durable: type.startsWith("session.execution") ? { aggregateID: String(data.sessionID), seq } : undefined,
  data,
})

describe("tmux attention TUI controller", () => {
  test("registers before it publishes working state for a turn", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 10))

    expect(registered).toEqual(["register"])
    expect(latest()).toEqual({ working: true, alerts: [] })
  })

  test("only active status values show the working marker", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.status", { sessionID: "session-a" }, 1))
    expect(latest().working).toBe(false)
    await attention.event(event("session.status", { sessionID: "session-a", status: { type: "unknown" } }, 2))
    expect(latest().working).toBe(false)
    await attention.event(event("session.status", { sessionID: "session-a", status: { type: "busy" } }, 3))
    expect(latest().working).toBe(true)
    await attention.event(event("session.status", { sessionID: "session-a", status: { type: "retry" } }, 4))
    expect(latest().working).toBe(true)
    await attention.event(event("session.status", { sessionID: "session-a", status: { type: "idle" } }, 5))
    expect(latest().working).toBe(false)
  })

  test("a completed or failed turn marks only its pane as waiting", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 10))
    await attention.event(event("session.execution.succeeded", { sessionID: "session-a" }, 11))

    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-a--completion--event-11`] })

    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 12))
    await attention.event(event("session.execution.failed", { sessionID: "session-a" }, 13))
    expect(latest().alerts).toEqual([`${clientID}--session-a--failure--event-13`])
  })

  test("a permission or form request needs attention and its answer removes only that request", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("permission.asked", { sessionID: "session-a", id: "permission-1" }, 1))
    await attention.event(event("form.created", { form: { sessionID: "session-a", id: "form-1" } }, 2))

    expect(latest()).toEqual({
      working: false,
      alerts: [
        `${clientID}--session-a--permission--permission-1`,
        `${clientID}--session-a--form--form-1`,
      ],
    })

    await attention.event(event("permission.replied", { sessionID: "session-a", requestID: "permission-1" }, 3))
    expect(latest().alerts).toEqual([`${clientID}--session-a--form--form-1`])
  })

  test("a later start retires only its own completion", async () => {
    host.tabs = () => ["session-a", "session-b"]
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 10))
    await attention.event(event("session.execution.succeeded", { sessionID: "session-a" }, 11))
    await attention.event(event("permission.asked", { sessionID: "session-b", id: "permission-b" }, 12))
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 13))

    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-b--permission--permission-b`] })
  })

  test("an idle TUI and events for a tab it does not own never publish attention", async () => {
    host.tabs = () => []
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.succeeded", { sessionID: "other" }, 1))
    await attention.event(event("permission.asked", { sessionID: "other", id: "permission-1" }, 2))

    expect(published).toEqual([])
  })

  test("a temporary unavailable helper registers before its next publication", async () => {
    let attempts = 0
    host.register = async () => {
      attempts++
      if (attempts === 1) throw new Error("tmux unavailable")
      return []
    }
    const attention = await createTmuxAttention(host)
    await attention.event(event("permission.asked", { sessionID: "session-a", id: "permission-1" }, 1))

    expect(attempts).toBe(2)
    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-a--permission--permission-1`] })
  })

  test("blocked tabs suppress working while another owned tab is running", async () => {
    host.tabs = () => ["session-a", "session-b"]
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 10))
    await attention.event(event("permission.asked", { sessionID: "session-b", id: "permission-b" }, 11))

    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-b--permission--permission-b`] })
  })

  test("two blocked tabs keep the other request when one is resolved", async () => {
    host.tabs = () => ["session-a", "session-b"]
    const attention = await createTmuxAttention(host)
    await attention.event(event("permission.asked", { sessionID: "session-a", id: "permission-a" }, 1))
    await attention.event(event("form.created", { form: { sessionID: "session-b", id: "form-b" } }, 2))
    await attention.event(event("permission.replied", { sessionID: "session-a", requestID: "permission-a" }, 3))

    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-b--form--form-b`] })
  })

  test("two TUI clients publish only their own client and pane state", async () => {
    const other: Array<{ working: boolean; alerts: readonly string[] }> = []
    const otherHost: AttentionHost = {
      ...host,
      pane: "%43",
      clientID: "4343-20261219T173748",
      tabs: () => ["session-b"],
      register: async () => [],
      publish: async (working, alerts) => other.push({ working, alerts }),
    }
    const first = await createTmuxAttention(host)
    const second = await createTmuxAttention(otherHost)
    await first.event(event("permission.asked", { sessionID: "session-a", id: "permission-a" }, 1))
    await second.event(event("permission.asked", { sessionID: "session-b", id: "permission-b" }, 2))

    expect(latest().alerts).toEqual([`${clientID}--session-a--permission--permission-a`])
    expect(other.at(-1)?.alerts).toEqual([`${otherHost.clientID}--session-b--permission--permission-b`])
  })

  test("late terminal events from a superseded durable turn are ignored", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 20))
    await attention.event(event("session.execution.succeeded", { sessionID: "session-a" }, 19))

    expect(latest()).toEqual({ working: true, alerts: [] })
  })

  test("an interruption clears working without a completion alert", async () => {
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 10))
    await attention.event(event("session.execution.interrupted", { sessionID: "session-a", reason: "user" }, 11))

    expect(latest()).toEqual({ working: false, alerts: [] })
  })

  test("explicit reconciliation clears a closed tab but preserves another owned completion", async () => {
    let owned = ["session-a", "session-b"]
    host.tabs = () => owned
    const attention = await createTmuxAttention(host)
    await attention.event(event("session.execution.started", { sessionID: "session-a" }, 1))
    await attention.event(event("session.execution.succeeded", { sessionID: "session-a" }, 2))
    await attention.event(event("permission.asked", { sessionID: "session-b", id: "permission-b" }, 3))
    owned = ["session-a"]
    await attention.reconcile()

    expect(latest()).toEqual({ working: false, alerts: [`${clientID}--session-a--completion--event-2`] })
  })

  test("reload uses persisted helper alerts and old disposal cannot clear the replacement", async () => {
    host.register = async () => [`${clientID}--session-a--permission--permission-1`]
    const first = await createTmuxAttention(host)
    await first.event(event("permission.asked", { sessionID: "session-a", id: "permission-1" }, 1))

    host.activationID = "activation-b"
    const replacement = await createTmuxAttention(host)
    await first.dispose()

    expect(disposed).toBe(1)
    expect(latest().alerts).toEqual([`${clientID}--session-a--permission--permission-1`])
    await replacement.dispose()
  })

  test("a helper that rejects stale ownership preserves the replacement activation state", async () => {
    let owner: string | undefined
    const helperAlerts = new Set<string>()
    const ownedHost = (activationID: string): AttentionHost => ({
      ...host,
      activationID,
      register: async () => {
        owner = activationID
        return [...helperAlerts]
      },
      publish: async (_working, alerts) => {
        if (activationID !== owner) return
        helperAlerts.clear()
        alerts.forEach((id) => helperAlerts.add(id))
      },
      dispose: async () => {
        if (activationID === owner) helperAlerts.clear()
      },
    })
    const first = await createTmuxAttention(ownedHost("activation-a"))
    await first.event(event("permission.asked", { sessionID: "session-a", id: "permission-1" }, 1))
    const replacement = await createTmuxAttention(ownedHost("activation-b"))
    await first.dispose()

    expect([...helperAlerts]).toEqual([`${clientID}--session-a--permission--permission-1`])
    await replacement.dispose()
  })
})
