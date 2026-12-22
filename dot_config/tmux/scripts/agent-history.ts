/** Read text from verified live conversations. The cache exists only while the picker is open. */
import { Database } from "bun:sqlite"
import { readdir, realpath, open, stat } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import type { PanelSession } from "./agent-panel"

export type HistoryMessage = { role: "User" | "Assistant"; text: string }
export type Transcript = { messages: HistoryMessage[]; partial?: boolean }
export type HistoryMatch = { session: PanelSession; message: HistoryMessage }
export const cleanHistoryText = (value: string) => Bun.stripANSI(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
const asObject = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {}
const parse = (value: string) => asObject(JSON.parse(value))
const textParts = (value: unknown) => Array.isArray(value) ? value.flatMap(part => {
  const item = asObject(part)
  return ["text", "input_text", "output_text"].includes(item.type) && typeof item.text === "string" ? [item.text] : []
}) : []
const message = (role: HistoryMessage["role"], parts: string[]): HistoryMessage | undefined => {
  const text = cleanHistoryText(parts.join("\n"))
  return text.trim() ? { role, text } : undefined
}

export function codexMessage(record: Record<string, any>): HistoryMessage | undefined {
  const payload = asObject(record.payload)
  if (record.type !== "response_item" || payload.type !== "message" || !["user", "assistant"].includes(payload.role)) return
  const content = Array.isArray(payload.content) ? payload.content : []
  if (payload.role === "assistant") return message("Assistant", textParts(content))
  // New rollouts identify user-authored parts separately from injected context.
  const kinds = asObject(payload.internal_chat_message_metadata_passthrough).content_item_kinds
  if (Array.isArray(kinds) && kinds.length === content.length) {
    return message("User", textParts(content.filter((_, index) => ["user.text", "user.goal"].includes(kinds[index]))))
  }
  return message("User", textParts(content).filter(value => !/^\s*(?:<environment_context>|<user_instructions>|<skill>|# AGENTS\.md|<turn_aborted>|<system-reminder>)/i.test(value)))
}

type FileVersion = { dev: number; ino: number; size: number; mtimeMs: number }
type Rollout = { path: string; version: FileVersion; offset: number; tail: Buffer; messages: HistoryMessage[]; partial: boolean; verified: boolean }
const sameFile = (a: FileVersion, b: FileVersion) => a.dev === b.dev && a.ino === b.ino
const sameVersion = (a: FileVersion, b: FileVersion) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs
const belongsTo = (header: Record<string, any>, identity: string) => header.type === "session_meta" && [header.payload?.id, header.payload?.session_id].includes(identity)

async function readRollout(path: string, identity: string, previous?: Rollout): Promise<Rollout> {
  const file = await open(path, "r")
  try {
    const version = await file.stat()
    if (!version.isFile()) throw new Error("not a transcript file")
    if (previous?.path === path && sameVersion(previous.version, version)) return previous
    const append = previous?.path === path && sameFile(previous.version, version) && version.size > previous.version.size
    const result: Rollout = append ? { ...previous!, version, messages: [...previous!.messages] } : {
      path, version, offset: 0, tail: Buffer.alloc(0), messages: [], partial: false, verified: false,
    }
    const chunk = Buffer.alloc(256 * 1024)
    while (result.offset < version.size) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, version.size - result.offset), result.offset)
      if (!bytesRead) break
      result.offset += bytesRead
      const buffer = Buffer.concat([result.tail, chunk.subarray(0, bytesRead)])
      let start = 0
      for (let end = buffer.indexOf(10, start); end !== -1; end = buffer.indexOf(10, start)) {
        const line = buffer.subarray(start, end).toString("utf8"); start = end + 1
        if (!line.trim()) continue
        let record: Record<string, any>
        try { record = parse(line) } catch { result.partial = true; continue }
        if (!result.verified) {
          if (!belongsTo(record, identity)) throw new Error("transcript identity mismatch")
          result.verified = true
        }
        const item = codexMessage(record)
        if (item) result.messages.push(item)
      }
      result.tail = Buffer.from(buffer.subarray(start))
    }
    if (!result.verified) throw new Error("transcript identity unavailable")
    return result
  } finally { await file.close() }
}

async function findRollout(root: string, identity: string): Promise<string | undefined> {
  const wanted = `-${identity}.jsonl`
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith(wanted)) return path
    if (entry.isDirectory()) {
      const found = await findRollout(path, identity)
      if (found) return found
    }
  }
}

function readOnly(path: string): Database {
  const db = new Database(path, { readonly: true })
  db.run("PRAGMA busy_timeout=0")
  return db
}

