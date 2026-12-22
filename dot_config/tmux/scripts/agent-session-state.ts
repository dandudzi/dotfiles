/** Shared session records. The shell entry point holds the per-server lock. */
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

type Outcome = "completion" | "failure" | "interrupted"
type Terminal = { id: string; outcome: Outcome }
type Session = {
  key: string; id: string; historyID?: string; incarnation: string; harness: string; title: string; directory: string
  firstSeenMs: number; latestActivityMs: number; working: boolean; inputs: string[]
  terminal?: Terminal; acknowledged: string[]
}
type Pane = { owner: string; activation: string; harness: string; revision: number; selected: string | null; sessions: Session[]; directory?: string; displayTitle?: string }
type Request = {
  kind: "focus" | "observe"; operationId: string; pane: string; owner: string; activation: string; harness: string
  client: string; visit: string; deadline: number; ready: boolean; claimed: boolean; alerts: string[]
  sessionID?: string; incarnation?: string; key?: string
}
type Legacy = { key: string; pane: string; harness: string; identity: string; title: string; directory: string; firstSeenMs: number; latestActivityMs: number; working: boolean; waiting: boolean; generation: string; inputs: string[]; acknowledged: string[] }
type Store = { version: 1; panes: Record<string, Pane>; requests: Record<string, Request>; legacy: Record<string, Legacy> }

