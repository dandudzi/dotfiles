import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { HistoryCache, codexMessage, openCodeTranscript, rankHistory, historyPreview, type Transcript } from "../scripts/agent-history"
import { buildRows, renderRows, decodePickerResult, popupHeight, type PanelSession } from "../scripts/agent-panel"

const roots: string[] = []
const root = () => { const path = mkdtempSync(join(tmpdir(), "history-test-")); roots.push(path); return path }
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }) })
const row = (key: string, patch: Partial<PanelSession> = {}): PanelSession => ({ key, pane: "%1", harness: "codex", nativeID: key, historyID: key, title: "Title only", directory: "/directory", firstSeenMs: 1, latestActivityMs: 10, working: false, inputs: [], acknowledged: [], ...patch })
const record = (role: string, text: string, kind?: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }], ...(kind ? { internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] } } : {}) } })
const line = (value: unknown) => JSON.stringify(value) + "\n"

function openFixture(path: string) {
  const db = new Database(path)
  db.run("PRAGMA journal_mode=WAL")
  db.run("CREATE TABLE session_v2(id TEXT PRIMARY KEY); CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,data TEXT); CREATE TABLE session(id TEXT PRIMARY KEY); CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INT,data TEXT); CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INT,data TEXT)")
  return db
}

test("Codex reads verified rollouts, prior context and appends without duplicate messages", async () => {
  const home = root(), base = join(home, "sessions", "2026", "12", "22")
  mkdirSync(base, { recursive: true })
  const path = join(base, "rollout-2026-12-22-canonical.jsonl")
  const index = new Database(join(home, "state_5.sqlite"))
  index.run("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT)")
  index.run("INSERT INTO threads VALUES(?,?)", ["native", path]); index.close()
  const header = line({ type: "session_meta", payload: { id: "native", session_id: "canonical" } })
  writeFileSync(path, header + line(record("user", "First message", "user.text")) + line(record("user", "Injected instruction", "agents_md.instructions")) + line({ type: "compacted", payload: { message: "summary only" } }) + line(record("assistant", "Earlier response")) + line({ type: "event_msg", payload: { type: "agent_message", message: "Earlier response" } }) + line(record("developer", "system instruction")) + '{"incomplete":')
  const cache = new HistoryCache(home, home, join(home, "unused.db"))
  try {
    const session = row("one", { nativeID: "native", historyID: "canonical" })
    const duplicate = row("two", { nativeID: "native", historyID: "canonical" })
    let found = await cache.refresh([session, duplicate])
    expect(found.get("one")?.messages.map(item => item.text)).toEqual(["First message", "Earlier response"])
    expect(found.get("two")?.messages).toEqual(found.get("one")?.messages)
    appendFileSync(path, "true}\n" + line(record("assistant", "New streamed message")))
    found = await cache.refresh([session]); expect(found.get("one")?.messages.at(-1)?.text).toBe("New streamed message"); expect(found.has("two")).toBeFalse()
    writeFileSync(path, header + line(record("user", "Replaced")))
    found = await cache.refresh([session]); expect(found.get("one")?.messages.map(item => item.text)).toEqual(["Replaced"])
    writeFileSync(path, line({ type: "session_meta", payload: { id: "another" } }) + line(record("user", "Wrong")))
    expect((await cache.refresh([session])).get("one")).toBeUndefined()
  } finally { cache.close() }
})

test("Codex fallback matches the exact filename and excludes injected or non-message records", async () => {
  const home = root(), base = join(home, "archived_sessions"); mkdirSync(base)
  writeFileSync(join(base, "rollout-abc.jsonl"), line({ type: "session_meta", payload: { id: "abc" } }) + line(record("user", "<environment_context>test")) + line(record("user", "Actual prompt")) + "bad json\n")
  const cache = new HistoryCache(home, home, join(home, "unused.db"))
  try {
    const found = await cache.refresh([row("abc"), row("ab")]); expect(found.get("abc")?.messages.map(item => item.text)).toEqual(["Actual prompt"]); expect(found.get("abc")?.partial).toBeTrue(); expect(found.get("ab")).toBeUndefined()
  } finally { cache.close() }
  expect(codexMessage({ type: "response_item", payload: { type: "reasoning", role: "assistant" } })).toBeUndefined()
})