async function resolveRollout(home: string, identity: string, nativeID: string): Promise<string | undefined> {
  const roots = [join(home, "sessions"), join(home, "archived_sessions")]
  let path: string | undefined
  try {
    const db = readOnly(join(home, "state_5.sqlite"))
    try {
      const lookup = db.query<{ rollout_path: string }, [string]>("SELECT rollout_path FROM threads WHERE id = ?")
      path = lookup.get(identity)?.rollout_path ?? lookup.get(nativeID)?.rollout_path
    } finally { db.close() }
  } catch { /* Older or temporarily unavailable index. Use an exact filename. */ }
  if (path) {
    try {
      const canonical = await realpath(path)
      for (const root of roots) {
        let canonicalRoot: string
        try { canonicalRoot = await realpath(root) } catch { continue }
        if (canonical.startsWith(canonicalRoot + sep)) return canonical
      }
    } catch { /* The rollout can move to the archive. */ }
  }
  for (const root of roots) {
    const found = await findRollout(root, identity)
    if (found) return found
  }
}

type OpenMessage = { id: string; type: string; data: string }
type OpenPart = { message_id: string; data: string }
const groupedParts = (rows: OpenPart[]) => {
  const groups = new Map<string, string[]>()
  let partial = false
  for (const row of rows) {
    try {
      const item = parse(row.data)
      if (item.type !== "text" || typeof item.text !== "string" || item.synthetic || item.ignored) continue
      if (!groups.has(row.message_id)) groups.set(row.message_id, [])
      groups.get(row.message_id)!.push(item.text)
    } catch { partial = true }
  }
  return { groups, partial }
}

export function openCodeTranscript(db: Database, identity: string): Transcript | undefined {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
  const messages: HistoryMessage[] = []
  let partial = false
  if (tables.has("session_v2") && db.query("SELECT id FROM session_v2 WHERE id=?").get(identity)) {
    const rows = db.query<OpenMessage, [string]>("SELECT id,type,data FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq").all(identity)
    const parts = groupedParts(db.query<OpenPart, [string]>("SELECT message_id,data FROM session_part WHERE session_id=? AND type='text' ORDER BY message_id,ordinal").all(identity))
    partial = parts.partial
    for (const row of rows) {
      try {
        const data = parse(row.data)
        // V2 stores assistant text either inline or in ordered session_part rows.
        const values = row.type === "user" ? (typeof data.text === "string" ? [data.text] : textParts(data.content)) : (parts.groups.get(row.id) ?? textParts(data.content))
        const item = message(row.type === "user" ? "User" : "Assistant", values)
        if (item) messages.push(item)
      } catch { partial = true }
    }
  } else if (tables.has("session") && db.query("SELECT id FROM session WHERE id=?").get(identity)) {
    const rows = db.query<{ id: string; data: string }, [string]>("SELECT id,data FROM message WHERE session_id=? ORDER BY time_created,id").all(identity)
    // The legacy schema keeps the part type in JSON rather than a column.
    const parts = groupedParts(db.query<OpenPart, [string]>("SELECT message_id,data FROM part WHERE session_id=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.type')='text' ELSE 1 END ORDER BY message_id,time_created,id").all(identity))
    partial = parts.partial
    for (const row of rows) {
      try {
        const { role } = parse(row.data)
        if (role !== "user" && role !== "assistant") continue
        const item = message(role === "user" ? "User" : "Assistant", parts.groups.get(row.id) ?? [])
        if (item) messages.push(item)
      } catch { partial = true }
    }
  } else return undefined
  return { messages, partial }
}

export class HistoryCache {
  private readonly codexHome: string
  private readonly openCodePath: string
  private readonly rollouts = new Map<string, Rollout>()
  private openCode?: { db: Database; version: FileVersion; dataVersion: number; transcripts: Map<string, Transcript | undefined> }
  constructor(home = process.env.HOME ?? "", codexHome = process.env.CODEX_HOME ?? join(home, ".codex"), openCodePath = join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "opencode", "opencode.db")) {
    this.codexHome = resolve(codexHome); this.openCodePath = resolve(openCodePath)
  }
  async refresh(sessions: PanelSession[]): Promise<Map<string, Transcript | undefined>> {
    const results = new Map<string, Transcript | undefined>()
    const codexIDs = new Set(sessions.filter(s => s.harness === "codex" && s.historyID).map(s => s.historyID!))
    for (const id of this.rollouts.keys()) if (!codexIDs.has(id)) this.rollouts.delete(id)
    const openIDs = new Set(sessions.filter(s => s.harness === "opencode" && s.historyID).map(s => s.historyID!))
    await this.refreshOpenCode(openIDs)
    for (const session of sessions) {
      const id = session.historyID
      if (!id || !/^[A-Za-z0-9._:-]+$/.test(id)) { results.set(session.key, undefined); continue }
      if (session.harness === "opencode") { results.set(session.key, this.openCode?.transcripts.get(id)); continue }
      try {
        const previous = this.rollouts.get(id)
        let path = previous?.path
        if (path) { try { await stat(path) } catch { path = undefined } }
        path ??= await resolveRollout(this.codexHome, id, session.nativeID ?? id)
        if (!path) throw new Error("transcript unavailable")
        const rollout = await readRollout(path, id, previous)
        this.rollouts.set(id, rollout)
        results.set(session.key, rollout)
      } catch { this.rollouts.delete(id); results.set(session.key, undefined) }
    }
    return results
  }
  private async refreshOpenCode(ids: Set<string>) {
    if (!ids.size) { this.closeOpenCode(); return }
    try {
      const version = await stat(this.openCodePath)
      if (!this.openCode || !sameFile(this.openCode.version, version)) {
        this.closeOpenCode()
        this.openCode = { db: readOnly(this.openCodePath), version, dataVersion: -1, transcripts: new Map() }
      }
      const state = this.openCode
      const dataVersion = Number(state.db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version)
      for (const id of state.transcripts.keys()) if (!ids.has(id)) state.transcripts.delete(id)
      if (dataVersion === state.dataVersion && [...ids].every(id => state.transcripts.has(id))) return
      // A single short read transaction sees a consistent message/part snapshot, including WAL commits.
      const updated = state.db.transaction(() => new Map([...ids].map(id => [id, openCodeTranscript(state.db, id)])))()
      state.transcripts = updated; state.dataVersion = dataVersion
    } catch { this.closeOpenCode() }
  }
  private closeOpenCode() { this.openCode?.db.close(); this.openCode = undefined }
  close() { this.closeOpenCode(); this.rollouts.clear() }
}

