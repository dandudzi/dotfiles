import { test, expect } from "bun:test"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const executable = `${import.meta.dir}/../scripts/agent-session-state.ts`
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-state-test-"))
  const env = { ...process.env, AGENT_ATTENTION_STATE_PATH: `${dir}/state.json` }
  const call = (args: string[], input?: unknown) => {
    const result = Bun.spawnSync([process.execPath, executable, ...args], { env, stdin: input === undefined ? undefined : Buffer.from(typeof input === "string" ? input : JSON.stringify(input)), stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    const output = result.stdout.toString().trim(); return output ? (args[0] === "--prune-not-live" ? output : JSON.parse(output)) : undefined
  }
  const owner = "123-20260101T000000", activation = "act"
  const tab = (id: string, inputs: string[] = ["permission:shared"]) => ({ id, incarnation: id, title: id, directory: "/test", firstSeenMs: 100, latestActivityMs: 200, working: false, inputs })
  call(["--register", "%1", owner, activation, "opencode"])
  const publish = (revision: number, inputs = ["permission:shared"]) => call(["--publish-sessions", "%1", owner, activation, String(revision)], { selected: "a", sessions: [tab("a"), tab("b", inputs)] })
  const dispose = () => rmSync(dir, { recursive: true, force: true })
  return { dir, call, owner, activation, publish, dispose }
}

test("manual observations claim independently and acknowledge captured scoped alerts only", () => {
  const f = fixture(); try {
    const { call, owner, activation, publish } = f
    publish(1)
    const before = call(["--pane-derived", "%1", owner, activation])
    expect(before.alerts).toHaveLength(2)
    const create = (client: string) => call(["--observe-pane", "%1", owner, activation, client, "visit", before.alerts.join(","), String(Date.now() + 3000)])
    const one = create("client1"), two = create("client2")
    publish(2, ["permission:shared", "permission:new"])
    expect(call(["--claim-focus-request", "%1", owner, activation]).operationId).toBe(one.operationId)
    expect(call(["--claim-focus-request", "%1", owner, activation]).operationId).toBe(two.operationId)
    expect(call(["--claim-focus-request", "%1", owner, activation])).toBeUndefined()
    expect(call(["--confirm-session-focus", "%1", owner, activation, one.operationId, "b", "b"]).confirmed).toBe(true)
    const rows = call(["--active-snapshot"])
    expect(rows.find((row: any) => row.title === "a").acknowledged).toEqual([])
    expect(rows.find((row: any) => row.title === "b").acknowledged).toEqual(["permission:shared"])
    expect(call(["--confirm-session-focus", "%1", owner, activation, one.operationId, "a", "a"]).confirmed).toBe(false)
    call(["--invalidate-client", "client2"])
    expect(call(["--confirm-session-focus", "%1", owner, activation, two.operationId, "a", "a"]).confirmed).toBe(false)
  } finally { f.dispose() }
})

test("focus requests target the selected row and cannot claim until navigation succeeds", () => {
  const f = fixture(); try {
    const { call, owner, activation, publish } = f
    publish(1)
    const row = call(["--active-snapshot"]).find((item: any) => item.title === "b")
    const request = call(["--request-focus-key", row.key, "client", "visit", String(Date.now() + 3000)])
    expect(request.sessionID).toBe("b")
    expect(call(["--claim-focus-request", "%1", owner, activation])).toBeUndefined()
    call(["--ready-focus", request.operationId])
    expect(call(["--claim-focus-request", "%1", owner, activation]).key).toBe(row.key)
    expect(call(["--confirm-session-focus", "%1", owner, activation, request.operationId, "a", "a"]).confirmed).toBe(false)
    expect(call(["--confirm-session-focus", "%1", owner, activation, request.operationId, "b", "b"]).confirmed).toBe(true)
  } finally { f.dispose() }
})

test("preserves acknowledgement across reload and rejects obsolete revisions", () => {
  const f = fixture(); try {
    const { call, owner, activation, publish } = f
    publish(1)
    call(["--observe-tab", "%1", owner, activation, "b", "b"], ["permission:shared"])
    expect(() => publish(1, ["permission:new"])).toThrow()
    const next = call(["--register", "%1", owner, "new-activation", "opencode"])
    expect(next.sessions.find((item: any) => item.id === "b").acknowledged).toEqual(["permission:shared"])
    expect(() => publish(2)).toThrow()
    expect(statSync(`${f.dir}/state.json`).mode & 0o777).toBe(0o600)
  } finally { f.dispose() }
})

test("legacy discovery preserves directory and time until a different process is identified", () => {
  const f = fixture(); try {
    const { call } = f
    const discover = (identity: string) => call(["--reconcile-legacy"], [{ pane: "%2", harness: "codex", identity, directory: "/work/legacy", working: true, waiting: false }])
    discover("old-process")
    const first = call(["--active-snapshot"]).find((item: any) => item.pane === "%2")
    expect(first).toMatchObject({ title: "", directory: "/work/legacy", working: true })
    discover("old-process")
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2").key).toBe(first.key)
    discover("new-process")
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2").key).not.toBe(first.key)
  } finally { f.dispose() }
})

test("live Codex titles update structured and legacy rows without changing activity", () => {
  const f = fixture(); try {
    const { call } = f
    const discover = (title: string) => call(["--reconcile-legacy"], [{ pane: "%2", harness: "codex", identity: "owner", directory: "/work/legacy", nativeTitle: title, working: false }])
    discover("Ask me a question | legacy")
    const first = call(["--active-snapshot"]).find((item: any) => item.pane === "%2")
    expect(first.title).toBe("Ask me a question")
    discover("⠋ New title | legacy")
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2")).toMatchObject({ title: "New title", latestActivityMs: first.latestActivityMs, key: first.key })
    call(["--register", "%2", "owner", "act", "codex"])
    call(["--publish-sessions", "%2", "owner", "act", "1"], { selected: "thread", sessions: [{ id: "thread", incarnation: "one", title: "Old title", directory: "/work/legacy", firstSeenMs: 100, latestActivityMs: 200, working: false, inputs: [] }] })
    discover("[ ! ] Action Required | Latest title | legacy")
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2")).toMatchObject({ title: "Latest title", latestActivityMs: 200 })
    discover("Unrelated terminal title")
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2").title).toBe("Old title")
  } finally { f.dispose() }
})

test("Codex confirmation is scoped to the explicit selection and later alerts survive", () => {
  const f = fixture(); try {
    const { call } = f
    const owner = "456-20260101T000000", activation = "codex"
    call(["--register", "%2", owner, activation, "codex"])
    const publish = (revision: number, inputs: string[]) => call(["--publish-sessions", "%2", owner, activation, String(revision)], { selected: "thread", sessions: [{ id: "thread", incarnation: "one", title: "thread", directory: "/work", firstSeenMs: 100, latestActivityMs: 200, working: false, inputs }] })
    publish(1, ["request:one"])
    const key = call(["--active-snapshot"]).find((item: any) => item.pane === "%2").key
    const req = call(["--request-focus-key", key, "client", "visit", String(Date.now() + 3000)])
    publish(2, ["request:one", "request:two"])
    expect(call(["--confirm-codex-focus", req.operationId]).confirmed).toBe(false)
    call(["--ready-focus", req.operationId])
    expect(call(["--confirm-codex-focus", req.operationId]).confirmed).toBe(true)
    expect(call(["--active-snapshot"]).find((item: any) => item.pane === "%2").acknowledged).toEqual(["request:one"])
    call(["--prune-not-live"], `%1\t${f.owner}\t${f.activation}\n`)
    expect(call(["--active-snapshot"]).some((item: any) => item.pane === "%2")).toBe(false)
  } finally { f.dispose() }
})
