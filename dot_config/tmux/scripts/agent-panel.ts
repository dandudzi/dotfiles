/** Render and search the live session panel. */
import { HistoryCache, historyPreview, rankHistory, type HistoryMessage, type Transcript } from "./agent-history"
import { mkdtempSync, rmSync, chmodSync } from "node:fs"
import { join } from "node:path"

export type PanelSession = {
  key: string
  pane: string
  nativeID?: string
  historyID?: string
  tmuxName?: string
  harness: "codex" | "opencode"
  title: string
  directory: string
  firstSeenMs: number
  latestActivityMs: number
  working: boolean
  inputs: string[]
  terminal?: { id: string; outcome: "completion" | "failure" | "interrupted" }
  acknowledged: string[]
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const characters = (value: string) => Array.from(segmenter.segment(value), ({ segment }) => segment)
const clean = (value: string) => Bun.stripANSI(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
const circle = (color: number) => `\x1b[${color}m●\x1b[0m`
const tmuxNameWidth = 22
const staleMs = 3 * 24 * 60 * 60 * 1000

export function indicator(session: PanelSession, now: number): string {
  const terminal = session.terminal && !session.acknowledged.includes(session.terminal.id) ? session.terminal : undefined
  if (terminal && terminal.outcome !== "completion") return circle(33)
  if (session.inputs.length) return "?"
  if (session.working) return circle(34)
  if (now - session.latestActivityMs >= staleMs) return circle(31)
  if (terminal) return circle(32)
  return " "
}

export function titleLabel(title: string): string {
  const chars = characters(clean(title))
  return chars.length > 35 ? chars.slice(0, 35).join("") + "..." : chars.join("")
}

export function directoryLabel(directory: string, home: string): string {
  const normalized = directory === home ? "~" : directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory
  const chars = characters(clean(normalized))
  return chars.length > 25 ? "..." + chars.slice(-22).join("") : chars.join("")
}

// Keep the new column compact, including for wide Unicode characters.
function tmuxLabel(name: string): string {
  const value = clean(name)
  if (Bun.stringWidth(value) <= tmuxNameWidth) return value
  let label = ""
  for (const char of characters(value)) {
    if (Bun.stringWidth(label + char) > tmuxNameWidth - 3) break
    label += char
  }
  return label + "..."
}

function pad(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - Bun.stringWidth(value)))
}

export function renderRows(sessions: PanelSession[], ranked: PanelSession[], now = Date.now(), home = process.env.HOME ?? ""): string[] {
  const labels = new Map(sessions.map(s => [s.key, { title: titleLabel(s.title), directory: directoryLabel(s.directory, home) }]))
  const titleWidth = Math.max(38, ...Array.from(labels.values(), entry => Bun.stringWidth(entry.title)))
  return ranked.map(session => {
    const label = labels.get(session.key)!
    const text = `${indicator(session, now)} ${pad(session.harness, 8)}  ${pad(tmuxLabel(session.tmuxName ?? ""), tmuxNameWidth)}  ${pad(label.title, titleWidth)}  ${label.directory}`
    return `${session.key}\t${text}`
  })
}