const MAX_SNAPSHOT = 16 * 1024 * 1024
const MAX_TEXT = 64 * 1024
const MAX_ID = 4096
const statePath = process.env.AGENT_ATTENTION_STATE_PATH
function fail(message: string): never { throw new Error(message) }
function text(value: unknown, limit = MAX_TEXT): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > limit) fail("invalid text")
  return value
}
function id(value: unknown): string {
  const result = text(value, MAX_ID)
  if (!result || /[\x00-\x1f\x7f]/.test(result)) fail("invalid identity")
  return result
}
function unique(values: unknown): string[] {
  if (!Array.isArray(values) || values.length > 4096) fail("invalid identities")
  return [...new Set(values.map(id))]
}
function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("invalid timestamp")
  return value
}
function active(session: Session): string[] { return [...new Set([...session.inputs, ...(session.terminal ? [session.terminal.id] : [])])] }
function outstanding(session: Session): string[] { return active(session).filter(value => !session.acknowledged.includes(value)) }
function scoped(session: Session, value: string): string { return `a${createHash("sha256").update(session.key).update("\0").update(value).digest("hex")}` }
function output(value: unknown) { if (value !== undefined) process.stdout.write(JSON.stringify(value) + "\n") }
function base(): Store { return { version: 1, panes: {}, requests: {}, legacy: {} } }
function ensurePrivateDirectory(path: string) {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) fail("invalid runtime directory")
}
function readStore(): Store {
  if (!statePath) fail("missing runtime state path")
  ensurePrivateDirectory(statePath)
  if (!existsSync(statePath)) return base()
  const stat = lstatSync(statePath)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > MAX_SNAPSHOT) fail("invalid state file")
  const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Store
  if (!parsed || parsed.version !== 1 || !parsed.panes || typeof parsed.panes !== "object") fail("invalid state")
  return { ...parsed, requests: parsed.requests ?? {}, legacy: parsed.legacy ?? {} }
}
function writeStore(store: Store) {
  if (!statePath) fail("missing runtime state path")
  const encoded = JSON.stringify(store)
  if (Buffer.byteLength(encoded) > MAX_SNAPSHOT) fail("state too large")
  const temp = `${statePath}.${process.pid}.${randomUUID()}.tmp`
  try { writeFileSync(temp, encoded, { mode: 0o600, flag: "wx" }); renameSync(temp, statePath) }
  finally { if (existsSync(temp)) unlinkSync(temp) }
}
async function stdinJson() {
  const reader = Bun.stdin.stream().getReader(); const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break
      size += value.byteLength; if (size > MAX_SNAPSHOT) fail("snapshot too large")
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}
function paneFor(store: Store, name: string, owner: string, activation: string): Pane {
  const pane = store.panes[name]; if (!pane || pane.owner !== owner || pane.activation !== activation) fail("obsolete owner or activation")
  return pane
}
function currentSession(pane: Pane, sessionID?: string, incarnation?: string) {
  return pane.sessions.find(s => s.id === sessionID && (!incarnation || s.incarnation === incarnation))
}
function findKey(store: Store, key: string) {
  for (const [pane, value] of Object.entries(store.panes)) {
    const session = value.sessions.find(item => item.key === key)
    if (session) return { pane, value, session }
  }
  return undefined
}
function invalidate(store: Store, predicate: (request: Request) => boolean) {
  let changed = false
  for (const [key, request] of Object.entries(store.requests)) if (predicate(request)) { delete store.requests[key]; changed = true }
  return changed
}
function expire(store: Store) { return invalidate(store, req => req.deadline <= Date.now()) }
function requestFor(store: Store, fields: Omit<Request, "operationId" | "claimed">): Request {
  if (fields.deadline <= Date.now()) fail("expired request")
  invalidate(store, req => req.client === fields.client)
  const request: Request = { ...fields, operationId: randomUUID(), claimed: false }
  store.requests[request.operationId] = request
  return request
}
function derived(pane: Pane) {
  return { alerts: pane.sessions.flatMap(session => outstanding(session).map(value => scoped(session, value))), working: pane.sessions.some(s => s.working) }
}
// The TUI's terminal title uses "session title | directory basename".
// A generic shell title or the startup placeholder cannot supply a session name.
function codexDisplayTitle(value: unknown, directory: string): string {
  if (typeof value !== "string") return ""
  const suffix = ` | ${directory.replace(/\/+$/, "").split("/").at(-1)}`
  const nativeTitle = Bun.stripANSI(value).trim()
    .replace(/^[\u2800-\u28ff]\s+/, "")
    .replace(/^\[\s*[.!]\s*\]\s+Action Required\s+\|\s+/i, "")
  if (!directory || !nativeTitle.endsWith(suffix)) return ""
  const title = nativeTitle.slice(0, -suffix.length).trim()
  return /^(OpenAI )?Codex$/i.test(title) ? "" : title
}
function snapshot(store: Store) {
  return [...Object.entries(store.panes).flatMap(([pane, value]) => value.sessions.map(s => ({
    key: s.key, pane, harness: s.harness, nativeID: s.id, historyID: s.historyID ?? s.id, title: (s.harness === "codex" ? value.displayTitle : "") || s.title, directory: s.directory || value.directory || "",
    firstSeenMs: s.firstSeenMs, latestActivityMs: s.latestActivityMs, working: s.working,
    inputs: s.inputs, ...(s.terminal ? { terminal: s.terminal } : {}), acknowledged: s.acknowledged,
  }))), ...Object.values(store.legacy).filter(row => !store.panes[row.pane]?.sessions.length)].sort((a, b) => b.latestActivityMs - a.latestActivityMs || a.key.localeCompare(b.key))
}
function acknowledge(session: Session, values: readonly string[], isScoped: boolean) {
  const wanted = new Set(values)
  const found = active(session).filter(value => wanted.has(isScoped ? scoped(session, value) : value))
  session.acknowledged = [...new Set([...session.acknowledged, ...found])]
}
function decodeScoped(value: string) { return value.split(",").filter(item => /^a[0-9a-f]{64}$/.test(item)) }
function prunePane(store: Store, pane: string) { delete store.panes[pane]; invalidate(store, request => request.pane === pane) }