export async function rankHistory(sessions: PanelSession[], transcripts: Map<string, Transcript | undefined>, query: string, signal?: AbortSignal): Promise<HistoryMatch[]> {
  if (!query || signal?.aborted) return []
  const ordered = [...sessions].sort((a, b) => b.latestActivityMs - a.latestActivityMs || a.key.localeCompare(b.key))
  const candidates: HistoryMatch[] = []
  for (const session of ordered) {
    for (const item of [...(transcripts.get(session.key)?.messages ?? [])].reverse()) candidates.push({ session, message: item })
  }
  if (!candidates.length) return []
  const input = candidates.map(({ message }, index) => `${message.text}\t${index}`).join("\n") + "\n"
  const process = Bun.spawn(["fzf", "--filter", query, "--ignore-case", "--no-extended", "--delimiter", "\\t", "--nth", "1", "--tiebreak", "index"], {
    stdin: Buffer.from(input), stdout: "pipe", stderr: "ignore", env: { ...globalThis.process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" },
  })
  const cancel = () => process.kill()
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const output = await new Response(process.stdout).text()
    if (await process.exited !== 0 || signal?.aborted) return []
    const found = new Map<string, HistoryMatch>()
    for (const row of output.trimEnd().split("\n")) {
      const match = candidates[Number(row.slice(row.lastIndexOf("\t") + 1))]
      if (match && !found.has(match.session.key)) found.set(match.session.key, match)
    }
    return [...found.values()]
  } finally { signal?.removeEventListener("abort", cancel) }
}

/** Highlight a compact fuzzy subsequence; fzf itself supplies the ranking. */
export function historyPreview(item: HistoryMessage, query: string, width: number): string {
  const chars = Array.from(cleanHistoryText(item.text))
  const needle = Array.from(query.toLowerCase())
  const lower = chars.map(char => char.toLowerCase())
  let positions: number[] = []
  if (needle.length) {
    let next = 0
    for (let i = 0; i < chars.length; i++) {
      if (lower[i] !== needle[next]) continue
      next++
      if (next !== needle.length) continue
      const found = new Array<number>(needle.length)
      let back = needle.length - 1
      for (let j = i; j >= 0 && back >= 0; j--) if (lower[j] === needle[back]) found[back--] = j
      if (!positions.length || found.at(-1)! - found[0] < positions.at(-1)! - positions[0]) positions = found
      next = 0
      // A contiguous match cannot be improved upon.
      if (positions.at(-1)! - positions[0] === needle.length - 1) break
    }
  }
  const marks = new Set(positions)
  const columns = Math.max(12, width)
  let start = positions[0] ?? 0, contextWidth = 0
  while (start > 0) {
    const size = Bun.stringWidth(chars[start - 1])
    if (contextWidth + size > Math.floor(columns / 2)) break
    contextWidth += size; start--
  }
  const lines = [`\x1b[1m${item.role}\x1b[0m`]
  let line = start ? "…" : "", cells = start ? 1 : 0
  let index = start
  for (; index < chars.length && lines.length < 5; index++) {
    const char = chars[index], size = Bun.stringWidth(char)
    if (cells + size > columns - 1) { lines.push(line); line = ""; cells = 0; if (lines.length === 5) break }
    line += marks.has(index) ? `\x1b[1;33m${char}\x1b[0m` : char
    cells += size
  }
  if (lines.length < 5) lines.push(line + (index < chars.length ? "…" : ""))
  else if (index < chars.length) lines[4] += "…"
  return lines.join("\n")
}