export function buildRows(sessions: PanelSession[], query: string, now = Date.now(), home = process.env.HOME ?? ""): string[] {
  const indicators = new Map(sessions.map(session => [session.key, indicator(session, now)]))
  const hasStatus = (session: PanelSession) => indicators.get(session.key) !== " "
  const sorted = [...sessions].sort((a, b) => Number(hasStatus(b)) - Number(hasStatus(a)) || b.latestActivityMs - a.latestActivityMs || a.key.localeCompare(b.key))
  let ranked = sorted
  if (query !== "" && sorted.length) {
    // Search only the untruncated title; use input order to break equal scores.
    const result = Bun.spawnSync(["fzf", "--filter", query, "--ignore-case", "--no-extended", "--delimiter", "\\t", "--nth", "1", "--tiebreak", "index"], {
      stdin: Buffer.from(sorted.map(s => `${clean(s.title)}\t${s.key}`).join("\n") + "\n"),
      stdout: "pipe", stderr: "ignore",
      env: { ...process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" },
    })
    if (result.exitCode !== 0) return []
    const byKey = new Map(sorted.map(s => [s.key, s]))
    ranked = result.stdout.toString().trimEnd().split("\n").flatMap(row => {
      const found = byKey.get(row.slice(row.lastIndexOf("\t") + 1))
      return found ? [found] : []
    })
    // Stable grouping preserves fuzzy relevance within each status group.
    ranked = [...ranked.filter(hasStatus), ...ranked.filter(session => !hasStatus(session))]
  }
  return renderRows(sessions, ranked, now, home)
}

const helper = `${import.meta.dir}/codex-next-waiting.sh`
const shellQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`

async function snapshot(): Promise<PanelSession[]> {
  const result = Bun.spawn(["/bin/sh", helper, "--active-snapshot"], { stdout: "pipe", stderr: "ignore" })
  const output = await new Response(result.stdout).text()
  if (await result.exited !== 0) return []
  let sessions: PanelSession[]
  try { sessions = JSON.parse(output) as PanelSession[] } catch { return [] }
  // Read every pane's tmux session name together. Pane titles belong to the
  // harness, and a tmux session can be renamed while the agent is running.
  const inventory = Bun.spawn(["tmux", "list-panes", "-a", "-F", "#{pane_id}\t#{session_name}"], { stdout: "pipe", stderr: "ignore" })
  const inventoryOutput = await new Response(inventory.stdout).text()
  if (await inventory.exited !== 0) return sessions
  const names = new Map<string, string>()
  for (const line of inventoryOutput.split("\n")) {
    const separator = line.indexOf("\t")
    if (separator < 0) continue
    const pane = line.slice(0, separator)
    if (!names.has(pane)) names.set(pane, line.slice(separator + 1))
  }
  return sessions.map(session => ({ ...session, tmuxName: names.get(session.pane) ?? "" }))
}

type Mode = "title" | "history"
type PopupResult = { action: "switch" | "select"; query: string; key: string }
type Rendered = { query: string; revision: number; generation: number; rows: string[]; matches: Map<string, HistoryMessage>; selected: string }
const legend = `${circle(32)} Finished  ${circle(34)} Working  ? Input required  ${circle(33)} Failed/interrupted  ${circle(31)} Stale (3d)  Blank = idle`
const modeLegend = (mode: Mode) => mode === "title" ? "Ctrl+F  Find in history" : "Ctrl+F  Find by session title"
const lines = (rows: string[]) => rows.length ? rows.join("\n") + "\n" : ""
const validKey = (key: string) => /^[A-Za-z0-9._%:-]+$/.test(key)

export function popupHeight(mode: Mode, clientHeight: number): string {
  return mode === "title" ? "40%" : String(Math.min(clientHeight, Math.max(1, Math.floor(clientHeight * 0.4)) + 6))
}

export function decodePickerResult(output: string, exitCode: number): PopupResult | undefined {
  const [query = "", action = "", key = ""] = output.split("\n")
  // --expect reports the key even when accepting an empty result list exits 1.
  if ((exitCode === 0 || exitCode === 1) && action === "ctrl-f") return { action: "switch", query, key: validKey(key) ? key : "" }
  if (exitCode === 0 && action === "" && validKey(key)) return { action: "select", query, key }
}

function curlCommand(socket: string, route: string, epoch: number, fields = ""): string {
  return `/usr/bin/curl -fsS --max-time 30 --unix-socket ${shellQuote(socket)} --data-urlencode epoch=${epoch} ${fields} http://localhost/${route} 2>/dev/null`
}

function sameTranscript(a?: Transcript, b?: Transcript): boolean {
  return a === b || Boolean(a && b && a.partial === b.partial && a.messages.length === b.messages.length && a.messages.every((item, index) => item.role === b.messages[index].role && item.text === b.messages[index].text))
}

/** A single controller owns the cache across popup size changes. Its private IPC
 * socket carries only the current panel's data and closes with the invocation. */