async function main() {
  const [operation, ...args] = process.argv.slice(2)
  const store = readStore()
  switch (operation) {
    case "--register": {
      const [name, owner, activation, harness] = args
      if (!name || !owner || !activation || (harness !== "codex" && harness !== "opencode")) fail("invalid registration")
      const old = store.panes[name]
      if (!old || old.owner !== owner || old.harness !== harness) {
        prunePane(store, name)
        store.panes[name] = { owner, activation, harness, revision: 0, selected: null, sessions: [], directory: store.legacy[name]?.directory }
      } else if (old.activation !== activation) {
        old.activation = activation; old.revision = 0; invalidate(store, req => req.pane === name)
      }
      writeStore(store); output(store.panes[name]); return
    }
    case "--publish-sessions": {
      const [name, owner, activation, revisionValue] = args
      const pane = paneFor(store, name, owner, activation); const revision = Number(revisionValue)
      if (!Number.isSafeInteger(revision) || revision <= pane.revision) fail("obsolete revision")
      const input = await stdinJson() as { selected: unknown; sessions: unknown }
      if (!input || !Array.isArray(input.sessions) || input.sessions.length > 4096) fail("invalid snapshot")
      const old = new Map(pane.sessions.map(s => [`${s.id}\0${s.incarnation}`, s])); const seen = new Set<string>()
      const sessions = input.sessions.map((raw: Record<string, unknown>) => {
        if (!raw || typeof raw !== "object") fail("invalid session")
        const sessionID = id(raw.id), incarnation = id(raw.incarnation), identity = `${sessionID}\0${incarnation}`
        if (seen.has(sessionID)) fail("duplicate session"); seen.add(sessionID)
        const previous = old.get(identity); let terminal: Terminal | undefined
        if (raw.terminal !== undefined) {
          const t = raw.terminal as Terminal
          if (!t || !["completion", "failure", "interrupted"].includes(t.outcome)) fail("invalid outcome")
          terminal = { id: id(t.id), outcome: t.outcome }
        }
        if (typeof raw.working !== "boolean") fail("invalid working state")
        const legacy = store.legacy[name]
        const provisional = pane.sessions.length === 0 && legacy?.identity === owner && input.selected === sessionID ? legacy : undefined
        const firstSeenMs = previous?.firstSeenMs ?? (provisional ? Math.min(provisional.firstSeenMs, timestamp(raw.firstSeenMs)) : timestamp(raw.firstSeenMs))
        const historyID = raw.historyID === undefined ? previous?.historyID : id(raw.historyID)
        const session: Session = { key: previous?.key ?? provisional?.key ?? randomUUID(), id: sessionID, ...(historyID ? { historyID } : {}), incarnation, harness: pane.harness,
          title: text(raw.title), directory: text(raw.directory), firstSeenMs,
          latestActivityMs: Math.max(previous?.latestActivityMs ?? firstSeenMs, timestamp(raw.latestActivityMs)), working: raw.working,
          inputs: unique(raw.inputs), ...(terminal ? { terminal } : {}), acknowledged: previous?.acknowledged.filter(value => [...(raw.inputs as string[]), ...(terminal ? [terminal.id] : [])].includes(value)) ?? [] }
        return session
      })
      const selected = input.selected === null ? null : id(input.selected)
      if (selected !== null && !sessions.some(s => s.id === selected)) fail("unknown selected session")
      pane.sessions = sessions; pane.selected = selected; pane.revision = revision
      if (sessions.length) delete store.legacy[name]
      invalidate(store, req => req.pane === name && Boolean(req.key && !sessions.some(s => s.key === req.key)))
      writeStore(store); output(pane); return
    }
    case "--pane-derived": {
      const [name, owner, activation, mode] = args; const result = derived(paneFor(store, name, owner, activation))
      if (mode === "--shell") process.stdout.write(`${result.alerts.join(",")}\n${result.working ? "1" : "0"}\n`); else output(result)
      return
    }
    case "--active-snapshot": output(snapshot(store)); return
    case "--lookup-key": {
      const found = findKey(store, args[0])
      if (found) output({ pane: found.pane, owner: found.value.owner, activation: found.value.activation, harness: found.value.harness, sessionID: found.session.id, incarnation: found.session.incarnation, key: found.session.key })
      else { const row = Object.values(store.legacy).find(item => item.key === args[0]); if (row) output({ pane: row.pane, harness: row.harness, key: row.key, legacy: true }) }
      return
    }
    case "--reconcile-legacy":
    case "--reconcile-legacy-tsv": {
      const input = operation === "--reconcile-legacy" ? await stdinJson() : (await new Response(Bun.stdin.stream()).text()).split("\n").filter(Boolean).map(line => {
        const [pane, harness, identity, working, waiting, generation, nativeTitle, ...directory] = line.split("\t")
        return { pane, harness, identity, working: working === "1", waiting: waiting === "1", generation, nativeTitle, directory: directory.join("\t") }
      })
      if (!Array.isArray(input)) fail("invalid pane inventory")
      const before = JSON.stringify(store), previous = store.legacy; store.legacy = {}
      for (const row of input) {
        const pane = id(row.pane); if (row.harness !== "codex" && row.harness !== "opencode") continue
        const directory = text(row.directory ?? ""), registered = store.panes[pane]
        const title = row.harness === "codex" ? codexDisplayTitle(row.nativeTitle, directory) : ""
        if (registered) { registered.directory = directory; registered.displayTitle = title; if (registered.sessions.length) continue }
        const identity = registered?.owner ?? id(row.identity)
        const old = previous[pane]?.identity === identity && previous[pane]?.harness === row.harness ? previous[pane] : undefined
        const working = row.working === true, waiting = row.waiting === true, generation = String(row.generation ?? "")
        const now = Date.now(); const changed = old && (old.working !== working || old.generation !== generation)
        store.legacy[pane] = { key: old?.key ?? randomUUID(), pane, harness: row.harness, identity, title, directory, firstSeenMs: old?.firstSeenMs ?? now, latestActivityMs: changed ? Math.max(old.latestActivityMs, now) : old?.latestActivityMs ?? now, working, waiting, generation, inputs: [], acknowledged: [] }
      }
      if (JSON.stringify(store) !== before) writeStore(store)
      // The picker needs the reconciled records immediately, without a second process.
      if (args[0] === "--snapshot") output(snapshot(store))
      return
    }
    case "--dispose": {
      const [name, owner, activation] = args; const pane = store.panes[name]
      if (pane && pane.owner === owner && pane.activation === activation) { prunePane(store, name); writeStore(store) }
      return
    }
    case "--prune-not-live": {
      const input = (await new Response(Bun.stdin.stream()).text()).split("\n").filter(Boolean)
      const live = new Map(input.map(line => { const [pane, owner, activation] = line.split("\t"); return [pane, { owner, activation }] }))
      let changed = false
      for (const [name, pane] of Object.entries(store.panes)) {
        const current = live.get(name)
        if (!current || current.owner !== pane.owner || current.activation !== pane.activation) { prunePane(store, name); changed = true }
      }
      if (expire(store) || changed) writeStore(store)
      for (const [name, pane] of Object.entries(store.panes)) {
        const value = derived(pane)
        process.stdout.write(`${name}|${pane.owner}|${pane.activation}|${value.alerts.join(",")}|${value.working ? "1" : "0"}\n`)
      }
      return
    }
    case "--invalidate-client": if (invalidate(store, req => req.client === args[0])) writeStore(store); return
    case "--request-focus-key": {
      const [key, client, visit, deadline] = args; const found = findKey(store, key)
      if (!found) {
        const row = Object.values(store.legacy).find(item => item.key === key)
        if (row && !store.panes[row.pane]?.sessions.length) { output({ pane: row.pane, harness: row.harness, key, legacy: true }); return }
        fail("unknown session")
      }
      const { pane, value, session } = found
      const request = requestFor(store, { kind: "focus", pane, owner: value.owner, activation: value.activation, harness: value.harness, client: id(client), visit: id(visit), deadline: timestamp(Number(deadline)), ready: false,
        key, sessionID: session.id, incarnation: session.incarnation, alerts: outstanding(session).map(value => scoped(session, value)) })
      writeStore(store); output(request); return
    }
    case "--ready-focus": {
      const req = store.requests[args[0]]; if (!req || req.deadline <= Date.now()) fail("expired request")
      req.ready = true; writeStore(store); output(req); return
    }
    case "--request-info": {
      const req = store.requests[args[0]]; if (req && req.deadline > Date.now()) output(req); return
    }
    case "--observe-pane": {
      const [name, owner, activation, client, visit, scopedIds = "", deadline] = args
      paneFor(store, name, owner, activation)
      const request = requestFor(store, { kind: "observe", pane: name, owner, activation, harness: store.panes[name].harness, client: id(client), visit: id(visit), deadline: timestamp(Number(deadline)), ready: true, alerts: decodeScoped(scopedIds) })
      writeStore(store); output(request); return
    }
    case "--claim-focus-request": {
      const [name, owner, activation] = args; paneFor(store, name, owner, activation)
      const expired = expire(store); const req = Object.values(store.requests).find(r => r.pane === name && r.owner === owner && r.activation === activation && r.ready && !r.claimed)
      if (req) { req.claimed = true; writeStore(store); output(req) } else if (expired) writeStore(store)
      return
    }
    case "--confirm-codex-focus": {
      const req = store.requests[args[0]]; if (!req || req.kind !== "focus" || req.harness !== "codex" || !req.ready || req.deadline <= Date.now()) { output({ confirmed: false }); return }
      const pane = paneFor(store, req.pane, req.owner, req.activation), target = currentSession(pane, req.sessionID, req.incarnation)
      if (!target || target.key !== req.key) { output({ confirmed: false }); return }
      acknowledge(target, req.alerts, true); delete store.requests[req.operationId]; writeStore(store); output({ confirmed: true, pane: req.pane, owner: req.owner, activation: req.activation }); return
    }
    case "--confirm-session-focus": {
      const [name, owner, activation, operationID, sessionID, incarnation] = args; const pane = paneFor(store, name, owner, activation)
      const req = store.requests[operationID], target = currentSession(pane, sessionID, incarnation)
      if (!req || !req.ready || !req.claimed || req.deadline <= Date.now() || req.pane !== name || req.owner !== owner || req.activation !== activation || !target || (req.kind === "focus" && req.key !== target.key)) { output({ confirmed: false }); return }
      acknowledge(target, req.alerts, true); delete store.requests[operationID]; writeStore(store); output({ confirmed: true }); return
    }
    case "--expire-focus-request": {
      const [name, owner, activation, operationID] = args; paneFor(store, name, owner, activation)
      const req = store.requests[operationID]; if (req?.pane === name && req.owner === owner && req.activation === activation) { delete store.requests[operationID]; writeStore(store) }
      return
    }
    case "--observe-tab": {
      const [name, owner, activation, sessionID, incarnation] = args; const pane = paneFor(store, name, owner, activation)
      const target = currentSession(pane, sessionID, incarnation); if (!target) fail("closed session")
      const known = unique(await stdinJson()); acknowledge(target, known, false); writeStore(store); output({ confirmed: true }); return
    }
    case "--ack-pane-scoped": {
      const [name, owner, activation, scopedIds = ""] = args; const pane = paneFor(store, name, owner, activation)
      if (pane.harness !== "codex") fail("pane acknowledgement requires Codex")
      for (const session of pane.sessions) acknowledge(session, decodeScoped(scopedIds), true)
      writeStore(store); output({ acknowledged: true }); return
    }
    case "--first-waiting-key": {
      const pane = store.panes[args[0]]; if (!pane) return
      const target = pane.sessions.find(s => s.id === pane.selected && outstanding(s).length) ?? pane.sessions.find(s => outstanding(s).length)
      if (target) process.stdout.write(target.key + "\n"); return
    }
    case "--requests-expire": if (expire(store)) writeStore(store); return
    default: fail("unknown operation")
  }
}
main().catch(error => { process.stderr.write(`agent session state: ${error instanceof SyntaxError ? "invalid JSON" : (error as Error).message}\n`); process.exitCode = 1 })