test("OpenCode reads committed V2 and legacy messages, including streaming edits", async () => {
  const home = root(), path = join(home, "opencode.db"), writer = openFixture(path)
  const insertMessage = writer.query("INSERT INTO session_message VALUES(?,?,?,?,?)")
  const insertPart = writer.query("INSERT INTO session_part VALUES(?,?,?,?,?)")
  writer.run("INSERT INTO session_v2 VALUES('a'),('b')")
  writer.run("INSERT INTO session VALUES('a'),('old')")
  insertMessage.run("u", "a", "user", 1, JSON.stringify({ text: "User asks" }))
  insertMessage.run("i", "a", "assistant", 2, JSON.stringify({ content: [{ type: "reasoning", text: "Internal" }, { type: "text", text: "Inline answer" }] }))
  insertMessage.run("p", "a", "assistant", 3, JSON.stringify({ content: [{ type: "text", text: "Part one" }] }))
  insertPart.run("p", "a", 1, "text", JSON.stringify({ type: "text", text: "Part two" }))
  insertPart.run("p", "a", 0, "text", JSON.stringify({ type: "text", text: "Part one" }))
  insertPart.run("p", "a", 2, "tool", JSON.stringify({ type: "tool", text: "Secret tool output" }))
  insertMessage.run("s", "a", "synthetic", 4, JSON.stringify({ text: "Synthetic" }))
  insertMessage.run("other", "b", "user", 1, JSON.stringify({ text: "Other tab" }))
  writer.run("INSERT INTO message VALUES('legacy','old',1,?),('duplicate','a',1,?)", [JSON.stringify({ role: "user" }), JSON.stringify({ role: "user" })])
  writer.run("INSERT INTO part VALUES('part','legacy','old',1,?),('dup','duplicate','a',1,?)", [JSON.stringify({ type: "text", text: "Old session" }), JSON.stringify({ type: "text", text: "Duplicate" })])
  const cache = new HistoryCache(home, home, path)
  try {
    const rows = [row("a", { harness: "opencode" }), row("b", { harness: "opencode" }), row("old", { harness: "opencode" })]
    let found = await cache.refresh(rows)
    expect(found.get("a")?.messages.map(item => item.text)).toEqual(["User asks", "Inline answer", "Part one Part two"])
    expect(found.get("b")?.messages.map(item => item.text)).toEqual(["Other tab"])
    expect(found.get("old")?.messages.map(item => item.text)).toEqual(["Old session"])
    writer.run("UPDATE session_part SET data=? WHERE message_id='p' AND ordinal=1", [JSON.stringify({ type: "text", text: "Streaming update" })])
    found = await cache.refresh(rows); expect(found.get("a")?.messages.at(-1)?.text).toBe("Part one Streaming update")
    expect(openCodeTranscript(writer, "missing")).toBeUndefined()
  } finally { cache.close(); writer.close() }
})

test("history prioritizes fuzzy relevance across statuses and uses recency for equal scores", async () => {
  const sessions = [row("working", { working: true, latestActivityMs: 40 }), row("idle-new", { latestActivityMs: 30 }), row("idle-old", { latestActivityMs: 20 }), row("separate", { title: "git" })]
  const transcripts = new Map<string, Transcript>([
    ["working", { messages: [{ role: "Assistant", text: "gxxixxt" }] }],
    ["idle-new", { messages: [{ role: "User", text: "Git" }, { role: "Assistant", text: "git" }] }],
    ["idle-old", { messages: [{ role: "Assistant", text: "git" }] }],
    ["separate", { messages: [{ role: "User", text: "gi" }, { role: "Assistant", text: "t" }] }],
  ])
  const matches = await rankHistory(sessions, transcripts, "GIT")
  expect(matches.map(item => item.session.key)).toEqual(["idle-new", "idle-old", "working"])
  expect(matches[0].message.text.toLowerCase()).toBe("git")
  expect(renderRows(sessions, matches.map(item => item.session)).map(value => value.split("\t")[0])).toEqual(["idle-new", "idle-old", "working"])
  expect(await rankHistory(sessions, transcripts, "Title only")).toEqual([])
  expect(await rankHistory(sessions, transcripts, "")).toEqual([])
  expect(buildRows(sessions, "")[0]).toContain("working\t")
  const cancelled = new AbortController(); cancelled.abort()
  expect(await rankHistory(sessions, transcripts, "git", cancelled.signal)).toEqual([])
})

test("preview provides five lines of safe context and highlighted matching characters", () => {
  const preview = historyPreview({ role: "Assistant", text: "some surrounding content " + "表".repeat(10) + " fuzzy match near this phrase " + "following ".repeat(80) }, "fuzzy", 32)
  expect(preview.split("\n").length).toBeLessThanOrEqual(5)
  expect(Bun.stripANSI(preview)).toContain("Assistant")
  expect(preview).toContain("\x1b[1;33mf\x1b[0m")
  expect(Bun.stripANSI(preview)).toContain("fuzzy")
  expect(preview.split("\n").every(line => Bun.stringWidth(Bun.stripANSI(line)) <= 32)).toBeTrue()
})

test("explicit mode switches and accepted selections decode separately", () => {
  expect(decodePickerResult("abc\nctrl-f\n", 1)).toEqual({ action: "switch", query: "abc", key: "" })
  expect(decodePickerResult("abc\nctrl-f\nkey\n", 0)).toEqual({ action: "switch", query: "abc", key: "key" })
  expect(decodePickerResult("abc\n\nkey\n", 0)).toEqual({ action: "select", query: "abc", key: "key" })
  expect(decodePickerResult("abc\n\nkey\n", 130)).toBeUndefined()
  expect(popupHeight("title", 40)).toBe("40%")
  expect(popupHeight("history", 40)).toBe("22")
  expect(popupHeight("history", 8)).toBe("8")
})