async function choose(client: string) {
  if (!client) return
  let sessions = await snapshot()
  const directory = mkdtempSync("/tmp/agent-panel-")
  chmodSync(directory, 0o700)
  const socket = join(directory, "p.sock")
  const cache = new HistoryCache()
  const queries: Record<Mode, string> = { title: "", history: "" }
  let mode: Mode = "title", epoch = 0, selection = "", result: PopupResult | undefined
  let transcripts = new Map<string, Transcript | undefined>()
  let revision = 0, generation = 0, positionedGeneration = 0, rendered: Rendered | undefined, width = 101
  let historyReady = false, inFlight: Promise<void> | undefined, search: AbortController | undefined
  let searching = false, stopped = false
  let popupProcess: ReturnType<typeof Bun.spawn> | undefined
  let server: ReturnType<typeof Bun.serve> | undefined
  const stop = () => { stopped = true; search?.abort(); popupProcess?.kill() }
  process.once("SIGINT", stop); process.once("SIGTERM", stop)

  function refresh(includeHistory: boolean): Promise<void> {
    if (inFlight) return inFlight
    inFlight = (async () => {
      const current = await snapshot()
      const updated = includeHistory ? await cache.refresh(current) : transcripts
      const changed = JSON.stringify(current) !== JSON.stringify(sessions) || (includeHistory && (!historyReady || updated.size !== transcripts.size || [...updated].some(([key, value]) => !transcripts.has(key) || !sameTranscript(value, transcripts.get(key)))))
      sessions = current
      if (includeHistory) { transcripts = updated; historyReady = true }
      if (changed) revision++
    })().catch(() => { if (includeHistory) { historyReady = true; transcripts = new Map(); revision++ } }).finally(() => { inFlight = undefined })
    return inFlight
  }

  function footer(query: string, ref = ""): string {
    if (mode === "title") return `${legend}\n${modeLegend(mode)}`
    const [resultGeneration, key] = ref.split(":", 2)
    const item = rendered?.query === query && String(rendered.generation) === resultGeneration ? rendered.matches.get(key) : undefined
    const preview = item ? historyPreview(item, query, width).split("\n") : []
    while (preview.length < 5) preview.push(" ")
    const unavailable = sessions.filter(session => !transcripts.get(session.key)).length
    const partial = sessions.filter(session => transcripts.get(session.key)?.partial).length
    const status = !historyReady ? "  |  Loading history" : `${unavailable ? `  |  History unavailable: ${unavailable}` : ""}${partial ? `  |  Partial: ${partial}` : ""}`
    return `${preview.join("\n")}\n${"─".repeat(width)}\n${legend}\n${modeLegend(mode)}${status}`
  }

  async function rows(query: string, refreshTitle: boolean, selected = ""): Promise<Rendered | undefined> {
    search?.abort()
    const controller = new AbortController(); search = controller
    const currentEpoch = epoch, currentGeneration = ++generation, currentMode = mode
    searching = true
    try {
      if (currentMode === "title" && refreshTitle) await refresh(false)
      if (currentMode === "history" && query && !historyReady) await refresh(true)
      if (controller.signal.aborted || currentEpoch !== epoch) return
      const currentRevision = revision, currentSessions = sessions, currentTranscripts = transcripts
      const matches = new Map<string, HistoryMessage>()
      let output: string[]
      if (mode === "history" && query) {
        // Coalesce rapid query edits before starting the native filter.
        await Bun.sleep(75)
        if (controller.signal.aborted) return
        const ranked = await rankHistory(currentSessions, currentTranscripts, query, controller.signal)
        if (controller.signal.aborted || currentEpoch !== epoch || currentRevision !== revision) return
        for (const match of ranked) matches.set(match.session.key, match.message)
        output = renderRows(currentSessions, ranked.map(match => match.session))
      } else output = buildRows(currentSessions, currentMode === "title" ? query : "")
      if (controller.signal.aborted || currentEpoch !== epoch) return
      if (mode === "history") output = output.map(row => `${row}\t${currentGeneration}:${row.split("\t", 1)[0]}`)
      rendered = { query, revision: currentRevision, generation: currentGeneration, rows: output, matches, selected }
      return rendered
    } finally { if (search === controller) searching = false }
  }

  try {
    server = Bun.serve({ unix: socket, async fetch(request) {
      try {
        const route = new URL(request.url).pathname
        const data = route === "/result" ? await request.json() as { epoch: number; result: PopupResult } : Object.fromEntries(new URLSearchParams(await request.text()))
        if (Number(data.epoch) !== epoch || stopped) return new Response("", { status: 409 })
        if (route === "/initial") return Response.json({ mode, query: queries[mode], rows: rendered?.rows ?? [], footer: footer(queries[mode]) })
        if (route === "/rows") {
          const fields = data as Record<string, unknown>
          const next = await rows(String(fields.query ?? ""), true, String(fields.selected ?? ""))
          return next ? new Response(lines(next.rows)) : new Response("", { status: 409 })
        }
        if (route === "/position") {
          const fields = data as Record<string, unknown>
          if (!rendered || rendered.query !== fields.query || positionedGeneration === rendered.generation) return new Response("")
          positionedGeneration = rendered.generation
          const wanted = rendered.rows.findIndex(row => row.startsWith(`${rendered!.selected}\t`)) + 1
          const position = rendered.rows.length ? Math.max(1, wanted) : 0
          // fzf's ID tracking blocks keyboard input during reload. Restore by
          // opaque key after the stream closes instead, then update the preview.
          return new Response(`${position ? `pos(${position})` : ""}${mode === "history" ? `${position ? "+" : ""}trigger(focus)` : ""}`)
        }
        if (route === "/footer") {
          const fields = data as Record<string, unknown>
          return new Response(footer(String(fields.query ?? ""), String(fields.ref ?? "")))
        }
        if (route === "/update") {
          const currentEpoch = epoch
          await refresh(true)
          if (currentEpoch !== epoch || mode !== "history" || searching || rendered?.revision === revision) return new Response("")
          return new Response(`reload(${curlCommand(socket, "rows", epoch, "--data-urlencode query={q} --data-urlencode selected={1}")})`)
        }
        if (route === "/result") {
          const returned = (data as { epoch: number; result: PopupResult }).result
          if (returned?.action === "switch" && typeof returned.query === "string") result = returned
          if (returned?.action === "select" && rendered?.query === returned.query && rendered.rows.some(row => row.startsWith(`${returned.key}\t`))) result = returned
          return new Response("")
        }
        return new Response("", { status: 404 })
      } catch { return new Response("", { status: 500 }) }
    } })
    while (!stopped) {
      epoch++; result = undefined; rendered = undefined
      const geometry = Bun.spawn(["tmux", "display-message", "-p", "-c", client, "#{client_height} #{client_width}"], { stdout: "pipe", stderr: "ignore" })
      const [height, clientWidth] = (await new Response(geometry.stdout).text()).trim().split(/\s+/).map(Number)
      if (await geometry.exited !== 0 || !height || !clientWidth) break
      width = Math.max(12, Math.min(105, clientWidth) - 4)
      if (mode === "history") void refresh(true)
      await rows(queries[mode], false, selection)
      if (stopped) break
      const command = [process.execPath, import.meta.path, "popup", socket, String(epoch)].map(shellQuote).join(" ")
      popupProcess = Bun.spawn(["tmux", "display-popup", "-c", client, "-E", "-w", "105", "-h", popupHeight(mode, height), command], { stdout: "ignore", stderr: "ignore" })
      await popupProcess.exited; popupProcess = undefined
      search?.abort()
      if (stopped) break
      const action = result as PopupResult | undefined
      if (!action) break
      if (action.action === "select") {
        await Bun.spawn(["/bin/sh", helper, "--focus-session", action.key, client], { stdout: "ignore", stderr: "ignore" }).exited
        break
      }
      queries[mode] = action.query; selection = action.key
      mode = mode === "title" ? "history" : "title"
      if (mode === "title") await refresh(false)
    }
  } finally {
    stopped = true; search?.abort(); server?.stop(true)
    rmSync(directory, { recursive: true, force: true })
    await inFlight; cache.close()
    process.off("SIGINT", stop); process.off("SIGTERM", stop)
  }
}

async function popup(socket: string, epoch: number) {
  const request = (route: string, body: string, json = false) => fetch(`http://localhost/${route}`, { unix: socket, method: "POST", body, headers: { "content-type": json ? "application/json" : "application/x-www-form-urlencoded" } })
  const response = await request("initial", `epoch=${epoch}`)
  if (!response.ok) return
  const initial = await response.json() as { mode: Mode; query: string; rows: string[]; footer: string }
  const reload = curlCommand(socket, "rows", epoch, "--data-urlencode query={q} --data-urlencode selected={1}")
  const position = curlCommand(socket, "position", epoch, "--data-urlencode query={q}")
  const args = ["fzf", "--height=100%", "--layout=reverse", "--gap=0", "--no-wrap", "--no-info", "--ansi", "--disabled", "--no-sort", "--id-nth=1", "--delimiter=\\t", "--with-nth=2", "--accept-nth=1", `--header=  ${pad("Harness", 8)}  ${pad("Pane name", tmuxNameWidth)}  ${pad("Session title", 38)}  Directory`, "--footer-border=line", `--footer=${initial.footer}`, `--query=${initial.query}`, `--ghost=Filter ${initial.mode === "title" ? "session titles" : "conversation history"}`, `--prompt=${initial.mode === "title" ? "Title" : "History"} ⚡ `, "--print-query", "--expect=ctrl-f", "--bind", "left-click:accept,enter:accept-non-empty", "--bind", `change:reload(${reload})`, "--bind", `result-final:transform(${position})`]
  if (initial.mode === "history") {
    // Use the sticky footer for the excerpt so the legend stays below it.
    const preview = curlCommand(socket, "footer", epoch, "--data-urlencode query={q} --data-urlencode ref={3}")
    const update = curlCommand(socket, "update", epoch)
    args.push("--bind", `change:bg-cancel+change-footer(${initial.footer})+reload(${reload})`, "--bind", `focus:bg-cancel+bg-transform-footer(${preview})`, "--bind", `every(0.5):bg-transform(${update})`)
  }
  const fzf = Bun.spawn(args, { stdin: Buffer.from(lines(initial.rows)), stdout: "pipe", stderr: "inherit", env: { ...process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" } })
  const output = await new Response(fzf.stdout).text()
  const result = decodePickerResult(output, await fzf.exited)
  if (result) await request("result", JSON.stringify({ epoch, result }), true)
}

if (import.meta.main) {
  const [action, argument = "", extra = ""] = process.argv.slice(2)
  try {
    if (action === "rows") {
      const rows = buildRows(await snapshot(), argument)
      if (rows.length) console.log(rows.join("\n"))
    } else if (action === "choose") await choose(argument)
    else if (action === "popup") await popup(argument, Number(extra))
    else process.exitCode = 2
  } catch {
    // A dismissed popup or failed IPC must not cause tmux's run-shell output overlay.
    if (action === "rows") process.exitCode = 1
  }
}
